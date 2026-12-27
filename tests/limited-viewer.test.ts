import fs from "node:fs";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { limitViewerToUserChats, type AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createGitRouter } from "../src/server/routes/git-routes";
import { createInstructionRouter } from "../src/server/routes/instruction-routes";
import { createOperationsRouter } from "../src/server/routes/operations-routes";
import { createProjectRouter } from "../src/server/routes/project-routes";
import { RealtimeHub } from "../src/server/services/realtime";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const adapters = [{ id: "claude", displayLabel: "Claude", hasUserContent: () => true }] as never;

// 정식 일반 계정, 테스트 전용 계정, 일회용 코드 손님으로 같은 요청을 보낸다.
async function serve(viewer: "regular" | "test_only" | "guest"): Promise<{ url: string; database: AppDatabase }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-viewer-"));
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (2, 'u', 'x', 'user')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', ?)").run(root);
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, origin) VALUES (1, 1, 'claude', 'c1', 'stopped', '사용자 채팅', 'user'), (2, 1, 'claude', 'c2', 'stopped', '맡긴 작업', 'delegation')").run();
  database.prepare("INSERT INTO approvals(id, provider, chat_id, request_type, request_payload) VALUES ('a1', 'claude', 1, 'permission', '{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"비밀 명령\"}}')").run();
  const app = express();
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: 2, username: "u", role: "user", ...(viewer === "test_only" ? { access_scope: "test_only" as const } : {}) };
    request.authSession = { id: 9, csrfToken: "c", expiresAt: "2999-01-01 00:00:00", temporary: viewer === "guest" };
    next();
  });
  app.use("/chats/:id", limitViewerToUserChats(database));
  app.get("/chats/:id/pr-watch", (_request, response) => { response.json({ watch: "비공개 저장소 PR" }); });
  app.use(createProjectRouter(database, { allowedRoots: [root] } as never, {} as never, adapters, {} as never, { get: () => null } as never));
  app.use(createGitRouter(database), createInstructionRouter(database));
  app.use(createOperationsRouter(database, {} as never, {} as never, {} as never, {} as never, {} as never, [], {} as never));
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }), () => database.close(), () => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, database };
}

describe("임시 손님과 테스트 전용 계정이 볼 수 있는 것", () => {
  it.each(["test_only", "guest"] as const)("%s은 코드·지침·맡긴 작업·승인 내용을 볼 수 없다", async (viewer) => {
    const { url, database } = await serve(viewer);
    for (const route of ["/projects/1/git/diff", "/projects/1/git/review", `/projects/1/git/commit/${"a".repeat(40)}`, "/projects/1/github/pr/1/diff", "/instructions?scope=project&name=CLAUDE.md&projectId=1"]) {
      expect((await fetch(`${url}${route}`)).status, route).toBe(403);
    }
    expect((await fetch(`${url}/chats/1`)).status).toBe(200);
    expect((await fetch(`${url}/chats/1/pr-watch`)).status).toBe(200);
    database.prepare("INSERT INTO agent_tasks(id, chat_id, project_id) VALUES ('t1', 1, 1), ('t2', 2, 1)").run();
    expect((await fetch(`${url}/tasks/t1`)).status).toBe(200);
    expect(await (await fetch(`${url}/tasks/t2`)).json()).toEqual({ error: "작업을 찾을 수 없습니다." });
    for (const route of ["/chats/2", "/chats/2/messages", "/chats/2/pr-watch", "/chats/2/goal", "/chats/%32/limit-handover", "/chats/2.0/pr-watch"]) expect(await (await fetch(`${url}${route}`)).json(), route).toEqual({ error: "채팅을 찾을 수 없습니다." });
    expect(await (await fetch(`${url}/approvals`)).json()).toEqual({ approvals: [] });
  });

  it("정식 일반 계정은 지금까지처럼 본다", async () => {
    const { url } = await serve("regular");
    expect((await fetch(`${url}/chats/2`)).status).toBe(200);
    expect((await fetch(`${url}/chats/2/pr-watch`)).status).toBe(200);
    expect((await fetch(`${url}/instructions?scope=project&name=CLAUDE.md&projectId=1`)).status).toBe(200);
    expect((await (await fetch(`${url}/approvals`)).json() as { approvals: unknown[] }).approvals).toHaveLength(1);
  });

  it.each([["test_only", 0, 0], ["standard", 1, 0], ["standard", 0, 1]] as const)("승인과 대기 요청 알림을 %s·임시 %s 계정에 가려 보낸다", async (scope, temporary, receives) => {
    const server = http.createServer();
    const database = { prepare: () => ({ get: () => ({ id: 2, username: "u", role: "user", access_scope: scope, session_id: 9, expires_at: "2999-01-01 00:00:00",
      temporary_expires_at: temporary ? "2999-01-01 00:00:00" : null, mobile_trusted_device_id: null, mobile_device_active: null, network_access_allowed: 1 }) }) } as unknown as AppDatabase;
    const hub = new RealtimeHub(server, database);
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "web_agent_manager_session=test", origin: `http://127.0.0.1:${port}` } });
    cleanups.push(() => new Promise((resolve) => server.close(resolve)), () => socket.terminate());
    const seen: string[] = []; socket.on("message", (data) => seen.push(JSON.parse(data.toString()).type));
    await once(socket, "open");
    hub.broadcast("approval_requested", { id: "a" }, { skipTemporary: true });
    const last = new Promise<void>((resolve) => socket.on("message", (data) => { if (JSON.parse(data.toString()).type === "끝") resolve(); }));
    hub.broadcast("끝", {}); await last;
    expect(seen.filter((type) => type === "approval_requested")).toHaveLength(receives);
  });
});
