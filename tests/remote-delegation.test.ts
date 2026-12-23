import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { createAgentDelegationRouter } from "../src/server/routes/agent-delegation-routes";
import { AgentBridge } from "../src/server/services/agent-bridge";
import type { HistoryCache } from "../src/server/services/history-cache";
import { normalizeGitRemote, RemoteDelegationService } from "../src/server/services/remote-delegation";
import type { SessionManager } from "../src/server/services/session-manager";

interface Message { id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }
interface Sent { delegation: { id: string; status: string; target_chat_id: number; offline_since: string | null; error: string | null }; result: { response: string } | null; question?: { id: string; question: string }; note?: string; timedOut?: boolean; duplicate?: boolean }

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// 저장소가 있는 프로젝트 폴더를 만든다.
function repository(root: string, name: string, remote?: string): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  execFileSync("git", ["init", "-q", directory]);
  if (remote) execFileSync("git", ["-C", directory, "remote", "add", "origin", remote]);
  return directory;
}

// WAM 한 대의 DB·브리지와, 자식이 어떻게 답할지 정하는 가짜 CLI를 만든다.
function installation(projects: Array<{ name: string; remote?: string }>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-remote-"));
  const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
  const database = openDatabase({ dataDir } as AppConfig);
  projects.forEach((project, index) => database.prepare("INSERT INTO projects(id, name, path) VALUES (?, ?, ?)").run(index + 1, project.name, repository(root, `${index}-${project.name}`, project.remote)));
  const messages = new Map<number, Message[]>();
  const state = { reply: (_chatId: number, _text: string): string | null => "끝냈습니다", received: [] as Array<{ chatId: number; text: string }>, nudged: [] as string[] };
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
    sendPromptIfRunning: async (_chatId: number, text: string) => { state.nudged.push(text); return true; },
  } as unknown as Pick<SessionManager, "start" | "sendPrompt" | "sendPromptIfRunning">;
  const adapters = [{ id: "codex", displayLabel: "Codex" }, { id: "claude", displayLabel: "Claude" }] as unknown as ProviderAdapter[];
  const historyCache = { get: (_adapter: ProviderAdapter, file: string) => ({ messages: [...log(Number.parseInt(path.basename(file), 10))], turnEndedAt: null }) } as unknown as HistoryCache;
  const bridge = (remote?: RemoteDelegationService): AgentBridge => new AgentBridge({ database, adapters, historyCache, sessions, remote, socketPath: path.join(dataDir, "agent.sock") });
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, bridge, sessions, state };
}

let main: { database: AppDatabase; bridge: AgentBridge; remote: RemoteDelegationService; state: { nudged: string[] } };
let pc: ReturnType<typeof installation>;
let link: { online: boolean; authenticated: boolean; supported: boolean; nodes: Array<{ id: string; name: string }> };
let call: (path: string, method?: string, body?: unknown) => Promise<{ status: number; body: Uint8Array }>;

beforeEach(async () => {
  const here = installation([{ name: "shop", remote: "git@github.com:team/shop.git" }, { name: "notes" }]);
  pc = installation([{ name: "memo" }, { name: "shop-work", remote: "https://user@github.com/Team/shop" }, { name: "shop", remote: "https://github.com/other/shop.git" }]);
  here.database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy) VALUES (7, 1, 'claude', 'chat_7', 'running', '부모', 0)").run();
  link = { online: true, authenticated: true, supported: true, nodes: [{ id: "node-1", name: "맥미니" }] };
  const app = express();
  app.use(express.json());
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: 1, username: "admin", role: "admin" } as AuthenticatedRequest["authUser"];
    request.federationAuthenticated = link.authenticated;
    next();
  });
  pc.database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  app.get("/federation/ping", (_request, response) => response.json({ protocol: 1 }));
  app.use(createAgentDelegationRouter(pc.database, pc.bridge()));
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  call = async (target, method = "GET", body) => {
    const reply = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${target}`, { method, headers: { "content-type": "application/json", connection: "close" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: reply.status, body: new Uint8Array(await reply.arrayBuffer()) };
  };
  const federation = {
    list: () => link.nodes,
    request: async (_node: string, target: string, method?: string, body?: unknown) => {
      if (!link.online) throw new Error("그 컴퓨터가 메인에 연결돼 있지 않습니다.");
      if (!link.supported) return { status: 200, body: new TextEncoder().encode("<!doctype html>"), contentType: "text/html" };
      return { ...await call(target, method, body), contentType: "application/json" };
    },
  };
  const remote = new RemoteDelegationService({ database: here.database, federation: federation as never, sessions: here.sessions });
  main = { database: here.database, bridge: here.bridge(remote), remote, state: here.state };
});

const send = (params: Record<string, unknown> = {}): Promise<Sent> => main.bridge.execute({ method: "delegation.send", params: { computer: "맥미니", sourceChatId: 7, provider: "codex", prompt: "테스트를 고쳐 주세요.", ...params } }) as Promise<Sent>;
const wait = (delegationId: string, timeoutSeconds = 10): Promise<Sent> => main.bridge.execute({ method: "delegation.wait", params: { delegationId, timeoutSeconds } }) as Promise<Sent>;

describe("다른 컴퓨터에 작업 맡기기 #168", () => {
  it("같은 저장소를 찾아 새 채팅으로 맡기고 결과를 가져온다", async () => {
    expect(await main.bridge.execute({ method: "computers.list" })).toEqual({ computers: [{ id: "node-1", name: "맥미니", online: true }] });
    const sent = await send({ idempotencyKey: "same" });
    // 이름이 같은 다른 저장소(shop)가 아니라 원격 주소가 같은 shop-work를 고른다.
    expect(pc.database.prepare("SELECT p.name, c.provider, c.origin FROM chats c JOIN projects p ON p.id = c.project_id").all()).toEqual([{ name: "shop-work", provider: "codex", origin: "delegation" }]);
    expect(pc.state.received[0].text).toContain("부모 채팅은 메인 WAM의 채팅 #7입니다");
    const done = await wait(sent.delegation.id);
    expect(done).toMatchObject({ delegation: { status: "completed", computer: "맥미니", source_chat_id: 7 }, result: { response: "끝냈습니다" } });
    expect(done.note).toContain("맥미니 컴퓨터에 있습니다");
    // 같은 키로 다시 부르면 새로 만들지 않고, 자식 번호를 주면 같은 채팅에 이어서 시킨다.
    expect((await send({ idempotencyKey: "same" })).duplicate).toBe(true);
    const next = await send({ targetChatId: sent.delegation.target_chat_id, prompt: "이어서 문서도 고쳐 주세요." });
    expect(next.delegation.target_chat_id).toBe(sent.delegation.target_chat_id);
    expect(pc.state.received).toHaveLength(2);
    expect(main.database.prepare("SELECT project_id FROM remote_delegations").all()).toEqual([{ project_id: 1 }, { project_id: 1 }]);
  });

  it("자식의 질문을 부모에게 전하고 답을 돌려준다", async () => {
    pc.state.reply = (_chatId, text) => text.includes("질문에 답했습니다") ? "저장 버튼으로 했습니다" : null;
    const sent = await send();
    const child = pc.database.prepare("SELECT id, target_chat_id FROM delegations").get() as { id: string; target_chat_id: number };
    const pcBridge = pc.bridge(); pcBridge.enableDelivery();
    await pcBridge.execute({ method: "delegation.ask", params: { delegationId: child.id, sourceChatId: child.target_chat_id, question: "바로 저장할까요, 버튼으로 할까요?" } });
    await pcBridge.settleOpenDelegations();
    await main.remote.sync(); await main.remote.sync(); await main.remote.sync();
    expect(main.state.nudged).toHaveLength(1);
    expect(main.state.nudged[0]).toContain("맥미니 컴퓨터에서 작업하는 자식 채팅");
    const waiting = await wait(sent.delegation.id);
    expect(waiting).toMatchObject({ delegation: { status: "waiting_answer" }, question: { question: "바로 저장할까요, 버튼으로 할까요?" } });
    await expect(main.bridge.execute({ method: "delegation.answer", params: { questionId: waiting.question!.id, answer: "버튼", sourceChatId: 99 } })).rejects.toThrow("부모 채팅에서만");
    await main.bridge.execute({ method: "delegation.answer", params: { questionId: waiting.question!.id, answer: "버튼으로 하세요.", sourceChatId: 7 } });
    expect((await wait(sent.delegation.id)).result!.response).toBe("저장 버튼으로 했습니다");
    expect(pc.state.received[1].text).toContain("메인 WAM의 채팅 #7이 질문에 답했습니다");
  });

  it("연결이 끊겨도 실패로 보지 않고 다시 연결되면 결과를 가져온다", async () => {
    pc.state.reply = () => null;
    const sent = await send();
    link.online = false;
    const offline = await wait(sent.delegation.id, 1);
    expect(offline).toMatchObject({ timedOut: true, delegation: { status: "sent" } });
    expect(offline.delegation.offline_since).toBeTruthy();
    link.online = true;
    pc.state.reply = () => "끝";
    await pc.sessions.sendPrompt(sent.delegation.target_chat_id, pc.state.received[0].text, null);
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "completed", offline_since: null } });
    // 자식 채팅이 지워지거나 컴퓨터 연결이 해제되면 끝난 것으로 본다.
    pc.state.reply = () => null;
    const removed = await send({ prompt: "지워질 작업" }); const unlinked = await send({ prompt: "해제될 작업" });
    pc.database.prepare("DELETE FROM chats WHERE id = ?").run(removed.delegation.target_chat_id);
    expect((await wait(removed.delegation.id)).delegation).toMatchObject({ status: "failed", error: "맡긴 채팅이 그 컴퓨터에서 삭제됐습니다." });
    link.nodes = [];
    expect((await wait(unlinked.delegation.id)).delegation).toMatchObject({ status: "failed", error: expect.stringContaining("연결이 해제") });
  });

  it("맡길 수 없으면 이유를 알려 주고 아무 채팅도 만들지 않는다", async () => {
    await expect(send({ computer: "없는 PC" })).rejects.toThrow("가능한 컴퓨터: 맥미니");
    await expect(send({ projectId: 2 })).rejects.toThrow('"notes" 프로젝트가 없습니다');
    await expect(send({ remoteProjectPath: "/etc" })).rejects.toThrow("등록된 프로젝트가 아닙니다");
    link.online = false;
    await expect(send()).rejects.toThrow("연결하지 못했습니다");
    link.online = true; link.supported = false;
    await expect(send()).rejects.toThrow("업데이트");
    link.supported = true; link.authenticated = false;
    await expect(send()).rejects.toThrow("연결된 메인 WAM만");
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 0 });
  });

  it("메인이 맡기지 않은 작업은 읽거나 답할 수 없다", async () => {
    const local = await pc.bridge().execute({ method: "delegation.send", params: { projectId: 1, provider: "codex", prompt: "이 컴퓨터의 작업", createNew: true } }) as Sent;
    expect((await call(`/agent-delegations/external/${local.delegation.id}`)).status).toBe(404);
    expect((await call(`/agent-delegations/external/${local.delegation.id}/answer`, "POST", { questionId: "x", answer: "y" })).status).toBe(400);
  });

  it("주소 형식이 달라도 같은 저장소로 본다", () => {
    const same = ["git@github.com:team/shop.git", "https://github.com/Team/shop", "https://user:pw@github.com/team/shop.git/", "ssh://git@github.com:22/team/shop.git"];
    expect(new Set(same.map(normalizeGitRemote))).toEqual(new Set(["github.com/team/shop"]));
    expect(normalizeGitRemote("/srv/repo.git")).toBeNull();
  });
});
