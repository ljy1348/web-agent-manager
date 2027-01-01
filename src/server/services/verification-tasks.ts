import type { AppDatabase } from "../core/database";
import type { Provider } from "../../shared/types";
import type { DockerState } from "../../shared/work-routing";
import type { SessionManager } from "./session-manager";
import { phrase, type Message } from "../../shared/i18n";

// 확인 채팅이 쉬고 있는데 이만큼 지나도 답이 끝나지 않으면 멈춘 것으로 본다.
const STALL_MS = 3 * 60_000;

// 새로 받은 코드로 일할 채팅을 여는 요청. place가 빈 글이면 이 컴퓨터다. targetChatId가 있으면 그 채팅에 이어서 시킨다.
export interface VerificationRequest { chatId: number; place: string; branch: string; bundleFile: string; prompt: string; provider: Provider; key: string; targetChatId?: number;
  // 준비를 마치고 실제로 시작하기 직전에 다시 본다. 코드를 보내거나 폴더를 만드는 사이 멈췄으면 시작하지 않는다.
  valid?: () => boolean }
export interface DelegationState { delegation: { id: string; status: string; error?: string | null; target_chat_id: number | null; offline_since?: string | null; attention?: string | null }; result?: { response?: string; turnError?: string; messages?: Array<{ role: string; kind: string; content: string }> } | null }
export interface VerificationRun { place: string; delegationId: string | null; chatId: number | null; idleSince: number | null; attention?: string | null }

export interface Computer { id: string; name: string; online: boolean }
// 코드를 받을 수 없는 옛 버전 컴퓨터에 맡기려 할 때의 안내(#241).
export const OUTDATED_COMPUTER = phrase("그 컴퓨터의 WAM이 옛 버전이라 코드를 받을 수 없습니다. 그 컴퓨터의 앱을 먼저 업데이트해주세요.");
// 다른 컴퓨터에 닿지 못해 맡기지 못한 오류. 공급자가 하지 못한 것과 구분해 같은 공급자로 다시 보낸다(#266).
export class ComputerUnreachableError extends Error {}
// 통로가 끊기거나 응답이 없어서 난 오류인지 본다. fetch는 연결 오류를 TypeError로 던진다.
export function isUnreachable(error: unknown): boolean {
  const { name, statusCode } = (error ?? {}) as { name?: string; statusCode?: number };
  return statusCode === 502 || name === "TimeoutError" || name === "AbortError" || (error instanceof TypeError && error.message === "fetch failed");
}
export interface PlaceOption extends Computer { docker: DockerState | null; outdated: boolean }

// 확인할 수 있는 컴퓨터와 도커를 쓸 수 있는지를 함께 알려 준다(#214). 도커 상태를 모르는 버전은 코드 받기도 없으므로 outdated다.
export async function placeOptions({ computers, docker }: { computers(): Promise<Computer[]>; docker(place: string): Promise<DockerState | null> }): Promise<{ computers: PlaceOption[]; localDocker: DockerState | null }> {
  // 대답을 못 들은 것(undefined)과 옛 버전의 대답(null)은 다르다.
  const at = (place: string): Promise<DockerState | null | undefined> => docker(place).catch(() => undefined);
  const [localDocker, others] = await Promise.all([at(""), computers().catch(() => []).then((items) => Promise.all(items.map(async (item) => {
    const state = item.online ? await at(item.id) : undefined;
    return { ...item, docker: state ?? null, outdated: state === null };
  })))]);
  return { computers: others, localDocker: localDocker ?? null };
}

// 마지막 답 뒤에 남은 오류. 정상으로 끝난 턴이면 null이다. Claude의 turn_error도 함께 본다(#339).
export function turnError(messages: Array<{ role: string; kind: string; content: string }>): string | null {
  const last = [...messages].reverse().find((message) => message.role !== "tool" && (message.role === "system" || message.content.trim()));
  return (last?.role === "system" && last.kind === "error") || (last?.role === "assistant" && last.kind === "turn_error") ? last.content.trim() || null : null;
}

// 끝난 턴이 오류로 끝났으면 그 이유. Grok은 오류로 끝났다는 것만 남기고 이유는 적지 않는다(#400).
export function turnFailure(messages: Array<{ role: string; kind: string; content: string }>, session: { turnFailed?: boolean } | null): string | null {
  return turnError(messages) ?? (session?.turnFailed ? "CLI가 이유를 남기지 않았습니다. 터미널에서 확인해 주세요." : null);
}

// Claude는 사용자가 멈추면 턴의 끝 대신 이 글만 남긴다.
export const INTERRUPTED_BY_USER = /^\s*\[Request interrupted by user/;

// 마지막으로 멈춘 뒤의 기록. 앞의 답과 턴의 끝은 멈춘 턴의 것이 아니므로 결과로 쓰지 않는다.
export function sinceInterrupt<T extends { role: string; content: string; createdAt: string }>(after: T[]): { at: string | null; rest: T[] } {
  const index = after.map((message) => message.role === "user" && INTERRUPTED_BY_USER.test(message.content)).lastIndexOf(true);
  return { at: after[index]?.createdAt ?? null, rest: after.slice(index + 1) };
}

// 사용자가 멈춘 턴이면 멈춘 시각을 준다. Claude는 멈춘 뒤에 새로 답하지 않았는지로, 나머지는 세션의 표시로 안다.
export function interruptedAt(after: Array<{ role: string; content: string; createdAt: string }>, session: { turnEndedAt?: string | null; turnInterrupted?: boolean } | null): string | null {
  const { at, rest } = sinceInterrupt(after);
  if (at && !rest.some((message) => message.role === "assistant")) return at;
  return session?.turnInterrupted ? session.turnEndedAt ?? null : null;
}

// 넣은 글의 답이 끝났을 때의 결과. 오류로 끝났으면 앞서 쓴 진행 글을 답으로 보지 않는다.
export type TurnOutcome = { answer: string; error?: undefined } | { error: string; answer?: undefined };

// 넣은 글 뒤에 나온 메시지로 턴의 결과를 정한다. 아직이거나, 한도가 풀리기를 기다리거나 사용자가 중간에 멈춘 턴(unfinished)이면 null이다. sessionEnded는 메시지 대신 세션에 끝을 남기는 공급자의 값이다.
export function turnOutcome(after: Array<{ role: string; kind: string; content: string }>, sessionEnded: boolean, unfinished: boolean, session: { turnFailed?: boolean } | null = null): TurnOutcome | null {
  const ended = sessionEnded || after.some((message) => message.role === "assistant" && (message.kind === "turn_end" || message.kind === "turn_error"));
  if (!ended || unfinished) return null;
  const error = turnFailure(after, session);
  if (error) return { error };
  const answer = [...after].reverse().find((message) => message.role === "assistant" && message.kind !== "turn_error" && message.content.trim());
  return answer ? { answer: answer.content } : null;
}

// 맡긴 일이 끝났을 때의 답이나 오류. 오류로 끝나도 위임은 끝난 것으로 오므로, 결과를 쓰는 곳은 모두 이것으로 읽는다(#400).
export function delegatedOutcome(result: DelegationState["result"]): TurnOutcome {
  // 다른 컴퓨터가 옛 버전이면 오류를 따로 알려 주지 않으므로 받은 대화에서 직접 찾는다(#257).
  const error = result?.turnError ?? turnError(result?.messages ?? []);
  return error ? { error } : { answer: result?.response ?? "" };
}

// 맡긴 채팅의 답을 읽는다. 답이 왔으면 response, 꺼지거나 끊겨 답할 수 없으면 error, 아직이면 빈 값이다.
export async function readVerification(database: AppDatabase, run: VerificationRun, status: (delegationId: string) => Promise<unknown>, now: number): Promise<{ response?: string; error?: Message; turnError?: string }> {
  const { delegation, result } = await status(run.delegationId!) as DelegationState;
  run.chatId = delegation.target_chat_id;
  run.attention = delegation.attention ?? null;
  if (delegation.status === "completed") {
    const { answer, error } = delegatedOutcome(result);
    return error === undefined ? { response: answer } : { error: endedWithError(error), turnError: error };
  }
  if (delegation.status === "failed") return { error: delegation.error ? phrase("확인하지 못했습니다. {error}", { error: { text: delegation.error } }) : phrase("확인하지 못했습니다.") };
  const alive = run.place ? !delegation.offline_since : run.attention === "subagents"
    || database.prepare("SELECT 1 FROM chats c WHERE c.id = ? AND (c.status = 'starting' OR (c.status = 'running' AND c.busy = 1) OR EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = c.id AND a.status = 'pending'))").get(run.chatId);
  if (alive) run.idleSince = null;
  else if (!run.idleSince) run.idleSince = now;
  else if (now - run.idleSince > STALL_MS) return { error: run.place ? phrase("그 컴퓨터와 연결이 끊겨 확인하지 못했습니다.") : phrase("확인하던 채팅이 답을 끝내지 않고 멈췄습니다.") };
  return {};
}

// 오류로 끝난 이유를 화면에 보일 글
export function endedWithError(error: string): Message { return phrase("오류로 끝났습니다. {error}", { error: error.slice(0, 300) }); }

// 맡기려고 연 이 컴퓨터의 채팅을 닫는다. 사용자가 이어 쓰는 채팅(origin이 user로 바뀜)은 닫지 않는다.
export async function closeDelegated(database: AppDatabase, sessions: Partial<Pick<SessionManager, "stop">>, chatId: number | null): Promise<void> {
  if (chatId && database.prepare("SELECT 1 FROM chats WHERE id = ? AND origin = 'delegation' AND status NOT IN ('stopped', 'stopping')").get(chatId)) await sessions.stop?.(chatId, null);
}

// 연 확인 채팅을 닫는다. 다른 컴퓨터의 채팅은 응답을 기다리지 않고 닫아 달라고 보낸다(#252). 사용자가 이어 쓰는 채팅은 닫지 않는다.
export async function stopVerifications(database: AppDatabase, sessions: Partial<Pick<SessionManager, "stop">>, runs: VerificationRun[], stopRemote: ((delegationId: string) => Promise<void>) | undefined, onError: (chatId: number | null, error: unknown) => void): Promise<void> {
  for (const run of runs) if (run.place && run.delegationId) void stopRemote?.(run.delegationId).catch((error: unknown) => onError(run.chatId, error));
  await Promise.all(runs.filter((run) => !run.place && run.chatId).map((run) => closeDelegated(database, sessions, run.chatId!).catch((error: unknown) => onError(run.chatId!, error))));
}
