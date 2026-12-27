import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { loadConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { buildMobileWidgetSnapshot, createMobileRouter, formatResetCountdown } from "../src/server/routes/mobile-routes";
import { setProviderEnabled } from "../src/server/services/provider-preferences";
import { FcmNotifier, fcmMessagePayload, fcmTitle } from "../src/server/services/fcm";
import { CredentialVault } from "../src/server/services/credential-vault";
import { FederationPushPoller, remoteChatLink, remotePushMessage, resolveRemoteChatLink } from "../src/server/services/federation-push-poller";
import { PushEventJournal, type PushEventRow } from "../src/server/services/push-event-journal";
import type { UsageRecord } from "../src/shared/types";

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
  delete process.env.WEB_AGENT_MANAGER_DATA_DIR;
});

// 실제 스키마를 쓰는 격리된 모바일 기능 테스트 DB를 만든다.
function createDatabase() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mobile-"));
  process.env.WEB_AGENT_MANAGER_DATA_DIR = dataDir;
  const database = openDatabase(loadConfig());
  cleanup.push(() => database.close());
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return database;
}

// 테스트 사용자와 기본 공급자 계정을 준비한다.
function seedUser(database: ReturnType<typeof createDatabase>): number {
  return Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('mobile-admin', 'hash', 'admin')").run().lastInsertRowid);
}

describe("Android 모바일 API 데이터", () => {
  it("Firebase 설치 ID는 HTTP v1 token이 아닌 fid 대상 필드로 보낸다", () => {
    const payload = fcmMessagePayload("installation-id-123", "테스트", "내용", { eventType: "test" });
    expect(payload.message).toMatchObject({ fid: "installation-id-123", notification: { title: "테스트", body: "내용" } });
    expect(payload.message).not.toHaveProperty("token");
  });

  it("위젯 응답을 사용량과 CPU·메모리의 최소 필드로 축약한다", () => {
    const database = createDatabase();
    const account = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number };
    const usage = [{ provider: "claude", account_id: account.id, monitor_status: "ready", data_status: "fresh", error_code: null, summary: null, used_percent: 37, remaining_percent: 63, reset_at: "18:00", details_json: null, last_checked_at: null, last_success_at: null, keepalive_sent_at: null, keepalive_reason: null }] satisfies UsageRecord[];
    const adapters = [{ id: "claude" as const, usageWindowId: "session", usageWindowLabels: { session: "5시간" } }];
    const snapshot = buildMobileWidgetSnapshot(database, usage, { latest: { timestamp: "2026-08-10T00:00:00.000Z", cpuPercent: 25, memory: { total: 1000, used: 910, available: 650, swapTotal: 0, swapUsed: 0 } } as never, recent: [] }, adapters);
    expect(snapshot.usage[0]).toMatchObject({ provider: "claude", windowLabel: "5시간", usedPercent: 37, remainingPercent: 63 });
    // used(910)는 buff/cache를 포함하므로 회수 가능한 메모리를 뺀 35%여야 한다(#193).
    expect(snapshot.system).toMatchObject({ cpuPercent: 25, memoryUsedPercent: 35 });
  });

  it("위젯은 5시간 창과 남은 초기화 시간(3h 35m)을 우선 보여주고 주간이 95% 이상이면 주간 기준으로 전환한다", () => {
    const database = createDatabase();
    const codexAccount = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'codex' AND is_default = 1").get() as { id: number };
    const nowMs = Date.parse("2026-12-20T06:00:00.000Z");
    const fiveHourReset = new Date(nowMs + (3 * 60 + 35) * 60_000).toISOString();
    const weeklyReset = new Date(nowMs + (2 * 24 + 4) * 3600_000).toISOString();
    const adapters = [{ id: "codex" as const, usageWindowId: "weekly", usageWindowLabels: { primary: "5시간", weekly: "주간" } }];

    const normalUsage = [{
      provider: "codex",
      account_id: codexAccount.id,
      monitor_status: "ready",
      data_status: "fresh",
      error_code: null,
      summary: null,
      used_percent: 80,
      remaining_percent: 20,
      reset_at: weeklyReset,
      details_json: JSON.stringify({
        windows: [
          { id: "primary", label: "5h", usedPercent: 42, remainingPercent: 58, resetAt: fiveHourReset },
          { id: "weekly", label: "Weekly", usedPercent: 80, remainingPercent: 20, resetAt: weeklyReset },
        ],
      }),
      last_checked_at: null,
      last_success_at: null,
      keepalive_sent_at: null,
      keepalive_reason: null,
    }] satisfies UsageRecord[];
    const normalSnapshot = buildMobileWidgetSnapshot(database, normalUsage, { latest: null, recent: [] }, adapters, nowMs);
    expect(normalSnapshot.usage[0]).toMatchObject({
      provider: "codex",
      windowLabel: "5시간",
      usedPercent: 42,
      remainingPercent: 58,
      resetIn: "3h 35m",
    });

    const saturatedUsage = [{
      ...normalUsage[0],
      used_percent: 95,
      remaining_percent: 5,
      details_json: JSON.stringify({
        windows: [
          { id: "primary", label: "5h", usedPercent: 12, remainingPercent: 88, resetAt: fiveHourReset },
          { id: "weekly", label: "Weekly", usedPercent: 95, remainingPercent: 5, resetAt: weeklyReset },
        ],
      }),
    }] satisfies UsageRecord[];
    const saturatedSnapshot = buildMobileWidgetSnapshot(database, saturatedUsage, { latest: null, recent: [] }, adapters, nowMs);
    expect(saturatedSnapshot.usage[0]).toMatchObject({
      provider: "codex",
      windowLabel: "주간",
      usedPercent: 95,
      remainingPercent: 5,
      resetIn: "2d 4h",
    });

    expect(formatResetCountdown(new Date(nowMs + 45 * 60_000).toISOString(), nowMs)).toBe("45m");
    expect(formatResetCountdown(new Date(nowMs + 2 * 3600_000).toISOString(), nowMs)).toBe("2h");
    expect(formatResetCountdown(new Date(nowMs - 60_000).toISOString(), nowMs)).toBeNull();
    // 날짜가 명시된 TUI 주간 리셋 문자열("19:05 on 9 Jul", Grok "August 21, 13:23")은 연도·날짜를 유지해 남은 일·시간을 계산한다(로컬 타임존 독립).
    expect(formatResetCountdown("19:05 on 9 Jul", new Date(2026, 6, 6, 12, 0, 0).getTime())).toBe("3d 7h");
    expect(formatResetCountdown("August 21, 13:23", new Date(2026, 7, 18, 12, 0, 0).getTime())).toBe("3d 1h");

    // 주간 창이 선택됐는데 해당 창의 resetAt이 null이면 다른 창(row.reset_at)의 리셋 시각을 섞지 않는다.
    const weeklyNoReset = [{
      ...normalUsage[0],
      used_percent: 96,
      remaining_percent: 4,
      reset_at: fiveHourReset,
      details_json: JSON.stringify({
        windows: [
          { id: "primary", label: "5h", usedPercent: 12, remainingPercent: 88, resetAt: fiveHourReset },
          { id: "weekly", label: "Weekly", usedPercent: 96, remainingPercent: 4, resetAt: null },
        ],
      }),
    }] satisfies UsageRecord[];
    const weeklyNoResetSnapshot = buildMobileWidgetSnapshot(database, weeklyNoReset, { latest: null, recent: [] }, adapters, nowMs);
    expect(weeklyNoResetSnapshot.usage[0]).toMatchObject({
      provider: "codex",
      windowLabel: "주간",
      usedPercent: 96,
      resetAt: null,
      resetIn: null,
    });

    // Antigravity의 하이픈 포함 5시간 창(gemini-5h / Gemini 5-hour limit)도 주간 95% 미만일 때 5시간 우선으로 선택한다.
    const agyUsage = [{
      ...normalUsage[0],
      provider: "antigravity" as const,
      used_percent: 25,
      remaining_percent: 75,
      reset_at: fiveHourReset,
      details_json: JSON.stringify({
        windows: [
          { id: "gemini-5h", label: "Gemini 5-hour limit", usedPercent: 25, remainingPercent: 75, resetAt: fiveHourReset },
          { id: "gemini-weekly", label: "Gemini weekly limit", usedPercent: 60, remainingPercent: 40, resetAt: weeklyReset },
        ],
      }),
    }] satisfies UsageRecord[];
    const agySnapshot = buildMobileWidgetSnapshot(database, agyUsage, { latest: null, recent: [] }, [{ id: "antigravity", usageWindowId: "gemini-5h", usageWindowLabels: { "gemini-5h": "5시간", "gemini-weekly": "주간" } }], nowMs);
    expect(agySnapshot.usage[0]).toMatchObject({
      provider: "antigravity",
      windowLabel: "5시간",
      usedPercent: 25,
      resetIn: "3h 35m",
    });

    // 설정에서 끈 공급자(grok)는 위젯 응답에서 제외되고, 남은 공급자는 고정 순서(claude→codex→antigravity)로 정렬된다.
    setProviderEnabled(database, "grok", false);
    const grokAccount = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'grok' AND is_default = 1").get() as { id: number };
    const claudeAccount = database.prepare("SELECT id, label FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number; label: string };
    // 같은 공급자에 보조 계정이 있어도 기본 계정(is_default=1)이 먼저 온다.
    const extraClaudeId = Number(
      database.prepare("INSERT INTO agent_accounts (provider, label, slug, config_dir, is_default) VALUES ('claude', '보조 Claude', 'claude-secondary', '/tmp/claude-2', 0)").run().lastInsertRowid,
    );
    const mixed = buildMobileWidgetSnapshot(database, [
      { ...agyUsage[0] },
      { ...normalUsage[0], provider: "grok", account_id: grokAccount.id },
      { ...normalUsage[0], provider: "claude", account_id: extraClaudeId, used_percent: 77 },
      { ...normalUsage[0] },
      { ...normalUsage[0], provider: "claude", account_id: claudeAccount.id, used_percent: 11 },
    ], { latest: null, recent: [] }, [], nowMs);
    expect(mixed.usage.map((row) => row.provider)).toEqual(["claude", "claude", "codex", "antigravity"]);
    expect(mixed.usage[0]).toMatchObject({ provider: "claude", accountLabel: claudeAccount.label, accountName: null });
    expect(mixed.usage[1]).toMatchObject({ provider: "claude", accountLabel: "보조 Claude", accountName: "보조 Claude" });
  });

  it("새 기기의 알림 등록은 최근 본인 확인이 필요하고, 이미 등록한 기기는 그대로 다시 등록한다", async () => {
    const database = createDatabase(); const userId = seedUser(database); const other = Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('other-admin', 'hash', 'admin')").run().lastInsertRowid);
    const fcm = new FcmNotifier(loadConfig(), database, async () => []); const session = { recentReauth: false, userId };
    const app = express(); app.use(express.json());
    app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: session.userId, username: "admin", role: "admin" }; request.recentReauth = session.recentReauth; next(); });
    app.use(createMobileRouter(database, {} as never, {} as never, fcm));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening"); cleanup.push(() => server.close());
    const send = async (token: unknown, method = "POST"): Promise<number> => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mobile/push-token`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) })).status;
    const phone = "phone-firebase-installation-id-1"; const stranger = "stranger-firebase-installation-id";
    expect([await send(phone), await send(undefined), fcm.status().registeredDevices]).toEqual([403, 403, 0]);
    session.recentReauth = true; expect(await send(phone)).toBe(204);
    session.recentReauth = false; expect([await send(` ${phone} `), await send(stranger), fcm.status().registeredDevices]).toEqual([204, 403, 1]);
    // 다른 사용자의 기기를 가져오거나, 해제한 기기를 되살릴 때도 확인한다.
    session.userId = other; expect(await send(phone)).toBe(403);
    session.userId = userId; expect([await send(phone, "DELETE"), await send(phone), fcm.status().registeredDevices]).toEqual([204, 403, 0]);
  });

  it("FCM 토큰을 사용자에게 등록하고 같은 이벤트는 성공 뒤 다시 보내지 않는다", async () => {
    const database = createDatabase();
    const userId = seedUser(database);
    const config = loadConfig();
    config.fcm = { enabled: true };
    const sent: string[][] = [];
    const fcm = new FcmNotifier(config, database, async (tokens) => {
      sent.push(tokens);
      return tokens.map(() => ({ success: true }));
    });
    fcm.registerDevice(userId, "test-fcm-registration-token-1234567890", "Pixel");
    await fcm.notify("event-1", "task_completed", "작업을 마쳤습니다.");
    await fcm.notify("event-1", "task_completed", "작업을 마쳤습니다.");
    expect(sent).toHaveLength(1);
    expect(fcm.status()).toEqual({ enabled: true, projectConfigured: false, registeredDevices: 1 });
  });

  it("FCM 초기화 알림 제목에 5시간·주간 창 구분을 유지한다", async () => {
    const database = createDatabase();
    const userId = seedUser(database);
    const config = loadConfig();
    config.fcm = { enabled: true };
    const sent: Array<{ title: string; body: string }> = [];
    const fcm = new FcmNotifier(config, database, async (_tokens, title, body) => {
      sent.push({ title, body });
      return [{ success: true }];
    });
    fcm.registerDevice(userId, "test-fcm-registration-token-window-title");

    await fcm.notify("event-weekly", "usage_session_reset", "Codex 주간 사용량 초기화가 확인되었습니다.", { title: "Codex 주간 사용량 초기화" });

    expect(sent).toEqual([{ title: "Codex 주간 사용량 초기화", body: "Codex 주간 사용량 초기화가 확인되었습니다." }]);
  });

  it("앱 전용 push 표시가 있으면 그 제목·본문과 채팅 ID를 보낸다(#128)", async () => {
    const database = createDatabase();
    const userId = seedUser(database);
    const config = loadConfig();
    config.fcm = { enabled: true };
    const sent: Array<{ title: string; body: string; data: Record<string, string> }> = [];
    const fcm = new FcmNotifier(config, database, async (_tokens, title, body, data) => {
      sent.push({ title, body, data });
      return [{ success: true }];
    });
    fcm.registerDevice(userId, "test-fcm-registration-token-push-chat");

    await fcm.notify("event-push", "task_completed", "AI 작업이 완료되었습니다.", { push: { title: "#12 · 제목", body: "Codex · 응답", chatId: 12 } });

    expect(sent).toEqual([{ title: "#12 · 제목", body: "Codex · 응답", data: { eventType: "task_completed", eventId: "event-push", chatId: "12" } }]);
  });

  it("Firebase가 폐기한 토큰은 자동 비활성화한다", async () => {
    const database = createDatabase();
    const userId = seedUser(database);
    const config = loadConfig();
    config.fcm = { enabled: true };
    const fcm = new FcmNotifier(config, database, async () => [{ success: false, errorCode: "messaging/registration-token-not-registered" }]);
    fcm.registerDevice(userId, "expired-fcm-registration-token-1234567890");
    await fcm.notify("event-2", "terminal_exited", "터미널이 종료되었습니다.");
    expect(fcm.status().registeredDevices).toBe(0);
    expect(fcmTitle("approval_requested")).toBe("권한 요청");
    expect(fcmTitle("usage_keepalive_exhausted")).toBe("세션 유지 실패");
  });

  it("연결된 컴퓨터의 채팅마다 휴대폰 앱이 받는 12자리 번호를 하나씩 정하고 다시 찾는다(#155)", () => {
    const database = createDatabase(); const userId = seedUser(database);
    const vault = new CredentialVault(database, loadConfig().dataDir);
    for (const id of ["a", "b"]) database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, created_by) VALUES (?, ?, ?, ?, ?)")
      .run(id, id, `https://${id}.example.test`, vault.put("system", id, "federation", "agent-token", "test-token"), userId);
    const link = remoteChatLink(database, "a", 3)!;
    expect(String(link)).toMatch(/^\d{12}$/);
    expect(remoteChatLink(database, "a", 3)).toBe(link);
    expect(remoteChatLink(database, "b", 3)).not.toBe(link);
    expect(resolveRemoteChatLink(database, link)).toEqual({ nodeId: "a", chatId: 3 });
    expect(remoteChatLink(database, "a", undefined)).toBeUndefined();
    database.prepare("DELETE FROM federation_nodes WHERE id = 'a'").run();
    expect(resolveRemoteChatLink(database, link)).toBeNull();
  });

  it("연결된 컴퓨터의 알림에서 채팅 번호를 빼고, 내용을 안 보내는 예전 버전은 알림 종류를 보여준다", () => {
    const event = { seq: 1, event_id: "a", event_type: "task_completed" };
    expect(remotePushMessage("맥미니", { ...event, title: "#42 · 로그인 #3 오류", body: "Codex · 끝" })).toEqual({ title: "맥미니 · 로그인 #3 오류", body: "Codex · 끝" });
    expect(remotePushMessage("맥미니", event)).toEqual({ title: "맥미니 · 작업 완료", body: "내용을 보려면 이 컴퓨터의 WAM을 업데이트하세요." });
  });

  it("원격 WAM의 이벤트를 컴퓨터 이름과 함께 중앙 직접 FCM으로 보내고 일시 실패는 커서에서 재시도한다", async () => {
    const database = createDatabase();
    const userId = seedUser(database);
    const config = loadConfig();
    config.fcm = { enabled: true, projectId: "personal-project" };
    const vault = new CredentialVault(database, config.dataDir);
    const credentialId = vault.put("system", "remote", "federation", "agent-token", "test-token");
    database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, created_by) VALUES ('remote', 'Remote', 'https://remote.example.test', ?, ?)")
      .run(credentialId, userId);
    const journal = new PushEventJournal(database);
    await journal.notify("private-event-id", "approval_requested", "본문", { push: { title: "권한 요청 · #3 · 제목", body: "Claude · npm test", chatId: 3 } });
    expect(journal.list(0)[0]).toMatchObject({ event_type: "approval_requested", title: "권한 요청 · #3 · 제목", body: "Claude · npm test", chat_id: 3 });
    expect(journal.list(0)[0].event_id).toMatch(/^[0-9a-f]{64}$/);
    expect(journal.list(0)[0].event_id).not.toBe("private-event-id");

    let latest = 1;
    let events: PushEventRow[] = [{ seq: 1, event_id: "old", event_type: "test" }];
    const federation = {
      list: () => [{ id: "remote", name: "맥미니" }],
      request: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ latest, events })) }),
    } as never;
    let fail = true;
    const sent: Array<{ title: string; body: string }> = []; const links: string[] = [];
    const fcm = new FcmNotifier(config, database, async (_tokens, title, body, data) => {
      sent.push({ title, body }); links.push(data.chatId!);
      if (fail) { fail = false; return [{ success: false, errorCode: "UNAVAILABLE" }]; }
      return [{ success: true }];
    });
    fcm.registerDevice(userId, "personal-firebase-installation-id-12345");
    const poller = new FederationPushPoller(database, federation, fcm);
    await poller.poll();
    expect(sent).toEqual([]);

    latest = 2;
    events = [{ seq: 2, event_id: "new", event_type: "approval_requested", title: "권한 요청 · #3 · 제목", body: "Claude · npm test", chat_id: 3 }];
    await poller.poll();
    expect((database.prepare("SELECT last_seq FROM federation_push_cursors WHERE node_id = 'remote'").get() as { last_seq: number }).last_seq).toBe(1);
    await poller.poll();
    await poller.poll();
    expect(sent).toEqual([
      { title: "맥미니 · 권한 요청 · 제목", body: "Claude · npm test" },
      { title: "맥미니 · 권한 요청 · 제목", body: "Claude · npm test" },
    ]);
    expect(links).toEqual(["900000000001", "900000000001"]);
    expect((database.prepare("SELECT last_seq FROM federation_push_cursors WHERE node_id = 'remote'").get() as { last_seq: number }).last_seq).toBe(2);
  });
});
