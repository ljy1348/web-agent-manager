import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { limitViewerToUserChats, limitViewerWorkspace, type AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createFileRouter } from "../src/server/routes/file-routes";
import { createGitRouter } from "../src/server/routes/git-routes";
import { createInstructionRouter } from "../src/server/routes/instruction-routes";
import { createOperationsRouter } from "../src/server/routes/operations-routes";
import { createTokenUsageRouter } from "../src/server/routes/token-usage-routes";
import { createProjectRouter } from "../src/server/routes/project-routes";
import { RealtimeHub } from "../src/server/services/realtime";
import { GitWorkspaceService } from "../src/server/services/git-workspaces";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const adapters = [{ id: "claude", displayLabel: "Claude", hasUserContent: () => true }] as never;

// 정식 일반 계정, 테스트 전용 계정, 일회용 코드 손님으로 같은 요청을 보낸다.
async function serve(viewer: "regular" | "test_only" | "guest", workspaces = false): Promise<{ url: string; database: AppDatabase; root: string; git: (...args: string[]) => unknown }> {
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
  app.use("/projects/:id", limitViewerWorkspace(database));
  app.get("/chats/:id/pr-watch", (_request, response) => { response.json({ watch: "비공개 저장소 PR" }); });
  app.use(createProjectRouter(database, { allowedRoots: [root] } as never, {} as never, adapters, {} as never, { get: () => null } as never));
  app.use(createFileRouter(database), createGitRouter(database, workspaces ? new GitWorkspaceService(database, { dataDir: root } as AppConfig) : undefined), createInstructionRouter(database));
  const latest = { cpuPercent: 1, processes: [{ pid: 7, chat: { title: "맡긴 작업" } }] };
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  git("init", "-q"); fs.writeFileSync(path.join(root, "보통.txt"), "1"); fs.writeFileSync(path.join(root, ".env"), "A=1"); git("commit", "-q", "--allow-empty", "-m", "처음");
  app.use(createTokenUsageRouter({ aggregate: () => ({ rows: ["맡긴 작업"] }) } as never));
  app.use(createOperationsRouter(database, { progress: () => ({}) } as never, { snapshot: () => ({ text: "계정 주소" }) } as never, { snapshot: () => ({ latest, recent: [latest] }) } as never, {} as never, {} as never, [], {} as never));
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }), () => database.close(), () => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, database, root, git };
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

  it.each(["test_only", "guest"] as const)("%s은 맡긴 작업의 이름과 폴더를 사용량·백업·자원·Git 조회로도 볼 수 없다", async (viewer) => {
    const { url } = await serve(viewer);
    const json = async (route: string) => await (await fetch(`${url}${route}`)).json() as Record<string, any>;
    for (const route of ["/token-usage", "/projects/1/session-backups", "/usage/claude/snapshot"]) expect((await fetch(`${url}${route}`)).status, route).toBe(403);
    expect(await json("/system")).toEqual({ latest: { cpuPercent: 1, processes: [] }, recent: [{ cpuPercent: 1, processes: [] }] });
    for (const route of ["/projects/1/files?chatId=2", "/projects/1/files/search?q=a&chatId=2", "/projects/1/git?chatId=2", "/projects/1/git/changes?chatId=2", "/projects/1/git/changes?worktree=/tmp", "/projects/1/git/workspace?chatId=2"]) expect((await fetch(`${url}${route}`)).status, route).toBe(400);
    expect(await json("/projects/1/git")).toMatchObject({ status: expect.stringContaining("## "), log: "", commits: [] });
    expect((await json("/projects/1/git/changes?chatId=1")).changes.map((change: { path: string }) => change.path)).toContain("보통.txt");
  });

  it.each(["test_only", "guest", "regular"] as const)("작업공간 조회에서 %s에게 맡긴 작업의 폴더와 브랜치를 가린다", async (viewer) => {
    const { url, database, root, git } = await serve(viewer, true);
    const folder = `${root}-맡긴`; cleanups.push(() => fs.rmSync(folder, { recursive: true, force: true }));
    git("branch", "공개"); git("branch", "feature/맡긴-브랜치"); git("branch", "wam/aaaaaaaa/x"); for (const name of ["origin/맡긴-브랜치", "upstream/맡긴-브랜치", "upstream/wam/bbbbbbbb/y", "corp/upstream/wam/cccccccc/z"]) git("update-ref", `refs/remotes/${name}`, "HEAD"); git("worktree", "add", "-q", "-b", "맡긴-브랜치", folder);
    database.prepare("UPDATE chats SET worktree_path = ?, git_branch = '맡긴-브랜치' WHERE id = 2").run(folder);
    const text = await (await fetch(`${url}/projects/1/git/workspace`)).text(); const info = JSON.parse(text) as { branches: Array<{ name: string }> };
    expect(info.branches.map(({ name }) => name)).toContain("공개");
    // 끝 이름만 같은 로컬 브랜치는 맡긴 작업이 아니다.
    expect(info.branches.map(({ name }) => name)).toContain("feature/맡긴-브랜치");
    if (viewer !== "regular") expect(info.branches.filter(({ name }) => name.includes("wam/"))).toEqual([]);
    expect(["맡긴", "wam/aaaaaaaa", '"assignedChatId":2'].map((hidden) => text.replaceAll("feature/맡긴-브랜치", "").includes(hidden))).toEqual(viewer === "regular" ? [true, true, true] : [false, false, false]);
  });

  it("민감한 파일은 이름도 관리자가 아니면 변경 목록에 나오지 않는다", async () => {
    const { url } = await serve("regular");
    for (const route of ["/projects/1/git", "/projects/1/git/changes"]) {
      const text = await (await fetch(`${url}${route}`)).text();
      expect([text.includes(".env"), route.endsWith("changes") ? text.includes("보통.txt") : text.includes("## ")], route).toEqual([false, true]);
    }
    expect((await (await fetch(`${url}/projects/1/git`)).json() as { commits: unknown[] }).commits).toHaveLength(1);
    expect((await fetch(`${url}/token-usage`)).status).toBe(200);
    expect((await fetch(`${url}/usage/claude/snapshot`)).status).toBe(403);
    expect((await (await fetch(`${url}/system`)).json() as { latest: { processes: unknown[] } }).latest.processes).toHaveLength(1);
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

  it.each([["test_only", false], ["standard", true]] as const)("맡긴 작업의 이벤트와 프로세스 목록을 %s 계정에 가려 보낸다", async (scope, receives) => {
    const server = http.createServer();
    const database = { prepare: (sql: string) => ({ get: (id: unknown) => sql.includes("SELECT origin") ? (id === 3 ? undefined : { origin: id === 1 ? "user" : "delegation" }) : { id: 2, username: "u", role: "user", access_scope: scope, session_id: 9, expires_at: "2999-01-01 00:00:00",
      temporary_expires_at: null, mobile_trusted_device_id: null, mobile_device_active: null, network_access_allowed: 1 } }) } as unknown as AppDatabase;
    const hub = new RealtimeHub(server, database);
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "web_agent_manager_session=test", origin: `http://127.0.0.1:${port}` } });
    cleanups.push(() => new Promise((resolve) => server.close(resolve)), () => socket.terminate());
    const seen: any[] = [];
    const last = new Promise<void>((resolve) => socket.on("message", (data) => { const message = JSON.parse(data.toString()); if (message.type === "끝") resolve(); else seen.push(message); }));
    await once(socket, "open"); seen.length = 0;
    hub.broadcast("chat_title", { chatId: 1, title: "사용자 채팅" });
    hub.broadcast("chat_title", { chatId: 2, title: "맡긴 작업" });
    hub.broadcast("chat_delete_failed", { chatId: 3, title: "지운 채팅" });
    hub.broadcast("chat_deleted", { chatId: 3 });
    hub.broadcast("system_metrics", { cpuPercent: 1, processes: [{ pid: 7 }] });
    hub.broadcast("끝", {}); await last;
    expect(seen.map((message) => `${message.type}:${message.payload.chatId ?? message.payload.processes.length}`))
      .toEqual(receives ? ["chat_title:1", "chat_title:2", "chat_delete_failed:3", "chat_deleted:3", "system_metrics:1"] : ["chat_title:1", "chat_deleted:3", "system_metrics:0"]);
  });
});
