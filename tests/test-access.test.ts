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
  const hub = new RealtimeHub(server, database); const released: number[] = []; const alarms: string[] = []; const viewed: number[] = [];
  const access = new TestAccessService({ database, config, disconnect: () => hub.sweepAuthorization(), release: (id) => released.push(id), notify: (_key, text) => alarms.push(text) });
  hub.setTestAccess(access); hub.setBrowserHandlers({ view: (id) => viewed.push(id), unview: () => undefined, frameSeen: () => undefined, input: () => undefined });
  app.use(express.json()); app.use(createSessionLoader(database)); app.use(access.guard); app.use("/api/auth", createAuthRouter(database, config)); app.use("/api", createTestAccessEnterRouter(access)); app.use("/api", requireAuth, requireCsrf);
  const who = (request: AuthenticatedRequest, response: express.Response): void => { response.json({ role: request.authUser!.role }); };
  app.get("/api/chats", (_request, response) => { response.json({ chats: database.prepare("SELECT id, title FROM chats").all() }); });
  app.get("/api/projects", (_request, response) => { response.json({ projects: database.prepare("SELECT id, name FROM projects").all(), defaultPath: root }); });
  app.post("/api/chats/:id/browser/:name", requireAdmin, requireNonTemporarySession, who); app.get("/api/chats/:id", who); app.get("/api/system", who); app.post("/api/chats/:id/start", requireAdmin, who); app.use("/api", createTestAccessRouter(access));
  cleanup.push(() => { hub.close(); server.closeAllConnections(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; const secret = crypto.randomBytes(32).toString("base64url"); const verifier = crypto.createHash("sha256").update(secret).digest("hex");
  const enter = (value = secret): Promise<Response> => fetch(`${base}/api/test-access/enter`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "phone" }, body: JSON.stringify({ secret: value }) });
  let cookie = ""; let csrf = "";
  const call = (method: string, url: string, body?: unknown, agent = "phone"): Promise<Response> => fetch(`${base}${url}`, { method, headers: { cookie, "x-csrf-token": csrf, "user-agent": agent, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  // 켜고, 만들고, 들어간다.
  const start = async () => { access.setEnabled(true, admin); const made = access.create(1, verifier); const reply = await enter(); expect(reply.status).toBe(200); cookie = reply.headers.get("set-cookie")!.split(";")[0]; csrf = (await (await call("GET", "/api/auth/me")).json()).csrfToken; return made; };
  const socket = (agent = "phone"): WebSocket => { const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { cookie, "user-agent": agent } }); ws.on("error", () => undefined); cleanup.push(() => ws.terminate()); return ws; };
  const users = (): number => (database.prepare("SELECT COUNT(*) AS count FROM users WHERE temporary_expires_at IS NOT NULL").get() as { count: number }).count;
  return { database, config, access, admin, hub, released, alarms, viewed, enter, call, start, socket, users, verifier, secret, base };
}

describe("실기기 시험 접속 (#371)", () => {
  it("켜기 전에는 만들 수 없고, 미리 알린 비밀값으로 5초 안에 한 번만 들어온다", async () => {
    const { access, admin, enter, verifier, users, secret, database } = await setup();
    expect(() => access.create(1, verifier)).toThrow("꺼져 있습니다"); access.setEnabled(true, admin); expect((await enter()).status).toBe(404); expect(() => access.create(1, secret)).toThrow("지문");
    access.create(1, verifier); expect((await enter("x".repeat(43))).status).toBe(404); const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5_001); expect((await enter()).status).toBe(404); expect(users()).toBe(0); clock.mockRestore();
    access.create(1, verifier); expect((await enter()).status).toBe(200); expect(users()).toBe(1);
    // 비밀값과 지문은 어디에도 적지 않는다.
    expect(JSON.stringify(database.prepare("SELECT * FROM audit_logs").all())).not.toMatch(new RegExp(`${secret}|${verifier}`));
  });

  it("시험용 채팅의 브라우저만 쓰고, 다른 채팅과 설정은 이름도 보지 못한다", async () => {
    const { start, call } = await setup(); const { chatId } = await start();
    expect(await (await call("GET", "/api/auth/me")).json()).toMatchObject({ user: { role: "admin", last_chat_id: chatId }, temporary: false });
    expect(await (await call("GET", "/api/chats")).json()).toEqual({ chats: [{ id: chatId, title: "실기기 시험" }] }); expect(JSON.stringify(await (await call("GET", "/api/projects")).json())).not.toMatch(/비밀|defaultPath/);
    expect((await call("POST", `/api/chats/${chatId}/browser/open`, { url: "https://example.com" })).status).toBe(200);
    for (const [method, url, body] of [["GET", "/api/chats/1"], ["GET", "/API/chats/1"], ["GET", "/api/system"], ["GET", "/api/system/"], ["POST", "/api/chats/1/browser/open", { url: "https://example.com" }], ["POST", `/api/chats/${chatId}/start`, {}], ["POST", `/api/chats/${chatId}/browser/attach`, {}], ["POST", `/api/chats/${chatId}/browser/approval`, {}],
      ["PUT", "/api/admin/test-access", { enabled: true }], ["GET", "/api/admin/test-access"], ["POST", "/api/auth/password", {}], ["GET", "/api/auth/sessions"], ["POST", `/api/chats/${chatId}/browser/open`, { url: "localhost:3000" }], ["POST", `/api/chats/${chatId}/browser/open`, { url: "http://127.0.0.1:14003" }], ["POST", `/api/chats/${chatId}/browser/open`, { url: "192.168.0.1" }]] as const) {
      expect((await call(method, url, body)).status, `${method} ${url}`).toBe(403);
    }
  });

  it("값을 다시 쓰거나 다른 기기에서 함께 쓰면 바로 끊고 알린다", async () => {
    const first = await setup(); await first.start(); expect((await first.enter()).status).toBe(404); expect([first.users(), first.alarms.length]).toEqual([0, 1]); expect((await first.call("GET", "/api/auth/me")).status).toBe(401);
    const second = await setup(); const { chatId } = await second.start(); const ws = second.socket(); await once(ws, "open"); const gone = once(ws, "close");
    expect((await second.call("GET", "/api/chats", undefined, "other-device")).status).toBe(401); await gone; expect([second.users(), second.alarms.length, second.released]).toEqual([0, 1, [chatId]]);
    const third = await setup(); await third.start(); const stolen = third.socket("other-device"); await new Promise((resolve) => { stolen.on("close", resolve); }); expect([third.users(), third.alarms.length]).toEqual([0, 1]);
  });

  it("실시간 연결에서도 시험용 채팅의 브라우저만 다루고, 다른 채팅의 일은 받지 않는다", async () => {
    const { start, socket, hub, viewed } = await setup(); const { chatId } = await start(); const ws = socket(); const got: any[] = []; ws.on("message", (raw) => got.push(JSON.parse(String(raw)))); await once(ws, "open");
    for (const id of [1, chatId]) ws.send(JSON.stringify({ type: "browser_view", chatId: id, width: 400, height: 700, scale: 2 })); await vi.waitFor(() => expect(viewed).toEqual([chatId]));
    ws.send(JSON.stringify({ type: "subscribe_terminal", chatId })); ws.send(JSON.stringify({ type: "terminal_input", chatId, data: "x" })); await vi.waitFor(() => expect(got.filter((item) => item.type === "error")).toHaveLength(3));
    hub.broadcast("chat_updated", { chatId: 1, title: "비밀" }); hub.broadcast("system_metrics", { cpu: 1 }); hub.broadcast("chat_updated", { chatId }); await vi.waitFor(() => expect(got.at(-1)).toMatchObject({ type: "chat_updated", payload: { chatId } })); expect(JSON.stringify(got)).not.toMatch(/비밀|system_metrics/);
    // 다시 붙으면 앞의 연결은 닫고 하나만 둔다.
    const closed = once(ws, "close"); await once(socket(), "open"); await closed;
  });

  it("끝내거나, 끄거나, 화면이 닫힌 채로 있거나, 서버가 다시 켜지면 계정이 남지 않는다", async () => {
    const { start, socket, access, users, admin, database, config, call } = await setup(); await start(); expect(access.finish("시험을 마쳤습니다.")).toMatchObject({ active: false }); expect(users()).toBe(0);
    await start(); access.setEnabled(false, admin); expect(users()).toBe(0); await start(); expect((await call("POST", "/api/auth/logout", {})).status).toBe(200); expect(users()).toBe(0);
    await start(); new TestAccessService({ database, config, disconnect: () => undefined, release: () => undefined, notify: () => undefined }); expect(users()).toBe(0); access.finish("시험을 마쳤습니다.");
    await start(); const ws = socket(); await once(ws, "open"); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try { ws.close(); await new Promise((resolve) => setImmediate(resolve)); for (let turn = 0; turn < 50 && users(); turn += 1) { await new Promise((resolve) => setImmediate(resolve)); await vi.advanceTimersByTimeAsync(1_000); } expect(users()).toBe(0); expect(access.state().last?.reason).toContain("연결이 끊겨"); } finally { vi.useRealTimers(); }
  });
});
