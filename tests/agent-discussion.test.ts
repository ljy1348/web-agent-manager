import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { HistoryMessage, ProviderAdapter } from "../src/server/providers/provider";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { createCapacityReader, type ServerCapacity } from "../src/server/core/server-capacity";
import { discussionLimits, parseOpenIssues, type DiscussionService } from "../src/server/services/agent-discussion";
import type { DelegationQuestionService } from "../src/server/services/delegation-questions";
import type { HistoryCache } from "../src/server/services/history-cache";
import type { SessionManager } from "../src/server/services/session-manager";

const PARENT = 1;
const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

interface Sent { chatId: number; text: string }
// 자식이 받은 메시지에 어떻게 반응할지 정한다. 문자열이면 그 답으로 턴을 끝내고, null이면 계속 작업 중으로 남는다.
type Reply = (sent: Sent, round: number) => string | null;

const GB = 1024 ** 3;

interface Harness {
  capacity: ServerCapacity;
  database: AppDatabase;
  bridge: AgentBridge;
  sent: Sent[];
  pushed: Sent[];
  stopped: number[];
  call: (method: string, params?: Record<string, unknown>) => Promise<any>;
  tick: () => Promise<void>;
  restart: () => void;
  finishTurn: (chatId: number, content: string) => void;
  append: (chatId: number, message: Partial<HistoryMessage>) => void;
  turnEndedAt: Map<string, string>;
}

// 실제 CLI처럼 받은 메시지를 기록에 남기고 턴을 끝내는 가짜 세션으로 브리지를 만든다.
function createHarness(reply: Reply, sendError?: (sent: Sent) => string | null): Harness {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-discussion-"));
  const database = openDatabase({
    rootDir: dataDir, dataDir, homeDir: dataDir, host: "127.0.0.1", port: 0, publicUrl: "",
    allowedRoots: ["/"], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
  });
  cleanup.push(() => { database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(dataDir);
  database.prepare(`
    INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
    VALUES (?, 1, 'claude', 'parent', 'running', '부모', 'chat-1', 0)
  `).run(PARENT);

  const histories = new Map<string, HistoryMessage[]>();
  const turnEndedAt = new Map<string, string>();
  const history = (chatId: number): HistoryMessage[] => {
    const file = `chat-${chatId}`;
    if (!histories.has(file)) histories.set(file, []);
    return histories.get(file)!;
  };
  const append = (chatId: number, role: "user" | "assistant", kind: string, content: string): void => {
    history(chatId).push({ id: `${chatId}-${history(chatId).length}`, role, kind, content, createdAt: "2026-12-22T00:00:00.000Z" } as HistoryMessage);
  };
  const setBusy = (chatId: number, busy: number): void => { database.prepare("UPDATE chats SET busy = ? WHERE id = ?").run(busy, chatId); };
  const finishTurn = (chatId: number, content: string): void => {
    append(chatId, "assistant", "turn_end", content);
    setBusy(chatId, 0);
  };
  const sent: Sent[] = [];
  const pushed: Sent[] = [];
  const stopped: number[] = [];
  const sessions = {
    start: (chatId: number) => { database.prepare("UPDATE chats SET status = 'running', history_file = ? WHERE id = ?").run(`chat-${chatId}`, chatId); },
    sendPrompt: async (chatId: number, text: string) => {
      const message = { chatId, text };
      const failure = sendError?.(message);
      if (failure) throw new Error(failure);
      sent.push(message);
      database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(chatId);
      append(chatId, "user", "text", text);
      const answer = reply(message, sent.filter((item) => item.chatId === chatId).length);
      if (answer === null) setBusy(chatId, 1);
      else finishTurn(chatId, answer);
      return text;
    },
    sendPromptIfRunning: async (chatId: number, text: string) => {
      const chat = database.prepare("SELECT status, busy FROM chats WHERE id = ?").get(chatId) as { status: string; busy: number };
      if (chat.status !== "running" || chat.busy) return false;
      pushed.push({ chatId, text });
      return true;
    },
    stop: async (chatId: number) => {
      stopped.push(chatId);
      database.prepare("UPDATE chats SET status = 'stopped', busy = 0 WHERE id = ?").run(chatId);
    },
  } as unknown as SessionManager;
  const capacity: ServerCapacity = { cpuCores: 4, availableMemory: 8 * GB, cpuUsage: 0.1 };
  const createBridge = (): AgentBridge => new AgentBridge({
    database,
    capacity: () => capacity,
    adapters: [{ id: "claude", displayLabel: "Claude" }, { id: "codex", displayLabel: "Codex" }, { id: "grok", displayLabel: "Grok" }] as unknown as ProviderAdapter[],
    historyCache: { get: (_adapter: ProviderAdapter, file: string) => ({ messages: histories.get(file) ?? [], turnEndedAt: turnEndedAt.get(file) ?? null }) } as unknown as HistoryCache,
    sessions,
    socketPath: path.join(dataDir, "agent.sock"),
  });
  const harness: Harness = {
    capacity, database, sent, pushed, stopped, finishTurn, turnEndedAt,
    append: (chatId, message) => { history(chatId).push({ id: `extra-${history(chatId).length}`, kind: "text", content: "", ...message } as HistoryMessage); },
    bridge: createBridge(),
    call: async (method, params = {}) => harness.bridge.execute({ method, params }),
    // 서버의 5초 주기 작업 한 번을 기다릴 수 있는 형태로 실행한다.
    tick: async () => {
      const internals = harness.bridge as unknown as { questions: DelegationQuestionService; discussions: DiscussionService };
      // 주기 사이에 화면에서 한도를 확인할 시간이 지났다. Grok·agy는 그 뒤에야 무엇으로 끝났는지 정한다(#400).
      database.prepare("UPDATE turn_results SET seen_at = '2000-01-01T00:00:00.000Z' WHERE state = 'checking'").run();
      await harness.bridge.settleOpenDelegations();
      await internals.questions.flush();
      await internals.discussions.advanceAll();
    },
    restart: () => { harness.bridge = createBridge(); },
  };
  return harness;
}

// 토론이 끝나고 결과가 전달될 만큼 주기 작업을 반복한다.
async function settle(harness: Harness, ticks = 10): Promise<void> {
  for (let index = 0; index < ticks; index += 1) {
    await harness.tick();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("위임 자식의 질문", () => {
  // 첫 메시지에는 질문하고 턴을 끝내고, 답을 받으면 작업을 마치는 자식을 만든다.
  async function askingChild(): Promise<{ harness: Harness; delegationId: string; childId: number }> {
    const harness = createHarness((_sent, round) => round === 1 ? null : "답을 반영해 끝냈습니다.");
    const { delegation } = await harness.call("delegation.send", { sourceChatId: PARENT, projectId: 1, provider: "codex", createNew: true, prompt: "정리해 주세요." });
    return { harness, delegationId: delegation.id, childId: delegation.target_chat_id };
  }

  it("대기 중인 부모에게 질문을 돌려주고, 답하면 같은 위임을 이어서 완료한다", async () => {
    const { harness, delegationId, childId } = await askingChild();
    expect(harness.sent[0]!.text).toContain(`delegationId: ${delegationId}`);
    expect((harness.database.prepare("SELECT prompt FROM delegations WHERE id = ?").get(delegationId) as { prompt: string }).prompt).toBe("정리해 주세요.");
    const asked = await harness.call("delegation.ask", { sourceChatId: childId, delegationId, question: "A와 B 중 무엇으로 할까요?" });
    harness.finishTurn(childId, "질문을 남기고 기다립니다.");

    const waiting = await harness.call("delegation.wait", { delegationId, timeoutSeconds: 5 });
    expect(waiting).toMatchObject({ delegation: { status: "waiting_answer" }, result: null, question: { id: asked.questionId, question: "A와 B 중 무엇으로 할까요?" } });
    await harness.tick();
    // 부모가 대기 도구로 이미 받았으므로 곧바로 같은 질문을 메시지로 또 보내지 않는다.
    expect(harness.pushed).toEqual([]);

    await harness.call("delegation.answer", { sourceChatId: PARENT, questionId: asked.questionId, answer: "A로 하세요." });
    const completed = await harness.call("delegation.wait", { delegationId, timeoutSeconds: 5 });
    expect(completed).toMatchObject({ delegation: { status: "completed" }, result: { response: "답을 반영해 끝냈습니다." } });
    expect(harness.sent).toHaveLength(2);
    expect(harness.sent[1]).toMatchObject({ chatId: childId });
    expect(harness.sent[1]!.text).toContain("답변: A로 하세요.");
  });

  it("기다리지 않는 부모에게는 한가할 때 한 번만 메시지로 알린다", async () => {
    const { harness, delegationId, childId } = await askingChild();
    const { questionId } = await harness.call("delegation.ask", { delegationId, question: "범위가 어디까지인가요?" });
    harness.finishTurn(childId, "질문했습니다.");
    harness.database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(PARENT);
    await harness.tick();
    expect(harness.pushed).toEqual([]);

    harness.database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(PARENT);
    await harness.tick();
    await harness.tick();
    expect(harness.pushed).toHaveLength(1);
    expect(harness.pushed[0]).toMatchObject({ chatId: PARENT });
    expect(harness.pushed[0]!.text).toContain(questionId);
  });

  it("대기 도구가 받아 간 질문도 오래 답이 없으면 메시지로 다시 알린다", async () => {
    const { harness, delegationId, childId } = await askingChild();
    await harness.call("delegation.ask", { delegationId, question: "무엇을 기준으로 할까요?" });
    harness.finishTurn(childId, "질문했습니다.");
    await harness.call("delegation.wait", { delegationId, timeoutSeconds: 5 });
    harness.database.prepare("UPDATE delegation_questions SET seen_at = '2020-01-01T00:00:00.000Z'").run();
    await harness.tick();
    expect(harness.pushed).toHaveLength(1);
  });

  it("답을 기다리다 유휴 정리로 닫혀도 실패로 확정하지 않고, 답하면 이어서 끝낸다", async () => {
    const { harness, delegationId, childId } = await askingChild();
    const { questionId } = await harness.call("delegation.ask", { delegationId, question: "어느 쪽인가요?" });
    harness.finishTurn(childId, "질문했습니다.");
    harness.database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(childId);
    await harness.tick();
    expect((await harness.call("delegation.status", { delegationId })).delegation.status).toBe("waiting_answer");

    // 서버가 답을 저장한 직후 재시작돼도 다음 주기에 전달된다.
    harness.database.prepare("UPDATE delegation_questions SET status = 'answered', answer = '왼쪽입니다.' WHERE id = ?").run(questionId);
    harness.restart();
    await settle(harness, 2);
    expect(harness.sent[1]!.text).toContain("왼쪽입니다.");
    expect((await harness.call("delegation.wait", { delegationId, timeoutSeconds: 5 })).delegation.status).toBe("completed");
  });

  it("자식이 아직 작업 중이면 답을 바로 넣지 않고 턴이 끝난 뒤 넣는다", async () => {
    const { harness, delegationId, childId } = await askingChild();
    const { questionId } = await harness.call("delegation.ask", { delegationId, question: "어느 쪽인가요?" });
    await harness.call("delegation.answer", { questionId, answer: "오른쪽입니다." });
    await harness.tick();
    expect(harness.sent).toHaveLength(1);
    harness.finishTurn(childId, "질문했습니다.");
    await harness.tick();
    expect(harness.sent).toHaveLength(2);
  });

  it("답을 전달하지 못하면 부모가 영영 기다리지 않도록 위임을 실패로 끝낸다", async () => {
    let failing = false;
    const harness = createHarness(() => null, () => failing ? "CLI가 열리지 않습니다." : null);
    const { delegation } = await harness.call("delegation.send", { sourceChatId: PARENT, projectId: 1, provider: "codex", createNew: true, prompt: "작업" });
    const { questionId } = await harness.call("delegation.ask", { delegationId: delegation.id, question: "?" });
    harness.finishTurn(delegation.target_chat_id, "질문했습니다.");
    failing = true;
    await harness.call("delegation.answer", { questionId, answer: "답" });
    const result = await harness.call("delegation.wait", { delegationId: delegation.id, timeoutSeconds: 5 });
    expect(result.delegation).toMatchObject({ status: "failed" });
    expect(result.delegation.error).toContain("CLI가 열리지 않습니다.");
  });

  it("부모 채팅이 삭제되면 남은 질문과 위임을 끝내 자식에게 새 작업을 맡길 수 있다", async () => {
    const { harness, delegationId, childId } = await askingChild();
    await harness.call("delegation.ask", { delegationId, question: "어느 쪽인가요?" });
    harness.finishTurn(childId, "질문했습니다.");
    harness.database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy) VALUES (90, 1, 'claude', 'other', 'running', '다른 부모', 0)").run();
    const resend = () => harness.call("delegation.send", { sourceChatId: 90, targetChatId: childId, prompt: "새 작업" });
    await expect(resend()).rejects.toThrow("답을 기다리고 있습니다");

    harness.database.prepare("DELETE FROM chats WHERE id = ?").run(PARENT);
    await harness.tick();
    expect((await harness.call("delegation.status", { delegationId })).delegation).toMatchObject({ status: "failed", error: "부모 채팅이 삭제되어 질문에 답할 수 없습니다." });
    expect((await resend()).delegation.target_chat_id).toBe(childId);
  });

  it("관계없는 채팅·중복·끝난 작업의 질문과 답을 거부하고, 답 대신 새 작업을 보내면 안내한다", async () => {
    const { harness, delegationId, childId } = await askingChild();
    await expect(harness.call("delegation.ask", { sourceChatId: 999, delegationId, question: "?" })).rejects.toThrow("이 작업을 받은 채팅에서만");
    const { questionId } = await harness.call("delegation.ask", { sourceChatId: childId, delegationId, question: "?" });
    await expect(harness.call("delegation.ask", { delegationId, question: "또?" })).rejects.toThrow("이미 답을 기다리는 질문");
    await expect(harness.call("delegation.answer", { sourceChatId: childId, questionId, answer: "내가 답함" })).rejects.toThrow("부모 채팅에서만");
    await expect(harness.call("delegation.send", { sourceChatId: PARENT, targetChatId: childId, prompt: "다른 일" })).rejects.toThrow(questionId);
    // 질문 경로가 생겨도 자식이 부모에게 작업을 되넘기는 순환은 계속 막는다.
    await expect(harness.call("delegation.send", { sourceChatId: childId, targetChatId: PARENT, prompt: "대신 해줘" })).rejects.toThrow("조상 채팅");
    harness.finishTurn(childId, "질문했습니다.");
    await harness.call("delegation.answer", { questionId, answer: "답" });
    await harness.call("delegation.wait", { delegationId, timeoutSeconds: 5 });
    await expect(harness.call("delegation.answer", { questionId, answer: "또 답" })).rejects.toThrow("이미 답한");
    await expect(harness.call("delegation.ask", { delegationId, question: "?" })).rejects.toThrow("이미 끝난");
  });

  it("부모가 없거나 닫혔으면 기다리게 하지 않고 가정으로 진행하라고 알린다", async () => {
    const harness = createHarness(() => null);
    const orphan = await harness.call("delegation.send", { projectId: 1, provider: "codex", createNew: true, prompt: "부모 없는 작업" });
    expect(harness.sent[0]!.text).toBe("부모 없는 작업");
    await expect(harness.call("delegation.ask", { delegationId: orphan.delegation.id, question: "?" })).rejects.toThrow("부모 채팅이 없는");
    const child = await harness.call("delegation.send", { sourceChatId: PARENT, projectId: 1, provider: "codex", createNew: true, prompt: "/compact" });
    expect(harness.sent[1]!.text).toBe("/compact");
    harness.database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(PARENT);
    await expect(harness.call("delegation.ask", { delegationId: child.delegation.id, question: "?" })).rejects.toThrow("가정으로 진행");
  });
});

describe("같은 자식에게 이어서 시키기", () => {
  it("완료해도 자식 터미널을 닫지 않고, 같은 채팅에 다음 작업을 보내 각각 결과를 받는다", async () => {
    const harness = createHarness((_sent, round) => `${round}번째 결과`);
    const first = await harness.call("delegation.send_wait", { sourceChatId: PARENT, projectId: 1, provider: "codex", prompt: "1차", timeoutSeconds: 5 });
    const childId = first.delegation.target_chat_id;
    const second = await harness.call("delegation.send_wait", { sourceChatId: PARENT, targetChatId: childId, prompt: "2차", timeoutSeconds: 5 });
    expect(first.result.response).toBe("1번째 결과");
    expect(second.result.response).toBe("2번째 결과");
    expect(second.delegation.target_chat_id).toBe(childId);
    expect(harness.stopped).toEqual([]);
  });

  it("서버가 재시작된 뒤에도 앞선 턴의 종료 시각만으로 다음 작업을 완료 처리하지 않는다", async () => {
    const harness = createHarness((_sent, round) => round === 1 ? "1번째 결과" : null);
    const first = await harness.call("delegation.send_wait", { sourceChatId: PARENT, projectId: 1, provider: "codex", prompt: "1차", timeoutSeconds: 5 });
    const childId = first.delegation.target_chat_id;
    // 가짜 기록의 메시지 시각은 모두 00:00:00이고, 앞선 턴은 그 전에 끝난 것으로 둔다.
    harness.turnEndedAt.set(`chat-${childId}`, "2026-12-21T23:59:00.000Z");
    const second = await harness.call("delegation.send", { sourceChatId: PARENT, targetChatId: childId, prompt: "2차" });
    harness.append(childId, { role: "assistant", content: "확인해 보겠습니다.", createdAt: "2026-12-22T00:00:01.000Z" });
    harness.restart();
    await harness.tick();
    expect((await harness.call("delegation.status", { delegationId: second.delegation.id })).delegation.status).toBe("sent");

    harness.append(childId, { role: "assistant", content: "2번째 결과", createdAt: "2026-12-22T00:01:00.000Z" });
    harness.turnEndedAt.set(`chat-${childId}`, "2026-12-22T00:01:00.000Z");
    await harness.tick();
    expect((await harness.call("delegation.status", { delegationId: second.delegation.id })).result.response).toBe("2번째 결과");
  });
});

// 채팅에 보낸 안내가 가리키는 토론 파일의 내용을 실제로 읽는다.
function readFiles(harness: Harness, text: string): Record<string, string> {
  const { path: root } = harness.database.prepare("SELECT path FROM projects WHERE id = 1").get() as { path: string };
  return Object.fromEntries([...text.matchAll(/\[첨부: ([^\]]+)\]/g)].map((match) => [path.basename(match[1]!).replace(/^discussion-[0-9a-f]{8}-/, ""), fs.readFileSync(path.join(root, match[1]!), "utf8")]));
}

describe("에이전트 토론", () => {
  const two = [{ provider: "claude" }, { provider: "codex" }];

  it("독립 의견 뒤 서로의 의견을 검토하고, 쟁점이 없으면 끝내 결과를 한 번만 보낸다", async () => {
    const harness = createHarness(({ chatId }, round) => round === 1 ? `의견-${chatId}` : `수정안-${chatId}\n남은 쟁점: 0`);
    const started = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "캐시를 둘까?", participants: two });
    await settle(harness);

    const status = await harness.call("discussion.status", { discussionId: started.discussion.id });
    expect(status.discussion).toMatchObject({ status: "completed", currentRound: 2, endReason: "남은 쟁점이 없어 종료" });
    const [first, second] = status.participants.map((item: { chatId: number }) => item.chatId) as [number, number];
    expect(first).not.toBe(second);
    // 주제·의견은 파일로 두고 채팅에는 읽을 파일만 짧게 보낸다(#99).
    for (const message of harness.sent.slice(0, 2)) {
      expect(readFiles(harness, message.text)["topic.md"]).toContain("캐시를 둘까?");
      expect(readFiles(harness, message.text)["topic.md"]).toContain("Write your opinion in English");
      expect(message.text).not.toContain("캐시를 둘까?");
      expect(message.text).not.toContain("web_agent_manager_ask_parent");
    }
    const toFirst = harness.sent.filter((item) => item.chatId === first)[1]!.text;
    expect(readFiles(harness, toFirst)).toEqual({ "round-1-B.md": `의견-${second}` });
    for (const message of [...harness.sent, ...harness.pushed]) {
      expect(message.text).not.toMatch(/의견-\d|수정안-\d/);
      expect(message.text.length).toBeLessThan(1_500);
    }
    expect(harness.sent).toHaveLength(4);
    expect(harness.pushed).toHaveLength(1);
    expect(readFiles(harness, harness.pushed[0]!.text)["result.md"]).toContain(`수정안-${second}`);
    // 후속 질문을 할 수 있도록 끝난 뒤에도 참가자를 바로 닫지 않는다.
    expect(harness.stopped).toEqual([]);
  });

  it("쟁점이 남거나 쟁점 수를 적지 않으면 합의로 보지 않고 최대 라운드까지 진행한다", async () => {
    const harness = createHarness(({ chatId }) => chatId % 2 ? "동의하지 않습니다.\n남은 쟁점: 0" : "형식을 지키지 않은 답");
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness);
    const status = await harness.call("discussion.status", { sourceChatId: PARENT });
    expect(status.discussion).toMatchObject({ status: "completed", currentRound: 5, endReason: "정해진 라운드를 모두 마침" });
    expect(harness.sent).toHaveLength(10);
  });

  // #99·#99: 끝에 있는 결론이 잘리거나, 앞 라운드에서 철회한 주장을 최종 입장으로 읽지 않게 한다.
  it("결과는 최종 의견과 이전 라운드를 다른 파일로 나누고 긴 의견도 자르지 않는다", async () => {
    const harness = createHarness(({ chatId }, round) => round === 1 ? `첫의견-${chatId}` : `앞부분-${chatId}${"가".repeat(9_000)}끝결론-${chatId}\n남은 쟁점: 2`);
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two, maxRounds: 2 });
    await settle(harness);
    const report = harness.pushed[0]!.text;
    const files = readFiles(harness, report);
    expect(Object.keys(files)).toEqual(["result.md", "previous-rounds.md"]);
    for (const chatId of [2, 3]) {
      expect(files["result.md"]).toContain(`앞부분-${chatId}`);
      expect(files["result.md"]).toContain(`끝결론-${chatId}`);
      expect(files["result.md"]).not.toContain(`첫의견-${chatId}`);
      expect(files["previous-rounds.md"]).toContain(`첫의견-${chatId}`);
    }
    expect(report).toContain("남은 쟁점 2");
    // 화면의 첨부 링크가 여는 형태(업로드 폴더/채팅 번호/파일)여야 외부망에서도 결과 파일을 열 수 있다.
    expect(report).toMatch(new RegExp(`\\[첨부: \\.web-agent-manager-uploads/${PARENT}/[^/\\]]+result\\.md\\]`));
  });

  it("1라운드 중에는 먼저 끝난 의견을 파일로 만들지 않아 독립 의견을 지킨다", async () => {
    const harness = createHarness(({ chatId }) => chatId === 2 ? "먼저 끝난 의견" : null);
    const started = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness, 3);
    const { path: root } = harness.database.prepare("SELECT path FROM projects WHERE id = 1").get() as { path: string };
    expect(fs.readdirSync(path.join(root, ".web-agent-manager-uploads", String(PARENT)))).toEqual([`discussion-${started.discussion.id.slice(0, 8)}-topic.md`]);
  });

  it("원래 채팅이 작업 폴더를 따로 쓰면 그 폴더에도 결과 파일을 둔다", async () => {
    const harness = createHarness(() => "의견\n남은 쟁점: 0");
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "wam-discussion-worktree-"));
    cleanup.push(() => fs.rmSync(worktree, { recursive: true, force: true }));
    harness.database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(worktree, PARENT);
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness);
    const [relative] = harness.pushed[0]!.text.match(/\.web-agent-manager-uploads[^\]]+result\.md/)!;
    expect(fs.readFileSync(path.join(worktree, relative), "utf8")).toContain("의견");
  });

  it("3명 중 한 명이 실패하면 빼고 계속하고, 2명보다 적어지면 그때까지의 의견으로 끝낸다", async () => {
    let failures = 1;
    const three = createHarness(() => "의견\n남은 쟁점: 0", () => failures-- > 0 ? "사용량 한도" : null);
    await three.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: [...two, { provider: "grok" }] });
    await settle(three);
    const status = await three.call("discussion.status", { sourceChatId: PARENT });
    expect(status.discussion).toMatchObject({ status: "completed", currentRound: 2 });
    expect(status.participants[0].droppedReason).toContain("사용량 한도");
    expect(three.stopped).toEqual([status.participants[0].chatId]);
    expect(three.pushed[0]!.text).toContain("중도 제외");

    let failOnce = 1;
    const pair = createHarness(() => "의견", () => failOnce-- > 0 ? "사용량 한도" : null);
    await pair.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(pair);
    expect((await pair.call("discussion.status", { sourceChatId: PARENT })).discussion.endReason).toContain("2명보다 적어");
    expect(pair.pushed).toHaveLength(1);
  });

  // #99: 사용자가 토론에 끼어들기
  it("라운드 중에 보낸 사용자 의견은 합의했더라도 다음 라운드에 참가자 모두에게 같은 파일로 전달한다", async () => {
    const harness = createHarness(() => null);
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness, 3);
    for (const chatId of [2, 3]) harness.finishTurn(chatId, "첫 의견");
    await settle(harness, 3);
    harness.bridge.discussions.continueByUser(id, { message: " 비용도 봐 주세요 " }, null);
    await settle(harness, 2);
    // 진행 중인 라운드는 끊지 않는다.
    expect(harness.sent).toHaveLength(4);
    expect(harness.sent.at(-1)!.text).not.toContain("사용자가 토론에");
    for (const chatId of [2, 3]) harness.finishTurn(chatId, "동의\n남은 쟁점: 0");
    await settle(harness, 3);
    const third = harness.sent.slice(4);
    expect(third.map((item) => item.chatId).sort()).toEqual([2, 3]);
    for (const message of third) expect(readFiles(harness, message.text)["round-3-user.md"]).toBe("비용도 봐 주세요");
    for (const chatId of [2, 3]) harness.finishTurn(chatId, "반영했습니다\n남은 쟁점: 0");
    await settle(harness);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "completed", current_round: 3, end_reason: "converged", messages: [{ round: 3, content: "비용도 봐 주세요" }] });
    expect(harness.pushed).toHaveLength(1);
    expect(readFiles(harness, harness.pushed[0]!.text)["result.md"]).toContain("비용도 봐 주세요");
  });

  it("끝난 토론에 의견을 보내면 기본 5라운드를 더하고 새 결과를 보낸다", async () => {
    const harness = createHarness((_sent, round) => `의견 ${round}\n남은 쟁점: 1`);
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two, maxRounds: 2 });
    await settle(harness);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "completed", end_reason: "max_rounds", open_issues: 1, can_send: true });
    harness.restart();
    harness.bridge.discussions.continueByUser(id, { message: "A로 정하면?" }, null);
    await settle(harness);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "completed", current_round: 7, max_rounds: 7 });
    expect(harness.sent).toHaveLength(14);
    expect(harness.pushed).toHaveLength(2);
    expect(readFiles(harness, harness.pushed[1]!.text)["result.md"]).toContain("의견 7");
  });

  // #99: 이어하기
  it("쟁점이 없을 때까지 진행하면 5라운드를 넘어도 이어가고, 끝내 갈리면 안전 상한에서 멈춘다", async () => {
    const harness = createHarness((_sent, round) => `의견\n남은 쟁점: ${round < 8 ? 1 : 0}`);
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two, untilResolved: true });
    await settle(harness);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "completed", end_reason: "converged", current_round: 8, until_resolved: 1 });
    expect(harness.sent.find((item) => item.text.includes("2라운드"))!.text).toContain("남은 쟁점이 없을 때까지");

    const stuck = createHarness(() => "의견\n남은 쟁점: 1");
    const other = await stuck.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two, untilResolved: true });
    await settle(stuck, 40);
    expect(stuck.bridge.discussions.read(other.discussion.id)).toMatchObject({ status: "completed", current_round: 30, end_reason_label: expect.stringContaining("안전 상한") });
  });

  it("원래 채팅의 에이전트가 끝난 토론을 이어가고, 보낸 말은 사용자 말과 구분한다", async () => {
    let remaining = 1;
    const harness = createHarness(() => `의견\n남은 쟁점: ${remaining}`);
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two, maxRounds: 2 });
    await settle(harness);
    expect(harness.pushed[0]!.text).toContain("web_agent_manager_continue_discussion");
    // 참가자나 다른 채팅은 이어갈 수 없다.
    await expect(harness.call("discussion.continue", { sourceChatId: 2, discussionId: id })).rejects.toThrow("시작한 채팅에서만");
    await expect(harness.call("discussion.continue", { sourceChatId: PARENT, rounds: 6 })).rejects.toThrow("1~5회");
    remaining = 0;
    const resumed = await harness.call("discussion.continue", { sourceChatId: PARENT, message: "비용 근거를 확인하세요" });
    expect(resumed.discussion).toMatchObject({ id, status: "running", maxRounds: 7, untilResolved: false });
    await settle(harness);
    const third = harness.sent[4]!.text;
    expect(third).toContain("사용자의 말은 아니니");
    expect(third).not.toContain("사용자가 토론에 직접");
    expect(readFiles(harness, third)["round-3-moderator.md"]).toBe("비용 근거를 확인하세요");
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "completed", end_reason: "converged", current_round: 3, messages: [{ author: "agent", round: 3 }] });
    expect(harness.pushed).toHaveLength(2);
    expect(readFiles(harness, harness.pushed[1]!.text)["result.md"]).toContain("사회자(원래 채팅의 에이전트)가 토론에 보낸 의견");
    // 합의한 토론은 새로 검토할 내용이 있어야 이어간다.
    await expect(harness.call("discussion.continue", { sourceChatId: PARENT })).rejects.toThrow("더 검토할 내용");
  });

  it("쟁점이 남은 토론은 의견 없이도 이어가고, 진행 중에 조건을 바꾸며, 사용자가 멈춘 토론은 에이전트가 풀 수 없다", async () => {
    const harness = createHarness((_sent, round) => round > 2 ? null : "의견\n남은 쟁점: 1");
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two, maxRounds: 2 });
    await settle(harness);
    harness.bridge.discussions.continueByUser(id, { untilResolved: true }, null);
    await settle(harness, 3);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "running", current_round: 3, max_rounds: 32, until_resolved: 1 });
    await expect(harness.call("discussion.continue", { sourceChatId: PARENT })).rejects.toThrow("이미 진행 중");
    harness.bridge.discussions.continueByUser(id, { untilResolved: false }, null);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ max_rounds: 8, until_resolved: 0 });
    harness.bridge.discussions.setPaused(id, true, null);
    await expect(harness.call("discussion.continue", { sourceChatId: PARENT, message: "계속" })).rejects.toThrow("사용자가 멈춰 둔");
    // 조건만 바꾸면 멈춤은 유지한다.
    harness.bridge.discussions.continueByUser(id, { untilResolved: true }, null);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ paused: 1, until_resolved: 1 });
  });

  it("결과를 보내는 사이에 토론을 이어가도 이어간 토론의 결과를 빠뜨리지 않는다", async () => {
    const harness = createHarness(() => "의견\n남은 쟁점: 0");
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    const sessions = (harness.bridge as unknown as { dependencies: { sessions: SessionManager } }).dependencies.sessions;
    const push = sessions.sendPromptIfRunning.bind(sessions);
    sessions.sendPromptIfRunning = async (...args) => {
      const sent = await push(...args);
      if (harness.pushed.length === 1) harness.bridge.discussions.continueByUser(id, { message: "하나 더" }, null);
      return sent;
    };
    await settle(harness, 15);
    expect(harness.pushed).toHaveLength(2);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "completed", current_round: 3 });
  });

  it("멈추면 이번 라운드까지만 하고, 이어가거나 의견을 보내면 계속한다", async () => {
    const harness = createHarness((_sent, round) => round === 1 ? null : "의견\n남은 쟁점: 1");
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness, 3);
    harness.bridge.discussions.setPaused(id, true, null);
    for (const chatId of [2, 3]) harness.finishTurn(chatId, "첫 의견");
    await settle(harness);
    harness.restart();
    await settle(harness);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ status: "running", paused: 1, current_round: 1, turns: [{ status: "done" }, { status: "done" }] });
    expect(harness.sent).toHaveLength(2);
    harness.bridge.discussions.continueByUser(id, { message: "이렇게 봐 주세요" }, null);
    expect(harness.bridge.discussions.read(id)).toMatchObject({ paused: 0 });
    await settle(harness, 2);
    expect(readFiles(harness, harness.sent[2]!.text)["round-2-user.md"]).toBe("이렇게 봐 주세요");
  });

  it("이전 버전에서 만든 DB를 열면 새 열을 추가하고 기존 토론을 유지한다", async () => {
    const harness = createHarness(() => null);
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    const { path: dataDir } = harness.database.prepare("SELECT path FROM projects WHERE id = 1").get() as { path: string };
    harness.database.exec("ALTER TABLE discussions DROP COLUMN paused; ALTER TABLE discussions DROP COLUMN until_resolved; DROP TABLE discussion_messages; CREATE TABLE discussion_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, discussion_id TEXT NOT NULL, round INTEGER, content TEXT NOT NULL, created_at TEXT NOT NULL); INSERT INTO discussion_messages(discussion_id, content, created_at) VALUES ('old', '예전 의견', '')");
    const reopened = openDatabase({
      rootDir: dataDir, dataDir, homeDir: dataDir, host: "127.0.0.1", port: 0, publicUrl: "",
      allowedRoots: ["/"], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
    });
    expect(reopened.prepare("SELECT paused, until_resolved FROM discussions WHERE id = ?").get(id)).toEqual({ paused: 0, until_resolved: 0 });
    expect(reopened.prepare("SELECT author, content FROM discussion_messages").all()).toEqual([{ author: "user", content: "예전 의견" }]);
    reopened.close();
  });

  it("중단한 토론과 빈 의견은 거부하고, 참가자 채팅이 삭제된 토론은 새 채팅으로 이어가지 않는다", async () => {
    const harness = createHarness(() => "의견\n남은 쟁점: 0");
    const { discussion: { id } } = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    expect(() => harness.bridge.discussions.continueByUser(id, { message: "  " }, null)).toThrow("1자 이상");
    await settle(harness);
    expect(() => harness.bridge.discussions.setPaused(id, true, null)).toThrow("진행 중인 토론이 아닙니다");
    harness.database.prepare("DELETE FROM chats WHERE id = 2").run();
    expect(harness.bridge.discussions.read(id)).toMatchObject({ can_send: false });
    expect(() => harness.bridge.discussions.continueByUser(id, { message: "계속" }, null)).toThrow("이어갈 수 없는");
    // 웹 로그인 없이 쓸 수 있는 소켓으로는 사용자 의견을 보낼 수 없다.
    await expect(harness.call("discussion.message", { discussionId: id, content: "사칭" })).rejects.toThrow();

    const other = createHarness(() => null);
    const cancelled = await other.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await other.call("discussion.cancel", { discussionId: cancelled.discussion.id });
    expect(() => other.bridge.discussions.continueByUser(cancelled.discussion.id, { message: "계속" }, null)).toThrow("이어갈 수 없는");
  });

  it("오류로 끝난 참가자의 진행 글이나 오류를 의견으로 쓰지 않고 이유와 함께 뺀다 (#400)", async () => {
    const harness = createHarness(({ chatId }) => chatId === 2 ? null : "의견\n남은 쟁점: 0");
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: [...two, { provider: "grok" }] }); await settle(harness, 3);
    const createdAt = new Date().toISOString();
    harness.append(2, { role: "assistant", content: "먼저 보겠습니다", createdAt }); harness.append(2, { role: "assistant", kind: "turn_error", content: "API Error: 500", createdAt });
    harness.database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run(); await settle(harness);
    const status = await harness.call("discussion.status", { sourceChatId: PARENT });
    expect(status.discussion.status).toBe("completed"); expect(status.participants[0].droppedReason).toContain("API Error: 500"); expect(harness.stopped).toEqual([2]);
    expect(harness.database.prepare("SELECT COUNT(*) AS count FROM discussion_turns WHERE content LIKE '%먼저 보겠습니다%' OR content LIKE '%API Error%'").get()).toEqual({ count: 0 });
  });

  it("답하지 않는 참가자는 제한 시간 뒤 제외한다", async () => {
    const harness = createHarness(({ chatId }) => chatId === 2 ? null : "의견\n남은 쟁점: 0");
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: [...two, { provider: "grok" }] });
    await settle(harness, 3);
    expect((await harness.call("discussion.status", { sourceChatId: PARENT })).discussion.currentRound).toBe(1);
    harness.database.prepare("UPDATE discussion_turns SET started_at = '2020-01-01T00:00:00.000Z' WHERE seat = 0").run();
    await settle(harness);
    const status = await harness.call("discussion.status", { sourceChatId: PARENT });
    expect(status.discussion.status).toBe("completed");
    expect(status.participants[0].droppedReason).toContain("30분");
    expect(harness.stopped).toEqual([2]);
  });

  it("서버가 재시작돼도 같은 질문을 다시 보내지 않고 이어서 진행한다", async () => {
    const harness = createHarness((_sent, round) => round === 1 ? null : "수정안\n남은 쟁점: 0");
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness, 3);
    // 위임은 보냈지만 토론 기록에 연결하기 전에 멈춘 상황까지 재현한다.
    harness.database.prepare("UPDATE discussion_turns SET delegation_id = NULL WHERE seat = 1").run();
    harness.restart();
    await settle(harness, 3);
    expect(harness.sent).toHaveLength(2);
    for (const { chatId } of [...harness.sent]) harness.finishTurn(chatId, "의견");
    await settle(harness);
    expect((await harness.call("discussion.status", { sourceChatId: PARENT })).discussion.status).toBe("completed");
    expect(harness.sent).toHaveLength(4);
  });

  it("원래 채팅이 작업 중이거나 닫혀 있으면 결과를 미뤘다가 보낸다", async () => {
    const harness = createHarness(() => "의견\n남은 쟁점: 0");
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    harness.database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(PARENT);
    await settle(harness);
    harness.database.prepare("UPDATE chats SET busy = 0, status = 'stopped' WHERE id = ?").run(PARENT);
    await settle(harness, 2);
    expect(harness.pushed).toEqual([]);
    harness.database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(PARENT);
    await settle(harness, 2);
    expect(harness.pushed).toHaveLength(1);
  });

  it("중단하면 토론 참가자만 닫고 결과를 보내지 않으며, 사용자가 넘겨받은 채팅은 두고 간다", async () => {
    const harness = createHarness(() => null);
    const started = await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness, 3);
    harness.database.prepare("UPDATE chats SET origin = 'user' WHERE id = 3").run();
    const cancelled = await harness.call("discussion.cancel", { discussionId: started.discussion.id });
    expect(cancelled.discussion.status).toBe("cancelled");
    expect(harness.stopped).toEqual([2]);
    await settle(harness, 3);
    expect(harness.pushed).toEqual([]);
    await expect(harness.call("discussion.cancel", { discussionId: started.discussion.id })).rejects.toThrow("진행 중인 토론이 아닙니다");
  });

  it("참가자 채팅이 삭제되면 그 참가자만 빼고 끝낸다", async () => {
    const harness = createHarness(() => null);
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness, 3);
    harness.database.prepare("DELETE FROM chats WHERE id = 2").run();
    harness.finishTurn(3, "의견");
    await settle(harness);
    expect((await harness.call("discussion.status", { sourceChatId: PARENT })).discussion.status).toBe("completed");
    expect(harness.sent).toHaveLength(2);
  });

  it("잘못된 인원·라운드·공급자와 중복 시작, 참가자의 새 토론과 질문을 거부한다", async () => {
    const harness = createHarness(() => null);
    const start = (params: Record<string, unknown>) => harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two, ...params });
    await expect(start({ sourceChatId: undefined })).rejects.toThrow("sourceChatId");
    await expect(start({ topic: " " })).rejects.toThrow("토론 주제");
    await expect(start({ participants: [two[0]] })).rejects.toThrow("2명 이상");
    await expect(start({ maxRounds: 6 })).rejects.toThrow("2~5회");
    await expect(start({ participants: [two[0], { provider: "unknown" }] })).rejects.toThrow("공급자");
    expect(harness.database.prepare("SELECT COUNT(*) AS count FROM discussions").get()).toEqual({ count: 0 });

    await start({});
    await settle(harness, 3);
    await expect(start({})).rejects.toThrow("이미 진행 중인 토론");
    await expect(start({ sourceChatId: 2 })).rejects.toThrow("참가자는 새 토론");
    const { id } = harness.database.prepare("SELECT delegation_id AS id FROM discussion_turns WHERE seat = 0").get() as { id: string };
    await expect(harness.call("delegation.ask", { delegationId: id, question: "?" })).rejects.toThrow("토론 중에는");
  });

  it("참가자·동시 토론·동시 시작 수를 서버 사양에 맞춘다", () => {
    const limits = (cpuCores: number, memory: number) => discussionLimits({ cpuCores, availableMemory: memory * GB, cpuUsage: null });
    expect(limits(1, 8)).toEqual({ participants: 2, discussions: 1, parallelStarts: 1 });
    expect(limits(2, 8)).toEqual({ participants: 3, discussions: 1, parallelStarts: 1 });
    expect(limits(4, 8)).toEqual({ participants: 5, discussions: 2, parallelStarts: 2 });
    expect(limits(16, 64)).toEqual({ participants: 6, discussions: 8, parallelStarts: 8 });
    // 코어가 많아도 메모리가 모자라면 인원을 줄인다.
    expect(limits(16, 2).participants).toBe(3);
  });

  it("인원·동시 토론·메모리 한도를 넘으면 가능한 수를 알려 주고 거부한다", async () => {
    const harness = createHarness(() => null);
    harness.database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (50, 1, 'claude', 'other', 'running', '다른 채팅')").run();
    Object.assign(harness.capacity, { cpuCores: 2 });
    const start = (sourceChatId: number, count: number) => harness.call("discussion.start", { sourceChatId, topic: "주제", participants: Array.from({ length: count }, () => ({ provider: "codex" })) });
    await expect(start(PARENT, 4)).rejects.toThrow("3명까지");
    await start(PARENT, 2);
    await expect(start(50, 2)).rejects.toThrow("동시에 1개까지");
    Object.assign(harness.capacity, { cpuCores: 8 });
    await start(50, 2);
    Object.assign(harness.capacity, { availableMemory: 0.5 * GB });
    await expect(start(50, 2)).rejects.toThrow("메모리가 부족");
  });

  it("CPU가 바쁘면 질문을 미루고, 한가해지거나 너무 오래 미뤘으면 보낸다", async () => {
    const harness = createHarness(() => null);
    Object.assign(harness.capacity, { cpuUsage: 0.95 });
    await harness.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(harness, 3);
    expect(harness.sent).toEqual([]);
    Object.assign(harness.capacity, { cpuUsage: 0.2 });
    await settle(harness, 1);
    expect(harness.sent).toHaveLength(2);

    const busy = createHarness(() => null);
    Object.assign(busy.capacity, { cpuUsage: 1 });
    await busy.call("discussion.start", { sourceChatId: PARENT, topic: "주제", participants: two });
    await settle(busy, 1);
    const { deferredSince } = (busy.bridge as unknown as { discussions: { deferredSince: Map<string, number> } }).discussions;
    for (const [id, since] of deferredSince) deferredSince.set(id, since - 6 * 60_000);
    await settle(busy, 1);
    expect(busy.sent).toHaveLength(2);
  });

  it("쟁점 수는 마지막 표기를 읽고, 없으면 알 수 없음으로 둔다", () => {
    expect(parseOpenIssues("남은 쟁점: 2\n...\n**남은 쟁점: 0**")).toBe(0);
    expect(parseOpenIssues("**남은 쟁점**: 3")).toBe(3);
    expect(parseOpenIssues("남은 쟁점: 없음")).toBe(0);
    expect(parseOpenIssues("Conclusion...\n**Open issues:** 2")).toBe(2);
    expect(parseOpenIssues("Remaining issues: none")).toBe(0);
    expect(parseOpenIssues("There are no open issues")).toBeNull();
    expect(parseOpenIssues("쟁점은 없습니다")).toBeNull();
  });
});

describe("서버 사양 조회", () => {
  // 파일 내용만 바꿔 컨테이너와 일반 서버를 흉내 낸다.
  function reader(files: Record<string, string>, clock: { now: number }, load = 0): () => ServerCapacity {
    return createCapacityReader({ readFile: (file) => files[file] ?? null, hostCores: () => 8, hostAvailableMemory: () => 3 * GB, loadAverage: () => load, now: () => clock.now });
  }

  it("컨테이너에서는 호스트 값이 아니라 할당된 CPU·메모리와 실제 사용률을 쓴다", () => {
    const clock = { now: 0 };
    const files: Record<string, string> = {
      "/sys/fs/cgroup/cpu.max": "200000 100000\n",
      "/sys/fs/cgroup/cpu.stat": "usage_usec 1000000\nuser_usec 1\n",
      "/sys/fs/cgroup/memory.max": `${8 * GB}\n`,
      "/sys/fs/cgroup/memory.current": `${7 * GB}\n`,
      "/sys/fs/cgroup/memory.stat": `anon 1\ninactive_file ${2 * GB}\n`,
      "/proc/meminfo": `MemTotal: 1 kB\nMemAvailable:   ${10 * 1024 * 1024} kB\n`,
    };
    const read = reader(files, clock, 100);
    expect(read()).toEqual({ cpuCores: 2, availableMemory: 3 * GB, cpuUsage: null, memoryLimit: 8 * GB, cpuLimited: true });
    // 잠깐 튄 값으로 바쁘다고 보지 않게 10초가 지나야 새로 잰다(#417).
    clock.now = 2_000;
    files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 5000000\n";
    expect(read().cpuUsage).toBeNull();
    clock.now = 10_000;
    files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 11000000\n";
    expect(read().cpuUsage).toBeCloseTo(0.5);
  });

  it("할당량이 없으면 호스트 코어와 평균 부하를 쓴다", () => {
    const read = reader({ "/sys/fs/cgroup/cpu.max": "max 100000\n", "/sys/fs/cgroup/memory.max": "max\n" }, { now: 0 }, 4);
    expect(read()).toEqual({ cpuCores: 8, availableMemory: 3 * GB, cpuUsage: 0.5, memoryLimit: null, cpuLimited: false });
  });
});
