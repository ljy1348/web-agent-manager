import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type { UsageRecord, UsageWindow } from "../../shared/types";
import type { ModelChoice, ModelOptions } from "./provider";
import { directSnapshot, normalizedPercent, normalizedResetAt, parseRetryAfterMs, UsageThrottledError, type CredentialsReader, type UsageCollection, type UsageCollectorContext } from "./usage-collector";
import type { ModelOptionsCollectorContext } from "./model-options-collector";
import { assertConfirmedResetCredit, resetCreditGoneError, type CodexResetCreditConsumeOptions, type CodexResetCreditConsumeOutcome, type CodexResetCreditConsumeResult, type CodexResetCredits } from "./codex-rate-limits";
import { groupResetCredits, otherResetCreditId, wasResetCreditSpent, type ResetCreditKind } from "../../shared/reset-credits";
import { resolveExecutableCommand } from "../core/windows-command";
import { findExecutable } from "../services/agent-integration";
import { TextError } from "../core/text-error";

// 1분마다 쓰는 기본 조회. 초기화권 옵션과 CLI User-Agent를 함께 보내기 시작한 뒤 약 2분에 한 번만 통과해(#105)
// 거절이 없던 예전 요청을 그대로 쓰고, 초기화권까지 보는 조회는 따로 가끔만 보낸다.
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_USAGE_USER_AGENT = "claude-code/2.1.0";
const CLAUDE_USAGE_WITH_CREDITS_URL = `${CLAUDE_USAGE_URL}?cedar_ember=1&at_wall=1&skip_spend=1`;
const CLAUDE_RESET_RATE_LIMITS_BASE = "https://api.anthropic.com/api/organizations";
const CLAUDE_JUNIPER_RESET_BASE = "https://api.anthropic.com/api/oauth/organizations";
const CLAUDE_MODEL_SELECTOR_URL = "https://api.anthropic.com/api/model_selector/cc";
// Claude OAuth usage의 초기화권(cedar_ember·juniper_tide) 블록은 공식 CLI User-Agent에서만
// surface 제한 없이 응답한다(Claude Code 2.1.353 실측).
const CLAUDE_OAUTH_USER_AGENT = "claude-cli/2.1.353 (external, cli)";
const REQUEST_TIMEOUT_MS = 10_000;

interface ClaudeUsageWindow {
  used_percentage?: unknown;
  utilization?: unknown;
  resets_at?: unknown;
}

interface ClaudeScopedLimit {
  kind?: unknown;
  percent?: unknown;
  resets_at?: unknown;
  scope?: { model?: { display_name?: unknown } | null } | null;
}

interface ClaudeCedarEmberGrant {
  id?: unknown;
  grant_id?: unknown;
  kind?: unknown;
  type?: unknown;
  label?: unknown;
  status?: unknown;
  resets_left?: unknown;
  resets_total?: unknown;
  remaining?: unknown;
  starts_at?: unknown;
  ends_at?: unknown;
  expires_at?: unknown;
  valid_until?: unknown;
  deadline?: unknown;
  paused?: unknown;
  usable_now?: unknown;
  use_requires_limit?: unknown;
  cooldown_until?: unknown;
  gives_back_weekly?: unknown;
}

interface ClaudeCedarEmberPayload {
  eligible?: unknown;
  ineligible_reason?: unknown;
  at_limit?: unknown;
  exhausted?: unknown;
  grants?: ClaudeCedarEmberGrant[] | null;
  next_grant_id?: unknown;
  resets_left_total?: unknown;
  weekly_resets_at?: unknown;
  cooldown_until?: unknown;
  paused_held?: unknown;
}

interface ClaudeJuniperTidePayload {
  eligible?: unknown;
  ineligible_reason?: unknown;
  in_experiment?: unknown;
  available?: unknown;
  next_available_at?: unknown;
  weekly_resets_at?: unknown;
  resets_per_week?: unknown;
}

interface ClaudeUsagePayload {
  five_hour?: ClaudeUsageWindow;
  seven_day?: ClaudeUsageWindow;
  limits?: ClaudeScopedLimit[] | null;
  cedar_ember?: ClaudeCedarEmberPayload | null;
  juniper_tide?: ClaudeJuniperTidePayload | null;
  [key: string]: unknown;
}

interface ClaudeCredentialFile {
  claudeAiOauth?: { accessToken?: unknown; organizationUuid?: unknown };
}

interface ClaudeResetCreditSelection {
  credits: CodexResetCredits;
  grantId: string | null;
  creditExpiresAtMs: number | null;
  source: "cedar_ember" | "juniper_tide";
  kind: ResetCreditKind | null;
}

interface ClaudeResetGrant extends ResetCreditKind {
  grantId: string | null;
}

type ClaudeResetCreditFetcher = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface ClaudeModelSelectorRow {
  id?: unknown;
  name?: unknown;
  short_name?: unknown;
  description?: unknown;
  section?: unknown;
  quick_select?: unknown;
  min_claude_code_version?: unknown;
  thinking?: { type?: unknown; effort_options?: unknown } | null;
}

interface ClaudeModelSelectorConfig {
  id?: unknown;
  models?: unknown;
}

interface ClaudeModelSelectorState {
  id?: unknown;
  model?: unknown;
  thinking?: { type?: unknown; effort?: unknown } | null;
}

interface ClaudeModelSelectorPayload {
  model_selector_config?: unknown;
  model_selector_state?: unknown;
}

function titleCase(value: string): string {
  return value.split(/[-_\s]+/).filter(Boolean).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function normalizedClaudeResetAt(value: unknown): string | null {
  const normalized = normalizedResetAt(value);
  if (!normalized) return null;
  // Claude OAuth occasionally jitters the same window boundary by a few hundred milliseconds
  // (and sometimes across :59/:00). The CLI only exposes minute precision, so round the direct
  // value to that same stable precision to avoid rewriting an unchanged reset on every poll.
  const milliseconds = Date.parse(normalized);
  return new Date(Math.round(milliseconds / 60_000) * 60_000).toISOString();
}

function windowFromPayload(id: string, label: string, value: ClaudeUsageWindow | undefined): UsageWindow | null {
  // OAuth usage has shipped both names: older/statusline payloads use used_percentage while the
  // current endpoint uses utilization. Accepting both keeps the direct path independent of CLI UI.
  const usedPercent = normalizedPercent(value?.used_percentage ?? value?.utilization);
  if (usedPercent === null) return null;
  return { id, label, usedPercent, remainingPercent: 100 - usedPercent, resetAt: normalizedClaudeResetAt(value?.resets_at) };
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function claudeGrantRemaining(grant: ClaudeCedarEmberGrant): number {
  const status = typeof grant.status === "string" ? grant.status.trim().toLowerCase() : "";
  if (["used", "redeemed", "expired", "exhausted"].includes(status)) return 0;
  return nonNegativeInt(grant.resets_left) ?? nonNegativeInt(grant.remaining) ?? 1;
}

function claudeGrantId(grant: ClaudeCedarEmberGrant): string | null {
  const raw = typeof grant.id === "string" ? grant.id : typeof grant.grant_id === "string" ? grant.grant_id : "";
  return raw.trim() || null;
}

function claudeGrantExpiresAt(grant: ClaudeCedarEmberGrant): string | null {
  return normalizedResetAt(grant.ends_at ?? grant.valid_until ?? grant.expires_at ?? grant.deadline);
}

// 부여 항목이 어떤 한도를 채우는지 정한다. type "full"은 실제 응답에서 봤고, 나머지는 Claude Code 2.1.358의 문구로 짐작한 값이다(#352).
// 짐작이 틀려도 알 수 있게 받은 이름을 함께 두고, 모르는 종류는 그 이름 그대로 쓴다.
function claudeGrantKind(grant: ClaudeCedarEmberGrant): Pick<ResetCreditKind, "id" | "label"> {
  const id = claudeGrantId(grant);
  const names = [grant.label, grant.type, grant.kind, id].map((value) => typeof value === "string" ? value.trim() : "").filter(Boolean);
  const label = names[0] ?? null;
  const type = String(grant.type ?? grant.kind ?? "").trim().toLowerCase();
  if (grant.gives_back_weekly === true) return { id: "fable", label };
  if (type === "full") return { id: "full", label };
  if (/^(?:five|5)[ _-]?h(?:our)?$/.test(type)) return { id: "five_hour", label };
  if (names.some((name) => /fable/i.test(name))) return { id: "fable", label };
  return { id: otherResetCreditId(label ?? "unknown"), label };
}

// 가장 먼저 만료되는 항목. 기한을 모르는 항목은 고르지 않는다.
function soonestGrant(grants: ClaudeResetGrant[]): ClaudeResetGrant | null {
  return grants.filter((grant) => !!grant.expiresAt).sort((a, b) => Date.parse(a.expiresAt!) - Date.parse(b.expiresAt!))[0] ?? null;
}

// Claude OAuth usage 응답의 cedar_ember(부여 초기화권)·juniper_tide(주 1회 5시간 초기화)에서
// 종류별 잔여 수량과 가장 이른 만료 시각, 사용할 grant ID를 추출한다. kindId를 주면 그 종류에서만 고른다.
export function selectClaudeResetCredit(
  payload: ClaudeUsagePayload | null | undefined,
  strategy: "first" | "earliestExpiry" = "first",
  kindId?: string,
): ClaudeResetCreditSelection | null {
  if (!payload || typeof payload !== "object") return null;
  const cedar = payload.cedar_ember && typeof payload.cedar_ember === "object" && payload.cedar_ember.ineligible_reason !== "surface" ? payload.cedar_ember : null;
  const juniper = payload.juniper_tide && typeof payload.juniper_tide === "object" && payload.juniper_tide.ineligible_reason !== "surface" ? payload.juniper_tide : null;
  if (!cedar && !juniper) return null;

  const rawGrants = Array.isArray(cedar?.grants) ? cedar.grants.filter((entry): entry is ClaudeCedarEmberGrant => !!entry && typeof entry === "object") : [];
  const listed: ClaudeResetGrant[] = rawGrants
    .map((grant) => ({ ...claudeGrantKind(grant), grantId: claudeGrantId(grant), count: claudeGrantRemaining(grant), expiresAt: claudeGrantExpiresAt(grant) }))
    .filter((grant) => grant.count > 0);
  const grantCount = nonNegativeInt(cedar?.resets_left_total) ?? listed.reduce((sum, grant) => sum + grant.count, 0);
  const grants = grantCount > 0 ? listed : [];
  const weekly: ClaudeResetGrant | null = juniper?.available === true && juniper.eligible !== false
    ? { id: "weekly_five_hour", label: null, grantId: null, count: 1, expiresAt: normalizedResetAt(juniper.weekly_resets_at), limitOnly: true }
    : null;
  const all = weekly ? [...grants, weekly] : grants;

  // 종류를 고르지 않으면 부여받은 것이 하나도 없을 때만 주 1회 초기화를 쓴다.
  const candidates = kindId !== undefined ? all.filter((grant) => grant.id === kindId) : grantCount > 0 ? grants : all;
  // 서버는 다음 차례가 아닌 항목을 거절할 수 있어(not_next_grant) 차례인 항목을 먼저 고른다.
  const nextGrantId = grantCount > 0 && typeof cedar?.next_grant_id === "string" ? cedar.next_grant_id.trim() || null : null;
  const next = nextGrantId ? candidates.find((grant) => grant.grantId === nextGrantId) : undefined;
  const kinds = all.length ? { kinds: groupResetCredits(all, all.find((grant) => nextGrantId && grant.grantId === nextGrantId)) } : {};
  const chosen = strategy === "earliestExpiry" ? soonestGrant(candidates)
    : next ?? (kindId !== undefined ? soonestGrant(candidates) : null) ?? candidates[0] ?? null;
  return {
    credits: grantCount > 0
      ? { availableCount: grantCount, expiresAt: soonestGrant(grants)?.expiresAt ?? null, ...kinds }
      : weekly
        ? { availableCount: 1, expiresAt: weekly.expiresAt, limitOnly: true, ...kinds }
        : { availableCount: 0, expiresAt: null },
    grantId: chosen ? chosen.grantId : strategy === "first" && kindId === undefined ? nextGrantId : null,
    creditExpiresAtMs: chosen?.expiresAt ? Date.parse(chosen.expiresAt) : null,
    source: chosen && chosen === weekly ? "juniper_tide" : "cedar_ember",
    kind: chosen ? groupResetCredits([{ ...chosen, count: 1 }])[0] : null,
  };
}

export function parseClaudeResetCredits(payload: ClaudeUsagePayload | null | undefined): CodexResetCredits | null {
  return selectClaudeResetCredit(payload)?.credits ?? null;
}

export function parseClaudeOAuthUsage(payload: ClaudeUsagePayload): Partial<UsageRecord> {
  const windows: UsageWindow[] = [];
  const session = windowFromPayload("session", "Current session", payload.five_hour);
  const weekly = windowFromPayload("weekly_all", "Current week (all models)", payload.seven_day);
  if (session) windows.push(session);
  if (weekly) windows.push(weekly);

  // Claude가 모델별 주간 필드를 추가해도 TUI parser처럼 자동 노출한다.
  for (const [key, value] of Object.entries(payload)) {
    if (!key.startsWith("seven_day_") || !value || typeof value !== "object") continue;
    const suffix = key.slice("seven_day_".length);
    const window = windowFromPayload(`weekly_${suffix}`, `Current week (${titleCase(suffix)})`, value as ClaudeUsageWindow);
    if (window && !windows.some((candidate) => candidate.id === window.id)) windows.push(window);
  }
  // Fable appeared under several field names before it moved into the generic scoped limits list.
  for (const key of ["fable_weekly", "fable_seven_day", "seven_day_fable"] as const) {
    const window = windowFromPayload("weekly_fable", "Current week (Fable)", payload[key] as ClaudeUsageWindow | undefined);
    if (window && !windows.some((candidate) => candidate.id === window.id)) windows.push(window);
  }
  for (const limit of Array.isArray(payload.limits) ? payload.limits : []) {
    if (limit?.kind !== "weekly_scoped") continue;
    const displayName = typeof limit.scope?.model?.display_name === "string" ? limit.scope.model.display_name.trim() : "";
    const usedPercent = normalizedPercent(limit.percent);
    if (!displayName || usedPercent === null) continue;
    const suffix = displayName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    const id = `weekly_${suffix}`;
    if (!suffix || windows.some((candidate) => candidate.id === id)) continue;
    windows.push({ id, label: `Current week (${displayName})`, usedPercent, remainingPercent: 100 - usedPercent, resetAt: normalizedClaudeResetAt(limit.resets_at) });
  }

  if (!windows.length) throw new Error("Claude OAuth usage response did not include usage windows");
  const primary = windows.find((window) => window.id === "session") ?? windows[0];
  const rateLimitResetCredits = parseClaudeResetCredits(payload);
  return {
    provider: "claude",
    summary: windows.map((window) => `${window.label}: ${window.usedPercent}% used`).join("\n"),
    used_percent: primary.usedPercent,
    remaining_percent: primary.remainingPercent,
    reset_at: primary.resetAt,
    details_json: JSON.stringify({
      windows,
      activity: [],
      source: "oauth",
      ...(rateLimitResetCredits ? { rateLimitResetCredits } : {}),
    }),
    data_status: "fresh",
    error_code: null,
  };
}

// Claude 로그인 정보를 파일에서 읽고, 파일이 없을 때만 허용된 키체인에서 읽는다(#207).
async function readClaudeOAuthCredentials(environment: Record<string, string>, readCredentials?: CredentialsReader): Promise<{ token: string; organizationUuid: string | null }> {
  const customDir = environment.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || null;
  const configDir = customDir ?? path.join(os.homedir(), ".claude");
  const raw = await fs.readFile(path.join(configDir, ".credentials.json"), "utf8").catch(async (error: NodeJS.ErrnoException) => {
    const stored = error.code === "ENOENT" ? await readCredentials?.(customDir) : null;
    if (!stored) throw error;
    return stored;
  });
  let parsed: ClaudeCredentialFile;
  try {
    parsed = JSON.parse(raw) as ClaudeCredentialFile;
  } catch {
    // JSON 오류 문구에는 원문 일부가 들어가 토큰이 로그에 남을 수 있어 바꿔서 알린다.
    throw new Error("Claude login information is not valid JSON");
  }
  const token = parsed.claudeAiOauth?.accessToken;
  if (typeof token !== "string" || !token.trim()) throw new Error("Claude OAuth access token is unavailable");
  let organizationUuid = typeof parsed.claudeAiOauth?.organizationUuid === "string" && parsed.claudeAiOauth.organizationUuid.trim()
    ? parsed.claudeAiOauth.organizationUuid.trim()
    : null;
  if (!organizationUuid) {
    const configPath = environment.CLAUDE_CONFIG_DIR ? path.join(configDir, ".claude.json") : path.join(os.homedir(), ".claude.json");
    const claudeJson = await optionalJson(configPath);
    const oauthAccount = claudeJson.oauthAccount && typeof claudeJson.oauthAccount === "object"
      ? claudeJson.oauthAccount as Record<string, unknown>
      : null;
    if (typeof oauthAccount?.organizationUuid === "string" && oauthAccount.organizationUuid.trim()) {
      organizationUuid = oauthAccount.organizationUuid.trim();
    }
  }
  return { token, organizationUuid };
}

async function readClaudeAccessToken(environment: Record<string, string>, readCredentials?: CredentialsReader): Promise<string> {
  return (await readClaudeOAuthCredentials(environment, readCredentials)).token;
}

function claudeOAuthHeaders(token: string, jsonBody = false): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": CLAUDE_OAUTH_USER_AGENT,
    ...(jsonBody ? { "Content-Type": "application/json" } : {}),
  };
}

// Claude 사용량을 직접 조회한다. 초기화권은 요청받았을 때만 함께 확인한다.
export async function collectClaudeUsage(context: UsageCollectorContext): Promise<UsageCollection> {
  const token = await readClaudeAccessToken(context.environment, context.readCredentials);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const response = await fetch(context.includeResetCredits ? CLAUDE_USAGE_WITH_CREDITS_URL : CLAUDE_USAGE_URL, {
    headers: context.includeResetCredits ? claudeOAuthHeaders(token) : { ...claudeOAuthHeaders(token), "User-Agent": CLAUDE_USAGE_USER_AGENT },
    signal,
  });
  if (response.status === 429) throw new UsageThrottledError("Claude OAuth usage request failed (HTTP 429)", parseRetryAfterMs(response.headers.get("retry-after")));
  if (!response.ok) throw new Error(`Claude OAuth usage request failed (HTTP ${response.status})`);
  const record = parseClaudeOAuthUsage(await response.json() as ClaudeUsagePayload);
  return { record, snapshot: directSnapshot("claude-oauth", record) };
}

function parseClaudeConsumeOutcome(ok: boolean, body: unknown): CodexResetCreditConsumeOutcome | null {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : null;
  const errorRecord = record?.error && typeof record.error === "object" ? record.error as Record<string, unknown> : null;
  const raw = String(record?.outcome ?? record?.status ?? record?.code ?? record?.reason ?? errorRecord?.type ?? errorRecord?.message ?? "").toLowerCase();
  if (raw.includes("already_redeemed") || raw.includes("already_used") || raw.includes("already redeemed")) return "alreadyRedeemed";
  if (raw.includes("not_at_limit") || raw.includes("not_at_wall") || raw.includes("use_requires_limit") || raw.includes("nothing_to_reset")) return "nothingToReset";
  if (raw.includes("not_next_grant")) return "notNext";
  if (raw.includes("no_grant") || raw.includes("unknown_grant") || raw.includes("no_credit")) return "noCredit";
  if (ok) return "reset";
  return null;
}

// 실시간 잔여량을 확인한 뒤 초기화권 종류에 맞는 경로로 한 번만 사용을 요청한다.
export async function consumeClaudeResetCredit(
  environment: Record<string, string>,
  fetcher?: ClaudeResetCreditFetcher,
  options: CodexResetCreditConsumeOptions = {},
  readCredentials?: CredentialsReader,
): Promise<CodexResetCreditConsumeResult> {
  const { token, organizationUuid } = await readClaudeOAuthCredentials(environment, readCredentials);
  const request: ClaudeResetCreditFetcher = fetcher ?? ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
  const readUsage = async (): Promise<ClaudeUsagePayload | null> => {
    try {
      const response = await request(CLAUDE_USAGE_WITH_CREDITS_URL, { method: "GET", headers: claudeOAuthHeaders(token) });
      if (!response.ok) return null;
      return await response.json() as ClaudeUsagePayload;
    } catch {
      return null;
    }
  };
  const beforePayload = await readUsage();
  const selection = selectClaudeResetCredit(beforePayload, options.expiringBefore ? "earliestExpiry" : "first", options.kind);
  if (!selection) throw new TextError("Claude 초기화권 정보를 확인할 수 없습니다.");
  if (options.kind !== undefined && !selection.kind) throw resetCreditGoneError("Claude");
  if (selection.credits.availableCount < 1) throw new TextError("사용 가능한 Claude 초기화권이 없습니다.");
  assertConfirmedResetCredit("Claude", selection.kind, options.confirmed);
  if (options.expiringBefore && (selection.creditExpiresAtMs === null || selection.creditExpiresAtMs > options.expiringBefore.getTime())) {
    throw new TextError("곧 만료되는 Claude 초기화권이 없습니다.");
  }
  if (!organizationUuid) throw new TextError("Claude OAuth 조직 정보를 확인할 수 없어 초기화권을 사용할 수 없습니다.");
  if (selection.source === "cedar_ember" && !selection.grantId) {
    throw new TextError("사용할 Claude 초기화권 ID를 확인할 수 없습니다.");
  }
  // Claude Code의 부여형 초기화권은 조직 경로와 program을 쓰고, 5시간 전용은 기존 요청을 유지한다.
  const isGrant = selection.source === "cedar_ember";
  const base = isGrant ? CLAUDE_RESET_RATE_LIMITS_BASE : CLAUDE_JUNIPER_RESET_BASE;
  const body = isGrant
    ? { program: selection.source, grant_id: selection.grantId, request_id: randomUUID() }
    : { request_id: randomUUID() };
  let outcome: CodexResetCreditConsumeOutcome | null = null;
  try {
    const response = await request(
      `${base}/${encodeURIComponent(organizationUuid)}/reset_rate_limits`,
      { method: "POST", headers: claudeOAuthHeaders(token, true), body: JSON.stringify(body) },
    );
    const parsedBody = await response.json().catch(() => null);
    outcome = parseClaudeConsumeOutcome(response.ok, parsedBody);
  } catch {
    outcome = null;
  }
  const after = parseClaudeResetCredits(await readUsage());
  if (!outcome && after && wasResetCreditSpent(selection.credits, after, selection.kind?.id ?? null)) outcome = "reset";
  if (!outcome) throw new TextError("Claude 초기화권 사용 결과를 확인할 수 없습니다.");
  return { outcome, before: selection.credits, after, used: selection.kind };
}

async function optionalJson(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function selectorText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function selectorSlug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function versionParts(value: string): number[] | null {
  const match = value.match(/\d+(?:\.\d+)+/);
  return match ? match[0].split(".").map((part) => Number.parseInt(part, 10)) : null;
}

export function claudeVersionSatisfies(installed: string, minimum: string): boolean {
  const left = versionParts(installed);
  const right = versionParts(minimum);
  if (!left || !right) return false;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

function selectorRows(value: unknown): ClaudeModelSelectorRow[] {
  return Array.isArray(value) ? value.filter((row): row is ClaudeModelSelectorRow => !!row && typeof row === "object") : [];
}

function effortRows(value: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const id = selectorText(row.id)?.toLowerCase();
    const label = selectorText(row.name);
    return id && label ? [{ id, label }] : [];
  });
}

// API의 raw 모델 행과 TUI의 논리 선택 항목은 다르다. main quick-select는 `Opus`처럼 다음 버전으로
// 이동하는 alias이고 overflow는 특정 버전 고정 선택이다. 특정 family/버전은 하드코딩하지 않고
// 서버가 준 short_name/section/quick_select만으로 매번 picker 계약을 재구성한다.
export function parseClaudeModelSelector(payload: ClaudeModelSelectorPayload, settings: Record<string, unknown>, cliVersion: string): ModelOptions {
  const configs = Array.isArray(payload.model_selector_config) ? payload.model_selector_config as ClaudeModelSelectorConfig[] : [];
  const states = Array.isArray(payload.model_selector_state) ? payload.model_selector_state as ClaudeModelSelectorState[] : [];
  const config = configs.find((entry) => selectorText(entry?.id) === "cc") ?? configs[0];
  const state = states.find((entry) => selectorText(entry?.id) === "cc") ?? states[0];
  const eligible = selectorRows(config?.models).filter((row) => {
    const minimum = selectorText(row.min_claude_code_version);
    return !minimum || claudeVersionSatisfies(cliVersion, minimum);
  });
  if (!eligible.length) throw new Error("Claude model selector returned no compatible models");

  const byId = new Map(eligible.flatMap((row) => {
    const id = selectorText(row.id);
    return id ? [[id, row] as const] : [];
  }));
  const defaultRow = byId.get(selectorText(state?.model) ?? "") ?? eligible[0];
  const defaultId = selectorText(defaultRow.id)!;
  const defaultName = selectorText(defaultRow.name) ?? defaultId;
  const defaultDescription = selectorText(defaultRow.description);
  const choices: ModelChoice[] = [{
    index: 1,
    id: "default",
    label: "Default (recommended)",
    description: [defaultName, defaultDescription].filter(Boolean).join(" · "),
    selectionKind: "default",
    resolvedModelId: defaultId,
    resolvedLabel: defaultName,
  }];
  const seen = new Set(["default"]);
  for (const row of eligible) {
    const providerId = selectorText(row.id);
    const name = selectorText(row.name);
    if (!providerId || !name) continue;
    const shortName = selectorText(row.short_name) ?? name;
    const isAlias = row.quick_select === true;
    const selectionSlug = selectorSlug(isAlias ? shortName : name);
    if (!selectionSlug) continue;
    const id = `${isAlias ? "alias" : "exact"}:${selectionSlug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const description = selectorText(row.description);
    choices.push({
      index: choices.length + 1,
      id,
      label: isAlias ? shortName : name,
      description: [name, description].filter(Boolean).join(" · "),
      selectionKind: isAlias ? "alias" : "exact",
      resolvedModelId: providerId,
      resolvedLabel: name,
    });
  }

  const configuredModel = selectorText(settings.model)?.toLowerCase() ?? "default";
  let currentModel = "default";
  if (configuredModel !== "default") {
    const configuredRow = byId.get(configuredModel);
    if (configuredRow) {
      const name = selectorText(configuredRow.name) ?? configuredModel;
      const shortName = selectorText(configuredRow.short_name) ?? name;
      currentModel = `${configuredRow.quick_select === true ? "alias" : "exact"}:${selectorSlug(configuredRow.quick_select === true ? shortName : name)}`;
    } else {
      const alias = choices.find((choice) => choice.selectionKind === "alias" && selectorSlug(choice.label) === selectorSlug(configuredModel));
      if (alias) currentModel = alias.id;
    }
  }
  if (!choices.some((choice) => choice.id === currentModel)) currentModel = "default";
  for (const choice of choices) choice.current = choice.id === currentModel;

  const effortsById = new Map<string, { id: string; label: string }>();
  for (const row of eligible) {
    for (const effort of effortRows(row.thinking?.effort_options)) if (!effortsById.has(effort.id)) effortsById.set(effort.id, effort);
  }
  const currentEffort = selectorText(settings.effortLevel)?.toLowerCase()
    ?? (state?.thinking?.type === "effort" ? selectorText(state.thinking.effort)?.toLowerCase() ?? null : null);
  const efforts: ModelChoice[] = [...effortsById.values()].map((effort, index) => ({ ...effort, index: index + 1, current: effort.id === currentEffort }));
  return { provider: "claude", currentModel, currentEffort, models: choices, efforts };
}

function readClaudeCliVersion(command: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const resolved = resolveExecutableCommand(command, ["--version"], findExecutable);
    execFile(resolved.command, resolved.args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      timeout: REQUEST_TIMEOUT_MS,
      windowsVerbatimArguments: resolved.verbatim,
      windowsHide: true,
      signal,
    }, (error, stdout) => {
      if (error) reject(new Error(`Claude version check failed: ${error.message}`));
      else {
        const version = stdout.match(/\d+(?:\.\d+)+/)?.[0];
        if (!version) reject(new Error("Claude version output did not include a version"));
        else resolve(version);
      }
    });
  });
}

export async function collectClaudeModelOptions(context: ModelOptionsCollectorContext): Promise<ModelOptions> {
  const [token, cliVersion] = await Promise.all([readClaudeAccessToken(context.environment), readClaudeCliVersion(context.command, context.signal)]);
  const configDir = context.environment.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const settings = await optionalJson(path.join(configDir, "settings.json"));
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  const response = await fetch(CLAUDE_MODEL_SELECTOR_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-client-platform": "cli",
      "User-Agent": `claude-code/${cliVersion}`,
      Accept: "application/json",
    },
    signal,
  });
  if (!response.ok) throw new Error(`Claude model selector request failed (HTTP ${response.status})`);
  return parseClaudeModelSelector(await response.json() as ClaudeModelSelectorPayload, settings, cliVersion);
}
