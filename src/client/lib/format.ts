import type { Json } from "../types";
import { serverLabel, t } from "./i18n";
import { plainResetText } from "../../shared/usage-reset";
import { readResetCredits, type ResetCredits } from "../../shared/reset-credits";

const KST_OFFSET_MS = 9 * 60 * 60_000;
const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11,
};

function kstDate(year: number, month: number, day: number, hour: number, minute: number): Date {
  return new Date(Date.UTC(year, month, day, hour, minute) - KST_OFFSET_MS);
}

function nearestYearDate(month: number, day: number, hour: number, minute: number, now: Date): Date {
  const currentKstYear = new Date(now.getTime() + KST_OFFSET_MS).getUTCFullYear();
  return [-1, 0, 1]
    .map((offset) => kstDate(currentKstYear + offset, month, day, hour, minute))
    .sort((a, b) => Math.abs(a.getTime() - now.getTime()) - Math.abs(b.getTime() - now.getTime()))[0];
}

function resetMoment(value: string, now: Date): Date | null {
  const text = plainResetText(value);
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) {
    const explicitZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
    const normalized = explicitZone ? text.replace(" ", "T") : `${text.replace(" ", "T")}Z`;
    const date = new Date(normalized);
    if (!Number.isNaN(date.getTime())) return date;
  }

  const codexDated = text.match(/^(\d{1,2}):(\d{2})\s+on\s+(\d{1,2})\s+([A-Za-z]+)$/i);
  if (codexDated) {
    const month = MONTHS[codexDated[4].toLowerCase()];
    if (month !== undefined) return nearestYearDate(month, Number(codexDated[3]), Number(codexDated[1]), Number(codexDated[2]), now);
  }

  const providerDated = text.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(Asia\/Seoul\))?$/i);
  if (providerDated) {
    const month = MONTHS[providerDated[1].toLowerCase()];
    if (month !== undefined) {
      let hour = Number(providerDated[3]);
      const meridiem = providerDated[5]?.toLowerCase();
      if (meridiem === "pm" && hour < 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;
      return nearestYearDate(month, Number(providerDated[2]), hour, Number(providerDated[4] ?? 0), now);
    }
  }

  const clock = text.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(Asia\/Seoul\))?$/i);
  if (!clock) return null;
  let hour = Number(clock[1]);
  const minute = Number(clock[2] ?? 0);
  const meridiem = clock[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  const kstNow = new Date(now.getTime() + KST_OFFSET_MS);
  let candidate = kstDate(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate(), hour, minute);
  if (candidate.getTime() < now.getTime() - 60_000) candidate = new Date(candidate.getTime() + 24 * 60 * 60_000);
  return candidate;
}

// 공급자별 ISO·TUI 초기화 문구를 같은 한국 시간 날짜·시·분 표기로 보여 준다.
export function formatUsageResetAt(value: unknown, now: Date = new Date()): string {
  if (typeof value !== "string" || !value.trim()) return "-";
  const date = resetMoment(value, now);
  if (!date) return value;
  const kst = new Date(date.getTime() + KST_OFFSET_MS);
  const pad = (part: number): string => String(part).padStart(2, "0");
  return t("{month}월 {day}일 {time}", { month: pad(kst.getUTCMonth() + 1), day: pad(kst.getUTCDate()), time: `${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}` });
}

// 초기화 시각까지 남은 시간을 위젯과 동일한 짧은 표기("3h 35m", "45m", "2d 4h")로 바꾼다.
export function formatUsageResetCountdown(value: unknown, now: Date = new Date()): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = resetMoment(value, now);
  if (!date) return null;
  const diffMs = date.getTime() - now.getTime();
  if (diffMs <= 0) return null;
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

// 한도 옆에 적을 남은 시간. 시각이 없거나 지났으면 빈칸 대신 이유를 적는다(#298).
export function usageResetNote(window: Json, now: Date = new Date()): string {
  const left = formatUsageResetCountdown(window.resetAt, now);
  if (left) return left;
  if (window.resetAt) return resetMoment(String(window.resetAt), now) ? t("초기화 확인 중") : String(window.resetAt);
  return window.usedPercent === 0 ? t("시작 전") : t("초기화 시각 모름");
}

export const SUMMARY_WEEKLY_FALLBACK_THRESHOLD = 95;

// 채팅 상단 요약 바에 표시할 사용량 창을 Android 위젯과 같은 규칙(5시간 창 우선, 주간 ≥ 95%면 주간 전환)으로 고른다.
export function selectSummaryUsageWindow(windows: Json[], preferredWindowId?: string): { window: Json; isWeeklyFallback: boolean } | null {
  if (!windows.length) return null;
  const preferred = preferredWindowId ? windows.find((item: Json) => item?.id === preferredWindowId) : undefined;
  const preferredFiveHourMatch = preferred ? String(preferred.id ?? "").match(FIVE_HOUR_WINDOW_ID) : null;
  const groupPrefix = preferredFiveHourMatch?.[1] ?? "";
  const fiveHour = (preferredFiveHourMatch ? preferred : undefined)
    ?? windows.find((item: Json) => {
      const m = String(item?.id ?? "").match(FIVE_HOUR_WINDOW_ID);
      return Boolean(m && (!groupPrefix || (m[1] ?? "") === groupPrefix));
    });
  const weekly = windows.find((item: Json) => {
    const m = String(item?.id ?? "").match(WEEKLY_WINDOW_ID);
    return Boolean(m && ((m[1] ?? "") === groupPrefix));
  }) ?? windows.find((item: Json) => WEEKLY_WINDOW_ID.test(String(item?.id ?? "")));

  if (fiveHour && weekly) {
    if (typeof weekly.usedPercent === "number" && weekly.usedPercent >= SUMMARY_WEEKLY_FALLBACK_THRESHOLD) {
      return { window: weekly, isWeeklyFallback: true };
    }
    return { window: fiveHour, isWeeklyFallback: false };
  }
  const chosen = fiveHour ?? preferred ?? weekly ?? windows[0];
  if (!chosen) return null;
  return { window: chosen, isWeeklyFallback: WEEKLY_WINDOW_ID.test(String(chosen.id ?? "")) && !fiveHour };
}

// 공급자 사용 구간 JSON을 안전하게 배열로 변환하고, 공급자 간 주간 → 5시간 순서로 맞춘다.
export function usageWindows(record: Json): Json[] {
  try {
    return weeklyBeforeFiveHour(JSON.parse(record.details_json || "{}").windows || []);
  } catch {
    return [];
  }
}

// 서버가 한국어로 준 사용량 창 이름("Gemini 5시간", "주간")의 기간을 고른 언어로 바꾼다.
export function usageWindowText(label: string): string {
  return label.replace(/5시간/, t("5시간")).replace(/주간/, t("주간"));
}

// 창 ID 앞부분(예: "gemini-5h"의 "gemini")이 모델 묶음이다. Claude "session"·"weekly_all"과 Codex 창은 묶음이 비어 있다.
const FIVE_HOUR_WINDOW_ID = /^(?:(.+)[-_])?(?:five_hour|5h|session)$/;
const WEEKLY_WINDOW_ID = /^(?:(.+?)[-_])?weekly(?:[-_].*)?$/;

// 바로 붙은 같은 묶음의 "5시간 → 주간" 쌍만 뒤집는다. 묶음 간 순서와 뒤따르는 모델별 주간 창(Claude)의 위치는 유지한다.
function weeklyBeforeFiveHour(windows: Json[]): Json[] {
  const ordered = [...windows];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    const fiveHour = String(ordered[index]?.id ?? "").match(FIVE_HOUR_WINDOW_ID);
    const weekly = String(ordered[index + 1]?.id ?? "").match(WEEKLY_WINDOW_ID);
    if (!fiveHour || !weekly || (fiveHour[1] ?? "") !== (weekly[1] ?? "")) continue;
    [ordered[index], ordered[index + 1]] = [ordered[index + 1], ordered[index]];
    index += 1;
  }
  return ordered;
}

// 사용량 상세에서 초기화권을 안전하게 꺼낸다. 옛 버전 컴퓨터가 보낸 값에는 종류가 없다.
export function usageResetCredits(record: Json): ResetCredits | null {
  try {
    return readResetCredits(JSON.parse(record.details_json || "{}").rateLimitResetCredits);
  } catch {
    return null;
  }
}

// 맥에서 Claude 로그인 정보를 읽지 못해 초기화권을 모르는 상태인지 본다. 직접 조회가 되는 계정은 제외한다(#207).
export function needsClaudeKeychain(record: Json): boolean {
  if (record.claude_keychain !== "off" && record.claude_keychain !== "blocked") return false;
  try {
    const details = JSON.parse(record.details_json || "{}");
    return details.source !== "oauth" && !details.rateLimitResetCredits;
  } catch {
    return true;
  }
}

// 바이트 값을 사람이 읽을 수 있는 단위로 표시한다.
export function bytes(value: number): string {
  if (!Number.isFinite(value)) return "-";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(index ? 1 : 0)} ${units[index]}`;
}

// 사용량 상태 코드를 화면에 그대로 노출하지 않고 사람이 읽을 문구로 바꾼다.
export function usageErrorLabel(code: string | null | undefined): string {
  if (!code) return t("조회 중");
  const labels: Record<string, string> = {
    auth_required: t("로그인이 필요합니다"),
    timeout: t("조회 시간이 초과되었습니다"),
    parse_failed: t("사용량 화면을 해석하지 못했습니다"),
    cli_exited: t("조회용 CLI가 종료되었습니다"),
    rate_limited: t("상세 조회가 제한되어 마지막 직접 확인값을 유지합니다"),
    usage_seeded_headers_throttled: t("상세 조회가 제한되어 마지막 직접 확인값을 유지합니다"),
    usage_seeded_persisted_throttled: t("상세 조회가 제한되어 마지막 직접 확인값을 유지합니다"),
    usage_seeded_headers_refresh_failed: t("상세 갱신에 실패해 마지막 직접 확인값을 유지합니다"),
    usage_seeded_persisted_refresh_failed: t("상세 갱신에 실패해 마지막 직접 확인값을 유지합니다"),
    usage_endpoint_throttled: t("조회가 잦아 공급자가 잠시 제한했습니다. 마지막 확인값을 유지하고 자동으로 다시 조회합니다"),
    usage_refreshing: t("사용량 상세 정보를 갱신하는 중입니다"),
  };
  return labels[code] ?? code;
}

// 지난 시간을 "방금", "3분째", "2시간째"처럼 짧게 적는다. DB의 시간대 없는 값은 UTC다.
export function elapsedLabel(value: unknown, now: Date = new Date()): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(" ", "T")}Z` : value);
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
  if (Number.isNaN(minutes)) return null;
  if (minutes < 1) return t("방금부터");
  if (minutes < 60) return t("{count}분째", { count: minutes });
  return minutes < 1_440 ? t("{count}시간째", { count: Math.floor(minutes / 60) }) : t("{count}일째", { count: Math.floor(minutes / 1_440) });
}

// 마지막으로 있었던 때를 "방금", "3분 전"처럼 짧게 적는다.
export function agoLabel(value: string | null, now: Date = new Date()): string | null {
  const minutes = Math.floor((now.getTime() - Date.parse(value ?? "")) / 60_000);
  if (Number.isNaN(minutes)) return null;
  if (minutes < 1) return t("방금");
  if (minutes < 60) return t("{count}분 전", { count: minutes });
  return minutes < 1_440 ? t("{count}시간 전", { count: Math.floor(minutes / 60) }) : t("{count}일 전", { count: Math.floor(minutes / 1_440) });
}

// 최근 직접 확인값을 안전하게 보존한 Claude fallback은 사용자 quota 초과나 계정 장애가 아니다.
export function isUsageFallbackNotice(code: string | null | undefined): boolean {
  return !!code && [
    "rate_limited",
    "usage_seeded_headers_throttled",
    "usage_seeded_persisted_throttled",
    "usage_seeded_headers_refresh_failed",
    "usage_seeded_persisted_refresh_failed",
    "usage_endpoint_throttled",
    "usage_refreshing",
  ].includes(code);
}

// 같은 공급자의 사용량이 여럿일 때만 구분할 계정 이름을 돌려준다(#119).
export function usageAccountLabel(usage: Json[], item: Json): string | null {
  const shared = usage.filter((other) => other.provider === item.provider).length > 1;
  return shared ? serverLabel(item.account_label) || t("계정 {id}", { id: item.account_id }) : null;
}
