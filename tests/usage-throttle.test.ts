import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { ProviderAdapter } from "../src/server/providers/provider";
import type { UsageRecord } from "../src/shared/types";
import { openDatabase } from "../src/server/core/database";
import { collectClaudeUsage } from "../src/server/providers/claude-usage-collector";
import { parseRetryAfterMs, UsageThrottledError } from "../src/server/providers/usage-collector";
import { UsageMonitor } from "../src/server/services/usage-monitor";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const cleanup: Array<() => void> = [];

// 테스트가 끝나면 지워지는 임시 폴더를 만든다.
function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-usage-throttle-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// 정상 조회 결과 한 건을 만든다.
function freshRecord(sessionPercent = 30): Partial<UsageRecord> {
  const windows = [
    { id: "session", label: "Current session", usedPercent: sessionPercent, remainingPercent: 100 - sessionPercent, resetAt: "2026-12-22T16:20:00.000Z" },
    { id: "weekly_all", label: "Current week (all models)", usedPercent: 62, remainingPercent: 38, resetAt: "2026-12-25T16:00:00.000Z" },
  ];
  return { provider: "claude", summary: "usage", used_percent: sessionPercent, remaining_percent: 100 - sessionPercent, reset_at: windows[0].resetAt, details_json: JSON.stringify({ windows, activity: [] }), data_status: "fresh", error_code: null };
}

// 마지막 정상 조회가 지정한 분만큼 지난 Claude 계정과 조회기를 만든다. null이면 아직 성공한 적이 없다.
function setup(lastSuccessMinutesAgo: number | null) {
  const database = openDatabase({ dataDir: temporaryDirectory() } as unknown as AppConfig);
  cleanup.push(() => database.close());
  const accountId = (database.prepare("SELECT id FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number }).id;
  const lastSuccessAt = lastSuccessMinutesAgo === null ? null : new Date(NOW.getTime() - lastSuccessMinutesAgo * 60_000).toISOString();
  if (lastSuccessAt) {
    database.prepare(`
      INSERT INTO usage_status(provider, account_id, monitor_status, data_status, summary, used_percent, remaining_percent, reset_at, details_json, last_checked_at, last_success_at)
      VALUES ('claude', ?, 'ready', 'fresh', 'usage', 30, 70, '2026-12-22T16:20:00.000Z', ?, ?, ?)
    `).run(accountId, freshRecord().details_json, lastSuccessAt, lastSuccessAt);
  }
  const collectUsage = vi.fn();
  const adapter = { id: "claude", collectUsage } as unknown as ProviderAdapter;
  const monitor = new UsageMonitor(database, [adapter], { broadcast: vi.fn() } as never, { environment: () => ({}) } as never) as any;
  const fallback = vi.spyOn(monitor, "beginPtyUsageFallback").mockImplementation(() => undefined);
  const state: any = { adapter, account: { id: accountId }, rejectedStreak: 0, busy: false };
  const poll = async (force = false) => {
    monitor.requestUsage(state, force);
    await vi.advanceTimersByTimeAsync(0);
  };
  const status = () => database.prepare("SELECT * FROM usage_status WHERE provider = 'claude'").get() as UsageRecord;
  return { collectUsage, fallback, poll, state, status, lastSuccessAt };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  while (cleanup.length) cleanup.pop()!();
});

describe("Claude 사용량 요청", () => {
  // 가짜 인증 파일과 가짜 응답으로 조회하고 실제로 보낸 요청을 돌려준다.
  async function request(includeResetCredits: boolean, response: Response) {
    const directory = temporaryDirectory();
    fs.writeFileSync(path.join(directory, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test-only" } }));
    const fetchMock = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => response);
    vi.stubGlobal("fetch", fetchMock);
    const result = await collectClaudeUsage({ environment: { CLAUDE_CONFIG_DIR: directory }, includeResetCredits }).catch((error) => error);
    return { url: fetchMock.mock.calls[0][0], userAgent: fetchMock.mock.calls[0][1].headers["User-Agent"], result };
  }
  const payload = () => Response.json({ five_hour: { utilization: 6, resets_at: "2026-12-22T16:20:00Z" } });

  it("평소에는 초기화권 옵션 없이 조회하고 필요할 때만 붙인다", async () => {
    const plain = await request(false, payload());
    expect(plain.url).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(plain.userAgent).toMatch(/^claude-code\//);
    expect(plain.result.record.used_percent).toBe(6);

    const withCredits = await request(true, payload());
    expect(withCredits.url).toContain("cedar_ember=1");
    expect(withCredits.userAgent).toMatch(/^claude-cli\//);
  });

  it("429를 대기 시간이 담긴 요청 제한 오류로 구분한다", async () => {
    const { result } = await request(false, new Response("{}", { status: 429, headers: { "retry-after": "180" } }));
    expect(result).toBeInstanceOf(UsageThrottledError);
    expect(result.retryAfterMs).toBe(180_000);
    const other = await request(false, new Response("{}", { status: 401 }));
    expect(other.result).not.toBeInstanceOf(UsageThrottledError);
  });

  it("Retry-After의 초·날짜 형식을 읽고 잘못된 값은 무시한다", () => {
    expect(parseRetryAfterMs("90")).toBe(90_000);
    expect(parseRetryAfterMs("Tue, 22 Dec 2026 12:02:00 GMT", NOW.getTime())).toBe(120_000);
    for (const value of [null, "", "soon", "-5"]) expect(parseRetryAfterMs(value)).toBeNull();
  });
});

describe("요청 제한 중 사용량 표시와 재조회", () => {
  it("잠깐 거절되면 마지막 정상 값을 그대로 보여주고 CLI로 다시 묻지 않는다", async () => {
    const { collectUsage, fallback, poll, status, lastSuccessAt } = setup(2);
    collectUsage.mockRejectedValue(new UsageThrottledError("HTTP 429", null));
    await poll();
    expect(fallback).not.toHaveBeenCalled();
    expect(status()).toMatchObject({ monitor_status: "ready", data_status: "fresh", error_code: null, used_percent: 30, last_checked_at: lastSuccessAt });
  });

  it("알려준 시간 동안 자동·수동 조회를 모두 쉬고, 지나면 다시 조회해 회복한다", async () => {
    const { collectUsage, poll, state, status } = setup(2);
    collectUsage.mockRejectedValueOnce(new UsageThrottledError("HTTP 429", 5 * 60_000));
    await poll();
    vi.setSystemTime(NOW.getTime() + 4 * 60_000);
    await poll();
    await poll(true);
    expect(collectUsage).toHaveBeenCalledTimes(1);
    expect(status()).toMatchObject({ monitor_status: "ready", error_code: "usage_endpoint_throttled", used_percent: 30 });

    vi.setSystemTime(NOW.getTime() + 5 * 60_000 + 1);
    collectUsage.mockResolvedValue({ record: freshRecord(35), snapshot: "{}" });
    await poll();
    expect(collectUsage).toHaveBeenCalledTimes(2);
    expect(status()).toMatchObject({ data_status: "fresh", error_code: null, used_percent: 35 });
    expect(state.usageThrottledUntil).toBeUndefined();
  });

  it("오래 거절되면 지난 값임을 표시하고 대기 시간을 늘린다", async () => {
    const { collectUsage, poll, state, status } = setup(11);
    collectUsage.mockRejectedValue(new UsageThrottledError("HTTP 429", null));
    await poll();
    expect(status()).toMatchObject({ data_status: "stale", error_code: "usage_endpoint_throttled", used_percent: 30 });
    expect(state.usageThrottledUntil - Date.now()).toBe(2 * 60_000);
    vi.setSystemTime(state.usageThrottledUntil);
    await poll();
    expect(state.usageThrottledUntil - Date.now()).toBe(4 * 60_000);
  });

  it("보여줄 값이 없거나 요청 제한이 아닌 오류면 기존 CLI 조회를 쓴다", async () => {
    const first = setup(null);
    first.collectUsage.mockRejectedValue(new UsageThrottledError("HTTP 429", null));
    await first.poll();
    expect(first.fallback).toHaveBeenCalledTimes(1);
    const other = setup(2);
    other.collectUsage.mockRejectedValue(new Error("HTTP 401"));
    await other.poll();
    expect(other.fallback).toHaveBeenCalledTimes(1);
  });

  it("초기화권은 첫 조회와 그 뒤 1시간마다만 함께 확인한다", async () => {
    const { collectUsage, poll } = setup(2);
    collectUsage.mockResolvedValue({ record: freshRecord(), snapshot: "{}" });
    for (const minute of [0, 1, 59, 60, 61]) {
      vi.setSystemTime(NOW.getTime() + minute * 60_000);
      await poll();
    }
    expect(collectUsage.mock.calls.map(([context]) => context.includeResetCredits)).toEqual([true, false, false, true, false]);
  });
});
