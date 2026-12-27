import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consumeClaudeResetCredit,
  parseClaudeOAuthUsage,
  parseClaudeResetCredits,
  selectClaudeResetCredit,
} from "../src/server/providers/claude-usage-collector";

const temporaryDirectories: string[] = [];

function createClaudeCredentialsDir(orgUuid: string | null = "org-1234-uuid"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-claude-reset-credits-"));
  temporaryDirectories.push(dir);
  fs.writeFileSync(
    path.join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "test-token",
        ...(orgUuid ? { organizationUuid: orgUuid } : {}),
      },
    }),
  );
  return dir;
}

afterEach(() => {
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

describe("Claude 초기화권 파싱 및 사용", () => {
  it("cedar_ember 보유 0건(no_grant)과 surface 거부를 구분해 파싱한다", () => {
    expect(parseClaudeResetCredits({
      cedar_ember: { eligible: false, ineligible_reason: "no_grant", grants: [], next_grant_id: null },
      juniper_tide: { eligible: false, ineligible_reason: "not_at_wall", available: false },
    })).toEqual({ availableCount: 0, expiresAt: null });

    expect(parseClaudeResetCredits({
      cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [] },
      juniper_tide: { eligible: false, ineligible_reason: "surface", available: false },
    })).toBeNull();
  });

  it("여러 cedar_ember grant에서 총 잔여량, 가장 이른 만료, 전략별 grant ID를 선택한다", () => {
    const payload = {
      five_hour: { utilization: 100, resets_at: "2026-12-19T14:30:00Z" },
      seven_day: { utilization: 40, resets_at: "2026-12-25T16:00:00Z" },
      cedar_ember: {
        eligible: true,
        next_grant_id: "grant-later",
        grants: [
          { id: "grant-later", status: "available", resets_left: 2, valid_until: "2026-12-28T00:00:00Z" },
          { id: "grant-soon", status: "available", resets_left: 1, expires_at: "2026-12-20T06:00:00Z" },
          { id: "grant-used", status: "redeemed", resets_left: 0, expires_at: "2026-12-19T00:00:00Z" },
        ],
      },
    };
    const first = selectClaudeResetCredit(payload, "first");
    expect(first).toMatchObject({
      credits: { availableCount: 3, expiresAt: "2026-12-20T06:00:00.000Z" },
      grantId: "grant-later",
      source: "cedar_ember",
    });

    const earliest = selectClaudeResetCredit(payload, "earliestExpiry");
    expect(earliest).toMatchObject({
      credits: { availableCount: 3, expiresAt: "2026-12-20T06:00:00.000Z" },
      grantId: "grant-soon",
      source: "cedar_ember",
    });

    const parsed = parseClaudeOAuthUsage(payload);
    const details = JSON.parse(parsed.details_json!);
    expect(details.rateLimitResetCredits).toEqual({ availableCount: 3, expiresAt: "2026-12-20T06:00:00.000Z" });
  });

  it("실측 Anthropic cedar_ember grants의 ends_at 만료 시각을 정확히 파싱한다", () => {
    const realPayload = {
      five_hour: { utilization: 8, resets_at: "2026-12-22T01:20:00+00:00" },
      seven_day: { utilization: 46, resets_at: "2026-12-25T16:00:00+00:00" },
      cedar_ember: {
        eligible: true,
        ineligible_reason: null,
        at_limit: false,
        exhausted: [],
        grants: [
          {
            id: "full-reset-2612",
            label: "One full limit reset (December 2026)",
            resets_total: 1,
            resets_left: 1,
            starts_at: "2026-12-21T19:00:00+00:00",
            ends_at: "2026-12-25T07:59:00+00:00",
            paused: false,
            usable_now: true,
            use_requires_limit: false,
            type: "full",
          },
        ],
        next_grant_id: "full-reset-2612",
        weekly_resets_at: "2026-12-25T16:00:00+00:00",
      },
      juniper_tide: {
        eligible: false,
        ineligible_reason: "not_at_wall",
        available: false,
        weekly_resets_at: null,
      },
    };
    const selection = selectClaudeResetCredit(realPayload, "earliestExpiry");
    expect(selection).toMatchObject({
      credits: { availableCount: 1, expiresAt: "2026-12-25T07:59:00.000Z" },
      grantId: "full-reset-2612",
      creditExpiresAtMs: Date.parse("2026-12-25T07:59:00.000Z"),
      source: "cedar_ember",
    });
    const parsed = parseClaudeOAuthUsage(realPayload);
    expect(JSON.parse(parsed.details_json!).rateLimitResetCredits).toEqual({
      availableCount: 1,
      expiresAt: "2026-12-25T07:59:00.000Z",
    });
  });

  it("cedar_ember가 비어 있고 juniper_tide가 사용 가능하면 1개로 인식한다", () => {
    const selection = selectClaudeResetCredit({
      cedar_ember: { eligible: false, ineligible_reason: "no_grant", grants: [] },
      juniper_tide: { eligible: true, available: true, resets_per_week: 1, weekly_resets_at: "2026-12-25T16:00:00Z" },
    });
    expect(selection).toMatchObject({
      credits: { availableCount: 1, expiresAt: "2026-12-25T16:00:00.000Z" },
      grantId: null,
      source: "juniper_tide",
    });
  });

  it.each(["수동", "만료 임박"] as const)("%s 사용 시 Claude Code와 같은 경로와 본문으로 요청하고 잔여량을 재조회한다", async (mode) => {
    const dir = createClaudeCredentialsDir("org-abc-999");
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    let getCount = 0;
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, body: typeof init.body === "string" ? init.body : undefined });
      if (init.method === "GET") {
        getCount += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cedar_ember: {
              eligible: true,
              grants: getCount === 1
                ? [
                    { id: "grant-1", status: "available", resets_left: 1, valid_until: "2026-12-20T01:00:00Z" },
                    { id: "grant-2", status: "available", resets_left: 1, valid_until: "2026-12-25T01:00:00Z" },
                  ]
                : [{ id: "grant-2", status: "available", resets_left: 1, valid_until: "2026-12-25T01:00:00Z" }],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ status: "ok" }) };
    });

    const result = await consumeClaudeResetCredit(
      { CLAUDE_CONFIG_DIR: dir },
      fetcher,
      mode === "수동" ? undefined : { expiringBefore: new Date("2026-12-20T01:30:00Z") },
    );

    expect(result).toEqual({
      outcome: "reset",
      before: { availableCount: 2, expiresAt: "2026-12-20T01:00:00.000Z" },
      after: { availableCount: 1, expiresAt: "2026-12-25T01:00:00.000Z" },
    });
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST", "GET"]);
    expect(calls[1].url).toBe("https://api.anthropic.com/api/organizations/org-abc-999/reset_rate_limits");
    const body = JSON.parse(calls[1].body!);
    expect(body.program).toBe("cedar_ember");
    expect(body.grant_id).toBe("grant-1");
    expect(typeof body.request_id).toBe("string");
  });

  it("5시간 전용 초기화권은 기존 요청 형식을 유지한다", async () => {
    const dir = createClaudeCredentialsDir();
    // 5시간 전용 초기화권이 한 개 남은 응답을 모의한다.
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => init.method === "GET" ? { juniper_tide: { available: true, eligible: true } } : { status: "ok" },
    }));
    await consumeClaudeResetCredit({ CLAUDE_CONFIG_DIR: dir }, fetcher);
    const [url, init] = fetcher.mock.calls[1];
    expect(url).toBe("https://api.anthropic.com/api/oauth/organizations/org-1234-uuid/reset_rate_limits");
    expect(JSON.parse(String(init.body))).toEqual({ request_id: expect.any(String) });
  });

  it("expiringBefore보다 늦게 만료되는 초기화권만 있으면 자동 사용을 거부한다", async () => {
    const dir = createClaudeCredentialsDir("org-abc-999");
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        cedar_ember: {
          eligible: true,
          grants: [{ id: "grant-later", status: "available", resets_left: 1, valid_until: "2026-12-25T01:00:00Z" }],
        },
      }),
    }));

    await expect(consumeClaudeResetCredit(
      { CLAUDE_CONFIG_DIR: dir },
      fetcher,
      { expiringBefore: new Date("2026-12-20T01:30:00Z") },
    )).rejects.toThrow("곧 만료되는 Claude 초기화권이 없습니다.");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
