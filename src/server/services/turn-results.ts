import type { AppDatabase } from "../core/database";
import type { PastTurnEnd } from "../providers/provider";
import { supportsFeature } from "../../shared/providers";

// 끝난 턴이 무엇으로 끝났는지는 turn_results 표에만 적고, 알림, 메신저, 위임, 목표 반복, 과제, 취약점 고치기가 모두 그 줄만 읽는다(#400).
// 턴이 끝나면 "확인 중"으로 한 줄을 적고 한 번만 확정한다. 다음 턴이 바로 시작되거나 서버가 다시 켜져도 줄이 남아 있어 잃지 않는다.

type Outcome = "answer" | "error" | "stopped" | "limit";
export interface TurnMessage { id: string; role: string; kind: string; content: string; createdAt: string; usageLimit?: boolean }
export interface TurnSession<T extends TurnMessage = TurnMessage> { messages: T[]; limitNotice?: string | null; turnEndedAt?: string | null; turnInterrupted?: boolean; turnFailed?: boolean; pastTurnEnds?: PastTurnEnd[]; askedTimesUnknown?: boolean }
export interface TurnResult {
  chat_id: number;
  ended_at: string;
  question_id: string | null;
  asked_at: string | null;
  // 다음 질문을 한 때. 마지막 턴이면 비어 있다.
  next_asked_at: string | null;
  last_message_id: string | null;
  // 기록에서 읽은 끝. 화면에서 한도를 본 것만 적은 줄은 비어 있다.
  outcome: Outcome | null;
  // 오류의 이유나 한도 안내
  detail: string | null;
  state: Outcome | "checking";
  seen_at: string;
  // 완료 알림. 비어 있으면 아직 정하지 않았다.
  notice: "wanted" | "sent" | "none" | null;
  // 알림을 미루는 까닭(JSON). 기다리는 위임의 ID와, 뒤에서 도는 작업이 있었는지.
  held_for: string | null;
}

// 화면에만 한도를 알리는 공급자(Grok·agy)는 턴이 끝난 뒤에야 한도를 찾으므로, 이만큼은 무엇으로 끝났는지 정하지 않는다.
export const LIMIT_SCREEN_DELAY_MS = 5_000;
// Claude는 답을 마친 뒤에, Codex는 오류를 남긴 뒤에 한도 안내를 덧붙이기도 한다. 턴이 끝난 지 이만큼은 그 결과를 정하지 않는다.
const LIMIT_RECORD_DELAY_MS = 3_000;
// 한도가 보인 뒤 이만큼 지나서 답을 마쳤으면 CLI가 이어서 한 것이다.
const LIMIT_SCREEN_SLACK_MS = 60_000;
// 확정한 줄을 남겨 두는 기간
const KEEP_DAYS = 30;

// Claude는 사용자가 멈추면 턴의 끝 대신 이 글만 남긴다.
export const INTERRUPTED_BY_USER = /^\s*\[Request interrupted by user/;
// 사람이 새로 시킨 것이 아니라 CLI가 끼워 넣은 기록
const INJECTED_KINDS = new Set(["tool_result", "task_notification", "local_command", "compact_summary", "skill_instructions", "cli_note"]);

// 새 턴을 여는 사용자 글인지 본다.
export function isUserTurn(message: Pick<TurnMessage, "role" | "kind" | "content">): boolean {
  return message.role === "user" && !INJECTED_KINDS.has(message.kind) && !INTERRUPTED_BY_USER.test(message.content);
}

// 마지막 답 뒤에 남은 오류. 정상으로 끝난 턴이면 null이다. Claude의 turn_error도 함께 본다(#339).
export function turnError(messages: Array<{ role: string; kind: string; content: string }>): string | null {
  const last = [...messages].reverse().find((message) => message.role !== "tool" && (message.role === "system" || message.content.trim()));
  return (last?.role === "system" && last.kind === "error") || (last?.role === "assistant" && last.kind === "turn_error") ? last.content.trim() || null : null;
}

// 표에서 서로 견줄 수 있게 시각을 한 모양으로 맞춘다. 읽을 수 없으면 null이다.
function iso(at: string | null | undefined): string | null {
  const time = Date.parse(at ?? "");
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

// 마지막으로 멈춘 뒤의 기록. 앞의 답과 턴의 끝은 멈춘 턴의 것이 아니므로 결과로 쓰지 않는다.
function sinceInterrupt<T extends TurnMessage>(part: T[]): { stop: number; rest: T[] } {
  const stop = part.map((message) => message.role === "user" && INTERRUPTED_BY_USER.test(message.content)).lastIndexOf(true);
  return { stop, rest: part.slice(stop + 1) };
}

type LimitMessage = Omit<TurnMessage, "id">;

// 마지막 턴에 남은 한도 안내. 그 뒤에 사람이 말했거나 CLI가 스스로 이어서 답했으면 지난 한도다(#400). 한도 오류는 안내의 앞이나 뒤에 함께 남는다.
export function lastLimitNotice(messages: LimitMessage[]): LimitMessage | null {
  const isNotice = (message: LimitMessage): boolean => message.kind === "informational" && /^Usage limit reached\b.*\bcontinue automatically\b/i.test(message.content);
  const last = [...messages].reverse().find((message) => message.role === "user" || (message.role === "assistant" && message.kind !== "turn_error") || (message.role === "system" && message.kind === "error") || isNotice(message));
  return last && (last.usageLimit || isNotice(last)) ? last : null;
}

// 한도 때문에 멈춘 턴이면 기록에 남은 안내와 시각을 돌려준다(#316). 이미 일어난 일이라 시간이 지나도 답이 바뀌지 않는다.
// 언제 풀리는지는 재개와 모델 선택에서만 따진다. 화면에만 한도를 알리는 공급자는 null이고, turn-results가 화면에서 본 때로 안다.
export function endedByLimit(session: { limitNotice?: string | null; turnEndedAt?: string | null }, messages: LimitMessage[]): { notice: string; at: string } | null {
  if (session.limitNotice && session.turnEndedAt) return { notice: session.limitNotice, at: session.turnEndedAt };
  const last = [...messages].reverse().find((message) => message.role === "assistant" || message.role === "user");
  const told = last?.kind === "turn_error" && /\bhit your\b.*\blimit\b/i.test(last.content) ? last : lastLimitNotice(messages);
  return told ? { notice: told.content, at: told.createdAt } : null;
}

// 질문 하나 뒤의 기록이 무엇으로 끝났는지 읽는다. 아직 하는 중이면 null이다. session은 그 질문의 끝을 적은 세션의 표시다.
// Claude는 메시지로, 나머지 공급자는 세션의 표시로 끝을 남긴다. index는 끝을 알린 메시지의 자리다.
export function recordedEnd(part: TurnMessage[], session: Omit<TurnSession, "messages"> | null): { at: string; index: number; outcome: Outcome; detail: string | null } | null {
  const place = (at: string | null | undefined): number => part.map((message) => message.createdAt === at).lastIndexOf(true);
  const limit = endedByLimit(session ?? {}, part);
  if (limit) return { at: limit.at, index: place(limit.at), outcome: "limit", detail: limit.notice };
  const { stop, rest } = sinceInterrupt(part);
  const mark = rest.map((message) => message.role === "assistant" && (message.kind === "turn_end" || message.kind === "turn_error")).lastIndexOf(true);
  // 끝난 뒤에 다시 답하고 있으면 아직 하는 중이다.
  const marked = mark >= 0 && !rest.slice(mark + 1).some((message) => message.role === "assistant") ? rest[mark] : null;
  if (!marked && stop >= 0 && !rest.some((message) => message.role === "assistant")) return { at: part[stop].createdAt, index: stop, outcome: "stopped", detail: null };
  // 다음 질문으로 넘어간 턴의 표시를 찾지 못했어도, 오류를 남기고 멈췄으면 그 오류가 끝이다.
  const at = marked?.createdAt ?? (session ? session.turnEndedAt : turnError(rest) && part.at(-1)?.createdAt);
  if (!at) return null;
  const index = marked ? stop + 1 + mark : part.length - 1;
  if (session?.turnInterrupted) return { at, index, outcome: "stopped", detail: null };
  // Grok은 오류로 끝났다는 것만 남기고 이유는 적지 않는다.
  const error = turnError(rest) ?? (session?.turnFailed ? "CLI가 이유를 남기지 않았습니다. 터미널에서 확인해 주세요." : null);
  return { at, index, outcome: error ? "error" : "answer", detail: error };
}

interface TurnRange { question: number; until: number; recorded?: TurnResult }

// 질문 번호는 되감으면 다시 쓰이므로 같은 채팅에서도 질문한 때까지 맞춘다.
export function matchesQuestion(message: TurnMessage, row: TurnResult): boolean {
  return message.id === row.question_id && iso(message.createdAt) === row.asked_at;
}

// 기록을 질문마다 한 턴으로 나눈다. from부터의 글이 든 턴까지만 뒤에서부터 거슬러 올라간다.
function turnRanges(messages: TurnMessage[], from: number, until: number): TurnRange[] {
  const ranges: TurnRange[] = []; const first = Math.min(from, messages.length - 1);
  for (let next = until; next > 0 && next > first;) {
    let question = next - 1;
    while (question >= 0 && !isUserTurn(messages[question])) question--;
    ranges.push({ question, until: next }); next = question;
  }
  return ranges.reverse();
}

// 확인 중인 줄의 다음 질문을 언제나 기록에서 다시 찾는다. 다시 켜거나 되감은 뒤에도 뒤 턴의 한도를 가져가지 않는다.
function refreshBoundaries(database: AppDatabase, chatId: number, messages: TurnMessage[]): void {
  const pending = database.prepare("SELECT * FROM turn_results WHERE chat_id = ? AND state = 'checking'").all(chatId) as TurnResult[];
  for (const row of pending) {
    let question = messages.length - 1;
    while (question >= 0 && messages[question].id !== row.question_id) question--;
    let next = question + 1;
    while (next < messages.length && !isUserTurn(messages[next])) next++;
    // 질문 시각을 읽은 때로 채워 달라졌어도 마지막 글이 그대로면 같은 질문이다.
    const kept = row.question_id === null || (question >= 0 && (matchesQuestion(messages[question], row) || (next > question + 1 && messages[next - 1].id === row.last_message_id)));
    // 되감아 그 질문이 없어졌으면 턴이 끝난 뒤에 처음 한 질문까지다.
    if (!kept) next = messages.findIndex((message) => isUserTurn(message) && Date.parse(message.createdAt) >= Date.parse(row.ended_at));
    const boundary = iso(messages[next]?.createdAt);
    if (row.next_asked_at !== boundary) database.prepare("UPDATE turn_results SET next_asked_at = ? WHERE chat_id = ? AND ended_at = ?").run(boundary, chatId, row.ended_at);
  }
}

// 같은 밀리초에 끝난 다른 턴과 화면 관찰도 각자 한 줄씩 갖도록 빈 시각을 고른다.
function freeTime(database: AppDatabase, chatId: number, at: string): string {
  const taken = database.prepare("SELECT 1 FROM turn_results WHERE chat_id = ? AND ended_at = ?");
  let time = at; while (taken.get(chatId, time)) time = new Date(Date.parse(time) + 1).toISOString();
  return time;
}

// 같은 질문의 끝을 두 번 읽거나 시각이 없는 메시지를 다시 파싱해도 처음 적은 줄을 쓴다.
function saveEnd(database: AppDatabase, chat: { id: number; provider: string }, messages: TurnMessage[], range: TurnRange, end: NonNullable<ReturnType<typeof recordedEnd>>): TurnResult | undefined {
  const { question, until } = range;
  const asked = messages[question]; const questionId = asked?.id ?? null; const askedAt = iso(asked?.createdAt);
  const at = iso(end.at); if (!at) return;
  const lastId = messages[until - 1].id;
  // Grok과 agy의 종료 시각은 원기록에 있다. Claude와 Codex는 종료 시각까지 읽은 때일 수 있어 메시지 ID를 함께 쓴다.
  const stableMessage = chat.provider === "claude" || chat.provider === "codex";
  let same = database.prepare(`SELECT * FROM turn_results WHERE chat_id = ? AND question_id IS ? AND last_message_id = ?
    AND (asked_at IS ? OR ended_at = ? OR ?) ORDER BY ended_at DESC LIMIT 1`)
    .get(chat.id, questionId, lastId, askedAt, at, Number(stableMessage)) as TurnResult | undefined;
  if (!same) {
    const occupied = database.prepare("SELECT * FROM turn_results WHERE chat_id = ? AND ended_at = ? AND outcome IS NOT NULL").get(chat.id, at) as TurnResult | undefined;
    // 이전 종료 표시만 남아 있고 새 턴에서 그때 쓴 글이 없으면 새로 끝난 것이 아니다(#359).
    if (occupied?.question_id === questionId && occupied.asked_at === askedAt) same = occupied;
    else if (occupied && !messages.slice(question + 1, until).some((message) => iso(message.createdAt) === at)) return;
  }
  if (!same) {
    // 확인하는 사이 안내나 오류가 덧붙었으면 같은 끝이다. 그 뒤에 다시 답했으면 새로 끝난 것이다.
    const open = database.prepare("SELECT * FROM turn_results WHERE chat_id = ? AND question_id IS ? AND state = 'checking' AND (asked_at IS ? OR ?) ORDER BY ended_at DESC LIMIT 1").get(chat.id, questionId, askedAt, Number(stableMessage)) as TurnResult | undefined;
    const place = open ? messages.map((message) => message.id).lastIndexOf(open.last_message_id ?? "") : -1;
    if (place >= Math.max(question, 0) && !messages.slice(place + 1, until).some((message) => message.role === "assistant" && message.kind !== "turn_error")) same = open;
  }
  const next = iso(messages[until]?.createdAt);
  // 확정한 결과는 바꾸지 않고, 다음 질문이 이어졌는지만 지금 기록대로 알려 준다.
  if (same && (same.state !== "checking" || (same.outcome === end.outcome && same.detail === end.detail && same.last_message_id === lastId && same.next_asked_at === next))) return { ...same, next_asked_at: next };
  const time = same?.ended_at ?? freeTime(database, chat.id, at);
  return database.prepare(`INSERT INTO turn_results(chat_id, ended_at, question_id, asked_at, next_asked_at, last_message_id, outcome, detail, seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chat_id, ended_at) DO UPDATE SET
      outcome = excluded.outcome, detail = excluded.detail, last_message_id = excluded.last_message_id, next_asked_at = excluded.next_asked_at
    WHERE state = 'checking' RETURNING *`)
    .get(chat.id, time, questionId, askedAt, next, lastId, end.outcome, end.detail, new Date().toISOString()) as TurnResult;
}

// 동기화와 요청 조회가 같은 질문 범위에서 종료 표시를 한 번만 읽는다.
// seenEnd는 지난번에 읽은 세션의 끝이다. 주면 from 바로 앞 질문도 보고, 그사이 적힌 끝을 찾는다.
function syncTurns(database: AppDatabase, chat: { id: number; provider: string }, session: TurnSession, from: number, until = session.messages.length, seenEnd?: string | null): TurnRange[] {
  const { messages } = session; const past = new Map((session.pastTurnEnds ?? []).map((end) => [end.questionId, end]));
  refreshBoundaries(database, chat.id, messages);
  const ranges = turnRanges(messages, seenEnd === undefined ? from : from - 1, until);
  for (const range of ranges) {
    const last = range.until === messages.length; const asked = messages[range.question];
    const passed = last ? undefined : past.get(asked?.id ?? "");
    const part = messages.slice(range.question + 1, range.until);
    const end = recordedEnd(part, last ? session : passed ?? null);
    if (!end || (!last && (passed ? passed.turnEndedAt === seenEnd : range.question + 1 + end.index < from))) continue;
    // 새 질문보다 이른 세션의 표시는 앞 질문의 것이다. 그 끝은 앞 질문의 자리에서 읽는다.
    // 질문한 때를 모르는 기록은 읽은 때가 적혀 늘 끝보다 늦으므로 견주지 않는다. 앞 질문의 끝은 saveEnd가 이미 적은 줄로 가린다.
    if (last && asked && !session.askedTimesUnknown && Date.parse(end.at) < Date.parse(asked.createdAt) && !part.some((message) => message.createdAt === end.at)) continue;
    range.recorded = saveEnd(database, chat, messages, range, end);
  }
  return ranges;
}

// 새 기록에서 이번에 본 턴의 끝만 알림 대상으로 돌려준다.
export function recordTurnEnds(database: AppDatabase, chat: { id: number; provider: string }, session: TurnSession, from = 0, seenEnd?: string | null): TurnResult[] {
  return syncTurns(database, chat, session, from, undefined, seenEnd).flatMap(({ recorded }) => recorded ? [recorded] : []);
}

// 화면에서 한도를 봤다고 적는다. 어느 턴의 것인지는 그 턴을 확정하거나 읽을 때 시각으로 가린다.
export function noteLimitSeen(database: AppDatabase, chatId: number, notice: string, at = new Date()): void {
  // 턴이 끝난 때와 겹쳐도 버리지 않는다.
  database.prepare("INSERT INTO turn_results(chat_id, ended_at, detail, state, seen_at, notice) VALUES (?, ?, ?, 'limit', ?, 'none')").run(chatId, freeTime(database, chatId, at.toISOString()), notice, at.toISOString());
}

// 질문한 뒤 다음 질문을 하기 전에 화면에서 본 한도
function limitSeen(database: AppDatabase, chatId: number, askedAt: string | null, until: string | null): TurnResult | undefined {
  return database.prepare("SELECT * FROM turn_results WHERE chat_id = ? AND outcome IS NULL AND seen_at >= ? AND seen_at < ? ORDER BY ended_at DESC LIMIT 1").get(chatId, askedAt ?? "", until ?? "9") as TurnResult | undefined;
}

// 한도 대기를 건 뒤에 그 일이 이미 끝났는지 본다. 다시 한도에 걸렸으면 아니다. createdAt은 DB에 적힌 모양(UTC, 초 단위)이다.
export function limitWaitOver(database: AppDatabase, chatId: number, createdAt: string): boolean {
  return Boolean(database.prepare(`SELECT 1 FROM turn_results r WHERE chat_id = ? AND state IN ('answer', 'error', 'stopped') AND ended_at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+1 second')
    AND NOT EXISTS (SELECT 1 FROM turn_results l WHERE l.chat_id = r.chat_id AND l.state = 'limit' AND l.ended_at > r.ended_at) LIMIT 1`).get(chatId, createdAt));
}

// 뒤에 온 기록이 이 결과를 바꿀 수 있어 아직 기다리는지 본다. 다음 질문이 이어졌으면 더 붙을 기록이 없다.
function awaitsRecord(row: TurnResult & { provider: string }): boolean {
  if (row.next_asked_at || row.outcome !== (row.provider === "claude" ? "answer" : "error")) return false;
  return Date.now() - Math.min(Date.parse(row.seen_at), Date.parse(row.ended_at)) < LIMIT_RECORD_DELAY_MS;
}

// 확인 중인 턴을 무엇으로 끝났는지 한 번만 확정한다. 한도를 기록에 남기는 공급자는 기록대로 정하고, 화면에만 알리는 공급자는 기다렸다가 화면에서 본 한도와 맞춰 본다.
// 이미 끝난 일의 한도 대기도 여기서만 지운다. 재개, 넘기기, 대기열, 화면이 모두 대기 목록을 그대로 믿을 수 있다.
export function settleTurns(database: AppDatabase, chatId?: number): void {
  const rows = database.prepare(`SELECT r.*, c.provider FROM turn_results r JOIN chats c ON c.id = r.chat_id WHERE r.state = 'checking'${chatId === undefined ? "" : " AND r.chat_id = ?"}`).all(...chatId === undefined ? [] : [chatId]) as Array<TurnResult & { provider: string }>;
  for (const row of rows) {
    const recorded = supportsFeature("limitRecord", row.provider);
    if (recorded ? awaitsRecord(row) : Date.now() - Date.parse(row.seen_at) < LIMIT_SCREEN_DELAY_MS) continue;
    const seen = recorded ? undefined : limitSeen(database, row.chat_id, row.asked_at, row.next_asked_at);
    const limited = seen && !(row.outcome === "answer" && Date.parse(row.ended_at) > Date.parse(seen.seen_at) + LIMIT_SCREEN_SLACK_MS);
    database.transaction(() => {
      database.prepare("UPDATE turn_results SET state = ?, detail = ? WHERE chat_id = ? AND ended_at = ? AND state = 'checking'").run(limited ? "limit" : row.outcome, limited ? seen.detail : row.detail, row.chat_id, row.ended_at);
      // 화면에서 본 것은 이 줄에 합쳤으므로 따로 두지 않는다.
      database.prepare("DELETE FROM turn_results WHERE chat_id = ? AND outcome IS NULL AND seen_at >= ? AND seen_at < ?").run(row.chat_id, row.asked_at ?? "", row.next_asked_at ?? "9");
    })();
  }
  const waits = database.prepare(`SELECT chat_id, created_at FROM rate_limit_waits${chatId === undefined ? "" : " WHERE chat_id = ?"}`).all(...chatId === undefined ? [] : [chatId]) as Array<{ chat_id: number; created_at: string }>;
  for (const wait of waits) if (limitWaitOver(database, wait.chat_id, wait.created_at)) database.prepare("DELETE FROM rate_limit_waits WHERE chat_id = ? AND created_at = ?").run(wait.chat_id, wait.created_at);
}

// 한 채팅의 후속 처리나 서버 전체의 재시작 전에 확인 중인 턴이 남았는지 본다.
export function hasUnsettledTurns(database: AppDatabase, chatId?: number): boolean {
  return Boolean(database.prepare(`SELECT 1 FROM turn_results WHERE state = 'checking'${chatId === undefined ? "" : " AND chat_id = ?"} LIMIT 1`)
    .get(...chatId === undefined ? [] : [chatId]));
}

// 서버를 켤 때 확인 중이던 줄은 화면을 다시 볼 시간을 새로 주고, 오래된 줄은 지운다.
export function resumeTurnResults(database: AppDatabase): void {
  database.prepare("UPDATE turn_results SET seen_at = ? WHERE state = 'checking'").run(new Date().toISOString());
  database.prepare("DELETE FROM turn_results WHERE state <> 'checking' AND notice IS NOT 'wanted' AND ended_at < ?").run(new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60_000).toISOString());
}

// 턴의 마지막 답. 진행 글만 있어도 마지막 글을 답으로 본다.
export function lastAnswer<T extends TurnMessage>(turn: T[]): T | undefined {
  return [...turn].reverse().find((message) => message.role === "assistant" && message.kind !== "turn_error" && message.content.trim());
}

export interface RequestResult<T> {
  // 요청 뒤에 마지막으로 끝난 턴. 아직 없으면 null이다.
  end: Pick<TurnResult, "ended_at" | "state" | "detail" | "notice"> | null;
  // 그 뒤에 아직 끝나지 않은 일이 있는지
  running: boolean;
  // 그 턴에서 나온 메시지. 멈춘 턴의 것은 뺀다.
  turn: T[];
}

// 요청(start 자리의 질문)이 무엇으로 끝났는지 표에서 읽는다. until 앞까지의 질문만 보고, 이어서 시킨 것이 있으면 마지막 것을 따른다.
// 요청이 아직 기록에 없으면 start는 -1이고, since 뒤에 화면에서 본 한도만 본다.
export function requestResult<T extends TurnMessage>(database: AppDatabase, chat: { id: number; provider: string }, session: TurnSession<T> | null, start: number, { until, since }: { until?: number; since?: string } = {}): RequestResult<T> {
  const messages = session?.messages ?? [];
  const result: RequestResult<T> = { end: null, running: true, turn: [] };
  if (!session || start < 0) {
    let index = messages.length - 1;
    while (index >= 0 && !isUserTurn(messages[index])) index--;
    const asked = [iso(messages[index]?.createdAt), iso(since)].filter((at) => at !== null).sort().at(-1);
    result.end = limitSeen(database, chat.id, asked ?? null, null) ?? null;
    result.running = !result.end;
    return result;
  }
  const ranges = syncTurns(database, chat, session, start, until);
  settleTurns(database, chat.id);
  const { busy } = database.prepare("SELECT busy FROM chats WHERE id = ?").get(chat.id) as { busy: number };
  for (const { question, until: next, recorded } of ranges) {
    if (question < start) continue;
    const row = (recorded
      ? database.prepare("SELECT * FROM turn_results WHERE chat_id = ? AND ended_at = ?").get(chat.id, recorded.ended_at)
      : database.prepare("SELECT * FROM turn_results WHERE chat_id = ? AND question_id = ? AND asked_at IS ? ORDER BY ended_at DESC LIMIT 1").get(chat.id, messages[question].id, iso(messages[question].createdAt))) as TurnResult | undefined;
    const end = row ?? limitSeen(database, chat.id, iso(messages[question].createdAt), next < messages.length ? iso(messages[next].createdAt) : null);
    const part = messages.slice(question + 1, next);
    // 끝난 뒤에 CLI가 스스로 이어서 하고 있으면 그 끝을 기다린다.
    result.running = !end || (next === messages.length && Boolean(busy) && end.state !== "limit" && !recorded);
    if (end) Object.assign(result, { end, turn: sinceInterrupt(part).rest });
  }
  return result;
}
