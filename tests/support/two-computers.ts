import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import express from "express";
import type { AppConfig } from "../../src/server/core/config";
import type { AuthenticatedRequest } from "../../src/server/core/auth";
import { openDatabase } from "../../src/server/core/database";
import type { ProviderAdapter } from "../../src/server/providers/provider";
import { createAgentDelegationRouter } from "../../src/server/routes/agent-delegation-routes";
import { AgentBridge } from "../../src/server/services/agent-bridge";
import type { AgentAccountService } from "../../src/server/services/agent-accounts";
import { assertRemoteRoute } from "../../src/server/services/federation";
import { GitWorkspaceService } from "../../src/server/services/git-workspaces";
import type { HistoryCache } from "../../src/server/services/history-cache";
import { projectlessProject } from "../../src/server/services/projectless";
import { RemoteDelegationService } from "../../src/server/services/remote-delegation";
import type { SessionManager } from "../../src/server/services/session-manager";
import { WorkRouter } from "../../src/server/services/work-router";

interface Message { id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }
export interface Sent { delegation: { id: string; status: string; target_chat_id: number; offline_since: string | null; error: string | null }; result: { response: string } | null; question?: { id: string; question: string }; note?: string; timedOut?: boolean; duplicate?: boolean }

const cleanups: Array<() => unknown> = [];
export async function runCleanups(): Promise<void> { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }

// 저장소가 있는 프로젝트 폴더를 만든다.
export function repository(root: string, name: string, remote?: string): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  execFileSync("git", ["init", "-q", directory]);
  if (remote) execFileSync("git", ["-C", directory, "remote", "add", "origin", remote]);
  return directory;
}

// WAM 한 대의 DB·브리지와, 자식이 어떻게 답할지 정하는 가짜 CLI를 만든다.
export function installation(projects: Array<{ name: string; remote?: string }>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-remote-"));
  const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
  const database = openDatabase({ dataDir } as AppConfig);
  projects.forEach((project, index) => database.prepare("INSERT INTO projects(id, name, path) VALUES (?, ?, ?)").run(index + 1, project.name, repository(root, `${index}-${project.name}`, project.remote)));
  const messages = new Map<number, Message[]>();
  const state = { reply: (_chatId: number, _text: string): string | null => "끝냈습니다", received: [] as Array<{ chatId: number; text: string }>, nudged: [] as string[], stopped: [] as number[] };
  const log = (chatId: number): Message[] => { if (!messages.has(chatId)) messages.set(chatId, []); return messages.get(chatId)!; };
  const at = (): string => new Date().toISOString();
  const sessions = {
    start: (chatId: number) => { database.prepare("UPDATE chats SET status = 'running', history_file = ? WHERE id = ?").run(`${chatId}.jsonl`, chatId); },
    sendPrompt: async (chatId: number, text: string) => {
      state.received.push({ chatId, text });
      log(chatId).push({ id: `u${log(chatId).length}`, role: "user", kind: "text", content: text, createdAt: at() });
      const answer = state.reply(chatId, text);
      // 실제 CLI 기록처럼 답 뒤에 턴 종료를 남긴다.
      if (answer !== null) for (const kind of ["text", "turn_end"]) log(chatId).push({ id: `a${log(chatId).length}`, role: "assistant", kind, content: kind === "text" ? answer : "", createdAt: at() });
      return text;
    },
    stop: async (chatId: number) => { state.stopped.push(chatId); database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(chatId); },
    sendPromptIfRunning: async (_chatId: number, text: string) => { state.nudged.push(text); return true; },
    deliverPromptIfRunning: async (chatId: number, text: string) => sessions.sendPrompt(chatId, text, null),
  } as unknown as Pick<SessionManager, "start" | "stop" | "sendPrompt" | "sendPromptIfRunning" | "deliverPromptIfRunning">;
  const adapters = [{ id: "codex", displayLabel: "Codex" }, { id: "claude", displayLabel: "Claude" }] as unknown as ProviderAdapter[];
  const historyCache = { get: (_adapter: ProviderAdapter, file: string) => ({ messages: [...log(Number.parseInt(path.basename(file), 10))], turnEndedAt: null }) } as unknown as HistoryCache;
  // 자동 선택에 쓰는 계정·한도·모델(#169). 시험마다 값을 바꾼다.
  const usage = { remaining: 60, models: [{ id: "gpt-6.3-astra", label: "Astra 6.3" }, { id: "gpt-6.1-terra", label: "Terra 6.1" }], signedIn: ["codex"] };
  const accounts = {
    list: (provider: string) => (provider === "codex" ? [{ id: 1, provider, label: "기본" }, { id: 2, provider, label: "회사" }] : [{ id: 3, provider, label: "기본" }]),
    requireForProvider: (_provider: string, id: number) => ({ id }),
  } as unknown as AgentAccountService;
  const modelOptions = (provider: string) => provider === "codex" ? { models: usage.models, efforts: [{ id: "low", label: "낮음" }, { id: "high", label: "높음" }] } as never : null;
  const launched: Array<{ chatId: number; launch: unknown }> = [];
  Object.assign(sessions, { setLaunchModel: (chatId: number, launch: unknown) => { launched.push({ chatId, launch }); } });
  const router = (federation: unknown = { list: () => [] }): WorkRouter => new WorkRouter({
    database, adapters, accounts, federation: federation as never, homeDir: root, isAuthenticated: (provider) => usage.signedIn.includes(provider),
    usage: { cachedModelOptions: modelOptions, list: () => [{ provider: "codex", account_id: 2, account_key: `${root}-2`, details_json: JSON.stringify({ windows: [{ id: "weekly", label: "주간", usedPercent: 100 - usage.remaining, remainingPercent: usage.remaining, resetAt: new Date(Date.now() + 3_600_000).toISOString() }] }) }, { provider: "codex", account_id: 1, account_key: `${root}-1`, details_json: JSON.stringify({ windows: [{ id: "weekly", label: "주간", usedPercent: 98, remainingPercent: 2, resetAt: new Date(Date.now() + 3_600_000).toISOString() }] }) }] as never },
    metrics: { snapshot: () => ({ latest: null, recent: [] }) }, capacity: () => ({ cpuCores: 8, availableMemory: 8e9, cpuUsage: 0.1 }), benchmarks: { get: async () => ({ data: null, error: null }) },
  });
  const workspaces = new GitWorkspaceService(database, { dataDir });
  const directory = (projectId: number): string => (database.prepare("SELECT path FROM projects WHERE id = ?").get(projectId) as { path: string }).path;
  // 답을 미뤄 둔 자식이 나중에 턴을 마치게 한다.
  // error를 주면 진행 글만 쓰고 오류로 끝난다.
  const finish = (chatId: number, answer: string, error?: string): void => { if (error) for (const [kind, content] of [["text", answer], ["turn_error", error]]) log(chatId).push({ id: `a${log(chatId).length}`, role: "assistant", kind, content, createdAt: at() }); else for (const kind of ["text", "turn_end"]) log(chatId).push({ id: `a${log(chatId).length}`, role: "assistant", kind, content: kind === "text" ? answer : "", createdAt: at() }); };
  // 주고받다 남은 코드 묶음
  let bundleFolders = 0;
  const bundles = (): string[] => fs.readdirSync(dataDir).filter((name) => name.startsWith("bundles-")).flatMap((name) => fs.readdirSync(path.join(dataDir, name)));
  const bridge = (remote?: RemoteDelegationService, federation?: unknown): AgentBridge => new AgentBridge({ database, adapters, historyCache, sessions, remote, router: router(federation), accounts, modelOptions, workspaces, projectlessProject: () => projectlessProject(database, { dataDir }), bundleFolder: path.join(dataDir, `bundles-${bundleFolders += 1}`), federation: (federation ?? { list: () => [] }) as never, socketPath: path.join(dataDir, "agent.sock") });
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, bridge, router, sessions, state, usage, launched, workspaces, directory, finish, bundles };
}


export type Installation = ReturnType<typeof installation>;

// 메인과 다른 컴퓨터를 실제 HTTP 라우트로 잇는다. link로 끊김·옛 버전·인증 실패를 흉내 낸다.
export async function connect(here: Installation, pc: Installation) {
  here.database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy) VALUES (7, 1, 'claude', 'chat_7', 'running', '부모', 0)").run();
  // legacy면 코드를 나눠 주고받지 못하는 옛 버전이다.
  // cut이면 요청은 저쪽에 닿지만 답을 받기 전에 끊긴다. lost면 닿지 않았는데 보낸 쪽은 닿았는지 알 수 없다.
  const link = { online: true, cut: false, lost: false, refused: false, authenticated: true, supported: true, legacy: false, nodes: [{ id: "node-1", name: "맥미니" }] as Array<{ id: string; name: string; access?: "view" | "full" }> };
  const app = express();
  app.use(express.json({ limit: "64mb" }));
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: 1, username: "admin", role: "admin" } as AuthenticatedRequest["authUser"];
    request.federationAuthenticated = link.authenticated;
    next();
  });
  pc.database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  app.get("/federation/ping", (_request, response) => response.json({ protocol: 1 }));
  app.use(createAgentDelegationRouter(pc.database, pc.bridge()));
  app.get("/projects", (_request, response) => response.json({ projects: pc.database.prepare("SELECT * FROM projects WHERE active = 1").all() }));
  // 폴더를 등록하거나 저장소를 받는 실제 주소와 같은 모양으로 답한다(#417).
  app.post("/projects", (request, response) => { pc.database.prepare("INSERT INTO projects(name, path) VALUES (?, ?)").run(request.body.name, request.body.path); response.status(201).json({ project: request.body }); });
  app.post("/github/projects", (request, response) => {
    if (request.body.repository.endsWith("/private")) throw new Error("저장소를 찾을 수 없습니다.");
    const name = String(request.body.repository).split("/")[1]; const directory = repository(path.dirname(pc.directory(1)), `clone-${name}`, `https://github.com/${request.body.repository}.git`);
    pc.database.prepare("INSERT INTO projects(name, path) VALUES (?, ?)").run(name, directory); response.status(201).json({ project: { name, path: directory }, reused: false });
  });
  app.get("/chats/:id", (request, response) => { const chat = pc.database.prepare("SELECT * FROM chats WHERE id = ?").get(request.params.id); if (!chat) throw new Error("채팅을 찾을 수 없습니다."); response.json({ chat }); });
  app.post("/chats/:id/stop", (request, response, next) => { void pc.sessions.stop(Number(request.params.id), null).then(() => response.status(204).end(), next); });
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const call = async (target: string, method = "GET", body?: unknown): Promise<{ status: number; body: Uint8Array }> => {
    const reply = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${target}`, { method, headers: { "content-type": "application/json", connection: "close" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: reply.status, body: new Uint8Array(await reply.arrayBuffer()) };
  };
  // 연결 상태에 따라 실패하거나, 실제 라우트에 닿게 한다.
  const reach = async (target: string, send: () => ReturnType<typeof call>) => {
      // 실제 연결과 같은 허용 목록을 거쳐, 막힌 주소를 부르는 실수를 테스트가 놓치지 않게 한다(#173).
      assertRemoteRoute(target);
      if (link.nodes[0]?.access === "view") throw Object.assign(new Error("상태만 볼 수 있게 연결돼 있습니다."), { statusCode: 403 });
      // 저쪽이 거절한 답이 그대로 온 때다.
      if (link.refused) return { status: 403, body: new TextEncoder().encode(JSON.stringify({ error: "거절" })), contentType: "application/json" };
      if (!link.online) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      if (link.lost) throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
      if (link.cut) { await send(); throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }); }
      if (!link.supported) return { status: 200, body: new TextEncoder().encode("<!doctype html>"), contentType: "text/html" };
      if (link.legacy && target.includes("/bundles/")) return { status: 404, body: new TextEncoder().encode(JSON.stringify({ error: "없는 주소" })), contentType: "application/json" };
      return { ...await send(), contentType: "application/json" };
  };
  const federation = {
    list: () => link.nodes,
    request: (_node: string, target: string, method?: string, body?: unknown) => reach(target, () => call(target, method, link.legacy && body ? { ...body as object, chunked: undefined } : body)),
    upload: (_node: string, target: string, body: Readable, headers: Record<string, string>) => reach(target, async () => {
      const reply = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${target}`, { method: "POST", headers: { ...headers, connection: "close" }, body: Buffer.concat(await body.toArray()) });
      return { status: reply.status, body: new Uint8Array(await reply.arrayBuffer()) };
    }),
  };
  const remote = new RemoteDelegationService({ database: here.database, federation: federation as never, sessions: here.sessions });
  return { main: { ...here, bridge: here.bridge(remote, federation), remote, federation }, link, call };
}
