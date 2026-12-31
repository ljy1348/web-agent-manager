import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { consumeClaudeResetCredit, parseClaudeResetCredits } from "../src/server/providers/claude-usage-collector";
import { consumeCodexResetCredit, type CodexResetCreditConsumeOptions } from "../src/server/providers/codex-rate-limits";
import { openDatabase } from "../src/server/core/database";
import { RESET_CREDIT_AUTO_REDEEM_LEAD_MS, UsageMonitor } from "../src/server/services/usage-monitor";

const temporaryDirectories: string[] = [];

// 실제 DB와 가짜 초기화권 사용 함수를 가진 사용량 모니터를 만든다.
function buildMonitor(credits: { availableCount: number; expiresAt: string | null }, provider: "codex" | "claude" = "codex") {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-reset-credit-auto-"));
  temporaryDirectories.push(dataDir);
  const database = openDatabase({ dataDir } as unknown as AppConfig);
  const accountId = (database.prepare("SELECT id FROM agent_accounts WHERE provider = ? AND is_default = 1").get(provider) as { id: number }).id;
  const adapter = { id: provider } as unknown as ProviderAdapter;
  const notifications = { notify: vi.fn(async () => undefined) };
  const monitor = new UsageMonitor(database, [adapter], { broadcast: vi.fn() } as never, { environment: vi.fn(() => ({})) } as never, undefined, undefined, notifications as never);
  const details = JSON.stringify({ windows: [], rateLimitResetCredits: credits });
  database.prepare("INSERT INTO usage_status(provider, account_id, monitor_status, data_status, details_json) VALUES (?, ?, 'ready', 'fresh', ?)").run(provider, accountId, details);
  const state = { adapter, account: { id: accountId } };
  (monitor as any).monitors.set(`${provider}:${accountId}`, state);
  (monitor as any).requestUsage = vi.fn();
  const consume = vi.fn(async () => ({
    outcome: "reset" as const,
    before: { availableCount: credits.availableCount, expiresAt: credits.expiresAt },
    after: { availableCount: credits.availableCount - 1, expiresAt: null },
  }));
  (monitor as any).consumeResetCredit = consume;
  const saved = () => JSON.parse((database.prepare("SELECT details_json FROM usage_status WHERE provider = ? AND account_id = ?").get(provider, accountId) as { details_json: string }).details_json).rateLimitResetCredits;
  return { monitor, state, details, consume, notifications, saved };
}

// 정기 조회가 이 목록을 새로 읽은 것처럼 한다.
function poll(monitor: unknown, state: unknown, details: string): void { (monitor as any).scheduleResetCreditAutoRedeem(state, details, JSON.parse(details).rateLimitResetCredits); }

// 한 종류의 낱개 초기화권. soon은 곧 만료되는 것이다.
interface Credit { id: string; name: string; soon?: boolean }
const SOON = Date.parse("2026-10-05T00:20:00.000Z"); const LATE = Date.parse("2026-11-05T00:00:00.000Z");
const FULL: Credit = { id: "f", name: "Full reset" }; const BONUS: Credit = { id: "b", name: "Weekly bonus", soon: true };

// 진짜 공급자 코드에 정한 응답을 준다. lists는 사용하기 앞뒤로 조회한 목록(null이면 조회 실패, 숫자면 개수만), reply는 사용 요청이 받은 답(null이면 끊김)이다.
function answer(monitor: UsageMonitor, provider: "codex" | "claude", lists: Array<Credit[] | number | null>, reply: "ok" | null): void {
  const next = (): Credit[] | number | null => lists.shift() ?? null;
  if (provider === "codex") {
    (monitor as any).consumeResetCredit = (_environment: object, _requester: undefined, options: CodexResetCreditConsumeOptions) => consumeCodexResetCredit({}, async (method) => {
      if (method.endsWith("/consume")) return reply && { result: { outcome: "reset" } };
      const list = next(); if (list === null) return null;
      return { result: { rateLimitResetCredits: typeof list === "number" ? { availableCount: list, credits: null } : { availableCount: list.length, credits: list.map(({ id, name, soon }) => ({ id, title: name, status: "available", expiresAt: (soon ? SOON : LATE) / 1_000 })) } } };
    }, options);
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-reset-login-")); temporaryDirectories.push(dir);
  fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test", organizationUuid: "org" } }));
  (monitor as any).consumeClaudeResetCredit = (_environment: object, _fetcher: undefined, options: CodexResetCreditConsumeOptions) => consumeClaudeResetCredit({ CLAUDE_CONFIG_DIR: dir }, async (_url, init) => {
    if (init.method !== "GET") { if (!reply) throw new Error("시간 초과"); return { ok: true, status: 200, json: async () => ({ status: "ok" }) }; }
    const list = next(); if (list === null) throw new Error("조회 실패");
    return { ok: true, status: 200, json: async () => ({ cedar_ember: typeof list === "number" ? { resets_left_total: list } : { grants: list.map(({ id, name, soon }) => ({ id, label: name, resets_left: 1, ends_at: new Date(soon ? SOON : LATE).toISOString() })) } }) };
  }, options);
}

afterEach(() => {
  vi.useRealTimers();
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

describe("Codex 초기화권 만료 임박 자동 사용", () => {
  it("가장 이른 만료 30분 전에 만료 임박 초기화권만 골라 자동으로 사용하고 알린다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const expiresAt = "2026-10-05T01:00:00.000Z";
    const { monitor, state, details, consume, notifications } = buildMonitor({ availableCount: 2, expiresAt });

    poll(monitor, state, details);
    // 같은 기한으로 다시 갱신돼도 타이머를 중복으로 잡지 않는다.
    poll(monitor, state, details);

    await vi.advanceTimersByTimeAsync(60 * 60_000 - RESET_CREDIT_AUTO_REDEEM_LEAD_MS - 1_000);
    expect(consume).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(consume).toHaveBeenCalledTimes(1);
    const options = (consume.mock.calls[0] as unknown[])[2] as { expiringBefore: Date };
    // 실시간 재확인 기준은 지금부터 30분+여유 30초 — 만료(30분 시점 기준 30분 뒤)를 포함해야 한다.
    expect(options.expiringBefore.getTime()).toBe(Date.parse(expiresAt) + 30_000);
    expect(notifications.notify).toHaveBeenCalledWith(
      `codex-reset-credit-auto:${state.account.id}:${expiresAt}`,
      "codex_reset_credit_auto_redeemed",
      expect.stringContaining("남은 초기화권 1개"),
      { title: "Codex 초기화권 자동 사용" },
    );
  });

  it("초기화권이 0개가 되거나 기한을 모르면 예약을 취소한다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const { monitor, state, details, consume } = buildMonitor({ availableCount: 1, expiresAt: "2026-10-05T00:10:00.000Z" });

    poll(monitor, state, details);
    poll(monitor, state, JSON.stringify({ windows: [], rateLimitResetCredits: { availableCount: 0, expiresAt: null } }));
    await vi.advanceTimersByTimeAsync(20 * 60_000);

    expect(consume).not.toHaveBeenCalled();
  });

  it("자동 사용이 실패하면 실패 사유를 알린다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const expiresAt = "2026-10-05T00:02:00.000Z";
    const { monitor, state, details, consume, notifications } = buildMonitor({ availableCount: 1, expiresAt });
    consume.mockRejectedValueOnce(new Error("곧 만료되는 Codex 초기화권이 없습니다."));

    // 이미 30분 안쪽이면 바로 시도한다.
    poll(monitor, state, details);
    await vi.advanceTimersByTimeAsync(0);

    expect(consume).toHaveBeenCalledTimes(1);
    expect(notifications.notify).toHaveBeenCalledWith(
      `codex-reset-credit-auto:${state.account.id}:${expiresAt}:failed`,
      "codex_reset_credit_auto_redeem_failed",
      expect.stringContaining("곧 만료되는 Codex 초기화권이 없습니다."),
      { title: "Codex 초기화권 자동 사용" },
    );
  });

  it("모니터를 정리하면 예약된 자동 사용도 취소한다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const { monitor, state, details, consume } = buildMonitor({ availableCount: 1, expiresAt: "2026-10-05T00:10:00.000Z" });
    Object.assign(state, { screen: { dispose: vi.fn() } });

    poll(monitor, state, details);
    (monitor as any).disposeMonitor(state);
    await vi.advanceTimersByTimeAsync(20 * 60_000);

    expect(consume).not.toHaveBeenCalled();
  });

  it("같은 계정을 메인 컴퓨터가 맡고 있으면 쓰지 않고, 메인이 꺼지면 다음 조회 때 대신 쓴다(#207)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const { monitor, state, details, consume, notifications } = buildMonitor({ availableCount: 1, expiresAt: "2026-10-05T00:20:00.000Z" });
    let covered = true;
    monitor.setKeepaliveCoverage(() => covered);

    poll(monitor, state, details);
    await vi.advanceTimersByTimeAsync(0);
    expect(consume).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();

    covered = false;
    poll(monitor, state, details);
    await vi.advanceTimersByTimeAsync(0);
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it("Claude 초기화권도 만료 30분 전에 자동으로 사용하고 알린다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T00:00:00.000Z"));
    const expiresAt = "2026-12-19T01:00:00.000Z";
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-claude-reset-auto-"));
    temporaryDirectories.push(dataDir);
    const database = openDatabase({ dataDir } as unknown as AppConfig);
    const accountId = (database.prepare("SELECT id FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number }).id;
    const adapter = { id: "claude" } as unknown as ProviderAdapter;
    const notifications = { notify: vi.fn(async () => undefined) };
    const monitor = new UsageMonitor(database, [adapter], { broadcast: vi.fn() } as never, { environment: vi.fn(() => ({})) } as never, undefined, undefined, notifications as never);
    const details = JSON.stringify({ windows: [], rateLimitResetCredits: { availableCount: 1, expiresAt } });
    database.prepare("INSERT INTO usage_status(provider, account_id, monitor_status, data_status, details_json) VALUES ('claude', ?, 'ready', 'fresh', ?)").run(accountId, details);
    const state = { adapter, account: { id: accountId } };
    (monitor as any).monitors.set(`claude:${accountId}`, state);
    (monitor as any).requestUsage = vi.fn();
    const consumeClaude = vi.fn(async () => ({
      outcome: "reset" as const,
      before: { availableCount: 1, expiresAt },
      after: { availableCount: 0, expiresAt: null },
      used: { id: "fable", label: "Fable reset", count: 1, expiresAt },
    }));
    (monitor as any).consumeClaudeResetCredit = consumeClaude;

    poll(monitor, state, details);
    await vi.advanceTimersByTimeAsync(60 * 60_000 - RESET_CREDIT_AUTO_REDEEM_LEAD_MS);

    expect(consumeClaude).toHaveBeenCalledTimes(1);
    expect(notifications.notify).toHaveBeenCalledWith(
      `claude-reset-credit-auto:${accountId}:${expiresAt}`,
      "claude_reset_credit_auto_redeemed",
      expect.stringContaining("Claude 초기화권을 자동으로 사용했습니다. 쓴 종류: Fable 사용량 초기화(채워지는 한도: 주간 한도 중 이번 주 Fable로 쓴 만큼). 남은 초기화권 0개."),
      { title: "Claude 초기화권 자동 사용" },
    );
  });

  it("고른 종류를 넘겨 쓰고, 쓰지 못하면 목록을 바로 다시 읽는다(#352)", async () => {
    const { monitor, state, consume, saved } = buildMonitor({ availableCount: 3, expiresAt: null });
    const kind = (id: string, count: number) => ({ id, label: null, count, expiresAt: null });
    // 사용 뒤 잔여량을 다시 읽지 못한 경우: 남은 수를 짐작하지 않고 모른다고 전한다.
    consume.mockResolvedValueOnce({ outcome: "reset", before: { availableCount: 3, expiresAt: null, kinds: [kind("full", 2), kind("fable", 1)] }, after: null, used: kind("fable", 1) } as never);
    const result = await monitor.redeemResetCredit("codex", state.account.id, { kind: "fable" });
    expect((consume.mock.calls[0] as unknown[])[2]).toEqual({ kind: "fable" });
    expect(result).toMatchObject({ outcome: "reset", after: null }); expect(saved()).toMatchObject({ availableCount: 3, expiresAt: null });

    const requestUsage = (monitor as any).requestUsage as ReturnType<typeof vi.fn>;
    requestUsage.mockClear();
    Object.assign(state, { resetCreditsCheckedAt: Date.now() });
    consume.mockResolvedValueOnce({ outcome: "noCredit", before: { availableCount: 2, expiresAt: null }, after: null, used: null } as never);
    await expect(monitor.redeemResetCredit("codex", state.account.id, { kind: "fable" })).rejects.toThrow("다른 초기화권은 쓰지 않았습니다");
    expect(requestUsage).toHaveBeenCalledTimes(1);
    expect((state as any).resetCreditsCheckedAt).toBeUndefined();
  });

  for (const provider of ["codex", "claude"] as const) {
    const bonus = "other:Weekly bonus"; const start = { availableCount: 2, expiresAt: new Date(SOON).toISOString() }; const label = provider === "codex" ? "Codex" : "Claude";

    it.each([
      ["둘 다 그대로면", [FULL, BONUS], 2], ["다른 종류만 줄었으면", [BONUS], 1], ["개수만 와서 어느 것이 줄었는지 모르면", 1, 1],
    ] as Array<[string, Credit[] | number, number]>)(`${label}: 썼다고 답해도 다시 조회한 목록에서 고른 종류가 줄지 않으면 성공으로 알리지 않는다 - %s (#352)`, async (_name, after, left) => {
      const { monitor, state, saved } = buildMonitor(start, provider); answer(monitor, provider, [[FULL, BONUS], after], "ok"); Object.assign(state, { resetCreditsCheckedAt: Date.now() });
      await expect(monitor.redeemResetCredit(provider, state.account.id, { kind: bonus, confirmed: { label: "Weekly bonus", expiresAt: start.expiresAt } })).rejects.toThrow(`${label} 초기화권을 썼는지 확인하지 못했습니다`);
      // 짐작해서 뺀 값이 아니라 다시 조회한 그대로를 남긴다.
      const kinds = typeof after === "number" ? undefined : after.map(({ name }) => name);
      expect(saved().availableCount).toBe(left); expect(saved().kinds?.map((kind: { label: string }) => kind.label)).toEqual(kinds);
      expect((monitor as any).requestUsage).toHaveBeenCalledTimes(1); expect((state as any).resetCreditsCheckedAt).toBeUndefined();
    });

    it(`${label}: 답을 받지 못해도 고른 종류가 줄었으면 쓴 것이고, 답도 목록도 없으면 확인하지 못한 것이다 (#352)`, async () => {
      const { monitor, state, saved } = buildMonitor(start, provider); const use = () => monitor.redeemResetCredit(provider, state.account.id, { kind: bonus });
      answer(monitor, provider, [[FULL, BONUS], null], null); await expect(use()).rejects.toThrow("썼는지 확인하지 못했습니다"); expect(saved()).toMatchObject(start);
      answer(monitor, provider, [[FULL, BONUS], [FULL]], null); expect(await use()).toMatchObject({ outcome: "reset", used: { id: bonus }, after: { availableCount: 1 } });
      expect(saved()).toMatchObject({ availableCount: 1, kinds: [{ label: "Full reset", count: 1 }] });
    });

    it(`${label}: 자동 사용도 같은 기준으로 가려, 확인하지 못했으면 썼다고 알리지 않는다 (#352)`, async () => {
      vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
      const { monitor, state, details, notifications, saved } = buildMonitor(start, provider);
      const run = async (lists: Array<Credit[] | null>): Promise<unknown[]> => {
        answer(monitor, provider, lists, "ok"); notifications.notify.mockClear(); poll(monitor, state, details); await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(notifications.notify).toHaveBeenCalledTimes(1)); return notifications.notify.mock.calls[0] as unknown[];
      };
      const [, failed, reason] = await run([[FULL, BONUS], [FULL, BONUS]]);
      expect(failed).toBe(`${provider}_reset_credit_auto_redeem_failed`); expect(reason).toContain("썼는지 확인하지 못했습니다"); expect(saved().availableCount).toBe(2);
      // 썼다는 답은 받았지만 다시 조회하지 못했으면 남은 수를 지어내지 않는다.
      const [, used, body] = await run([[FULL, BONUS], null]);
      expect(used).toBe(`${provider}_reset_credit_auto_redeemed`); expect(body).toContain("남은 초기화권은 아직 확인하지 못했습니다"); expect(saved().availableCount).toBe(2);
      // 목록을 다시 읽을 때까지 같은 것을 되풀이해 쓰지 않는다. 다시 읽어 남은 것이 있으면 이어서 쓴다.
      notifications.notify.mockClear(); poll(monitor, state, details); await vi.advanceTimersByTimeAsync(0); expect((state as any).resetCreditAutoTimer).toBeUndefined(); expect(notifications.notify).not.toHaveBeenCalled();
      poll(monitor, state, JSON.stringify({ rateLimitResetCredits: { ...saved(), availableCount: 1 } })); expect((state as any).resetCreditAutoTimer).toBeDefined();
    });
  }

  it("예약한 뒤 초기화권이 늘었어도, 쓰기 직전의 목록을 기준으로 되풀이해 쓰지 않는다 (#352)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z")); const expiresAt = "2026-10-05T01:00:00.000Z";
    const { monitor, state, consume, notifications, saved } = buildMonitor({ availableCount: 1, expiresAt }); const list = (availableCount: number) => JSON.stringify({ windows: [], rateLimitResetCredits: { availableCount, expiresAt } });
    const later = async (details: string): Promise<void> => { poll(monitor, state, details); await vi.advanceTimersByTimeAsync(31 * 60_000); };
    poll(monitor, state, list(1)); poll(monitor, state, list(2));
    consume.mockImplementation(async () => ({ outcome: "reset", before: { availableCount: 2, expiresAt }, after: null }) as never);
    await vi.advanceTimersByTimeAsync(31 * 60_000); expect(consume).toHaveBeenCalledTimes(1); expect(notifications.notify).toHaveBeenCalledTimes(1); expect(saved()).toEqual({ availableCount: 2, expiresAt });
    vi.setSystemTime(new Date("2026-10-05T00:31:00.000Z")); await later(list(2)); await later(list(2)); expect(consume).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-10-05T00:32:00.000Z")); await later(list(1)); expect(consume).toHaveBeenCalledTimes(2);
  });

  it("쓰는 동안 정기 조회가 끝나도 새 사용량을 되돌리지 않고, 그때 예약한 것으로 또 쓰지 않는다 (#352)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z")); const expiresAt = "2026-10-05T00:20:00.000Z"; const later = "2026-10-05T00:20:20.000Z";
    for (const polled of [{ availableCount: 2, expiresAt }, { availableCount: 1, expiresAt: later }]) {
      const { monitor, state, details, consume } = buildMonitor({ availableCount: 2, expiresAt }); const row = () => JSON.parse((monitor as any).database.prepare("SELECT details_json FROM usage_status WHERE provider = 'codex'").pluck().get());
      const reread = (): void => { const next = JSON.stringify({ windows: [{ id: "new" }], rateLimitResetCredits: polled }); (monitor as any).database.prepare("UPDATE usage_status SET details_json = ? WHERE provider = 'codex'").run(next); poll(monitor, state, next); };
      consume.mockImplementationOnce(async () => { reread(); return { outcome: "reset", before: { availableCount: 2, expiresAt }, after: null } as never; });
      poll(monitor, state, details); await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(consume).toHaveBeenCalledTimes(1); expect(row()).toEqual({ windows: [{ id: "new" }], rateLimitResetCredits: polled });
      // 목록이 바뀐 것을 본 다음 조회부터 다시 쓴다.
      reread(); await vi.advanceTimersByTimeAsync(0); expect(consume).toHaveBeenCalledTimes(polled.expiresAt === later ? 2 : 1); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    }
  });

  it("초기화권이 빠진 조회나 자릿수만 다른 만료를 새 목록으로 보지 않고, 쓴 것이 만료된 뒤에는 남은 것을 이어서 쓴다 (#352)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z")); const expiresAt = "2026-10-05T00:20:20.000Z";
    const { monitor, state, details, consume, saved } = buildMonitor({ availableCount: 2, expiresAt }); Object.assign(state, { rejectedStreak: 0 }); const windows = [{ id: "weekly", label: "Weekly", usedPercent: 10, remainingPercent: 90, resetAt: "2026-10-09T00:00:00.000Z" }];
    const collect = async (credits?: object): Promise<void> => { await (monitor as any).finishUsageRecord(state, { provider: "codex", summary: "", used_percent: 10, remaining_percent: 90, reset_at: windows[0].resetAt, data_status: "fresh", error_code: null, details_json: JSON.stringify({ windows, ...(credits ? { rateLimitResetCredits: credits } : {}) }) }, "", "direct"); await vi.advanceTimersByTimeAsync(0); };
    consume.mockImplementation(async () => { await collect({ availableCount: 2, expiresAt: "2026-10-05T00:20:00.000Z" }); return { outcome: "reset", before: { availableCount: 2, expiresAt }, after: null } as never; });
    poll(monitor, state, details); await vi.advanceTimersByTimeAsync(0); expect(consume).toHaveBeenCalledTimes(1);
    await collect(); await collect({ availableCount: 2, expiresAt: "2026-10-05T00:20:00.000Z" }); expect(consume).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-10-05T00:21:00.000Z")); await collect({ availableCount: 1, expiresAt: "2026-10-05T00:40:00.000Z" }); expect(consume).toHaveBeenCalledTimes(2); expect(saved()).toMatchObject({ expiresAt: "2026-10-05T00:20:00.000Z" });
  });

  it("손으로 쓴 뒤 사용량을 다시 읽지 못해도, 남은 초기화권의 예약이 이어진다 (#352)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z")); const expiresAt = "2026-10-05T01:00:00.000Z";
    for (const fails of [false, true]) {
      const { monitor, state, details, consume } = buildMonitor({ availableCount: 2, expiresAt }); poll(monitor, state, details);
      consume.mockImplementationOnce(async () => { if (fails) throw new Error("쓰지 못함"); return { outcome: "reset", before: { availableCount: 2, expiresAt }, after: { availableCount: 1, expiresAt } } as never; });
      await monitor.redeemResetCredit("codex").catch(() => undefined); expect(consume).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(31 * 60_000); expect(consume).toHaveBeenCalledTimes(2); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    }
    // 멀리 있는 것을 쓰다 답도 목록도 받지 못했고 개수가 그대로면, 30분 뒤부터 새로 읽은 목록으로 이어서 예약한다.
    const lost = buildMonitor({ availableCount: 2, expiresAt }); lost.consume.mockImplementationOnce(async () => ({ outcome: null, before: { availableCount: 2, expiresAt }, after: null, used: { id: "full", label: null, count: 1, expiresAt: "2026-10-30T00:00:00.000Z" } }) as never);
    await lost.monitor.redeemResetCredit("codex").catch(() => undefined); poll(lost.monitor, lost.state, lost.details); expect((lost.state as any).resetCreditAutoTimer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(31 * 60_000); poll(lost.monitor, lost.state, lost.details); await vi.advanceTimersByTimeAsync(0); expect(lost.consume).toHaveBeenCalledTimes(2); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    // 자동으로 쓰다 실패하면 다음 조회까지 되풀이하지 않는다.
    const { monitor, state, details, consume } = buildMonitor({ availableCount: 1, expiresAt: "2026-10-05T00:10:00.000Z" }); consume.mockRejectedValue(new Error("쓰지 못함"));
    poll(monitor, state, details); await vi.advanceTimersByTimeAsync(60_000); expect(consume).toHaveBeenCalledTimes(1);
  });

  it("쓴 뒤 저장된 사용량을 읽지 못해도 지우지 않고, 쓰는 동안에는 자동 사용 예약을 거둔다 (#352)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z")); const { monitor, state, consume } = buildMonitor({ availableCount: 1, expiresAt: "2026-10-05T01:00:00.000Z" }); const { database } = monitor as any;
    const full = JSON.stringify({ windows: [{ id: "weekly" }], activity: ["Plan"], rateLimitResetCredits: { availableCount: 1, expiresAt: "2026-10-05T01:00:00.000Z" } }); database.prepare("UPDATE usage_status SET details_json = ? WHERE provider = 'codex'").run(full);
    poll(monitor, state, full); expect((state as any).resetCreditAutoTimer).toBeDefined(); const prepare = database.prepare.bind(database); let broken: { mockRestore(): void } | undefined;
    consume.mockImplementationOnce(async () => { expect((state as any).resetCreditAutoTimer).toBeUndefined(); broken = vi.spyOn(database, "prepare").mockImplementation((...given: unknown[]) => { if (String(given[0]).startsWith("SELECT details_json FROM usage_status")) throw new Error("잠시 읽지 못함"); return prepare(...given); }); return { outcome: "reset", before: { availableCount: 1, expiresAt: null }, after: { availableCount: 0, expiresAt: null } } as never; });
    try { expect(await monitor.redeemResetCredit("codex")).toMatchObject({ outcome: "reset" }); } finally { broken?.mockRestore(); }
    expect(prepare("SELECT details_json FROM usage_status WHERE provider = 'codex'").pluck().get()).toBe(full);
    // 저장된 목록이 옛것이므로 바로 다시 읽고, 준 것을 볼 때까지 그것으로 또 쓰지 않는다.
    expect((state as any).resetCreditAutoTimer).toBeUndefined(); expect(state).toMatchObject({ resetCreditsCheckedAt: undefined, resetCreditAutoUsed: { count: 1 } });
  });

  it("초기화권이 바뀔 때마다 다른 번호로, 같은 계정이면 어느 컴퓨터나 같은 번호로 알린다 (#393)", () => {
    const read = (known: boolean): string[] => [0, 1, 2, 1].map((count) => JSON.stringify({ windows: [], rateLimitResetCredits: { availableCount: count, expiresAt: count ? "2026-12-26T01:00:00.000Z" : null, ...(count && known ? { kinds: [{ id: "full", label: null, count, expiresAt: "2026-12-26T01:00:00.000Z" }] } : {}) } }));
    // 한 컴퓨터는 종류를 읽지 못했다.
    const sent = [true, false].map((known) => { const steps = read(known);
      const { monitor, state, notifications } = buildMonitor({ availableCount: 0, expiresAt: null }); (monitor as any).database.prepare("UPDATE usage_status SET account_key = 'same'").run();
      for (let index = 1; index < steps.length; index += 1) (monitor as any).notifyResetCreditsChanged(state, steps[index - 1], steps[index]);
      return (notifications.notify.mock.calls as unknown as Array<[string, string, string, { shared: string }]>).map(([id, , , { shared }]) => ({ id, shared }));
    });
    expect(new Set(sent[0].map(({ id }) => id)).size).toBe(3); expect(new Set(sent[0].map(({ shared }) => shared)).size).toBe(3); expect(sent[1].map(({ shared }) => shared)).toEqual(sent[0].map(({ shared }) => shared));
  });

  it("개수가 같아도 종류가 바뀌면 종류와 채워지는 한도를 알리고, 옛 값과 비교할 때는 알리지 않는다(#352)", () => {
    const { monitor, state, notifications } = buildMonitor({ availableCount: 1, expiresAt: null });
    const expiresAt = new Date(2026, 11, 26, 1, 0).toISOString();
    const details = (kinds?: object[]) => JSON.stringify({ windows: [], rateLimitResetCredits: { availableCount: 1, expiresAt, ...(kinds ? { kinds } : {}) } });
    const full = [{ id: "full", label: null, count: 1, expiresAt }];
    const change = (before: string, after: string): void => (monitor as any).notifyResetCreditsChanged(state, before, after);
    change(details(), details(full));
    change(details(full), details([...full, { id: "weekly_five_hour", label: null, count: 1, expiresAt, limitOnly: true }]));
    expect(notifications.notify).not.toHaveBeenCalled();
    change(details(full), details([{ id: "other:Holiday surprise", label: "Holiday surprise", count: 1, expiresAt }]));
    expect((notifications.notify.mock.calls[0] as unknown[])[2]).toBe("Codex 초기화권이 1개 그대로이고 종류나 기한이 변경되었습니다 · 가장 이른 만료 12월 26일 01:00. Holiday surprise(채워지는 한도: 확인할 수 없음) 1개, 12월 26일 01:00까지.");
  });

  it("계정이 여러 개면 알림에 어느 계정인지와 읽기 쉬운 만료 시각을 적는다 (#222)", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-reset-credit-name-"));
    temporaryDirectories.push(dataDir);
    const database = openDatabase({ dataDir } as unknown as AppConfig);
    const adapter = { id: "claude" } as unknown as ProviderAdapter;
    const notify = vi.fn(async (_eventId: string, _eventType: string, _text: string) => undefined);
    const monitor = new UsageMonitor(database, [adapter], { broadcast: vi.fn() } as never, { environment: vi.fn(() => ({})) } as never, undefined, undefined, { notify } as never);
    const account = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number };
    const credits = (availableCount: number, expiresAt: string | null) => JSON.stringify({ windows: [], rateLimitResetCredits: { availableCount, expiresAt } });
    const change = (): void => (monitor as any).notifyResetCreditsChanged({ adapter, account }, credits(0, null), credits(1, new Date(2026, 11, 26, 1, 0).toISOString()));
    change();
    expect(notify.mock.calls[0][2]).toBe("Claude 초기화권이 0개에서 1개로 변경되었습니다 · 가장 이른 만료 12월 26일 01:00.");
    // 한도에 걸린 동안만 쓸 수 있는 초기화는 새로 받거나 잃은 초기화권처럼 알리지 않는다.
    const weekly = parseClaudeResetCredits({ juniper_tide: { available: true, eligible: true, weekly_resets_at: "2026-12-25T16:00:00Z" } });
    expect(weekly).toMatchObject({ availableCount: 1, expiresAt: "2026-12-25T16:00:00.000Z", limitOnly: true });
    const limited = JSON.stringify({ windows: [], rateLimitResetCredits: weekly });
    (monitor as any).notifyResetCreditsChanged({ adapter, account }, credits(0, null), limited);
    (monitor as any).notifyResetCreditsChanged({ adapter, account }, limited, credits(0, null));
    expect(notify.mock.calls[1][2]).toContain("5시간 한도에 걸린 동안만 쓸 수 있는 주 1회 초기화가 1개");
    expect(notify.mock.calls[2][2]).toContain("한도가 풀렸거나 이미 사용했습니다");
    notify.mockClear();
    database.prepare("INSERT INTO agent_accounts(provider, label, slug, config_dir, is_default) VALUES ('claude', '회사', 'work', ?, 0)").run(dataDir);
    change();
    const { label } = database.prepare("SELECT label FROM agent_accounts WHERE id = ?").get(account.id) as { label: string };
    expect(notify.mock.calls[0][2]).toContain(`Claude '${label}' 계정 초기화권이 0개에서 1개로`);
  });
});
