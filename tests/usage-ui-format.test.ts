import { describe, expect, it } from "vitest";
import { formatUsageResetAt, formatUsageResetCountdown, isUsageFallbackNotice, selectSummaryUsageWindow, usageErrorLabel, usageWindows } from "../src/client/lib/format";

describe("사용량 초기화 시각 한국 시간 표시", () => {
  const now = new Date("2026-09-23T04:00:00.000Z");

  it.each([
    ["2026-09-25T04:23:46.615Z", "09월 25일 13:23"],
    ["17:13 on 26 Sep", "09월 26일 17:13"],
    ["Sep 25, 1:23pm (Asia/Seoul)", "09월 25일 13:23"],
    ["September 25, 13:23", "09월 25일 13:23"],
    ["8:00pm (Asia/Seoul)", "09월 23일 20:00"],
  ])("%s를 날짜·시·분으로 통일한다", (value, expected) => {
    expect(formatUsageResetAt(value, now)).toBe(expected);
  });

  it("해석할 수 없는 레거시 문구는 정보 손실 없이 유지한다", () => {
    expect(formatUsageResetAt("다음 결제 주기")).toBe("다음 결제 주기");
  });
});

describe("사용량 fallback UI 의미", () => {
  it.each([
    ["usage_seeded_headers_throttled", "마지막 직접 확인값"],
    ["usage_seeded_persisted_throttled", "마지막 직접 확인값"],
    ["usage_seeded_headers_refresh_failed", "마지막 직접 확인값"],
    ["usage_seeded_persisted_refresh_failed", "마지막 직접 확인값"],
    ["usage_endpoint_throttled", "상세 조회 응답"],
    ["usage_refreshing", "갱신하는 중"],
  ])("%s를 사용자 quota 제한이 아닌 안내로 표시한다", (code, phrase) => {
    expect(isUsageFallbackNotice(code)).toBe(true);
    expect(usageErrorLabel(code)).toContain(phrase);
    expect(usageErrorLabel(code)).not.toMatch(/한도 초과|세션 제한|rate.?limit/i);
  });

  it("인증·파싱 실패는 fallback 안내로 숨기지 않는다", () => {
    expect(isUsageFallbackNotice("auth_required")).toBe(false);
    expect(isUsageFallbackNotice("parse_failed")).toBe(false);
  });
});

describe("사용량 창 주간 → 5시간 순서 통일", () => {
  const ids = (windows: string[]): string[] => usageWindows({ details_json: JSON.stringify({ windows: windows.map((id) => ({ id })) }) }).map((window) => window.id);

  it.each([
    ["Claude 5시간 → 주간을 뒤집는다", ["session", "weekly_all"], ["weekly_all", "session"]],
    ["Claude 모델별 주간 창은 쌍 뒤에 남긴다", ["session", "weekly_all", "weekly_fable"], ["weekly_all", "session", "weekly_fable"]],
    ["Codex 순서는 그대로 둔다", ["weekly", "five_hour"], ["weekly", "five_hour"]],
    ["Antigravity 모델 묶음 순서를 유지한다", ["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"], ["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"]],
    ["묶음별 5시간이 앞서도 묶음 안에서만 뒤집는다", ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"], ["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"]],
    ["주간 창만 있으면 그대로 둔다", ["weekly"], ["weekly"]],
  ])("%s", (_name, input, expected) => {
    expect(ids(input)).toEqual(expected);
  });

  it("잘못된 JSON은 빈 목록으로 돌려준다", () => {
    expect(usageWindows({ details_json: "{" })).toEqual([]);
  });
});

describe("채팅 상단 요약 바 위젯식 사용량·초기화 카운트다운", () => {
  const now = new Date("2026-12-20T15:00:00.000Z");

  it.each([
    ["2026-12-20T15:45:00.000Z", "45m"],
    ["2026-12-20T18:35:00.000Z", "3h 35m"],
    ["2026-12-20T18:00:00.000Z", "3h"],
    ["2026-12-22T19:00:00.000Z", "2d 4h"],
    ["2026-12-20T14:59:00.000Z", null],
  ])("%s의 남은 시간을 %s로 표기한다", (resetAt, expected) => {
    expect(formatUsageResetCountdown(resetAt, now)).toBe(expected);
  });

  it("5시간 창을 우선 표시하고 주간이 95% 이상이면 주간 창으로 전환한다", () => {
    const normal = selectSummaryUsageWindow([
      { id: "gemini-weekly", usedPercent: 44.7, resetAt: "2026-12-26T12:00:00.000Z" },
      { id: "gemini-5h", usedPercent: 25.5, resetAt: "2026-12-20T18:35:00.000Z" },
    ], "gemini-5h");
    expect(normal).toEqual({
      window: { id: "gemini-5h", usedPercent: 25.5, resetAt: "2026-12-20T18:35:00.000Z" },
      isWeeklyFallback: false,
    });

    const capped = selectSummaryUsageWindow([
      { id: "weekly_all", usedPercent: 95, resetAt: "2026-12-25T00:00:00.000Z" },
      { id: "session", usedPercent: 20, resetAt: "2026-12-20T18:35:00.000Z" },
    ], "session");
    expect(capped).toEqual({
      window: { id: "weekly_all", usedPercent: 95, resetAt: "2026-12-25T00:00:00.000Z" },
      isWeeklyFallback: true,
    });
  });
});
