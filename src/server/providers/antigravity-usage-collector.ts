import { execFile } from "node:child_process";
import type { UsageRecord, UsageWindow } from "../../shared/types";
import type { ModelChoice, ModelOptions } from "./provider";
import { directSnapshot, normalizedPercent, normalizedResetAt, type UsageCollection, type UsageCollectorContext } from "./usage-collector";
import type { ModelOptionsCollectorContext } from "./model-options-collector";
import { resolveExecutableCommand } from "../core/windows-command";
import { findExecutable } from "../services/agent-integration";

const COMMAND_TIMEOUT_MS = 30_000;

// 대표 창. 5시간 창이 가장 먼저 차므로 사용량 카드 첫 줄과 알림 기준으로 쓴다.
export const ANTIGRAVITY_PRIMARY_WINDOW = "gemini-5h";

interface AgyUsageBucket {
  id?: unknown;
  name?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface AgyUsageGroup {
  name?: unknown;
  buckets?: unknown;
}

// agy 명령을 실행해 stdout·stderr를 함께 돌려준다. 미로그인처럼 실패 종료해도 출력으로 판정해야 해서 reject하지 않는다.
function runAgy(command: string, args: string[], environment: Record<string, string>, signal?: AbortSignal): Promise<{ stdout: string; stderr: string; failed: boolean }> {
  return new Promise((resolve) => {
    const resolved = resolveExecutableCommand(command, args, findExecutable);
    execFile(resolved.command, resolved.args, {
      env: { ...process.env, ...environment },
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: COMMAND_TIMEOUT_MS,
      windowsVerbatimArguments: resolved.verbatim,
      windowsHide: true,
      signal,
    }, (error, stdout, stderr) => resolve({ stdout: stdout ?? "", stderr: stderr ?? "", failed: !!error }));
  });
}

// "Gemini Models"·"Claude and GPT models" 같은 그룹 이름을 창 제목 앞에 붙일 짧은 이름으로 줄인다.
function groupShortName(name: string): string {
  return name.replace(/\s+models?$/i, "").replace(/\s+and\s+/i, "·").trim() || name;
}

// 버킷의 창 종류(5h·weekly)를 다른 공급자와 같은 영문 표기 제목으로 만든다.
function bucketLabel(group: string, bucket: AgyUsageBucket): string {
  const kind = bucket.window === "5h" ? "5-hour limit" : bucket.window === "weekly" ? "Weekly limit" : typeof bucket.name === "string" ? bucket.name : "Limit";
  return `${groupShortName(group)} ${kind}`;
}

// `agy usage --json` 응답의 그룹·버킷을 공통 사용량 창 목록으로 바꾼다. remaining_fraction(0~1)만 주므로 사용률은 그 보수다.
function usageWindows(payload: Record<string, unknown>): UsageWindow[] {
  const command = payload.command && typeof payload.command === "object" ? payload.command as Record<string, unknown> : null;
  const data = command?.data && typeof command.data === "object" ? command.data as Record<string, unknown> : null;
  const groups = Array.isArray(data?.groups) ? data.groups as AgyUsageGroup[] : [];
  const windows: UsageWindow[] = [];
  for (const group of groups) {
    const groupName = typeof group.name === "string" ? group.name : "";
    for (const bucket of Array.isArray(group.buckets) ? group.buckets as AgyUsageBucket[] : []) {
      if (typeof bucket.id !== "string" || typeof bucket.remaining_fraction !== "number") continue;
      const remainingPercent = normalizedPercent(Math.round(bucket.remaining_fraction * 1000) / 10);
      if (remainingPercent === null) continue;
      windows.push({
        id: bucket.id,
        label: bucketLabel(groupName, bucket),
        usedPercent: Math.round((100 - remainingPercent) * 10) / 10,
        remainingPercent,
        // 한 번도 쓰지 않은 창은 초기화 시각을 주지 않는다(실측 3p 창).
        resetAt: normalizedResetAt(bucket.reset_time),
      });
    }
  }
  return windows;
}

// `agy usage --json` 출력을 사용량 기록으로 바꾼다. 미로그인은 JSON 대신 안내 문구만 찍고 실패 종료한다(실측).
export function parseAntigravityUsageOutput(stdout: string, stderr: string, now: Date = new Date()): Partial<UsageRecord> {
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    payload = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    payload = null;
  }
  const windows = payload?.status === "SUCCESS" ? usageWindows(payload) : [];
  if (!windows.length) {
    const authRequired = /sign in|log ?in|not authenticated|unauthenticated/i.test(`${stdout}\n${stderr}`);
    return {
      provider: "antigravity",
      summary: null,
      used_percent: null,
      remaining_percent: null,
      reset_at: null,
      details_json: null,
      data_status: "unavailable",
      error_code: authRequired ? "auth_required" : "parse_failed",
    };
  }
  const primary = windows.find((window) => window.id === ANTIGRAVITY_PRIMARY_WINDOW) ?? windows[0];
  // agy는 날짜가 있는 ISO 시각을 준다. 날짜 없는 시각 문구("Resets 1am")용 isExpiredResetTime은 시:분만 떼어 오늘로 비교하므로 쓰지 않는다.
  const stale = windows.some((window) => !!window.resetAt && Date.parse(window.resetAt) < now.getTime() - 60_000);
  return {
    provider: "antigravity",
    summary: windows.map((window) => `${window.label}: ${window.usedPercent}% used`).join("\n"),
    used_percent: primary.usedPercent,
    remaining_percent: primary.remainingPercent,
    reset_at: primary.resetAt,
    details_json: JSON.stringify({ windows }),
    data_status: stale ? "stale" : "fresh",
    error_code: null,
  };
}

// 계정의 사용량을 `agy usage --json`으로 조회한다(agy 1.5.22 이상). 대화를 만들지 않는 조회 전용 명령이다(실측).
// 실패해도 예외 대신 조회 불가 기록을 돌려준다 — 예외를 던지면 사용량 모니터가 TUI 폴백으로 agy를 PTY에 띄운다.
export async function collectAntigravityUsage(context: UsageCollectorContext): Promise<UsageCollection> {
  const result = await runAgy("agy", ["usage", "--json"], context.environment, context.signal);
  const record = parseAntigravityUsageOutput(result.stdout, result.stderr, context.now);
  return { record, snapshot: directSnapshot("agy-usage", record) };
}

// `agy models` 출력("<id>\t<표시 이름>" 줄)을 모델 목록으로 바꾼다. 추론 강도는 모델 ID에 포함돼 있어 따로 두지 않는다.
export function parseAntigravityModelsOutput(output: string): ModelOptions {
  const models: ModelChoice[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*([a-z0-9][a-z0-9.-]*)\t+(.+?)\s*$/i);
    if (!match || models.some((model) => model.id === match[1])) continue;
    models.push({ index: models.length + 1, id: match[1], label: match[2] });
  }
  if (!models.length) throw new Error("agy models returned no available models");
  return { provider: "antigravity", currentModel: null, models, efforts: [] };
}

// 비대화형 `agy models`로 모델 목록을 가져온다. TUI `/model` 메뉴를 열지 않으므로 채팅 입력창에 영향이 없다.
export async function collectAntigravityModelOptions(context: ModelOptionsCollectorContext): Promise<ModelOptions> {
  const result = await runAgy(context.command, ["models"], context.environment, context.signal);
  if (result.failed && !result.stdout.trim()) throw new Error(`agy models failed${result.stderr.trim() ? `: ${result.stderr.trim().split("\n").at(-1)}` : ""}`);
  return parseAntigravityModelsOutput(result.stdout);
}
