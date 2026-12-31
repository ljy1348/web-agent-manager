import { randomUUID } from "node:crypto";
import { CodexAppServerClient, codexAppServerClientVersion } from "./codex-app-server";
import { TextError } from "../core/text-error";
import { groupResetCredits, isConfirmedResetCredit, otherResetCreditId, wasResetCreditSpent, type ConfirmedResetCredit, type ResetCreditKind, type ResetCredits } from "../../shared/reset-credits";

export { codexAppServerClientVersion } from "./codex-app-server";

export type CodexResetCredits = ResetCredits;

interface CodexRateLimitMessage {
  id?: number;
  error?: unknown;
  result?: {
    rateLimitResetCredits?: {
      availableCount?: unknown;
      credits?: unknown;
    } | null;
    outcome?: unknown;
  };
}

// notNext는 Claude가 다음 차례가 아닌 초기화권이라며 거절한 것이다.
export type CodexResetCreditConsumeOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" | "notNext";

export interface CodexResetCreditConsumeResult {
  outcome: CodexResetCreditConsumeOutcome;
  before: CodexResetCredits;
  after: CodexResetCredits | null;
  // 실제로 쓴 종류. 공급자가 종류를 주지 않았으면 null이다.
  used: ResetCreditKind | null;
}

interface CodexResetCreditSelection {
  credits: CodexResetCredits;
  creditId: string | null;
  // 고른 초기화권의 만료 시각(초 단위 epoch). 기한이 없거나 고르지 못하면 null.
  creditExpiresAt: number | null;
  kind: ResetCreditKind | null;
}

// 초기화권 사용 옵션. expiringBefore를 주면 맨 위 대신 가장 이른 만료 초기화권을 고르고, 그 만료가
// 이 시각보다 늦으면 사용하지 않는다(만료 임박 자동 사용이 다른 초기화권을 대신 소모하지 않도록).
// kind를 주면 그 종류만 쓰고, 남아 있지 않으면 다른 것을 대신 쓰지 않는다(#352).
// confirmed는 사용자가 확인한 것이다. 그사이 차례가 바뀌어 다른 것을 쓰게 되면 쓰지 않는다.
export interface CodexResetCreditConsumeOptions {
  expiringBefore?: Date;
  kind?: string;
  confirmed?: ConfirmedResetCredit;
}

// 쓰려는 초기화권이 사용자가 확인한 것과 다르면 멈춘다. 공급자가 개수만 알려 주어 무엇을 쓸지 모르면 견줄 것이 없다.
export function assertConfirmedResetCredit(label: string, chosen: ResetCreditKind | null, confirmed: ConfirmedResetCredit | undefined): void {
  if (chosen && confirmed && !isConfirmedResetCredit(chosen, confirmed)) throw new TextError("확인하는 사이 쓰일 {label} 초기화권이 바뀌어 쓰지 않았습니다. 목록을 확인하고 다시 눌러 주세요.", { label });
}

// 고른 종류가 확인하는 사이 없어졌을 때의 오류
export function resetCreditGoneError(label: string): TextError {
  return new TextError("고른 {label} 초기화권이 더 없습니다. 다른 초기화권은 쓰지 않았습니다. 목록을 확인하고 다시 골라 주세요.", { label });
}

type CodexAppServerRequest = (method: string, params: Record<string, unknown>) => Promise<CodexRateLimitMessage | null>;

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

// Codex `/usage` 초기화권 상세 화면에서 개수와 Full reset 기한을 추출한다.
export function parseCodexResetCreditsScreen(screen: string): CodexResetCredits | null {
  const countMatch = screen.match(/(\d+)\s+usage limit resets?\s+available/i);
  if (!countMatch) return null;
  const availableCount = Number(countMatch[1]);
  const expiry = screen.match(/Full reset\s+Expires\s+(\d{1,2}):(\d{2})\s+on\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/i);
  if (!expiry) return { availableCount, expiresAt: null };
  const month = MONTHS[expiry[4].toLowerCase()];
  if (month === undefined) return { availableCount, expiresAt: null };
  const year = Number(expiry[5]);
  const day = Number(expiry[3]);
  const hour = Number(expiry[1]);
  const minute = Number(expiry[2]);
  const expiresAt = new Date(year, month, day, hour, minute, 0, 0);
  const valid = expiresAt.getFullYear() === year && expiresAt.getMonth() === month && expiresAt.getDate() === day
    && expiresAt.getHours() === hour && expiresAt.getMinutes() === minute;
  return { availableCount, expiresAt: valid ? expiresAt.toISOString() : null };
}

// 초기화권 상세가 로딩을 끝내고 기한 또는 0개 결과까지 그려졌는지 확인한다.
export function isCodexResetCreditsScreenReady(screen: string): boolean {
  const parsed = parseCodexResetCreditsScreen(screen);
  return !!parsed && (parsed.availableCount === 0 || !!parsed.expiresAt);
}

type CodexCreditRow = Record<string, unknown>;

// 응답에서 지금 쓸 수 있는 낱개 초기화권만 꺼낸다.
function availableCodexCredits(message: unknown): CodexCreditRow[] {
  const rows = (message as CodexRateLimitMessage).result?.rateLimitResetCredits?.credits;
  return Array.isArray(rows) ? rows.filter((row): row is CodexCreditRow => !!row && typeof row === "object" && (row as CodexCreditRow).status === "available") : [];
}

// 낱개 초기화권의 만료 시각(초 단위 epoch)
function codexCreditExpiry(row: CodexCreditRow): number | null {
  const value = Number(row.expiresAt);
  return Number.isFinite(value) && value > 0 ? value : null;
}

// 낱개 초기화권의 종류를 정한다. CLI가 아는 종류는 전체 한도를 채우는 codexRateLimits("Full reset")뿐이고, 나머지는 받은 이름으로 둔다. 이름도 종류도 오지 않으면 짐작하지 않는다.
function codexCreditKind(row: CodexCreditRow): ResetCreditKind {
  const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
  const [title, type] = [text(row.title), text(row.resetType)];
  const full = (type !== null || title !== null) && (type === null || type === "codexRateLimits") && (title === null || /^full reset$/i.test(title));
  const name = title ?? type ?? "";
  const expiry = codexCreditExpiry(row);
  return { id: full ? "full" : name ? otherResetCreditId(name) : "unnamed", label: name || null, count: 1, expiresAt: expiry === null ? null : new Date(expiry * 1_000).toISOString() };
}

// app-server 응답에서 초기화권 개수와 가장 이른 만료 시각, 종류별 개수를 추린다.
export function parseCodexResetCredits(message: unknown): CodexResetCredits | null {
  if (!message || typeof message !== "object") return null;
  const resetCredits = (message as CodexRateLimitMessage).result?.rateLimitResetCredits;
  if (!resetCredits || !Number.isInteger(resetCredits.availableCount) || Number(resetCredits.availableCount) < 0) return null;
  const available = availableCodexCredits(message);
  const expirations = available.map(codexCreditExpiry).filter((expiry) => expiry !== null).sort((a, b) => a - b);
  const availableCount = Number(resetCredits.availableCount);
  return {
    availableCount,
    expiresAt: expirations.length ? new Date(expirations[0] * 1_000).toISOString() : null,
    ...(availableCount > 0 && available.length ? { kinds: groupResetCredits(available.map(codexCreditKind)) } : {}),
  };
}

// app-server 응답에서 사용할 초기화권 ID를 고른다. 기본은 맨 위, earliestExpiry면 가장 이른 만료 항목이다.
// kindId를 주면 화면에 보여 준 기한과 같도록 그 종류에서 가장 먼저 만료되는 것을 고른다.
export function selectCodexResetCredit(message: unknown, strategy: "first" | "earliestExpiry" = "first", kindId?: string): CodexResetCreditSelection | null {
  const credits = parseCodexResetCredits(message);
  if (!credits) return null;
  const available = availableCodexCredits(message).filter((row) => kindId === undefined || codexCreditKind(row).id === kindId);
  const soonest = available.filter((row) => codexCreditExpiry(row) !== null).sort((a, b) => codexCreditExpiry(a)! - codexCreditExpiry(b)!)[0];
  const chosen = strategy === "earliestExpiry" ? soonest : kindId === undefined ? available[0] : soonest ?? available[0];
  return {
    credits,
    creditId: typeof chosen?.id === "string" && chosen.id ? chosen.id : null,
    creditExpiresAt: chosen ? codexCreditExpiry(chosen) : null,
    kind: chosen ? codexCreditKind(chosen) : null,
  };
}

// app-server 초기화권 사용 응답의 확정 결과만 허용 목록으로 파싱한다.
export function parseCodexResetCreditConsumeOutcome(message: unknown): CodexResetCreditConsumeOutcome | null {
  if (!message || typeof message !== "object") return null;
  const outcome = (message as CodexRateLimitMessage).result?.outcome;
  return outcome === "reset" || outcome === "nothingToReset" || outcome === "noCredit" || outcome === "alreadyRedeemed" ? outcome : null;
}

// app-server 요청 하나를 초기화부터 응답 수신까지 수행하고 프로세스를 즉시 정리한다.
async function requestCodexAppServer(environment: Record<string, string>, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<CodexRateLimitMessage | null> {
  let client: CodexAppServerClient | undefined;
  try {
    client = await CodexAppServerClient.connect({ environment, requestTimeoutMs: timeoutMs, clientVersion: codexAppServerClientVersion() });
    return { result: await client.request(method, params) as CodexRateLimitMessage["result"] };
  } catch {
    return null;
  } finally {
    client?.close();
  }
}

// 현재 Codex 계정의 구조화된 한도 정보를 읽는다.
export async function readCodexResetCredits(environment: Record<string, string>, timeoutMs = 5_000): Promise<CodexResetCredits | null> {
  return parseCodexResetCredits(await requestCodexAppServer(environment, "account/rateLimits/read", {}, timeoutMs));
}

// 사용 가능한 초기화권 하나(기본 맨 위, 종류를 고르면 그 종류)를 공식 app-server 메서드로 사용하고 잔여량을 다시 읽는다.
export async function consumeCodexResetCredit(environment: Record<string, string>, requester?: CodexAppServerRequest, options: CodexResetCreditConsumeOptions = {}): Promise<CodexResetCreditConsumeResult> {
  const request = requester ?? ((method, params) => requestCodexAppServer(environment, method, params, 10_000));
  const selection = selectCodexResetCredit(await request("account/rateLimits/read", {}), options.expiringBefore ? "earliestExpiry" : "first", options.kind);
  if (!selection) throw new TextError("Codex 초기화권 정보를 확인할 수 없습니다.");
  // ID 없이 요청하면 공급자가 다른 초기화권을 고르므로, 고른 종류는 ID까지 확인된 것만 쓴다.
  if (options.kind !== undefined && !selection.creditId) throw resetCreditGoneError("Codex");
  if (selection.credits.availableCount < 1) throw new TextError("사용 가능한 Codex 초기화권이 없습니다.");
  assertConfirmedResetCredit("Codex", selection.kind, options.confirmed);
  if (options.expiringBefore && (!selection.creditId || selection.creditExpiresAt === null || selection.creditExpiresAt * 1_000 > options.expiringBefore.getTime())) {
    throw new TextError("곧 만료되는 Codex 초기화권이 없습니다.");
  }
  const params: Record<string, unknown> = { idempotencyKey: randomUUID() };
  if (selection.creditId) params.creditId = selection.creditId;
  const consumeResponse = await request("account/rateLimitResetCredit/consume", params);
  let outcome = parseCodexResetCreditConsumeOutcome(consumeResponse);
  const after = parseCodexResetCredits(await request("account/rateLimits/read", {}));
  // 사용 응답만 시간 초과됐더라도 잔여량이 실제 감소했다면 같은 요청의 성공으로 복구한다.
  if (!outcome && after && wasResetCreditSpent(selection.credits, after, selection.kind?.id ?? null)) outcome = "reset";
  if (!outcome) throw new TextError("Codex 초기화권 사용 결과를 확인할 수 없습니다.");
  return { outcome, before: selection.credits, after, used: selection.kind };
}
