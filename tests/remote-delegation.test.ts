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
import type { AgentAccountService } from "../src/server/services/agent-accounts";
import { WorkRouter, parseRoutingSettings } from "../src/server/services/work-router";
import { assertRemoteRoute } from "../src/server/services/federation";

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
  const bridge = (remote?: RemoteDelegationService, federation?: unknown): AgentBridge => new AgentBridge({ database, adapters, historyCache, sessions, remote, router: router(federation), accounts, modelOptions, socketPath: path.join(dataDir, "agent.sock") });
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, bridge, router, sessions, state, usage, launched };
}

let main: Omit<ReturnType<typeof installation>, "bridge"> & { bridge: AgentBridge; remote: RemoteDelegationService };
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
      // 실제 연결과 같은 허용 목록을 거쳐, 막힌 주소를 부르는 실수를 테스트가 놓치지 않게 한다(#173).
      assertRemoteRoute(target);
      if (!link.online) throw new Error("그 컴퓨터가 메인에 연결돼 있지 않습니다.");
      if (!link.supported) return { status: 200, body: new TextEncoder().encode("<!doctype html>"), contentType: "text/html" };
      return { ...await call(target, method, body), contentType: "application/json" };
    },
  };
  const remote = new RemoteDelegationService({ database: here.database, federation: federation as never, sessions: here.sessions });
  main = { ...here, bridge: here.bridge(remote, federation), remote };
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

describe("작업에 맞는 곳을 골라 맡기기 #169", () => {
  const work = { kind: "implement", difficulty: "easy" };
  const auto = (params: Record<string, unknown>): Promise<Sent & { route?: Record<string, unknown> }> => main.bridge.execute({ method: "delegation.send", params: { sourceChatId: 7, prompt: "테스트를 고쳐 주세요.", work, ...params } }) as never;

  it("한도가 남은 계정과 설정한 모델로 새 채팅을 시작하고 이유를 남긴다", async () => {
    main.router().save({ preference: "balanced", reservePercent: 10, rules: { "implement:easy": { provider: "codex", model: "gpt-6.1-terra", effort: "low" } } });
    const sent = await auto({ idempotencyKey: "auto" });
    expect(sent.route).toMatchObject({ computerId: null, provider: "codex", accountLabel: "회사", model: "gpt-6.1-terra", effort: "low" });
    expect(main.database.prepare("SELECT account_id, provider FROM chats WHERE id = ?").get(sent.delegation.target_chat_id)).toEqual({ account_id: 2, provider: "codex" });
    expect(main.launched).toEqual([{ chatId: sent.delegation.target_chat_id, launch: { model: "gpt-6.1-terra", effort: "low" } }]);
    expect(JSON.parse((main.database.prepare("SELECT route_json FROM delegations").get() as { route_json: string }).route_json).reasons).toContain("설정에서 정한 모델(코드 구현·쉬움)");
    // 같은 요청을 다시 보내면 새로 고르지 않는다.
    main.usage.remaining = 0;
    expect((await auto({ idempotencyKey: "auto" })).duplicate).toBe(true);
    await expect(auto({})).rejects.toThrow("한도가 0% 남았습니다");
  });

  it("computer: auto면 같은 프로젝트가 있는 다른 컴퓨터까지 보고 고른다", async () => {
    main.usage.remaining = 3;
    const sent = await auto({ computer: "auto" });
    expect(sent.route).toMatchObject({ computerId: "node-1", computerName: "맥미니", accountLabel: "회사" });
    expect(pc.database.prepare("SELECT p.name, c.account_id FROM chats c JOIN projects p ON p.id = c.project_id").all()).toEqual([{ name: "shop-work", account_id: 2 }]);
    expect(main.database.prepare("SELECT COUNT(*) AS count FROM remote_delegations WHERE route_json IS NOT NULL").get()).toEqual({ count: 1 });
    // computer를 비우면 다른 컴퓨터로 보내지 않는다.
    await expect(auto({})).rejects.toThrow("이 컴퓨터 Codex 회사: 주간 한도가 3% 남았습니다");
    // 저쪽에 없는 프로젝트는 맡기지 않는다.
    await expect(auto({ computer: "auto", projectId: 2 })).rejects.toThrow("맥미니: 이 컴퓨터에 \"notes\" 프로젝트가 없습니다");
    link.supported = false;
    await expect(auto({ computer: "auto" })).rejects.toThrow("맥미니: WAM 업데이트가 필요합니다");
  });

  it("계정을 직접 정할 수 있고, 잘못된 작업 정보와 설정은 거절한다", async () => {
    const sent = await main.bridge.execute({ method: "delegation.send", params: { sourceChatId: 7, projectId: 1, prompt: "x", provider: "codex", createNew: true, account: "회사" } }) as Sent;
    expect(main.database.prepare("SELECT account_id FROM chats WHERE id = ?").get(sent.delegation.target_chat_id)).toEqual({ account_id: 2 });
    await expect(main.bridge.execute({ method: "delegation.send", params: { sourceChatId: 7, projectId: 1, prompt: "x", provider: "codex", createNew: true, account: "없음" } })).rejects.toThrow("가능: 기본, 회사");
    await expect(auto({ work: { kind: "코딩", difficulty: "easy" } })).rejects.toThrow("implement(코드 구현)");
    await expect(auto({ work: undefined, computer: "auto" })).rejects.toThrow("work(작업 종류와 난이도)");
    expect(() => parseRoutingSettings({ preference: "balanced", rules: { "implement:easy": { provider: "codex", model: "m", effort: "--bad" } } })).toThrow("작업별 모델");
    link.authenticated = false;
    expect((await call("/agent-delegations/capacity", "POST", {})).status).toBe(403);
  });

  it("설정 화면에 칸마다 지금 뽑힐 모델과 컴퓨터 상태를 보낸다", async () => {
    const preview = await main.router().preview() as { automatic: Record<string, unknown>; computers: Array<{ name: string }>; providers: Array<{ provider: string }> };
    expect(Object.keys(preview.automatic)).toHaveLength(18);
    expect(preview.automatic["docs:easy"]).toMatchObject({ providerLabel: "Codex", modelLabel: "기본 모델" });
    expect(preview.computers.map((item) => item.name)).toEqual(["이 컴퓨터"]);
    expect(preview.providers.map((item) => item.provider)).toEqual(["codex"]);
  });
});
