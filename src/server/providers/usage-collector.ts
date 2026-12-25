import type { UsageRecord } from "../../shared/types";

export interface UsageCollection {
  record: Partial<UsageRecord>;
  // 대시보드의 기존 "터미널 보기" 자리를 진단 가능한 비밀정보 없는 구조화 응답으로 재사용한다.
  snapshot: string;
}

export interface UsageCollectorContext {
  environment: Record<string, string>;
  signal?: AbortSignal;
  now?: Date;
  // 초기화권까지 확인할지. Claude는 이 조회가 요청 제한에 쉽게 걸려 가끔만 켠다(#105).
  includeResetCredits?: boolean;
  // 로그인 파일이 없을 때 대신 읽을 곳(macOS 키체인). 허용되지 않았거나 항목이 없으면 null을 돌려준다(#207).
  readCredentials?: CredentialsReader;
}

export type CredentialsReader = (configDir: string | null) => Promise<string | null>;

// 공급자가 요청이 잦다며 조회를 거절했음을 알린다. 다른 경로로 바로 다시 묻지 않고 기다려야 한다(#105).
export class UsageThrottledError extends Error {
  constructor(message: string, readonly retryAfterMs: number | null) {
    super(message);
    this.name = "UsageThrottledError";
  }
}

// Retry-After 헤더(초 또는 날짜)를 밀리초로 바꾼다. 없거나 해석할 수 없으면 null이다.
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | null {
  if (!value?.trim()) return null;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(value) - now;
  return Number.isFinite(delay) && delay >= 0 ? delay : null;
}

export type ProviderUsageCollector = (context: UsageCollectorContext) => Promise<UsageCollection>;

export function normalizedPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

export function normalizedResetAt(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function directSnapshot(source: string, record: Partial<UsageRecord>): string {
  let details: unknown = null;
  try {
    details = record.details_json ? JSON.parse(record.details_json) : null;
  } catch {
    details = null;
  }
  return JSON.stringify({ source, dataStatus: record.data_status, details }, null, 2);
}
