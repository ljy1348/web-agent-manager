import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { ProviderAdapter } from "../src/server/providers/provider";
import type { UsageRecord } from "../src/shared/types";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { UsageMonitor } from "../src/server/services/usage-monitor";
import { UsageResetNotifier } from "../src/server/services/usage-reset-notifier";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { parseAntigravityUsageOutput } from "../src/server/providers/antigravity-usage-collector";

// 인증 안 된 계정을 무작정 폴링하면 codex·claude 모두 로그인·온보딩 화면에 계속 걸려 파싱이
// 안 됐다(실사용 보고). CliAuthManager의 캐시된 인증 여부로 direct poller와 폴백 PTY를 함께 게이트하고,
// 로그인 완료 시 notifyAuthenticated()로 그제서야 poller를 시작한다.

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function prepare(): { database: AppDatabase; accounts: AgentAccountService; accountId: number } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-usage-gate-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = { dataDir, allowedRoots: ["/"], publicUrl: "http://127.0.0.1:4317" } as AppConfig;
  const database = openDatabase(config);
  cleanup.push(() => database.close());
  const accounts = new AgentAccountService(config, database);
  const accountId = accounts.list("claude")[0].id;
  return { database, accounts, accountId };
}

// pty.spawn이 실제로 실행할 무해한 명령(즉시 종료하는 표준 유닉스 유틸)만 주는 스텁 어댑터.
function stubAdapter(): ProviderAdapter {
  return {
    id: "claude",
    usageCommands: [],
    createLaunch: () => ({ command: "sleep", args: ["2"] }),
    createMonitorLaunch: () => ({ command: "sleep", args: ["2"] }),
    parseUsage: () => ({ data_status: "unavailable" as const }),
    collectUsage: async () => ({
      record: {
        provider: "claude",
        data_status: "fresh" as const,
        error_code: null,
        details_json: JSON.stringify({ windows: [] }),
      },
      snapshot: "{}",
    }),
  } as unknown as ProviderAdapter;
}

function readStatus(database: AppDatabase): UsageRecord {
  return database.prepare("SELECT * FROM usage_status WHERE provider = 'claude'").get() as UsageRecord;
}

describe("사용량 폴링의 인증 게이트", () => {
  it("인증 안 된 계정은 PTY를 안 띄우고 auth_required로 표시한다", () => {
    const { database, accounts, accountId } = prepare();
    const monitor = new UsageMonitor(database, [stubAdapter()], { broadcast: vi.fn() } as never, accounts, undefined, () => false);

    monitor.start();

    const status = readStatus(database);
    expect(status.monitor_status).toBe("error");
    expect(status.error_code).toBe("auth_required");
    expect((monitor as unknown as { monitors: Map<string, { terminal?: unknown }> }).monitors.get(`claude:${accountId}`)?.terminal).toBeUndefined();
    monitor.stop();
  });

  it("notifyAuthenticated를 부르면 PTY 없이 direct poller부터 시작한다", async () => {
    const { database, accounts, accountId } = prepare();
    let authenticated = false;
    const monitor = new UsageMonitor(database, [stubAdapter()], { broadcast: vi.fn() } as never, accounts, undefined, () => authenticated);

    monitor.start();
    expect(readStatus(database).error_code).toBe("auth_required");

    authenticated = true;
    monitor.notifyAuthenticated("claude", accountId);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const state = (monitor as unknown as { monitors: Map<string, { terminal?: unknown; timer?: unknown }> }).monitors.get(`claude:${accountId}`);
    expect(state?.timer).toBeDefined();
    expect(state?.terminal).toBeUndefined();
    monitor.stop();
  });

  it("켠 직후 로그인 여부를 모르면 지난 값을 그대로 두고, 확인이 끝나면 그 결과대로 시작한다 (#205)", () => {
    const { database, accounts, accountId } = prepare();
    let authenticated: boolean | undefined;
    const monitor = new UsageMonitor(database, [stubAdapter()], { broadcast: vi.fn() } as never, accounts, undefined, () => authenticated);
    database.prepare("INSERT INTO usage_status(provider, account_id, data_status, used_percent) VALUES ('claude', ?, 'fresh', 42) ON CONFLICT DO UPDATE SET data_status = 'fresh', used_percent = 42, error_code = NULL").run(accountId);
    monitor.start();
    expect(readStatus(database)).toMatchObject({ data_status: "fresh", used_percent: 42, error_code: null });
    authenticated = false; monitor.notifyAuthenticated("claude", accountId);
    expect(readStatus(database).error_code).toBe("auth_required");
    monitor.stop();
  });

  it("전 계정을 조회할 때 나중에 추가한 계정도 재시작 없이 로그인 뒤 조회하고 이름을 함께 준다", () => {
    const { database, accounts } = prepare();
    const signedIn = new Set<number>([accounts.defaultAccount("claude").id]);
    const monitor = new UsageMonitor(database, [stubAdapter()], { broadcast: vi.fn() } as never, accounts, undefined, (_provider, id) => signedIn.has(id));
    monitor.start();
    accounts.setUsageScope("all");
    const added = accounts.create("claude", "회사");
    monitor.applyScopeChange();
    expect(monitor.list().find((row) => row.account_id === added.id)).toMatchObject({ account_label: "회사", error_code: "auth_required" });

    signedIn.add(added.id);
    monitor.notifyAuthenticated("claude", added.id);
    expect(monitor.list().find((row) => row.account_id === added.id)).toMatchObject({ monitor_status: "starting", error_code: null });
    monitor.stop();
  });

  it("조회가 무거운 agy는 쓰지 않는 동안 10분에 한 번만 조회하고, 쓰거나 초기화되면 바로 조회한다 (#382)", () => {
    const { database, accounts } = prepare(); const collectUsage = vi.fn(() => new Promise<never>(() => undefined));
    const adapter = new AntigravityAdapter(); Object.assign(adapter, { collectUsage });
    const monitor = new UsageMonitor(database, [adapter], { broadcast: vi.fn() } as never, accounts, undefined, () => false); monitor.start(); cleanup.push(() => monitor.stop());
    const state = [...(monitor as unknown as { monitors: Map<string, { busy: boolean }> }).monitors.values()][0];
    const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
    // 마지막 성공, 창의 초기화, 채팅의 상태를 정하고 정기 조회가 실제로 나가는지 본다.
    const asks = (row: { checked?: string; resetAt?: string; status?: string }, force = false): boolean => {
      database.prepare("UPDATE usage_status SET data_status = ?, last_success_at = ?, details_json = ?").run(row.status ?? "fresh", row.checked ?? ago(3), JSON.stringify({ windows: [{ resetAt: row.resetAt ?? ago(-60) }] }));
      collectUsage.mockClear(); state.busy = false; (monitor as unknown as { requestUsage(target: unknown, force?: boolean): void }).requestUsage(state, force); return collectUsage.mock.calls.length > 0;
    };
    expect(asks({})).toBe(false);
    expect(asks({}, true)).toBe(true);
    expect(asks({ checked: ago(11) })).toBe(true);
    expect(asks({ resetAt: ago(1) })).toBe(true);
    expect(asks({ status: "stale" })).toBe(true);
    database.exec("INSERT INTO projects(id, name, path) VALUES (1, 'a', '/tmp/a')");
    database.prepare("INSERT INTO chats(project_id, provider, tmux_name, title, updated_at) VALUES (1, 'antigravity', 't1', 'a', ?)").run(ago(5));
    expect(asks({})).toBe(false);
    database.prepare("UPDATE chats SET updated_at = ?").run(ago(1)); expect(asks({})).toBe(true);
    // 채팅을 끝내면 CURRENT_TIMESTAMP 모양("2026-12-31 10:05:00")으로 적힌다.
    database.prepare("UPDATE chats SET updated_at = ?").run(ago(1).slice(0, 19).replace("T", " ")); expect(asks({})).toBe(true);
    database.prepare("UPDATE chats SET updated_at = ?").run(ago(5).slice(0, 19).replace("T", " ")); expect(asks({})).toBe(false);
    database.prepare("UPDATE chats SET updated_at = ?, busy = 1").run(ago(5)); expect(asks({})).toBe(true);
  });

  it("Antigravity는 같은 기간에 낮게 정산된 값도 저장하고 초기화 알림은 보내지 않는다", async () => {
    const { database, accounts } = prepare();
    const adapter = new AntigravityAdapter();
    const notify = vi.fn(async () => undefined);
    const realtime = { broadcast: vi.fn() } as never;
    const monitor = new UsageMonitor(database, [adapter], realtime, accounts, new UsageResetNotifier(database, { notify }, realtime, [adapter]), () => false);
    monitor.start();
    const state = [...(monitor as unknown as { monitors: Map<string, unknown> }).monitors.values()][0];
    const later = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
    const [fiveHour, weekly] = [later(1), later(90)];
    const usage = (weeklyUsed: number, fiveHourUsed: number) => parseAntigravityUsageOutput(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 1 - weeklyUsed / 100, reset_time: weekly },
      { id: "gemini-5h", window: "5h", remaining_fraction: 1 - fiveHourUsed / 100, reset_time: fiveHour },
    ] }] } } }), "");
    const apply = (record: unknown) => (monitor as unknown as { finishUsageRecord(...args: unknown[]): Promise<void> }).finishUsageRecord(state, record, "", "direct");
    await apply(usage(90.7, 4.9));
    await apply(usage(89.2, 3.1));
    expect(monitor.list()[0]).toMatchObject({ used_percent: 3.1, data_status: "fresh", summary: "Gemini Weekly limit: 89.2% used\nGemini 5-hour limit: 3.1% used" });
    expect(notify).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("CLI 업데이트 후 구버전 모델 캐시를 비우고 direct 조회를 유지한다", async () => {
    const { database, accounts } = prepare();
    const monitor = new UsageMonitor(database, [stubAdapter()], { broadcast: vi.fn() } as never, accounts, undefined, () => true);
    monitor.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const internal = monitor as unknown as { monitors: Map<string, { terminal?: { pid: number }; timer?: unknown; modelOptions?: unknown }> };
    const state = [...internal.monitors.values()][0];
    state.modelOptions = { provider: "claude", models: [{ id: "old" }] };

    expect(monitor.restartProviderTerminals("claude")).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(state.modelOptions).toBeUndefined();
    expect(state.timer).toBeDefined();
    expect(state.terminal).toBeUndefined();
    monitor.stop();
  });

  it("끝나지 않는 조회는 제한 시간 뒤 실패로 끝내고 다음 조회를 이어간다 (#321)", async () => {
    vi.useFakeTimers();
    try {
      const { database, accounts } = prepare();
      const collectUsage = vi.fn(() => new Promise<never>(() => undefined));
      const monitor = new UsageMonitor(database, [{ ...stubAdapter(), collectUsage } as unknown as ProviderAdapter], { broadcast: vi.fn() } as never, accounts, undefined, () => true);
      const internal = monitor as unknown as { beginPtyUsageFallback: (state: { busy: boolean }) => void };
      const fallback = vi.spyOn(internal, "beginPtyUsageFallback").mockImplementation((state) => { state.busy = false; });
      monitor.start(); await vi.advanceTimersByTimeAsync(4_000); expect(collectUsage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(130_000);
      expect(fallback).toHaveBeenCalled(); expect(collectUsage.mock.calls.length).toBeGreaterThan(1);
      monitor.stop();
    } finally { vi.useRealTimers(); }
  });

  it("모델 목록 조회가 끝나지 않아도 사용량을 계속 조회하고 새로고침에 답한다", async () => {
    vi.useFakeTimers();
    try {
      const { database, accounts } = prepare();
      const collectUsage = vi.fn(stubAdapter().collectUsage!); const collectModelOptions = vi.fn(() => new Promise<never>(() => undefined));
      const adapter = { ...stubAdapter(), collectUsage, collectModelOptions, parseModelOptions: () => ({ models: [] }), cliVersionCommand: { command: "true" } } as unknown as ProviderAdapter;
      const monitor = new UsageMonitor(database, [adapter], { broadcast: vi.fn() } as never, accounts, undefined, () => true);
      monitor.start(); await vi.advanceTimersByTimeAsync(5_000);
      expect(collectModelOptions).toHaveBeenCalledTimes(1); expect(collectUsage).toHaveBeenCalledTimes(1);
      monitor.refresh("claude"); await vi.advanceTimersByTimeAsync(10); expect(collectUsage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(56_000); expect(collectUsage.mock.calls.length).toBeGreaterThan(2);
      monitor.stop();
    } finally { vi.useRealTimers(); }
  });

  it("멈춘 뒤에는 켠 직후의 조회가 뒤늦게 돌지 않는다", () => {
    vi.useFakeTimers();
    try {
      const { database, accounts } = prepare();
      const monitor = new UsageMonitor(database, [stubAdapter()], { broadcast: vi.fn() } as never, accounts, undefined, () => true);
      const asked = vi.spyOn(monitor as unknown as { requestUsage: () => void }, "requestUsage").mockImplementation(() => undefined);
      monitor.start(); monitor.stop(); vi.advanceTimersByTime(10_000);
      expect(asked).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
