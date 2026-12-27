import type { AppDatabase } from "../core/database";
import type { HistoryMessage, HistorySession } from "../providers/provider";

// 에이전트가 WAM 도구 대신 `codex exec`를 직접 실행한 작업을, 시킨 채팅의 서브에이전트로 묶는다(#201).
// Codex 기록에는 누가 실행했는지가 남지 않아 시킨 쪽 기록의 명령과 대조한다.
const RUN_COMMAND = /\bcodex\b[\s\S]{0,300}?\b(?:exec|review)\b/;
// 명령을 적은 뒤 실행 허가를 기다리거나 앞선 실행이 끝나기를 기다릴 수 있는 시간.
const PROMPT_MATCH_WINDOW_MS = 10 * 60_000;
// 뒤에서 실행하면 결과가 먼저 돌아온다. 그 뒤 실제로 켜지기까지의 여유.
const START_GRACE_MS = 30_000;
const CLOCK_SKEW_MS = 2_000;
// 한 번에 대조할 채팅 수. 숨은 위임 채팅이 자리를 채우지 않게 사용자 채팅부터, 그중 실행 시각에 가까운 것부터 본다.
const MAX_CANDIDATES = 100;
const PROMPT_KEY_LENGTH = 40;
const MIN_PROMPT_KEY_LENGTH = 12;

export interface CommandRunCandidate { chatId: number; messages: HistoryMessage[] }

// 줄바꿈·따옴표 이스케이프 차이를 없애 명령에 적힌 문장과 실제 질문을 비교한다.
function compact(text: string): string {
  return text.replace(/\\[nrt]/g, "").replace(/[\s\\"'`$]+/g, "");
}

// 후보가 한 채팅으로 좁혀질 때만 그 채팅을 돌려준다.
function onlyChat(candidates: CommandRunCandidate[]): number | null {
  return candidates.length === 1 ? candidates[0]!.chatId : null;
}

// 이 실행을 시킨 채팅을 찾는다. 확실한 단서부터 보고, 같은 단서로 둘 이상이 나오면 고르지 않는다.
export function findCommandRunSource(run: Pick<HistorySession, "sessionId" | "createdAt" | "messages">, candidates: CommandRunCandidate[]): number | null {
  const startedAt = Date.parse(run.createdAt);
  if (!Number.isFinite(startedAt)) return null;
  const byId = candidates.filter(({ messages }) => messages.some((message) => message.role !== "user" && message.kind === "tool_result" && message.content.includes(run.sessionId)));
  if (byId.length) return onlyChat(byId);
  const calls = candidates.map((candidate) => ({
    candidate,
    commands: candidate.messages.flatMap((message, index) => {
      const at = Date.parse(message.createdAt);
      if (message.role !== "assistant" || !(at <= startedAt + CLOCK_SKEW_MS) || !RUN_COMMAND.test(message.content)) return [];
      const result = candidate.messages.slice(index + 1).find((item) => item.kind === "tool_result");
      return [{ at, finishedAt: result ? Date.parse(result.createdAt) : Number.POSITIVE_INFINITY, text: message.content }];
    }),
  }));
  const prompt = compact(run.messages.find((message) => message.role === "user")?.content ?? "").slice(0, PROMPT_KEY_LENGTH);
  const byPrompt = prompt.length < MIN_PROMPT_KEY_LENGTH ? [] : calls.filter(({ commands }) =>
    commands.some((command) => startedAt - command.at <= PROMPT_MATCH_WINDOW_MS && compact(command.text).includes(prompt)));
  if (byPrompt.length) return onlyChat(byPrompt.map(({ candidate }) => candidate));
  return onlyChat(calls.filter(({ commands }) => commands.some((command) =>
    startedAt - command.at <= PROMPT_MATCH_WINDOW_MS && startedAt <= command.finishedAt + START_GRACE_MS)).map(({ candidate }) => candidate));
}

// 아직 묶지 않은 실행이면 시킨 채팅을 찾아 끝난 위임으로 남긴다. 새로 묶었으면 시킨 채팅 번호를 돌려준다.
// 위임으로 남기면 서브에이전트 창과 알림 생략이 그대로 적용된다. 완료 시각을 처음부터 넣어 WAM이 결과를 기다리지 않게 한다.
export function linkCommandRun(
  database: AppDatabase,
  chatId: number,
  run: HistorySession,
  readMessages: (provider: string, historyFile: string) => HistoryMessage[],
): number | null {
  if (!run.commandRun || database.prepare("SELECT 1 FROM delegations WHERE target_chat_id = ?").get(chatId)) return null;
  const startedAt = Date.parse(run.createdAt);
  if (!Number.isFinite(startedAt)) return null;
  const rows = database.prepare(`
    SELECT id, provider, history_file AS historyFile FROM chats
    WHERE id <> ? AND history_file IS NOT NULL AND delete_requested_at IS NULL
      AND (busy = 1 OR external_busy = 1 OR datetime(updated_at) >= datetime(?))
    ORDER BY origin = 'user' DESC, datetime(updated_at) LIMIT ?
  `).all(chatId, new Date(startedAt - PROMPT_MATCH_WINDOW_MS).toISOString(), MAX_CANDIDATES) as Array<{ id: number; provider: string; historyFile: string }>;
  const sourceChatId = findCommandRunSource(run, rows.map((row) => ({ chatId: row.id, messages: readMessages(row.provider, row.historyFile) })));
  if (sourceChatId === null) return null;
  const prompt = run.messages.find((message) => message.role === "user")?.content ?? run.title;
  database.transaction(() => {
    database.prepare(`
      INSERT OR IGNORE INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status, completed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'sent', ?, ?, ?)
    `).run(`command-${run.sessionId}`, `command:${run.sessionId}`, sourceChatId, chatId, prompt, run.updatedAt, run.createdAt, run.updatedAt);
    // 사용자가 WAM에서 이어 쓴 채팅은 목록에 그대로 둔다.
    database.prepare("UPDATE chats SET origin = 'delegation' WHERE id = ? AND last_user_activity_at IS NULL").run(chatId);
  })();
  return sourceChatId;
}
