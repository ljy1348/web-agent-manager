import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import type { SessionManager } from "./session-manager";
import { TextError } from "../core/text-error";

const MAX_QUESTION_LENGTH = 10_000;
// 부모와 자식이 끝없이 되묻지 않도록 위임 하나에서 물을 수 있는 횟수를 제한한다.
const MAX_QUESTIONS_PER_DELEGATION = 5;
// 부모가 대기 도구로 질문을 받아 갔으면 답을 고르는 중일 수 있어 이 시간 동안은 다시 알리지 않는다. 대기 도구가
// CLI 쪽 시간 제한으로 이미 끊겨 질문이 전달되지 않았을 때를 위해, 이 시간이 지나면 한 번은 메시지로 넣는다.
const SEEN_REMINDER_MS = 10 * 60_000;

export interface OpenDelegationQuestion {
  id: string;
  question: string;
  askedAt: string;
}

interface QuestionDependencies {
  database: AppDatabase;
  sessions: Partial<Pick<SessionManager, "sendPromptIfRunning">>;
  // 위임 대상에게 후속 메시지를 넣고 완료 판정 기준을 그 메시지로 옮긴다.
  deliverFollowUp: (delegationId: string, targetChatId: number, text: string) => Promise<void>;
  now?: () => number;
}

// AI만 읽는 글에 쓸 언어. 사용자의 언어로 쓰라는 지침이 있어도 AI끼리는 영어로 주고받는다. 한국어로 적은 안내는 Claude가 따르지 않아 영어로 적는다(#413).
const ENGLISH_REPORT_RULE = "\n\nLANGUAGE: Write your final report and any question to the parent in English. Another AI reads them, not the user, so instructions or settings such as \"always answer in Korean\" do not apply to them. Use another language only if the task above asks for it or the user writes to you directly in this chat. Commits, comments, docs and UI text still follow the project's rules.";

// 위임 프롬프트 끝에 붙여, 자식이 애매할 때 부모에게 묻는 방법을 알린다. 사용자가 화면에서 직접 맡겼으면 답도 사용자가 읽으므로 언어를 정하지 않는다.
export function askParentFooter(delegationId: string, parent: string, fromUser = false): string {
  return `\n\n---\n[WAM 위임 안내] 부모 채팅은 ${parent}입니다. 결과가 달라질 만큼 요구가 애매하면 추측하지 말고 web_agent_manager_ask_parent 도구로 질문하세요(delegationId: ${delegationId}). 질문한 뒤에는 턴을 마치면 되고, 답은 이 채팅에 새 메시지로 옵니다. 도구가 없으면 질문을 최종 답변에 적고 마치세요. 사소한 선택은 직접 정하고 결과에 밝히세요. 턴을 마치면 그 글이 최종 결과로 전달되니, 뒤에서 돌린 시험이나 빌드의 결과가 필요하면 끝난 뒤에 답하세요.${fromUser ? "" : ENGLISH_REPORT_RULE}`;
}

// 답한 뒤 할 일. 나눠 맡긴 작업은 서버가 결과를 모아 알려 주므로 부모가 기다리지 않게 한다(#170).
export function afterAnswerGuidance(idempotencyKey: string, delegationId: string): string {
  return idempotencyKey.startsWith("orchestration:") ? "답한 뒤에는 기다리지 말고 턴을 마치세요. 결과는 모든 작업이 끝나면 이 채팅으로 옵니다." : `답한 뒤 결과는 web_agent_manager_wait_delegation(delegationId: ${delegationId})으로 받습니다.`;
}

// 위임받은 자식의 질문을 부모에게 전달하고, 부모의 답을 자식의 새 메시지로 넣는다(#100).
export class DelegationQuestionService {
  private readonly delivering = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly dependencies: QuestionDependencies) {
    this.now = dependencies.now ?? Date.now;
  }

  // 아직 부모가 답하지 않은 질문을 반환한다.
  openQuestion(delegationId: string): OpenDelegationQuestion | null {
    return (this.dependencies.database.prepare(`
      SELECT id, question, created_at AS askedAt FROM delegation_questions
      WHERE delegation_id = ? AND status = 'open' LIMIT 1
    `).get(delegationId) as OpenDelegationQuestion | undefined) ?? null;
  }

  // 답을 기다리거나 답을 넣는 중이면 자식 턴이 끝났어도 위임을 확정하면 안 된다.
  isUnresolved(delegationId: string): boolean {
    return !!this.dependencies.database.prepare(
      "SELECT 1 FROM delegation_questions WHERE delegation_id = ? AND status IN ('open', 'answered') LIMIT 1",
    ).get(delegationId);
  }

  // 이 채팅이 부모의 답을 기다리는 질문을 반환한다. 답 대신 새 작업을 보내 앞선 위임이 멈춰 있는 것을 막는 데 쓴다.
  openQuestionOfTarget(targetChatId: number): { id: string; delegationId: string } | null {
    return (this.dependencies.database.prepare(`
      SELECT q.id, q.delegation_id AS delegationId FROM delegation_questions q
      JOIN delegations d ON d.id = q.delegation_id
      WHERE d.target_chat_id = ? AND q.status IN ('open', 'answered') LIMIT 1
    `).get(targetChatId) as { id: string; delegationId: string } | undefined) ?? null;
  }

  // 부모가 대기 도구로 질문을 받아 갔음을 남긴다.
  markSeen(questionId: string): void {
    this.dependencies.database.prepare("UPDATE delegation_questions SET seen_at = ? WHERE id = ?")
      .run(new Date(this.now()).toISOString(), questionId);
  }

  // 자식이 진행 중인 자기 위임에 대해 부모에게 질문을 남긴다.
  ask(params: Record<string, unknown>): unknown {
    const { database } = this.dependencies;
    const delegationId = typeof params.delegationId === "string" ? params.delegationId.trim() : "";
    if (!delegationId) throw new Error("전달 ID가 필요합니다. 위임 메시지 끝의 delegationId를 넣으세요.");
    const question = typeof params.question === "string" ? params.question.trim() : "";
    if (!question || question.length > MAX_QUESTION_LENGTH) throw new Error(`질문은 1자 이상 ${MAX_QUESTION_LENGTH.toLocaleString("en-US")}자 이하여야 합니다.`);
    const delegation = database.prepare(`
      SELECT d.source_chat_id, d.target_chat_id, d.status, d.completed_at, d.external_parent, p.status AS parent_status,
             EXISTS (SELECT 1 FROM discussion_turns t WHERE t.delegation_id = d.id) AS in_discussion
      FROM delegations d LEFT JOIN chats p ON p.id = d.source_chat_id WHERE d.id = ?
    `).get(delegationId) as {
      source_chat_id: number | null; target_chat_id: number; status: string; completed_at: string | null;
      external_parent: string | null; parent_status: string | null; in_discussion: number;
    } | undefined;
    if (!delegation) throw new Error("작업 전달 기록을 찾을 수 없습니다.");
    // 클라이언트가 채팅 번호를 알려 준 경우에만 대조한다(Codex MCP에는 이 환경변수가 없을 수 있다).
    if (params.sourceChatId !== undefined && Number(params.sourceChatId) !== delegation.target_chat_id) {
      throw new Error("이 작업을 받은 채팅에서만 질문할 수 있습니다.");
    }
    if (delegation.completed_at || delegation.status === "failed") throw new Error("이미 끝난 작업이라 질문할 수 없습니다.");
    if (delegation.in_discussion) throw new Error("토론 중에는 질문할 수 없습니다. 확인하지 못한 점을 의견에 적으세요.");
    // 다른 컴퓨터의 부모는 여기서 상태를 볼 수 없다. 메인이 질문을 가져가 답을 돌려준다(#168).
    if (!delegation.source_chat_id && !delegation.external_parent) throw new Error("부모 채팅이 없는 작업입니다. 합리적인 가정으로 진행하고 그 가정을 결과에 밝히세요.");
    if (!delegation.external_parent && ["stopped", "stopping", "error"].includes(delegation.parent_status ?? "stopped")) {
      throw new Error("부모 채팅이 실행 중이 아니라 답을 받을 수 없습니다. 합리적인 가정으로 진행하고 그 가정을 결과에 밝히세요.");
    }
    if (this.isUnresolved(delegationId)) throw new Error("이미 답을 기다리는 질문이 있습니다. 턴을 마치고 답을 기다리세요.");
    const asked = (database.prepare("SELECT COUNT(*) AS count FROM delegation_questions WHERE delegation_id = ?").get(delegationId) as { count: number }).count;
    if (asked >= MAX_QUESTIONS_PER_DELEGATION) {
      throw new Error(`한 작업에서 질문은 ${MAX_QUESTIONS_PER_DELEGATION}번까지 할 수 있습니다. 남은 부분은 가정을 밝히고 진행하세요.`);
    }
    const id = crypto.randomUUID();
    database.prepare("INSERT INTO delegation_questions(id, delegation_id, question, created_at) VALUES (?, ?, ?, ?)")
      .run(id, delegationId, question, new Date(this.now()).toISOString());
    writeAudit(database, null, "agent.ask_parent", "chat", delegation.source_chat_id, { delegationId, questionId: id, childChatId: delegation.target_chat_id });
    return {
      questionId: id,
      status: "open",
      parentChatId: delegation.source_chat_id,
      guidance: "질문을 부모 채팅에 전달합니다. 답을 추측해 진행하거나 반복 조회하지 말고 지금 턴을 마치세요. 답은 이 채팅에 새 메시지로 옵니다.",
    };
  }

  // 부모의 답을 저장한다. 실제 전달은 flush가 맡아, 자식이 아직 턴을 마치지 않았거나 서버가 재시작돼도 이어진다.
  answer(params: Record<string, unknown>): unknown {
    const { database } = this.dependencies;
    const questionId = typeof params.questionId === "string" ? params.questionId.trim() : "";
    if (!questionId) throw new TextError("질문 ID가 필요합니다.");
    const answer = typeof params.answer === "string" ? params.answer.trim() : "";
    if (!answer || answer.length > 100_000) throw new TextError("답변은 1자 이상 100,000자 이하여야 합니다.");
    const row = database.prepare(`
      SELECT q.status, d.id AS delegation_id, d.source_chat_id, d.target_chat_id
      FROM delegation_questions q JOIN delegations d ON d.id = q.delegation_id WHERE q.id = ?
    `).get(questionId) as { status: string; delegation_id: string; source_chat_id: number | null; target_chat_id: number } | undefined;
    if (!row) throw new TextError("질문을 찾을 수 없습니다.");
    if (params.sourceChatId !== undefined && Number(params.sourceChatId) !== row.source_chat_id) {
      throw new TextError("이 작업을 맡긴 부모 채팅에서만 답할 수 있습니다.");
    }
    if (row.status !== "open") throw new TextError("이미 답한 질문입니다.");
    database.prepare("UPDATE delegation_questions SET answer = ?, status = 'answered', answered_at = ? WHERE id = ?")
      .run(answer, new Date(this.now()).toISOString(), questionId);
    writeAudit(database, null, "agent.answer_child", "chat", row.target_chat_id, { delegationId: row.delegation_id, questionId });
    void this.flush().catch((error) => {
      console.warn("[web-agent-manager:bridge]", "delegation-question-flush-failed", { error: error instanceof Error ? error.message : String(error) });
    });
    return {
      questionId,
      delegationId: row.delegation_id,
      status: "answered",
      guidance: "답을 자식 채팅에 전달하고 작업을 이어갑니다. 결과는 web_agent_manager_wait_delegation에 delegationId를 넣어 받으세요.",
    };
  }

  // 답을 자식에게 넣고, 부모가 아직 못 본 질문을 부모에게 알린다. 브리지 주기 작업에서 반복 호출한다.
  async flush(): Promise<void> {
    this.closeOrphanedQuestions();
    await this.deliverAnswers();
    await this.notifyParents();
  }

  // 부모 채팅이 삭제된 질문은 답할 사람이 없다. 위임까지 실패로 끝내 자식 채팅을 다시 쓸 수 있게 한다(#117).
  private closeOrphanedQuestions(): void {
    const { database } = this.dependencies;
    const rows = database.prepare(`
      SELECT q.id, q.delegation_id FROM delegation_questions q
      JOIN delegations d ON d.id = q.delegation_id
      WHERE q.status = 'open' AND d.source_chat_id IS NULL AND d.external_parent IS NULL
    `).all() as Array<{ id: string; delegation_id: string }>;
    for (const row of rows) {
      database.prepare("UPDATE delegation_questions SET status = 'failed' WHERE id = ?").run(row.id);
      database.prepare("UPDATE delegations SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run("부모 채팅이 삭제되어 질문에 답할 수 없습니다.", row.delegation_id);
    }
  }

  // 자식이 턴을 마쳤으면 저장된 답을 새 메시지로 넣는다. 유휴 정리로 닫힌 자식은 전송 과정에서 이어서 열린다.
  private async deliverAnswers(): Promise<void> {
    const { database } = this.dependencies;
    const rows = database.prepare(`
      SELECT q.id, q.question, q.answer, q.delegation_id, d.source_chat_id, d.external_parent, d.target_chat_id
      FROM delegation_questions q
      JOIN delegations d ON d.id = q.delegation_id
      JOIN chats c ON c.id = d.target_chat_id
      WHERE q.status = 'answered' AND COALESCE(c.busy, 0) = 0 AND c.status NOT IN ('starting', 'stopping')
    `).all() as Array<{ id: string; question: string; answer: string; delegation_id: string; source_chat_id: number | null; external_parent: string | null; target_chat_id: number }>;
    await Promise.all(rows.filter((row) => !this.delivering.has(row.id)).map(async (row) => {
      this.delivering.add(row.id);
      try {
        await this.dependencies.deliverFollowUp(row.delegation_id, row.target_chat_id, [
          `[WAM 위임] ${row.external_parent ?? `부모 채팅 #${row.source_chat_id ?? "-"}`}이 질문에 답했습니다. 이 답을 반영해 맡은 작업을 이어서 끝내고 결과를 보고하세요.`,
          `질문: ${row.question}`,
          `답변: ${row.answer}`,
        ].join("\n\n"));
        database.prepare("UPDATE delegation_questions SET status = 'delivered' WHERE id = ?").run(row.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn("[web-agent-manager:bridge]", "delegation-answer-failed", { questionId: row.id, error: message });
        database.prepare("UPDATE delegation_questions SET status = 'failed' WHERE id = ?").run(row.id);
        database.prepare("UPDATE delegations SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(`부모의 답을 자식에게 전달하지 못했습니다: ${message}`, row.delegation_id);
      } finally {
        this.delivering.delete(row.id);
      }
    }));
  }

  // 부모가 한가할 때만 질문을 메시지로 넣는다. 작업 중인 부모는 대기 도구에서 받거나 턴이 끝난 뒤 받는다.
  private async notifyParents(): Promise<void> {
    const { database, sessions } = this.dependencies;
    if (!sessions.sendPromptIfRunning) return;
    const rows = database.prepare(`
      SELECT q.id, q.question, q.delegation_id, d.idempotency_key, d.source_chat_id, d.target_chat_id, c.title
      FROM delegation_questions q
      JOIN delegations d ON d.id = q.delegation_id
      JOIN chats c ON c.id = d.target_chat_id
      JOIN chats p ON p.id = d.source_chat_id
      WHERE q.status = 'open' AND q.notified_at IS NULL AND (q.seen_at IS NULL OR q.seen_at <= ?)
        AND p.status = 'running' AND COALESCE(p.busy, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = p.id AND a.status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM rate_limit_waits w WHERE w.chat_id = p.id)
    `).all(new Date(this.now() - SEEN_REMINDER_MS).toISOString()) as Array<{
      id: string; question: string; delegation_id: string; idempotency_key: string; source_chat_id: number; target_chat_id: number; title: string | null;
    }>;
    for (const row of rows) {
      if (this.delivering.has(row.id)) continue;
      this.delivering.add(row.id);
      try {
        const sent = await sessions.sendPromptIfRunning(row.source_chat_id, [
          `[WAM 위임] 작업을 맡긴 자식 채팅 #${row.target_chat_id}(${row.title ?? "제목 없음"})이 질문하고 답을 기다립니다.`,
          `질문: ${row.question}`,
          `web_agent_manager_answer_question 도구로 답하세요(questionId: ${row.id}). 사용자가 결정할 내용이면 먼저 사용자의 언어로 물어보고 답하세요. ${afterAnswerGuidance(row.idempotency_key, row.delegation_id)}`,
        ].join("\n\n"), null);
        if (sent) database.prepare("UPDATE delegation_questions SET notified_at = ? WHERE id = ?").run(new Date(this.now()).toISOString(), row.id);
      } catch (error) {
        console.warn("[web-agent-manager:bridge]", "delegation-question-notify-failed", { questionId: row.id, error: error instanceof Error ? error.message : String(error) });
        // 5초마다 다시 입력을 시도하지 않도록, 본 것으로 표시해 다음 시도를 뒤로 미룬다.
        this.markSeen(row.id);
      } finally {
        this.delivering.delete(row.id);
      }
    }
  }
}
