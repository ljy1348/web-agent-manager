import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { codexAppServerClientVersion, consumeCodexResetCredit, isCodexResetCreditsScreenReady, parseCodexResetCreditConsumeOutcome, parseCodexResetCredits, parseCodexResetCreditsScreen, selectCodexResetCredit } from "../src/server/providers/codex-rate-limits";
import { resetCreditName, resetCreditRefills, spendResetCredit, wasResetCreditSpent } from "../src/shared/reset-credits";

describe("Codex app-server 초기화", () => {
  it("clientInfo 버전이 현재 package 버전과 일치한다", () => {
    const packageVersion = (JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string }).version;
    expect(codexAppServerClientVersion()).toBe(packageVersion);
  });
});

describe("Codex 초기화권 응답 파싱", () => {
  it("잔여 개수와 사용 가능한 초기화권 중 가장 이른 기한을 반환한다", () => {
    const parsed = parseCodexResetCredits({
      id: 1,
      result: {
        rateLimitResetCredits: {
          availableCount: 3,
          credits: [
            { status: "available", expiresAt: 1786555698 },
            { status: "redeemed", expiresAt: 1786000000 },
            { status: "available", expiresAt: 1786469298 },
          ],
        },
      },
    });

    expect(parsed).toEqual({ availableCount: 3, expiresAt: "2026-08-11T17:28:18.000Z", kinds: [{ id: "unnamed", label: null, count: 2, expiresAt: "2026-08-11T17:28:18.000Z" }] });
    // 이름도 종류도 없으면 무엇이 채워지는지 짐작해 적지 않는다.
    expect(resetCreditName({ id: "unnamed", label: null })).toBe("종류를 확인하지 못한 초기화권"); expect(resetCreditRefills("unnamed")).toBe("확인할 수 없음");
  });

  it("상세가 일부 빠졌으면 종류별 개수로 썼다고 판단하지 않고, 마지막 부여형을 쓰면 주 1회 것만 남은 값을 만든다 (#352)", () => {
    const full = { id: "full", label: null, count: 1, expiresAt: null }; const other = { id: "other:B", label: "B", count: 1, expiresAt: null }; const before = { availableCount: 2, expiresAt: null, kinds: [full, other] };
    expect(wasResetCreditSpent(before, { availableCount: 2, expiresAt: null, kinds: [other] }, "full")).toBe(false); expect(wasResetCreditSpent(before, { availableCount: 1, expiresAt: null, kinds: [other] }, "full")).toBe(true); expect(wasResetCreditSpent(before, { availableCount: 1, expiresAt: null, kinds: [full] }, "full")).toBe(false);
    // 상세가 모자란데 고른 종류가 그대로 보이거나, 다른 종류가 줄었을 수 있으면 썼다고 하지 않는다.
    const three = { availableCount: 3, expiresAt: null, kinds: [full, { ...other, count: 2 }] };
    expect(wasResetCreditSpent(three, { availableCount: 2, expiresAt: null, kinds: [full] }, "full")).toBe(false); expect(wasResetCreditSpent(three, { availableCount: 2, expiresAt: null }, "full")).toBe(false); expect(wasResetCreditSpent(three, { availableCount: 2, expiresAt: null, kinds: [other] }, "full")).toBe(false);
    expect(wasResetCreditSpent({ availableCount: 2, expiresAt: null, kinds: [{ ...full, count: 2 }] }, { availableCount: 1, expiresAt: null }, "full")).toBe(true);
    const weekly = { id: "weekly_five_hour", label: null, count: 1, expiresAt: "2027-01-01T00:00:00.000Z", limitOnly: true as const };
    expect(spendResetCredit({ availableCount: 1, expiresAt: null, kinds: [full, weekly] }, "full")).toEqual({ availableCount: 1, expiresAt: weekly.expiresAt, limitOnly: true, kinds: [weekly] });
    expect(spendResetCredit({ availableCount: 1, expiresAt: null, kinds: [full, weekly] }, weekly.id)).toEqual({ availableCount: 1, expiresAt: null, kinds: [full] });
  });

  it("종류별로 나누고, 모르는 종류는 받은 이름 그대로 두며 고른 종류만 쓴다(#352)", async () => {
    const message = { result: { rateLimitResetCredits: { availableCount: 3, credits: [
      { id: "a", resetType: "codexRateLimits", title: "Full reset", status: "available", expiresAt: 900 },
      { id: "b", resetType: "codexRateLimits", title: "Full reset", status: "available", expiresAt: 500 },
      { id: "c", resetType: "unknown", title: "Weekly bonus", status: "available", expiresAt: 100 },
    ] } } };
    expect(parseCodexResetCredits(message)?.kinds).toEqual([
      { id: "full", label: "Full reset", count: 2, expiresAt: "1970-01-01T00:08:20.000Z" },
      { id: "other:Weekly bonus", label: "Weekly bonus", count: 1, expiresAt: "1970-01-01T00:01:40.000Z" },
    ]);
    expect(selectCodexResetCredit(message, "first", "full")?.creditId).toBe("b");

    const methods: string[] = [];
    await expect(consumeCodexResetCredit({}, async (method) => { methods.push(method); return message; }, { kind: "other:Gone" })).rejects.toThrow("고른 Codex 초기화권이 더 없습니다. 다른 초기화권은 쓰지 않았습니다.");
    // 상세 없이 개수만 오면 공급자가 대신 고르게 되므로 쓰지 않는다.
    await expect(consumeCodexResetCredit({}, async (method) => { methods.push(method); return { result: { rateLimitResetCredits: { availableCount: 1, credits: null } } }; }, { kind: "full" })).rejects.toThrow("고른 Codex 초기화권이 더 없습니다.");
    expect(methods).toEqual(["account/rateLimits/read", "account/rateLimits/read"]);
  });

  it("확인한 것과 다른 초기화권을 쓰게 되면 쓰지 않는다(#352)", async () => {
    const credit = (id: string, expiresAt: number) => ({ id, resetType: "codexRateLimits", title: "Full reset", status: "available", expiresAt });
    const run = async (label: string | undefined, expiresAt: string | null, kind?: string) => {
      const posts: unknown[] = []; const lists = [[credit("b", 500), credit("a", 90_000)], [credit("a", 90_000)]];
      const result = await consumeCodexResetCredit({}, async (method, params) => {
        if (method.endsWith("/consume")) { posts.push(params.creditId); return { result: { outcome: "reset" } }; }
        const credits = lists.shift()!; return { result: { rateLimitResetCredits: { availableCount: credits.length, credits } } };
      }, { kind, confirmed: { label, expiresAt } }).then(({ outcome }) => outcome, (error: Error) => error.message);
      return [result, posts];
    };
    const changed = [expect.stringContaining("Codex 초기화권이 바뀌어 쓰지 않았습니다"), []];
    // 조회할 때마다 조금 다르게 오는 기한은 같은 것으로 본다.
    expect(await run("Full reset", "1970-01-01T00:08:00.000Z", "full")).toEqual(["reset", ["b"]]); expect(await run(undefined, "1970-01-01T00:08:20.000Z")).toEqual(["reset", ["b"]]);
    expect(await run("Full reset", "1970-01-02T01:00:00.000Z", "full")).toEqual(changed); expect(await run("Weekly bonus", "1970-01-01T00:08:20.000Z", "full")).toEqual(changed); expect(await run(undefined, null)).toEqual(changed);
  });

  it("상세 목록 없이 개수만 온 응답도 표시할 수 있게 보존한다", () => {
    expect(parseCodexResetCredits({ result: { rateLimitResetCredits: { availableCount: 1, credits: null } } }))
      .toEqual({ availableCount: 1, expiresAt: null });
  });

  it("초기화권 필드가 없거나 개수가 잘못된 응답은 무시한다", () => {
    expect(parseCodexResetCredits({ result: {} })).toBeNull();
    expect(parseCodexResetCredits({ result: { rateLimitResetCredits: { availableCount: -1 } } })).toBeNull();
  });
});

describe("Codex 초기화권 TUI 파싱", () => {
  it("Full reset 상세의 로컬 기한을 ISO 시각으로 변환한다", () => {
    const parsed = parseCodexResetCreditsScreen(`Usage limit resets
1 usage limit reset available.
1. Full reset  Expires 02:28 on 13 Aug 2026.`);

    expect(parsed?.availableCount).toBe(1);
    const expiresAt = new Date(parsed!.expiresAt!);
    expect([expiresAt.getFullYear(), expiresAt.getMonth(), expiresAt.getDate(), expiresAt.getHours(), expiresAt.getMinutes()])
      .toEqual([2026, 7, 13, 2, 28]);
  });

  it("기한 행이 아직 없으면 개수만 보존한다", () => {
    expect(parseCodexResetCreditsScreen("2 usage limit resets available."))
      .toEqual({ availableCount: 2, expiresAt: null });
  });

  it("로딩 중·기한 미표시 화면은 기다리고 Full reset 기한이 그려지면 완료로 본다", () => {
    expect(isCodexResetCreditsScreenReady("Usage limit resets\nChecking your available resets...\nLoading..."))
      .toBe(false);
    expect(isCodexResetCreditsScreenReady("1 usage limit reset available."))
      .toBe(false);
    expect(isCodexResetCreditsScreenReady("1 usage limit reset available.\n1. Full reset Expires 02:28 on 13 Aug 2026."))
      .toBe(true);
    expect(isCodexResetCreditsScreenReady("0 usage limit resets available."))
      .toBe(true);
  });
});

describe("Codex 초기화권 사용", () => {
  it("응답 목록에서 맨 위의 available 초기화권 ID를 선택한다", () => {
    const selected = selectCodexResetCredit({ result: { rateLimitResetCredits: {
      availableCount: 2,
      credits: [
        { id: "redeemed", status: "redeemed", expiresAt: 1 },
        { id: "first", status: "available", expiresAt: 3 },
        { id: "second", status: "available", expiresAt: 2 },
      ],
    } } });

    expect(selected).toMatchObject({
      credits: { availableCount: 2, expiresAt: "1970-01-01T00:00:02.000Z" },
      creditId: "first",
      creditExpiresAt: 3,
    });
  });

  it("만료 임박 자동 사용은 맨 위가 아니라 가장 이른 만료 초기화권을 고른다", () => {
    const selected = selectCodexResetCredit({ result: { rateLimitResetCredits: {
      availableCount: 2,
      credits: [
        { id: "redeemed", status: "redeemed", expiresAt: 1 },
        { id: "first", status: "available", expiresAt: 3 },
        { id: "second", status: "available", expiresAt: 2 },
      ],
    } } }, "earliestExpiry");

    expect(selected?.creditId).toBe("second");
    expect(selected?.creditExpiresAt).toBe(2);
  });

  it("상세 목록이 없으면 backend의 다음 사용 가능 권리 선택을 사용한다", () => {
    expect(selectCodexResetCredit({ result: { rateLimitResetCredits: { availableCount: 1, credits: null } } }))
      .toEqual({ credits: { availableCount: 1, expiresAt: null }, creditId: null, creditExpiresAt: null, kind: null });
  });

  it("허용된 사용 결과만 파싱한다", () => {
    expect(parseCodexResetCreditConsumeOutcome({ result: { outcome: "reset" } })).toBe("reset");
    expect(parseCodexResetCreditConsumeOutcome({ result: { outcome: "unknown" } })).toBeNull();
  });

  it("맨 위 ID와 멱등성 키로 사용한 뒤 잔여량을 다시 읽는다", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const responses = [
      { result: { rateLimitResetCredits: { availableCount: 2, credits: [{ id: "first", status: "available", expiresAt: 100 }, { id: "second", status: "available", expiresAt: 200 }] } } },
      { result: { outcome: "reset" } },
      { result: { rateLimitResetCredits: { availableCount: 1, credits: [{ id: "second", status: "available", expiresAt: 200 }] } } },
    ];
    const result = await consumeCodexResetCredit({}, async (method, params) => {
      calls.push({ method, params });
      return responses.shift() ?? null;
    });

    expect(calls.map((call) => call.method)).toEqual([
      "account/rateLimits/read",
      "account/rateLimitResetCredit/consume",
      "account/rateLimits/read",
    ]);
    expect(calls[1].params.creditId).toBe("first");
    expect(calls[1].params.idempotencyKey).toEqual(expect.any(String));
    expect(result).toMatchObject({
      outcome: "reset",
      used: { id: "unnamed" },
      before: { availableCount: 2, expiresAt: "1970-01-01T00:01:40.000Z" },
      after: { availableCount: 1, expiresAt: "1970-01-01T00:03:20.000Z" },
    });
  });

  it("expiringBefore를 주면 그 시각 전에 만료되는 가장 이른 초기화권 ID로 사용한다", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const responses = [
      { result: { rateLimitResetCredits: { availableCount: 2, credits: [{ id: "late", status: "available", expiresAt: 900 }, { id: "soon", status: "available", expiresAt: 100 }] } } },
      { result: { outcome: "reset" } },
      { result: { rateLimitResetCredits: { availableCount: 1, credits: [{ id: "late", status: "available", expiresAt: 900 }] } } },
    ];
    const result = await consumeCodexResetCredit({}, async (method, params) => {
      calls.push({ method, params });
      return responses.shift() ?? null;
    }, { expiringBefore: new Date(200_000) });

    expect(calls[1].params.creditId).toBe("soon");
    expect(result.outcome).toBe("reset");
  });

  it("expiringBefore보다 늦게 만료되는 초기화권만 있으면 사용하지 않는다", async () => {
    const methods: string[] = [];
    await expect(consumeCodexResetCredit({}, async (method) => {
      methods.push(method);
      return { result: { rateLimitResetCredits: { availableCount: 1, credits: [{ id: "late", status: "available", expiresAt: 900 }] } } };
    }, { expiringBefore: new Date(200_000) })).rejects.toThrow("곧 만료되는 Codex 초기화권이 없습니다.");
    expect(methods).toEqual(["account/rateLimits/read"]);
  });

  it("사용 응답이 유실돼도 잔여량 감소로 성공을 복구한다", async () => {
    const responses = [
      { result: { rateLimitResetCredits: { availableCount: 1, credits: null } } },
      null,
      { result: { rateLimitResetCredits: { availableCount: 0, credits: [] } } },
    ];
    const result = await consumeCodexResetCredit({}, async () => responses.shift() ?? null);

    expect(result.outcome).toBe("reset");
    expect(result.after?.availableCount).toBe(0);
  });
});
