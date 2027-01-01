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
import { readResetCredits } from "../src/shared/reset-credits";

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

// 여러 종류가 함께 있는 응답. type "full"만 실제 응답에서 본 값이고 나머지는 CLI 문구로 짐작한 모양이다.
const KINDS_PAYLOAD = {
  cedar_ember: {
    next_grant_id: "full-january",
    grants: [
      { id: "full-december", type: "full", label: "One full limit reset (December 2026)", resets_left: 1, ends_at: "2026-12-28T00:00:00Z" },
      { id: "fable-1", type: "partial", label: "Fable reset", resets_left: 1, ends_at: "2026-12-25T00:00:00Z" },
      { id: "full-january", type: "full", label: "Two full limit resets (January 2027)", resets_left: 2, ends_at: "2027-01-28T00:00:00Z" },
      { id: "surprise", type: "surprise", label: "Holiday surprise", resets_left: 1 },
    ],
  },
  juniper_tide: { eligible: true, available: true, weekly_resets_at: "2027-01-01T00:00:00Z" },
};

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
    expect(details.rateLimitResetCredits).toMatchObject({ availableCount: 3, expiresAt: "2026-12-20T06:00:00.000Z" });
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
      kinds: [{ id: "full", label: "One full limit reset (December 2026)", count: 1, expiresAt: "2026-12-25T07:59:00.000Z" }],
    });
  });

  it("종류별로 개수와 가장 이른 기한을 나누고, 모르는 종류는 받은 이름 그대로 둔다(#352)", () => {
    expect(parseClaudeResetCredits(KINDS_PAYLOAD)).toEqual({
      availableCount: 5,
      expiresAt: "2026-12-25T00:00:00.000Z",
      kinds: [
        { id: "full", label: "One full limit reset (December 2026)", count: 3, expiresAt: "2026-12-28T00:00:00.000Z",
          // 가장 이른 것은 12월이지만, 고르면 실제로 쓰이는 것은 서버가 차례로 정한 1월 것이다.
          next: { label: "Two full limit resets (January 2027)", expiresAt: "2027-01-28T00:00:00.000Z" } },
        { id: "fable", label: "Fable reset", count: 1, expiresAt: "2026-12-25T00:00:00.000Z" },
        { id: "other:Holiday surprise", label: "Holiday surprise", count: 1, expiresAt: null },
        { id: "weekly_five_hour", label: null, count: 1, expiresAt: "2027-01-01T00:00:00.000Z", limitOnly: true },
      ],
    });
    // 주간 한도를 돌려준다는 표시가 있으면 이름에 Fable이 없어도 전체 초기화로 보지 않는다.
    expect(selectClaudeResetCredit({ cedar_ember: { grants: [{ id: "g", type: "full", gives_back_weekly: true }] } })?.kind?.id).toBe("fable");
  });

  it("고른 종류에서만 고르고, 그 종류가 없으면 아무것도 고르지 않는다(#352)", () => {
    const pick = (kind?: string) => selectClaudeResetCredit(KINDS_PAYLOAD, "first", kind);
    expect(pick()).toMatchObject({ grantId: "full-january", source: "cedar_ember", kind: { id: "full", count: 1 } });
    expect(pick("full")).toMatchObject({ grantId: "full-january" });
    expect(pick("fable")).toMatchObject({ grantId: "fable-1", kind: { id: "fable" } });
    expect(pick("weekly_five_hour")).toMatchObject({ grantId: null, source: "juniper_tide" });
    expect(pick("five_hour")).toMatchObject({ grantId: null, kind: null });
    // 차례인 항목이 다른 종류면 고른 종류에서 가장 먼저 만료되는 것을 쓴다.
    expect(selectClaudeResetCredit({ cedar_ember: { ...KINDS_PAYLOAD.cedar_ember, next_grant_id: "fable-1" } }, "first", "full")?.grantId).toBe("full-december");
  });

  it.each([
    ["고른 종류가 그사이 사라지면", { ...KINDS_PAYLOAD.cedar_ember, grants: KINDS_PAYLOAD.cedar_ember.grants.filter((grant) => grant.id !== "fable-1") }, null, "고른 Claude 초기화권이 더 없습니다. 다른 초기화권은 쓰지 않았습니다."],
    ["서버가 차례가 아니라고 거절하면", KINDS_PAYLOAD.cedar_ember, "notNext", null],
  ])("%s 다른 것을 대신 쓰지 않는다(#352)", async (_name, cedar, outcome, error) => {
    const dir = createClaudeCredentialsDir();
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => init.method === "GET"
      ? { ok: true, status: 200, json: async () => ({ cedar_ember: cedar }) as unknown }
      : { ok: false, status: 409, json: async () => ({ error: { type: "not_next_grant" } }) as unknown });
    const attempt = consumeClaudeResetCredit({ CLAUDE_CONFIG_DIR: dir }, fetcher, { kind: "fable" });
    if (error) await expect(attempt).rejects.toThrow(error);
    else expect((await attempt).outcome).toBe(outcome);
    const posts = fetcher.mock.calls.filter(([, init]) => init.method === "POST").map(([, init]) => JSON.parse(String(init.body)).grant_id);
    expect(posts).toEqual(error ? [] : ["fable-1"]);
  });

  it("확인하는 사이 같은 종류의 다음 차례가 바뀌면 쓰지 않는다(#352)", async () => {
    const dir = createClaudeCredentialsDir(); const { cedar_ember: cedar } = KINDS_PAYLOAD;
    const run = async (nextGrantId: string, confirmed: { label?: string | null; expiresAt: string | null }) => {
      const posts: string[] = [];
      const result = await consumeClaudeResetCredit({ CLAUDE_CONFIG_DIR: dir }, async (_url, init) => {
        if (init.method !== "GET") posts.push(JSON.parse(String(init.body)).grant_id);
        return { ok: true, status: 200, json: async () => init.method === "GET" ? { cedar_ember: { ...cedar, next_grant_id: nextGrantId } } : { status: "ok" } };
      }, { kind: "full", confirmed }).then(({ outcome }) => outcome, (error: Error) => error.message);
      return [result, posts];
    };
    const seen = selectClaudeResetCredit({ cedar_ember: { ...cedar, next_grant_id: "full-january" } }, "first", "full")!.kind!; const confirmed = { label: seen.label, expiresAt: seen.expiresAt };
    expect(await run("full-january", confirmed)).toEqual(["reset", ["full-january"]]);
    expect(await run("full-december", confirmed)).toEqual([expect.stringContaining("Claude 초기화권이 바뀌어 쓰지 않았습니다"), []]);
  });

  it("사용 응답을 받지 못하면 결과를 짐작하지 않고 앞뒤 목록을 전한다(#352)", async () => {
    const dir = createClaudeCredentialsDir();
    const { grants } = KINDS_PAYLOAD.cedar_ember;
    const run = (left: typeof grants) => {
      const usage = [grants, left];
      return consumeClaudeResetCredit({ CLAUDE_CONFIG_DIR: dir }, async (_url, init) => {
        if (init.method !== "GET") throw new Error("시간 초과");
        return { ok: true, status: 200, json: async () => ({ cedar_ember: { grants: usage.shift() } }) };
      }, { kind: "fable" });
    };
    expect(await run(grants.filter((grant) => grant.id !== "fable-1"))).toMatchObject({ outcome: null, used: { id: "fable", label: "Fable reset" }, before: { availableCount: 5 }, after: { availableCount: 4 } });
  });

  it("옛 버전이 저장한 주 1회 초기화를 확인하고 누르면, 그사이 일반 초기화권이 생겨도 주 1회 것만 쓴다(#352)", async () => {
    const dir = createClaudeCredentialsDir(); const juniper = { eligible: true, available: true };
    const [seen] = readResetCredits({ availableCount: 1, expiresAt: null, limitOnly: true })!.kinds!;
    expect(seen).toEqual({ id: "weekly_five_hour", label: null, count: 1, expiresAt: null, limitOnly: true });
    const run = async (usage: object) => {
      const posts: unknown[] = [];
      const result = await consumeClaudeResetCredit({ CLAUDE_CONFIG_DIR: dir }, async (_url, init) => {
        if (init.method !== "GET") posts.push(JSON.parse(String(init.body)).program ?? "weekly");
        return { ok: true, status: 200, json: async () => init.method === "GET" ? usage : { status: "ok" } };
      }, { kind: seen.id, confirmed: { label: seen.label, expiresAt: seen.expiresAt } }).then(({ used }) => used?.id, (error: Error) => error.message);
      return [result, posts];
    };
    const grant = { grants: [{ id: "full-new", type: "full", resets_left: 1 }] };
    expect(await run({ cedar_ember: grant, juniper_tide: juniper })).toEqual(["weekly_five_hour", ["weekly"]]);
    expect(await run({ cedar_ember: grant })).toEqual([expect.stringContaining("다른 초기화권은 쓰지 않았습니다"), []]);
    // 종류를 아는 새 버전의 값은 그대로 읽는다.
    expect(readResetCredits({ availableCount: 0, expiresAt: null, limitOnly: true })).not.toHaveProperty("kinds"); expect(readResetCredits({ availableCount: 1, expiresAt: null })).not.toHaveProperty("kinds");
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

    expect(result).toMatchObject({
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
