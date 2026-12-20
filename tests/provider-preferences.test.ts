import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { UsageMonitor } from "../src/server/services/usage-monitor";
import { assertProviderEnabled, isProviderEnabled, setProviderEnabled } from "../src/server/services/provider-preferences";
import { createOperationsRouter } from "../src/server/routes/operations-routes";
import { createCliAuthRouter } from "../src/server/routes/cli-auth-routes";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ApprovalService } from "../src/server/services/approval";
import type { SystemMetricsService } from "../src/server/services/system-metrics";
import type { SlackNotifier } from "../src/server/services/slack";
import type { NtfyNotifier } from "../src/server/services/ntfy";
import type { IdleChatReaper } from "../src/server/services/idle-chat-reaper";
import type { RealtimeHub } from "../src/server/services/realtime";
import type { CliAuthManager } from "../src/server/services/cli-auth";

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
  delete process.env.WEB_AGENT_MANAGER_DATA_DIR;
});

// 실제 스키마를 쓰는 격리된 테스트 DB와 계정 서비스를 만든다.
function createDatabase(): { database: AppDatabase; accounts: AgentAccountService } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-provider-pref-"));
  process.env.WEB_AGENT_MANAGER_DATA_DIR = dataDir;
  const config = loadConfig();
  const database = openDatabase(config);
  // 감사 기록의 user_id 외래 키를 맞추기 위해 테스트 요청 사용자(id 1)를 만든다.
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'test', 'admin')").run();
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  cleanup.push(() => { database.close(); });
  return { database, accounts: new AgentAccountService(config, database) };
}

// 지정 역할로 공급자 API를 호출하는 테스트 서버를 띄우고 포트를 돌려준다.
async function listen(router: express.Router, role: "admin" | "user" = "admin", temporary = false): Promise<number> {
  const app = express();
  app.use(express.json());
  app.use((request: any, _response, next) => { request.authUser = { id: 1, username: role, role }; request.authSession = { temporary }; next(); });
  app.use(router);
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    response.status(400).json({ error: error instanceof Error ? error.message : "서버 오류" });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

// 실제 DB와 Claude·Grok 어댑터로 운영 라우터를 만든다. 사용량 재구성 호출 횟수를 함께 돌려준다.
function operationsRouter(database: AppDatabase): { router: express.Router; applied: () => number } {
  let applied = 0;
  const usage = { list: () => [], applyProviderPreferenceChange: () => { applied += 1; } };
  const router = createOperationsRouter(
    database,
    {} as ApprovalService,
    usage as never,
    { snapshot: () => ({ latest: null, recent: [] }) } as unknown as SystemMetricsService,
    { status: () => ({}) } as unknown as SlackNotifier,
    { status: () => ({}) } as unknown as NtfyNotifier,
    [new ClaudeAdapter("", {}), new GrokAdapter()],
    { settings: () => ({ enabled: true, timeoutHours: 24 }) } as unknown as IdleChatReaper,
    async (command) => `${command} 1.0.0`,
  );
  return { router, applied: () => applied };
}

describe("공급자 사용 안 함 설정 (#194)", () => {
  it("끈 공급자는 사용량 조회 대상과 사용량 목록에서 빠진다", () => {
    const { database, accounts } = createDatabase();
    const grokDefault = accounts.monitorTargets("grok");
    expect(grokDefault).toHaveLength(1);
    const claudeDefault = accounts.monitorTargets("claude")[0];
    const insert = database.prepare("INSERT INTO usage_status(provider, account_id, monitor_status, data_status, error_code) VALUES (?, ?, ?, ?, ?)");
    insert.run("claude", claudeDefault.id, "ready", "fresh", null);
    insert.run("grok", grokDefault[0].id, "error", "unavailable", "auth_required");
    const monitor = new UsageMonitor(database, [], { broadcast: () => undefined } as unknown as RealtimeHub, accounts);
    expect(monitor.list().map((row) => row.provider)).toEqual(["claude", "grok"]);

    setProviderEnabled(database, "grok", false);
    expect(isProviderEnabled(database, "grok")).toBe(false);
    expect(accounts.monitorTargets("grok")).toEqual([]);
    expect(accounts.monitorTargets("claude")).toHaveLength(1);
    expect(monitor.list().map((row) => row.provider)).toEqual(["claude"]);
    expect(() => assertProviderEnabled(database, "grok", "Grok")).toThrow("Grok은(는) 사용 안 함으로 꺼 둔 공급자입니다");

    setProviderEnabled(database, "grok", true);
    expect(accounts.monitorTargets("grok")).toHaveLength(1);
    expect(() => assertProviderEnabled(database, "grok", "Grok")).not.toThrow();
  });

  it("관리자가 공급자를 끄고 켜면 목록에 반영되고 사용량 수집을 다시 구성한다", async () => {
    const { database } = createDatabase();
    const { router, applied } = operationsRouter(database);
    const port = await listen(router);
    const base = `http://127.0.0.1:${port}`;
    const enabledMap = async () => Object.fromEntries(((await (await fetch(`${base}/providers`)).json()).providers as Array<{ id: string; enabled: boolean }>).map((item) => [item.id, item.enabled]));
    expect(await enabledMap()).toEqual({ claude: true, grok: true });

    const off = await fetch(`${base}/providers/grok/enabled`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ provider: "grok", enabled: false });
    expect(await enabledMap()).toEqual({ claude: true, grok: false });
    expect(applied()).toBe(1);
    const audit = database.prepare("SELECT action, target_id, details FROM audit_logs WHERE action = 'provider.enabled.update'").all();
    expect(audit).toEqual([{ action: "provider.enabled.update", target_id: "grok", details: JSON.stringify({ enabled: false }) }]);

    // 남은 공급자까지 끄면 새 채팅을 만들 수 없으므로 거부한다.
    const last = await fetch(`${base}/providers/claude/enabled`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    expect(last.status).toBe(400);
    expect((await last.json()).error).toContain("최소 한 개의 공급자");
    expect(await enabledMap()).toEqual({ claude: true, grok: false });

    const on = await fetch(`${base}/providers/grok/enabled`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    expect(on.status).toBe(200);
    expect(await enabledMap()).toEqual({ claude: true, grok: true });
    expect(applied()).toBe(2);

    const invalid = await fetch(`${base}/providers/grok/enabled`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: "no" }) });
    expect(invalid.status).toBe(400);
    const unknown = await fetch(`${base}/providers/unknown/enabled`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    expect(unknown.status).toBe(400);
  });

  it("일반 사용자와 임시 로그인 세션은 공급자 사용 여부를 바꾸지 못한다", async () => {
    const { database } = createDatabase();
    for (const [role, temporary] of [["user", false], ["admin", true]] as const) {
      const { router, applied } = operationsRouter(database);
      const port = await listen(router, role, temporary);
      const response = await fetch(`http://127.0.0.1:${port}/providers/grok/enabled`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
      expect(response.status).toBe(403);
      expect(applied()).toBe(0);
    }
    expect(isProviderEnabled(database, "grok")).toBe(true);
  });

  it("CLI 인증 상태에서 끈 공급자를 빼 인증 창이 자동으로 열리지 않게 한다", async () => {
    const { database } = createDatabase();
    const entry = (provider: string, authenticated: boolean) => ({ provider, accountId: provider === "github" ? null : 1, accountLabel: null, key: provider, installed: true, authenticated, running: false, exitCode: null });
    const manager = { status: async () => ({ providers: [entry("claude", true), entry("grok", false), entry("github", true)] }) } as unknown as CliAuthManager;
    const port = await listen(createCliAuthRouter(database, manager));
    const providersOf = async () => ((await (await fetch(`http://127.0.0.1:${port}/cli-auth`)).json()).providers as Array<{ provider: string }>).map((item) => item.provider);
    expect(await providersOf()).toEqual(["claude", "grok", "github"]);
    setProviderEnabled(database, "grok", false);
    expect(await providersOf()).toEqual(["claude", "github"]);
  });
});
