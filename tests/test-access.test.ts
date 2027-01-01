import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createSessionLoader, createWebSession, requireAdmin, requireAuth, requireCsrf, requireNonTemporarySession, type AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createAuthRouter } from "../src/server/routes/auth-routes";
import { createTestAccessEnterRouter, createTestAccessRouter } from "../src/server/routes/test-access-routes";
import { RealtimeHub } from "../src/server/services/realtime";
import { TestAccessService } from "../src/server/services/test-access";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const item of cleanup.splice(0).reverse()) await item(); });

// 실제 HTTP 서버와 실시간 연결, SQLite로 시험 접속을 만든다. 다른 채팅과 관리자 기능도 함께 둔다.
async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-test-access-"));
  const config = { rootDir: root, homeDir: root, dataDir: root, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", allowedRoots: [root], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } } as unknown as AppConfig;
  const database = openDatabase(config); const app = express(); const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  const admin = Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('admin', 'x', 'admin')").run().lastInsertRowid);
  database.prepare("INSERT INTO projects(name, path) VALUES ('비밀', '/secret')").run(); database.prepare("INSERT INTO chats(project_id, provider, tmux_name, title) VALUES (1, 'claude', 'other', '남의 채팅')").run();
  const hub = new RealtimeHub(server, database); const discarded: number[] = []; const alarms: string[] = []; const viewed: number[] = [];
  const access = new TestAccessService({ database, config, disconnect: () => hub.sweepAuthorization(), discard: async (id) => { discarded.push(id); }, notify: (_key, text) => alarms.push(text) });
  hub.setTestAccess(access); hub.setBrowserHandlers({ view: (id) => viewed.push(id), unview: () => undefined, frameSeen: () => undefined, input: () => undefined, mirror: () => undefined, mirrorSeen: () => undefined, shot: () => undefined, reframe: () => undefined });
  app.use(express.json()); app.use(createSessionLoader(database)); app.use(access.guard); app.use("/api/auth", createAuthRouter(database, config)); app.use("/api", createTestAccessEnterRouter(access)); app.use("/api", requireAuth, requireCsrf);
  const who = (request: AuthenticatedRequest, response: express.Response): void => { response.json({ role: request.authUser!.role }); };
  app.get(["/api/chats", "/api/projects", "/api/providers/capabilities"], who);
  app.post("/api/chats/:id/browser/:name", requireAdmin, requireNonTemporarySession, who); app.get("/api/chats/:id", who); app.get("/api/system", who); app.post("/api/chats/:id/start", requireAdmin, who); app.use("/api", createTestAccessRouter(access));
  cleanup.push(() => { hub.close(); server.closeAllConnections(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; const secret = crypto.randomBytes(32).toString("base64url"); const verifier = crypto.createHash("sha256").update(secret).digest("hex");
  const enter = (value = secret): Promise<Response> => fetch(`${base}/api/test-access/enter`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "phone" }, body: JSON.stringify({ secret: value }) });
  let cookie = ""; let csrf = "";
  const call = (method: string, url: string, body?: unknown, agent = "phone"): Promise<Response> => fetch(`${base}${url}`, { method, headers: { cookie, "x-csrf-token": csrf, "user-agent": agent, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  // 켜고, 만들고, 들어간다.
  const start = async () => { await access.setEnabled(true, admin); const made = await access.create(1, verifier); const reply = await enter(); expect(reply.status).toBe(200); cookie = reply.headers.get("set-cookie")!.split(";")[0]; csrf = (await (await call("GET", "/api/auth/me")).json()).csrfToken; return made; };
  const socket = (agent = "phone"): WebSocket => { const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { cookie, "user-agent": agent } }); ws.on("error", () => undefined); cleanup.push(() => ws.terminate()); return ws; };
  const users = (): number => (database.prepare("SELECT COUNT(*) AS count FROM users WHERE temporary_expires_at IS NOT NULL").get() as { count: number }).count;
  return { database, config, access, admin, hub, discarded, alarms, viewed, enter, call, start, socket, users, verifier, secret, base };
}

describe("실기기 시험 접속 (#371)", () => {
  it("켜기 전에는 만들 수 없고, 미리 알린 비밀값으로 5초 안에 한 번만 들어온다", async () => {
    const { access, admin, enter, verifier, users, secret, database } = await setup();
    await expect(access.create(1, verifier)).rejects.toThrow("꺼져 있습니다"); await access.setEnabled(true, admin); expect((await enter()).status).toBe(404); await expect(access.create(1, secret)).rejects.toThrow("지문");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try { await access.create(1, verifier); await vi.advanceTimersByTimeAsync(5_001); } finally { vi.useRealTimers(); }
    expect((await enter()).status).toBe(404); expect(users()).toBe(0);
    // 서버가 바빠 타이머가 늦어도 5초가 지난 접속은 받지 않는다.
    await access.create(1, verifier); const late = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_001); expect((await enter()).status).toBe(404); late.mockRestore();
    await access.create(1, verifier); expect((await enter("x".repeat(43))).status).toBe(404); expect((await enter()).status).toBe(200); expect(users()).toBe(1);
    // 시험마다 같은 번호로 만들기, 접속, 끝내기를 적는다. 들어오지 않고 끝난 것도 남는다.
    await access.finish(access.state().run, "admin"); const logs = database.prepare("SELECT action, target_id AS run FROM audit_logs WHERE action IN ('test_access.create', 'test_access.enter', 'test_access.finish') ORDER BY id").all() as Array<{ action: string; run: string }>;
    expect(logs.map((item) => item.action.split(".")[1])).toEqual(["create", "finish", "create", "finish", "create", "enter", "finish"]); expect(new Set(logs.map((item) => item.run)).size).toBe(3);
    // 비밀값과 지문은 어디에도 적지 않는다.
    expect(JSON.stringify(database.prepare("SELECT * FROM audit_logs").all())).not.toMatch(new RegExp(`${secret}|${verifier}`));
  });

  it("시험용 채팅의 브라우저만 쓰고, 다른 채팅과 설정은 이름도 보지 못한다", async () => {
    const { start, call, database } = await setup(); const { chatId } = await start();
    expect(await (await call("GET", "/api/auth/me")).json()).toMatchObject({ user: { role: "admin", last_chat_id: chatId }, temporary: false });
    expect(await (await call("GET", "/api/chats")).json()).toMatchObject({ chats: [{ id: chatId, title: "실기기 시험" }] }); expect(await (await call("GET", "/api/projects")).json()).toEqual({ projects: [{ id: expect.any(Number), name: "실기기 시험", path: "", projectless: 0, chat_count: 1 }] });
    // 사용자의 목록에는 나오지 않아, 사용자가 시험용 프로젝트에 일을 만들 수 없다.
    expect(database.prepare("SELECT id FROM projects WHERE active = 1").all()).toEqual([{ id: 1 }]); expect(database.prepare("SELECT id FROM chats WHERE origin = 'user'").all()).toEqual([{ id: 1 }]);
    expect((await call("POST", `/api/chats/${chatId}/browser/open`, { url: "https://example.com" })).status).toBe(200);
    // 직접 그린 화면의 그림은 시험용 채팅의 것만 받는다(#376). 이 시험의 서버에는 그 주소가 없어 거르는 곳만 본다.
    expect((await call("GET", `/api/chats/${chatId}/browser/asset/abc_-1`)).status).not.toBe(403);
    for (const url of ["/api/chats/1/browser/asset/abc", `/api/chats/${chatId}/browser/asset/a/b`, `/api/chats/${chatId}/browser/asset/%2e%2e`]) expect((await call("GET", url)).status, url).toBe(403);
    // 화면이 처음 기다리는 정보는 사용자의 것 대신 빈 답을 준다.
    expect(await (await call("GET", "/api/usage")).json()).toEqual({ usage: [] }); expect(await (await call("GET", "/api/system")).json()).toEqual({ latest: null });
    for (const [method, url, body] of [["GET", "/api/chats/1"], ["GET", "/API/chats/1"], ["GET", "/api/computers"], ["GET", "/api/system/"], ["POST", "/api/chats/1/browser/open", { url: "https://example.com" }], ["POST", `/api/chats/${chatId}/start`, {}], ["POST", `/api/chats/${chatId}/browser/attach`, {}], ["POST", `/api/chats/${chatId}/browser/approval`, {}],
      ["PUT", "/api/admin/test-access", { enabled: true }], ["GET", "/api/admin/test-access"], ["POST", "/api/auth/password", {}], ["GET", "/api/auth/sessions"]] as const) {
      expect((await call(method, url, body)).status, `${method} ${url}`).toBe(403);
    }
  });

  it("값을 다시 쓰거나 다른 기기에서 함께 쓰면 바로 끊고 알린다", async () => {
    const first = await setup(); await first.start(); expect((await first.enter()).status).toBe(404); expect([first.users(), first.alarms.length]).toEqual([0, 1]); expect((await first.call("GET", "/api/auth/me")).status).toBe(401);
    // 로그인한 그 브라우저에서 다시 보내도 같다.
    await first.start(); expect((await first.call("POST", "/api/test-access/enter", { secret: first.secret })).status).toBe(404); expect(first.users()).toBe(0);
    const second = await setup(); const { chatId } = await second.start(); const ws = second.socket(); await once(ws, "open"); const gone = once(ws, "close");
    expect((await second.call("GET", "/api/chats", undefined, "other-device")).status).toBe(401); await gone; await vi.waitFor(() => expect([second.users(), second.alarms.length, second.discarded.length]).toEqual([0, 1, 1])); await vi.waitFor(() => expect(second.database.prepare("SELECT id FROM chats WHERE id = ?").get(chatId)).toBeUndefined());
    const third = await setup(); await third.start(); const stolen = third.socket("other-device"); await new Promise((resolve) => { stolen.on("close", resolve); }); expect([third.users(), third.alarms.length]).toEqual([0, 1]);
  });

  it("실시간 연결에서도 시험용 채팅의 브라우저만 다루고, 다른 채팅의 일은 받지 않는다", async () => {
    const { start, socket, hub, viewed } = await setup(); const { chatId } = await start(); const ws = socket(); const got: any[] = []; ws.on("message", (raw) => got.push(JSON.parse(String(raw)))); await once(ws, "open");
    for (const id of [1, chatId]) ws.send(JSON.stringify({ type: "browser_view", chatId: id, width: 400, height: 700, scale: 2 })); await vi.waitFor(() => expect(viewed).toEqual([chatId]));
    ws.send(JSON.stringify({ type: "subscribe_terminal", chatId })); ws.send(JSON.stringify({ type: "terminal_input", chatId, data: "x" })); await vi.waitFor(() => expect(got.filter((item) => item.type === "error")).toHaveLength(3));
    hub.broadcast("chat_updated", { chatId: 1, title: "비밀" }); hub.broadcast("system_metrics", { cpu: 1 }); ws.send(JSON.stringify({ type: "ping" })); await vi.waitFor(() => expect(got.at(-1)).toMatchObject({ type: "pong" })); expect(JSON.stringify(got)).not.toMatch(/chat_updated|system_metrics/);
  });

  it("다시 붙은 화면은 이어 쓰고, 두 화면이 함께 열려 있으면 끊는다", async () => {
    const { start, socket, users, alarms, access, enter, viewed } = await setup(); const { chatId } = await start(); const view = JSON.stringify({ type: "browser_view", chatId, width: 400, height: 700, scale: 2 });
    // 앞 화면이 열려 있는 동안 새 화면은 아무것도 다루지 못하고, 앞 화면이 닫히면 곧바로 이어 쓴다.
    const first = socket(); await once(first, "open"); const again = socket(); await once(again, "open"); again.send(view); await new Promise((resolve) => setTimeout(resolve, 300)); expect(viewed).toEqual([]);
    first.close(); await vi.waitFor(() => expect(viewed).toEqual([chatId]), { timeout: 1_000 }); await new Promise((resolve) => setTimeout(resolve, 3_300)); expect([users(), alarms]).toEqual([1, []]);
    // 회선이 바뀌어 다시 붙은 같은 화면은 앞 연결이 죽은 것을 알 때까지 기다리지 않는다.
    const id = JSON.stringify({ id: crypto.randomUUID(), type: "screen_id" }); again.send(id); const moved = socket(); await once(moved, "open"); moved.send(id); moved.send(view); await vi.waitFor(() => expect(viewed).toHaveLength(2), { timeout: 1_000 }); expect(again.readyState).not.toBe(WebSocket.OPEN);
    // 잠깐 열렸다 닫힌 두 번째 화면 때문에 쓰던 화면을 끊지 않는다.
    const brief = socket(); await once(brief, "open"); brief.close(); await new Promise((resolve) => setTimeout(resolve, 3_300)); expect(users()).toBe(1); expect(moved.readyState).toBe(WebSocket.OPEN);
    const other = socket(); await once(other, "open"); await vi.waitFor(() => expect(users()).toBe(0), { timeout: 5_000 }); expect(alarms).toEqual(["시험 화면이 두 곳에서 열려 끊었습니다."]);
    // 앞 시험의 늦은 끝내기는 다음 시험을 끝내지 않는다. 다른 채팅도 끝내지 못한다.
    const old = await start(); const now = await start(); await access.finish(old.run, { chatId: 1 }); await access.finish(old.run, "admin"); await access.finish(now.run, { chatId: 2 }); await expect(access.create(2, "0".repeat(64))).rejects.toThrow("다른 시험을 하고 있습니다"); expect(access.state().active).toBe(true); await access.finish(now.run, { chatId: 1 }); expect(access.state().active).toBe(false); expect((await enter()).status).toBe(404);
  }, 20_000);

  it("브라우저를 다 지우기 전에는 다음 시험을 시작하지 않고, 시험마다 새 프로젝트를 쓴다", async () => {
    const { start, access, config, database, admin, verifier } = await setup(); const first = await start(); const inner = access as any; let done = (): void => undefined; const order: string[] = [];
    inner.dependencies.discard = () => new Promise<void>((resolve) => { done = () => { order.push("지움"); resolve(); }; });
    const ending = access.finish(first.run, { chatId: 1 }); const next = access.create(1, verifier).then((made) => { order.push("시작"); return made; }); await new Promise((resolve) => setTimeout(resolve, 50)); expect(order).toEqual([]); done(); await ending;
    expect((await next).chatId).not.toBe(first.chatId); expect(order).toEqual(["지움", "시작"]); expect(fs.readdirSync(path.join(config.dataDir, "device-qa"))).toHaveLength(1);
    const off = access.setEnabled(false, admin); await off; await new Promise((resolve) => setTimeout(resolve, 20)); done(); await vi.waitFor(() => expect(database.prepare("SELECT COUNT(*) AS count FROM projects WHERE name = '실기기 시험'").get()).toEqual({ count: 0 }));
    // 지우지 못하면 새 시험을 시작하지 않고, 다음에 다시 지운다.
    // 자동 허용은 시험을 시작한 채팅의 지금 설정을 본다.
    const last = await start(); expect([access.ownerOf(last.chatId), access.ownerOf(1)]).toEqual([1, undefined]); inner.dependencies.discard = () => Promise.reject(new Error("켜져 있음")); await expect(access.finish(last.run, { chatId: 1 })).rejects.toThrow("켜져 있음"); await expect(access.create(1, verifier)).rejects.toThrow("다 지우지 못해");
    inner.dependencies.discard = async () => undefined; await expect(access.create(1, verifier, AbortSignal.abort())).rejects.toThrow("떠나"); await access.create(1, verifier); expect(database.prepare("SELECT COUNT(*) AS count FROM projects WHERE active = 2").get()).toEqual({ count: 1 });
  });

  it("끝내거나, 끄거나, 화면이 닫힌 채로 있거나, 서버가 다시 켜지면 계정이 남지 않는다", async () => {
    const { start, socket, access, users, admin, database, config, call } = await setup(); const made = await start(); expect(await access.finish(made.run, { chatId: 1 })).toMatchObject({ active: false }); expect(users()).toBe(0);
    await start(); await access.setEnabled(false, admin); expect(users()).toBe(0); await start(); expect((await call("POST", "/api/auth/logout", {})).status).toBe(200); expect(users()).toBe(0);
    await start(); new TestAccessService({ database, config, disconnect: () => undefined, discard: async () => undefined, notify: () => undefined }); expect(users()).toBe(0); access.end("끝"); expect(JSON.stringify(database.prepare("SELECT details FROM audit_logs").all())).toContain("서버가 다시 켜져");
    await start(); const ws = socket(); await once(ws, "open"); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try { ws.close(); await new Promise((resolve) => setImmediate(resolve)); for (let turn = 0; turn < 50 && users(); turn += 1) { await new Promise((resolve) => setImmediate(resolve)); await vi.advanceTimersByTimeAsync(1_000); } expect(users()).toBe(0); expect(access.state().last?.reason).toContain("연결이 끊겨"); } finally { vi.useRealTimers(); }
  });
});
