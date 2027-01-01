import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, InterruptedResponseError, setActiveFederationNode } from "../src/client/api";
import { checkContinuePlaces, continueElsewhere, isUnreachable, type ContinueComputer, type ContinuePlan } from "../src/client/lib/continue-chat";
import { automaticMessage } from "../src/client/message-display";
import { agentSocketPath } from "../src/server/core/agent-socket";
import { createSessionLoader, createWebSession, limitViewerToUserChats, requireAuth, requireCsrf, restrictTestOnlyMutations, type AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { errorBody } from "../src/server/core/text-error";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import { createFederationRouter } from "../src/server/routes/federation-routes";
import { createProjectRouter } from "../src/server/routes/project-routes";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { ChatCallerRegistry } from "../src/server/services/chat-caller";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { ComputerAccessService } from "../src/server/services/computer-access";
import { ConversationBranchService } from "../src/server/services/conversation-branch";
import { CredentialVault } from "../src/server/services/credential-vault";
import { authenticateFederationAgent, createFederationAgentToken, FederationService } from "../src/server/services/federation";
import { HistoryCache } from "../src/server/services/history-cache";
import { projectProfileLaunch } from "../src/server/services/project-profile-launch";
import { RemoteDelegationService } from "../src/server/services/remote-delegation";
import { TestAccessService } from "../src/server/services/test-access";
import { TEST_PROJECT } from "../src/shared/test-access";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.unstubAllGlobals(); setActiveFederationNode(null); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();

// 실제 라우트와 DB를 가진 WAM 한 대. old면 이 기능을 모르는 옛 버전처럼 새 주소에 답하지 않는다.
async function installation(projects: Array<{ name: string; remote?: string }>) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wam-cross-")));
  const config = { dataDir: root, homeDir: root, projectsDir: root, allowedRoots: [root], publicUrl: "http://127.0.0.1", sessionTtlHours: 1 } as unknown as AppConfig;
  const database = openDatabase(config);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
  const folders = projects.map((project, index) => {
    const folder = path.join(root, `${index}-${project.name}`); fs.mkdirSync(folder); execFileSync("git", ["init", "-q", "-b", "main", folder]);
    if (project.remote) git(folder, "remote", "add", "origin", project.remote);
    git(folder, "commit", "-q", "--allow-empty", "-m", "처음");
    database.prepare("INSERT INTO projects(id, name, path) VALUES (?, ?, ?)").run(index + 1, project.name, folder);
    return folder;
  });
  const adapters = [new ClaudeAdapter("", {}), new CodexAdapter(), new GrokAdapter(), new AntigravityAdapter()];
  const accounts = new AgentAccountService(config, database); const historyCache = new HistoryCache();
  const start = vi.fn();
  const sessions = { start, cliQueue: () => ({ items: [] }), promptSuggestion: () => null };
  // 실제 대기열을 쓰고 CLI로 전달하는 것만 뺀다.
  const queue = Object.assign(new ChatPromptQueueService(database, { broadcast: () => undefined }, async () => undefined, { subscribeIdle: false }), { deliverFirst: async () => true });
  const branches = new ConversationBranchService(database, adapters, accounts, sessions as never, historyCache, { broadcast: () => undefined });
  const link = { old: false, offline: false, dropAfterReceive: false, gatewayStatus: 0, hold: null as null | ((reqPath: string) => Promise<void> | undefined) };
  const received: string[] = [];
  const app = express(); app.use(express.json({ limit: "2mb" }));
  app.use((request: AuthenticatedRequest, response, next) => {
    received.push(`${request.method} ${request.path}`);
    if (link.offline) { request.socket.destroy(); return; }
    if (link.gatewayStatus && /^\/api\/chats\/(?:continue|\d+\/continuation)/.test(request.path)) { response.status(link.gatewayStatus).send("Gateway Timeout"); return; }
    if (link.old && /^\/api\/chats\/(?:continue|\d+\/continuation)/.test(request.path)) { response.status(404).send("Cannot POST"); return; }
    if (link.dropAfterReceive && request.path === "/api/chats/continue") { const { end } = response; response.end = ((..._args: unknown[]) => { void end; request.socket.destroy(); return response; }) as never; }
    const pending = link.hold?.(request.path);
    if (pending) { void pending.then(() => next(), next); return; }
    next();
  });
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  // 서버를 다시 켠 것처럼 같은 DB로 라우트를 새로 만든다. 메모리에만 있던 것은 사라진다.
  const createRoutes = (): express.Router => createProjectRouter(database, config, sessions as never, adapters, accounts, historyCache, undefined, undefined, undefined, queue, branches);
  let routes = createRoutes(); const restart = (): void => { routes = createRoutes(); };
  const serve = async (mount: (application: express.Express) => void): Promise<string> => {
    mount(app);
    app.use("/api", (request, response, next) => routes(request, response, next));
    app.get("/api/providers", (_request, response) => response.json({ providers: adapters.map((adapter) => ({ id: adapter.id, label: adapter.displayLabel })) }));
    app.get("/api/agent-accounts", (_request, response) => response.json({ accounts: adapters.flatMap((adapter) => accounts.list(adapter.id)) }));
    app.use((error: Error & { statusCode?: number }, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(error.statusCode ?? 400).json(errorBody(error)); });
    const server = http.createServer(app); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  // 실제 Codex 기록이 있는 채팅을 만든다.
  const chat = (projectId: number, exchanges: Array<[string, string]>, configJson: object | null = null, status = "stopped", worktreePath: string | null = null): number => {
    const id = Number(database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, preset_config_json, worktree_path) VALUES (?, 'codex', ?, ?, ?, '결제 고치기', ?, ?)")
      .run(projectId, `s${Math.random()}`, `t${Math.random()}`, status, configJson ? JSON.stringify(configJson) : null, worktreePath).lastInsertRowid);
    const file = path.join(root, `rollout-2026-12-23T00-00-00-${id}.jsonl`);
    const line = (role: string, text: string, second: number): object => ({ type: "response_item", timestamp: new Date(Date.UTC(2026, 11, 23, 0, 0, second)).toISOString(), payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
    fs.writeFileSync(file, `${[{ type: "session_meta", payload: { id: `s${id}`, cwd: worktreePath ?? folders[projectId - 1] ?? root, timestamp: "2026-12-23T00:00:00Z" } }, ...exchanges.flatMap(([ask, reply], index) => [line("user", ask, index * 2 + 1), line("assistant", reply, index * 2 + 2)])].map((item) => JSON.stringify(item)).join("\n")}\n`);
    database.prepare("UPDATE chats SET history_file = ? WHERE id = ?").run(file, id);
    return id;
  };
  const rows = (): Array<Record<string, unknown>> => database.prepare("SELECT * FROM chats ORDER BY id").all() as Array<Record<string, unknown>>;
  const prompts = (): Array<{ chatId: number; text: string }> => database.prepare("SELECT chat_id AS chatId, text FROM chat_prompt_queue ORDER BY rowid").all() as Array<{ chatId: number; text: string }>;
  return { root, config, database, folders, adapters, historyCache, sessions, branches, start, prompts, link, received, serve, restart, chat, rows };
}
type Installation = Awaited<ReturnType<typeof installation>>;

const SHOP = "git@github.com:team/shop.git";
let main: Installation; let mac: Installation; let pc: Installation; let federation: FederationService;
const MAC: ContinueComputer = { id: "mac", name: "작업용 맥" }; const PC: ContinueComputer = { id: "pc", name: "윈도우" }; const MAIN: ContinueComputer = { id: null, name: "메인" };
const machine = (id: string | null): Installation => (id === "mac" ? mac : id === "pc" ? pc : main);

// 메인과 서브 둘을 실제 연결 토큰과 중계로 잇고, 화면의 요청은 모두 메인으로 보낸다.
beforeEach(async () => {
  main = await installation([{ name: "shop", remote: SHOP }, { name: "notes" }]);
  mac = await installation([{ name: "memo" }, { name: "shop-work", remote: "https://user@github.com/Team/shop" }, { name: "shop", remote: "https://github.com/other/shop.git" }]);
  pc = await installation([{ name: "shop-copy", remote: "https://github.com/team/shop.git" }, { name: "shop", remote: "https://github.com/team/shop.git" }]);
  const vault = new CredentialVault(main.database, main.root);
  federation = new FederationService(main.database, vault, "http://10.0.0.1:1"); cleanups.push(() => federation.close());
  for (const [id, target, name] of [["mac", mac, MAC.name], ["pc", pc, PC.name]] as const) {
    const url = await target.serve((app) => app.use(authenticateFederationAgent(target.database)));
    const token = vault.put("system", id, "federation", "agent-token", createFederationAgentToken(target.database, 1));
    main.database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, access, created_by) VALUES (?, ?, ?, ?, 'full', 1)").run(id, name, url, token);
  }
  const base = await main.serve((app) => {
    app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role: "admin" } as AuthenticatedRequest["authUser"]; request.recentReauth = true; request.trustedNetwork = true; next(); });
    app.use("/api", createFederationRouter(main.database, federation));
  });
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => real(url.startsWith("/") ? `${base}${url}` : url, init));
});

// 이어갈 수 있는 컴퓨터를 확인한 결과를 모은다.
async function check(from: string | null, chatId: number, computers: ContinueComputer[]): Promise<{ plans: Record<string, ContinuePlan>; unsent: boolean }> {
  const plans: Record<string, ContinuePlan> = {}; let unsent = false;
  await checkContinuePlaces({ nodeId: from, chatId }, computers, (id, plan) => { plans[id ?? "main"] = plan; }, (left) => { unsent = left; });
  return { plans, unsent };
}

describe("다른 컴퓨터에서 채팅 이어하기 (#406)", () => {
  for (const [title, from, to] of [["메인에서 서브로", MAIN, MAC], ["서브에서 메인으로", MAC, MAIN], ["서브에서 다른 서브로", PC, MAC]] as const) {
    it(`${title} 같은 저장소의 프로젝트에 새 채팅을 열고 원래 채팅은 그대로 둔다`, async () => {
      const here = machine(from.id); const there = machine(to.id); const projectId = from.id === "mac" ? 2 : 1;
      git(here.folders[projectId - 1], "checkout", "-q", "-b", "fix/pay"); fs.writeFileSync(path.join(here.folders[projectId - 1], "작업.txt"), "x");
      const commit = git(here.folders[projectId - 1], "rev-parse", "--short=12", "HEAD");
      const chatId = here.chat(projectId, [["결제 오류를 고쳐줘", "원인을 찾았습니다"]]); const before = here.rows();
      const { plans, unsent } = await check(from.id, chatId, [to]);
      expect(unsent).toBe(true);
      const plan = plans[to.id ?? "main"]; expect(plan.problem).toBeUndefined();
      // 이름만 같은 다른 저장소가 아니라 원격 주소가 같은 프로젝트다. 공급자와 계정은 고른 컴퓨터의 것이다.
      expect(plan.projects).toEqual([{ id: to.id === "mac" ? 2 : 1, name: to.id === "mac" ? "shop-work" : "shop", path: there.folders[to.id === "mac" ? 1 : 0] }]);
      expect(plan.targets.map((target) => target.provider)).toEqual(["claude", "codex", "grok", "antigravity"]);
      const created = await continueElsewhere({ nodeId: from.id, name: from.name, chatId }, { computer: to, projectId: plan.projects[0].id }, { provider: "claude", accountId: null, instruction: "시험까지 끝내줘" });
      expect(there.rows()).toHaveLength(1);
      expect(there.rows()[0]).toMatchObject({ id: created.id, project_id: plan.projects[0].id, provider: "claude", title: "결제 고치기 (이어서)", origin: "user", git_branch: "main", preset_config_json: null });
      expect(there.start).toHaveBeenCalledWith(created.id, false);
      expect(here.rows()).toEqual(before); expect(here.start).not.toHaveBeenCalled();
      const [{ text }] = there.prompts(); expect(there.prompts()).toHaveLength(1);
      for (const part of [`${from.name} 컴퓨터의 채팅 #${chatId}(Codex)`, "브랜치 fix/pay", `커밋 ${commit}`, "커밋하지 않은 변경, 올리지 않은 커밋 1개", "첨부 파일, 이미지", "이어서 할 일: 시험까지 끝내줘"]) expect(text).toContain(part);
      expect(automaticMessage({ role: "user", content: text } as never)).toMatchObject({ label: `${from.name}의 채팅 #${chatId}에서 이어받음`, summary: "시험까지 끝내줘" });
      const attached = fs.readFileSync(path.join(plan.projects[0].path, ".web-agent-manager-uploads", String(created.id), `continued-from-${chatId}.md`), "utf8");
      expect(attached).toContain("결제 오류를 고쳐줘"); expect(attached).toContain("원인을 찾았습니다");
    });
  }

  it("네 공급자 모두로 이어가고, WAM이 넣은 첨부 폴더는 남은 변경으로 세지 않는다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]);
    git(main.folders[0], "update-ref", "refs/remotes/origin/main", "HEAD"); fs.mkdirSync(path.join(main.folders[0], ".web-agent-manager-uploads", "1"), { recursive: true }); fs.writeFileSync(path.join(main.folders[0], ".web-agent-manager-uploads", "1", "a.txt"), "x");
    expect((await check(null, chatId, [MAC])).unsent).toBe(false);
    for (const provider of ["claude", "codex", "grok", "antigravity"]) await continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 2 }, { provider, accountId: null, instruction: "" });
    expect(mac.rows().map((row) => row.provider)).toEqual(["claude", "codex", "grok", "antigravity"]);
    expect(mac.prompts().every(({ text }) => !text.includes("그 컴퓨터에만 있는 것"))).toBe(true);
  });

  it("같은 저장소의 프로젝트가 여럿이면 모두 보이고, 고른 곳에 연다. 다른 프로젝트에는 열지 않는다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]); const { plans } = await check(null, chatId, [PC]);
    expect(plans.pc.projects.map((project) => project.name)).toEqual(["shop", "shop-copy"]);
    await continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: PC, projectId: 1 }, { provider: "codex", accountId: null, instruction: "" });
    expect(pc.rows()).toMatchObject([{ project_id: 1 }]);
    await expect(continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 3 }, { provider: "codex", accountId: null, instruction: "" })).rejects.toThrow("같은 프로젝트가 없습니다");
    expect(mac.rows()).toEqual([]);
  });

  it("고를 수 없는 컴퓨터는 이유를 먼저 알린다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]); const lonely = main.chat(2, [["메모", "답"]]);
    expect((await check(null, lonely, [MAC, PC])).plans).toMatchObject({ mac: { problem: "같은 프로젝트 없음" }, pc: { problem: "같은 프로젝트 없음" } });
    mac.link.old = true; pc.link.offline = true;
    expect((await check(null, chatId, [MAC, PC, { id: "view", name: "상태만", access: "view" }])).plans).toMatchObject({ mac: { problem: "WAM 업데이트 필요" }, pc: { problem: "연결되지 않음" }, view: { problem: "상태만 볼 수 있는 연결" } });
    // 원래 컴퓨터가 옛 버전이면 어디로도 옮길 수 없다.
    const old = mac.chat(2, [["질문", "답"]]);
    expect((await check("mac", old, [MAIN])).plans).toMatchObject({ main: { problem: "지금 컴퓨터의 WAM 업데이트 필요" } });
  });

  it("창을 연 뒤 연결이 끊기거나 옛 버전으로 바뀌어도 조용히 실패하지 않는다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]); const old = mac.chat(2, [["질문", "답"]]); const options = { provider: "codex", accountId: null, instruction: "" };
    const go = (extra: Partial<typeof options & { idempotencyKey: string }> = {}): Promise<unknown> => continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 2 }, { ...options, ...extra });
    mac.link.old = true; await expect(go()).rejects.toThrow("작업용 맥의 WAM이 다른 컴퓨터에서 이어하기를 지원하지 않습니다");
    await expect(continueElsewhere({ nodeId: "mac", name: "작업용 맥", chatId: old }, { computer: MAIN, projectId: 1 }, options)).rejects.toThrow("작업용 맥의 WAM이");
    mac.link.old = false; mac.link.offline = true; await expect(go()).rejects.toThrow("답을 받지 못했습니다");
    await expect(continueElsewhere({ nodeId: "mac", name: "작업용 맥", chatId: old }, { computer: MAIN, projectId: 1 }, options)).rejects.toThrow("새 채팅은 만들지 않았습니다");
    expect(main.rows()).toHaveLength(1); expect(mac.rows()).toHaveLength(1);
    // 만든 뒤에 답만 끊겨도, 그 사이 서버가 다시 켜져도 같은 Idempotency-Key로 다시 보내면 채팅과 첫 메시지를 두 번 만들지 않는다.
    mac.link.offline = false; mac.link.dropAfterReceive = true;
    await expect(go({ idempotencyKey: "drop-retry-key-001" })).rejects.toThrow("새 채팅이 생겼는지 먼저 확인");
    expect(mac.rows()).toHaveLength(2); expect(mac.prompts()).toHaveLength(1);
    mac.link.dropAfterReceive = false; mac.restart();
    const replayed = await go({ idempotencyKey: "drop-retry-key-001" }) as { id: number };
    expect(replayed.id).toBe(mac.rows()[1].id); expect(mac.rows()).toHaveLength(2); expect(mac.prompts()).toHaveLength(1);
  });

  it("같은 Idempotency-Key의 동시 요청·충돌·실패 후 재시도를 올바르게 처리한다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]);
    const { continuation } = await (await fetch(`/api/chats/${chatId}/continuation`, { method: "POST" })).json() as { continuation: Record<string, unknown> };
    // 진행 중 같은 키가 겹쳐 들어와도 채팅과 첫 메시지는 하나만 만든다.
    let entered!: () => void; const atReceive = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    const realReceive = mac.branches.receiveChat.bind(mac.branches);
    const receiveSpy = vi.spyOn(mac.branches, "receiveChat").mockImplementationOnce(async (...args) => { entered(); await held; return realReceive(...args); });
    const body = { continuation, projectId: 2, provider: "codex", accountId: null, instruction: "한 번만", computer: "메인" };
    const first = fetch("/api/federation/nodes/mac/api/chats/continue", { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": "concurrent-key-001" }, body: JSON.stringify(body) });
    await atReceive;
    const second = fetch("/api/federation/nodes/mac/api/chats/continue", { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": "concurrent-key-001" }, body: JSON.stringify(body) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const [reply1, reply2] = await Promise.all([first, second]);
    const [json1, json2] = await Promise.all([reply1.json(), reply2.json()]) as Array<{ chat: { id: number } }>;
    expect([reply1.status, reply2.status].sort()).toEqual([200, 201]);
    expect(receiveSpy).toHaveBeenCalledTimes(1);
    expect(json1.chat.id).toBe(json2.chat.id); expect(mac.rows()).toHaveLength(1); expect(mac.prompts()).toHaveLength(1);
    // 같은 키를 다른 요청에 재사용하면 409로 막고, 잘못된 형식의 키는 400으로 막는다.
    const conflict = await fetch("/api/federation/nodes/mac/api/chats/continue", { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": "concurrent-key-001" }, body: JSON.stringify({ ...body, provider: "claude" }) });
    expect(conflict.status).toBe(409);
    const badKey = await fetch("/api/federation/nodes/mac/api/chats/continue", { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": "short" }, body: JSON.stringify(body) });
    expect(badKey.status).toBe(400);
    // 생성이 실패한 키는 남기지 않아 같은 키로 다시 시도할 수 있다.
    mac.start.mockImplementationOnce(() => { throw new Error("일시 실패"); });
    await expect(continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 2 }, { provider: "claude", accountId: null, instruction: "", idempotencyKey: "retry-after-fail-01" })).rejects.toThrow("일시 실패");
    expect(mac.rows()).toHaveLength(1);
    await continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 2 }, { provider: "claude", accountId: null, instruction: "", idempotencyKey: "retry-after-fail-01" });
    expect(mac.rows()).toHaveLength(2);
  });

  it("같은 컴퓨터에서 이어갈 때도 같은 키로 다시 보내면 채팅을 하나만 만든다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]);
    const send = (instruction: string): Promise<Response> => fetch(`/api/chats/${chatId}/continue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "claude", accountId: null, instruction, idempotencyKey: "same-computer-01" }) });
    const first = await send("시험까지"); const again = await send("시험까지");
    expect([first.status, again.status]).toEqual([201, 200]);
    expect((await again.json()).chat.id).toBe((await first.json()).chat.id);
    expect((await send("다른 일")).status).toBe(409);
    expect(main.rows()).toHaveLength(2); expect(main.prompts()).toHaveLength(1);
  });

  it("켜지 못한 채팅의 첨부를 치울 때 링크를 따라가 프로젝트 밖을 지우지 않는다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]); const outside = path.join(mac.root, "outside");
    // 새 채팅은 이 컴퓨터의 첫 채팅이라 번호가 1이다.
    fs.mkdirSync(path.join(outside, "1"), { recursive: true }); fs.writeFileSync(path.join(outside, "1", "keep.txt"), "x");
    fs.symlinkSync(outside, path.join(mac.folders[1], ".web-agent-manager-uploads"), "junction");
    await expect(continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 2 }, { provider: "codex", accountId: null, instruction: "" })).rejects.toThrow();
    expect(mac.rows()).toEqual([]); expect(fs.readdirSync(path.join(outside, "1"))).toEqual(["keep.txt"]);
  });

  it("메인 502/504와 로컬 401/404/426을 하나의 규칙으로 구분해 안내한다", async () => {
    expect(isUnreachable(new TypeError("fetch failed"), null)).toBe(true);
    expect(isUnreachable(new InterruptedResponseError(), "mac")).toBe(true);
    expect(isUnreachable(new ApiError("HTTP 504", 504, "HTTP 504", false), null)).toBe(true);
    expect(isUnreachable(new ApiError("HTTP 502", 502, "HTTP 502", true), "mac")).toBe(true);
    expect(isUnreachable(new ApiError("fetch failed", 400, "fetch failed", false), "mac")).toBe(true);
    expect(isUnreachable(new ApiError("잘못된 요청", 400, "잘못된 요청", false), null)).toBe(false);
    // 그 컴퓨터 앞의 프록시가 대신 답한 것은 이유가 없고, WAM이 거절한 것은 5xx라도 이유가 있다.
    expect(isUnreachable(new ApiError("HTTP 524", 524, "HTTP 524", true), "mac")).toBe(true);
    expect(isUnreachable(new ApiError("실행 실패", 502, "실행 실패", true), "mac")).toBe(false);
    expect(isUnreachable(new ApiError("그 컴퓨터가 메인에 연결돼 있지 않습니다.", 502, "그 컴퓨터가 메인에 연결돼 있지 않습니다.", false), "mac")).toBe(true);
    for (const status of [401, 403, 404, 409, 426]) {
      expect(isUnreachable(new ApiError(`err ${status}`, status, `err ${status}`, false), "mac"), String(status)).toBe(false);
      expect(isUnreachable(new ApiError(`err ${status}`, status, `err ${status}`, true), "mac"), `up ${status}`).toBe(false);
    }
    // 서브 → 메인에서 앞단 프록시가 504를 돌려주면 확인 안내와 '연결되지 않음'을 보인다.
    const macChat = mac.chat(2, [["질문", "답"]]);
    main.link.gatewayStatus = 504;
    expect((await check("mac", macChat, [MAIN])).plans).toMatchObject({ main: { problem: "연결되지 않음" } });
    await expect(continueElsewhere({ nodeId: "mac", name: "작업용 맥", chatId: macChat }, { computer: MAIN, projectId: 1 }, { provider: "codex", accountId: null, instruction: "" })).rejects.toThrow("메인의 답을 받지 못했습니다. 새 채팅이 생겼는지 먼저 확인");
    main.link.gatewayStatus = 0;
    // 메인 → 서브에서 메인이 404(없는 노드)로 막은 경우는 전송 전에 막힌 실제 이유를 그대로 보인다.
    const mainChat = main.chat(1, [["질문", "답"]]);
    const ghost: ContinueComputer = { id: "ghost", name: "지운 PC" };
    expect((await check(null, mainChat, [ghost])).plans).toMatchObject({ ghost: { problem: "연결된 컴퓨터를 찾을 수 없습니다." } });
    await expect(continueElsewhere({ nodeId: null, name: "메인", chatId: mainChat }, { computer: ghost, projectId: 1 }, { provider: "codex", accountId: null, instruction: "" })).rejects.toThrow("연결된 컴퓨터를 찾을 수 없습니다.");
  });

  it("준비 단계는 대화 본문을 읽지 않고, 느린 컴퓨터가 있어도 커밋하지 않은 변경 경고를 즉시 알린다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]);
    fs.writeFileSync(path.join(main.folders[0], "미커밋.txt"), "x");
    const parseSpy = vi.spyOn(main.historyCache, "get");
    let releasePc!: () => void; const pcHeld = new Promise<void>((resolve) => { releasePc = resolve; });
    pc.link.hold = (reqPath) => (reqPath === "/api/chats/continue/projects" ? pcHeld : undefined);
    const sourceEvents: boolean[] = []; const plans: Record<string, ContinuePlan> = {};
    const checking = checkContinuePlaces({ nodeId: null, chatId }, [MAC, PC], (id, plan) => { plans[id ?? "main"] = plan; }, (left) => { sourceEvents.push(left); });
    await vi.waitFor(() => expect(sourceEvents).toEqual([true]));
    await vi.waitFor(() => expect(plans.mac?.projects).toHaveLength(1));
    // PC가 아직 응답하지 않았는데도 경고와 맥 결과가 먼저 도착했고, 대화 본문 파싱은 전혀 하지 않았다.
    expect(plans.pc).toBeUndefined();
    expect(parseSpy).not.toHaveBeenCalled();
    releasePc();
    await checking; expect(plans.pc.projects).toHaveLength(2); expect(sourceEvents).toEqual([true]);
    pc.link.hold = null;
    // metaOnly 응답은 대화 본문이 없어 /chats/continue에 그대로 넘길 수 없다.
    const meta = await (await fetch(`/api/chats/${chatId}/continuation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ metaOnly: true }) })).json() as { continuation: Record<string, unknown> };
    expect(meta.continuation).not.toHaveProperty("transcript");
    const rejected = await fetch("/api/federation/nodes/mac/api/chats/continue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ continuation: meta.continuation, projectId: 2, provider: "codex", computer: "메인" }) });
    expect(rejected.status).toBe(400);
  });

  it("기다리는 사이 화면에서 컴퓨터를 바꿔도 처음 고른 컴퓨터에 만든다", async () => {
    const chatId = main.chat(1, [["질문", "답"]]);
    const running = continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 2 }, { provider: "codex", accountId: null, instruction: "" });
    setActiveFederationNode("pc"); await running;
    expect(mac.rows()).toHaveLength(1); expect(pc.rows()).toEqual([]); expect(pc.received).toEqual([]);
  });

  it("권한 제한을 그대로 지키고, 지킬 수 없거나 알 수 없으면 채팅을 만들지 않는다", async () => {
    const readOnly = main.chat(1, [["질문", "답"]], { taskKind: "analysis", permissions: { sandbox: "read-only", approvalMode: "on-request" }, runtime: { model: "gpt-6.1-sol" } });
    const go = (chatId: number, provider: string): Promise<unknown> => continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 2 }, { provider, accountId: null, instruction: "" });
    const last = (): ReturnType<typeof projectProfileLaunch> => projectProfileLaunch(mac.rows().at(-1)!.preset_config_json as string, mac.folders[1]);
    for (const provider of ["claude", "codex", "grok", "antigravity"]) { await go(readOnly, provider); expect(last(), provider).toMatchObject({ sandbox: "read-only", approvalMode: "on-request", model: null }); }
    // 추가 쓰기 경로는 원래 컴퓨터의 폴더라 넘기지 않는다.
    const paths = main.chat(1, [["질문", "답"]], { permissions: { sandbox: "workspace-write", additionalWritePaths: [main.root] } });
    await go(paths, "claude"); expect(last()).toMatchObject({ sandbox: "workspace-write", additionalWritePaths: [] });
    const count = mac.rows().length;
    const tools = main.chat(1, [["질문", "답"]], { permissions: { sandbox: "workspace-write", disallowedTools: ["Bash"] } });
    for (const provider of ["codex", "antigravity"]) await expect(go(tools, provider)).rejects.toThrow("지킬 수 없어");
    await go(tools, "claude"); expect(last()).toMatchObject({ disallowedTools: ["Bash"] });
    // 켜다가 실패하면 만들던 채팅과 첨부 폴더를 함께 지운다.
    const nextChatId = (mac.rows().at(-1)?.id as number ?? 0) + 1;
    mac.start.mockImplementationOnce(() => { throw new Error("실행 실패"); }); await expect(go(readOnly, "codex")).rejects.toThrow("실행 실패");
    expect(fs.existsSync(path.join(mac.folders[1], ".web-agent-manager-uploads", String(nextChatId)))).toBe(false);
    // 권한 설정이 빠지거나 깨진 요청을 제한 없는 채팅으로 보지 않는다.
    const { continuation } = await (await fetch(`/api/chats/${readOnly}/continuation`, { method: "POST" })).json() as { continuation: Record<string, unknown> };
    for (const restrictions of [undefined, "", "깨짐", "[]", 0]) {
      const reply = await fetch("/api/federation/nodes/mac/api/chats/continue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ continuation: { ...continuation, restrictions }, projectId: 2, provider: "codex", computer: "메인" }) });
      expect([reply.status, ((await reply.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("같은 버전으로 업데이트")]);
    }
    expect(mac.rows()).toHaveLength(count + 1);
  });

  it("원격 저장소 없는 로컬 폴더는 다른 저장소에 매칭하지 않고, '프로젝트 없음'은 상위 .git 영향 없이 전용 폴더로 이어간다", async () => {
    // 원격 없는 로컬 shop 프로젝트는 다른 원격(other/shop)이 붙은 맥의 shop에 매칭되지 않는다.
    const localShop = path.join(main.root, "local-shop"); fs.mkdirSync(localShop);
    main.database.prepare("INSERT INTO projects(id, name, path) VALUES (8, 'shop', ?)").run(localShop);
    main.folders[7] = localShop;
    const localShopChat = main.chat(8, [["로컬 질문", "답"]]);
    expect((await check(null, localShopChat, [MAC])).plans).toMatchObject({ mac: { problem: "같은 프로젝트 없음" } });
    // 원격이 있는데 SSH 별칭이라 견줄 수 없으면 예전처럼 이름으로 찾는다.
    execFileSync("git", ["init", "-q", "-b", "main", localShop]); git(localShop, "commit", "-q", "--allow-empty", "-m", "shop"); git(localShop, "remote", "add", "origin", "git@github-work:me/shop.git");
    expect((await check(null, localShopChat, [MAC])).plans.mac).not.toHaveProperty("problem");
    // 상위 폴더가 dotfiles Git 저장소여도 '프로젝트 없음'은 Git 상태와 무관하게 매칭된다.
    const dotfiles = path.join(main.root, "home-dotfiles"); fs.mkdirSync(dotfiles);
    execFileSync("git", ["init", "-q", "-b", "main", dotfiles]);
    git(dotfiles, "remote", "add", "origin", "https://github.com/user/dotfiles.git");
    git(dotfiles, "commit", "-q", "--allow-empty", "-m", "dotfiles");
    fs.writeFileSync(path.join(dotfiles, "dirty.txt"), "x");
    const mainNoProject = path.join(dotfiles, "wam-no-project"); fs.mkdirSync(mainNoProject);
    const macNoProject = path.join(mac.root, "wam-no-project"); fs.mkdirSync(macNoProject);
    main.database.prepare("INSERT INTO projects(id, name, path, projectless) VALUES (9, '프로젝트 없음', ?, 1)").run(mainNoProject);
    mac.database.prepare("INSERT INTO projects(id, name, path, projectless) VALUES (9, '프로젝트 없음', ?, 1)").run(macNoProject);
    main.folders[8] = mainNoProject;
    const chatId = main.chat(9, [["여행 계획", "답"]]); const { plans, unsent } = await check(null, chatId, [MAC, PC]);
    expect(unsent).toBe(false);
    expect(plans).toMatchObject({ mac: { projects: [{ id: 9 }] }, pc: { problem: "같은 프로젝트 없음" } });
    // 세션 시작이 실패하면 방금 만든 전용 폴더와 첨부 파일도 함께 지운다.
    mac.start.mockImplementationOnce(() => { throw new Error("시작 실패"); });
    await expect(continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 9 }, { provider: "codex", accountId: null, instruction: "" })).rejects.toThrow("시작 실패");
    expect(mac.rows()).toEqual([]);
    const leftoverChats = fs.readdirSync(macNoProject, { recursive: true, encoding: "utf8" }).filter((entry) => entry.includes("chat-") || entry.includes("continued-from-"));
    expect(leftoverChats).toEqual([]);
    await continueElsewhere({ nodeId: null, name: "메인", chatId }, { computer: MAC, projectId: 9 }, { provider: "codex", accountId: null, instruction: "" });
    const [row] = mac.rows(); expect(String(row.worktree_path)).toContain(path.join("wam-no-project", "20"));
    expect(fs.existsSync(path.join(String(row.worktree_path), ".web-agent-manager-uploads", String(row.id), `continued-from-${chatId}.md`))).toBe(true);
  });

  it("실제 인증·CSRF·권한 미들웨어에서 일반 사용자·임시 로그인·시험 계정·보기만 연결은 새 이어하기 경로를 호출할 수 없다", async () => {
    const guarded = await installation([{ name: "shop", remote: SHOP }]);
    const chatId = guarded.chat(1, [["질문", "답"]]);
    guarded.database.prepare("INSERT INTO users(id, username, password_hash, role, access_scope) VALUES (2, 'viewer', 'x', 'user', 'standard')").run();
    guarded.database.prepare("INSERT INTO users(id, username, password_hash, role, access_scope, temporary_expires_at) VALUES (3, 'guest', 'x', 'user', 'standard', datetime('now', '+1 hour'))").run();
    guarded.database.prepare("INSERT INTO users(id, username, password_hash, role, access_scope) VALUES (4, 'tester', 'x', 'user', 'test_only')").run();
    const testAccess = new TestAccessService({ database: guarded.database, config: guarded.config, disconnect: () => undefined, discard: async () => undefined, notify: () => undefined });
    cleanups.push(() => testAccess.close());
    await testAccess.setEnabled(true, 1);
    const secret = "s".repeat(40);
    await testAccess.create(chatId, crypto.createHash("sha256").update(secret).digest("hex"));
    const adminSession = createWebSession(guarded.database, guarded.config, 1)!;
    const viewerSession = createWebSession(guarded.database, guarded.config, 2)!;
    const guestSession = createWebSession(guarded.database, guarded.config, 3)!;
    const testerSession = createWebSession(guarded.database, guarded.config, 4)!;
    const viewToken = createFederationAgentToken(guarded.database, 1, "view");
    const url = await guarded.serve((app) => {
      app.use(createSessionLoader(guarded.database));
      app.use(authenticateFederationAgent(guarded.database));
      app.post("/api/test-access/enter", (request: AuthenticatedRequest, response) => {
        if (!testAccess.enter(request, response)) { response.status(403).end(); return; }
        response.json({ ok: true });
      });
      app.use(testAccess.guard);
      app.use("/api", requireAuth, requireCsrf, restrictTestOnlyMutations);
      app.use("/api/chats/:id", limitViewerToUserChats(guarded.database));
    });
    const entered = await fetch(`${url}/api/test-access/enter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret }) });
    expect(entered.status).toBe(200);
    const testCookie = entered.headers.get("set-cookie")?.split(";")[0] ?? "";
    const testCsrf = (guarded.database.prepare("SELECT csrf_token FROM web_sessions ORDER BY id DESC LIMIT 1").get() as { csrf_token: string }).csrf_token;
    const exported = await (await fetch(`${url}/api/chats/${chatId}/continuation`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `web_agent_manager_session=${adminSession.token}`, "x-csrf-token": adminSession.csrfToken },
      body: JSON.stringify({}),
    })).json() as { continuation: Record<string, unknown> };
    const endpoints: Array<[string, object]> = [
      [`/api/chats/${chatId}/continuation`, { metaOnly: true }],
      ["/api/chats/continue/projects", { project: exported.continuation.project }],
      ["/api/chats/continue", { continuation: exported.continuation, projectId: 1, provider: "codex", accountId: null, instruction: "", computer: "메인" }],
    ];
    const deniedHeaders: Array<[string, Record<string, string>, number]> = [
      ["비로그인", {}, 401],
      ["CSRF 누락", { cookie: `web_agent_manager_session=${adminSession.token}` }, 403],
      ["일반 사용자", { cookie: `web_agent_manager_session=${viewerSession.token}`, "x-csrf-token": viewerSession.csrfToken }, 403],
      ["임시 로그인", { cookie: `web_agent_manager_session=${guestSession.token}`, "x-csrf-token": guestSession.csrfToken }, 403],
      ["고정 시험 계정", { cookie: `web_agent_manager_session=${testerSession.token}`, "x-csrf-token": testerSession.csrfToken }, 403],
      ["실기기 시험 계정", { cookie: testCookie, "x-csrf-token": testCsrf }, 403],
      ["보기만 연결 토큰", { authorization: `Bearer ${viewToken}` }, 403],
    ];
    const beforeCount = guarded.rows().length;
    for (const [endpoint, payload] of endpoints) {
      for (const [label, headers, expectedStatus] of deniedHeaders) {
        const reply = await fetch(`${url}${endpoint}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload) });
        expect(reply.status, `${label} -> ${endpoint}`).toBe(expectedStatus);
      }
    }
    expect(guarded.rows()).toHaveLength(beforeCount);
    const allowed = await fetch(`${url}/api/chats/continue`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `web_agent_manager_session=${adminSession.token}`, "x-csrf-token": adminSession.csrfToken },
      body: JSON.stringify(endpoints[2][1]),
    });
    expect(allowed.status).toBe(201);
    expect(guarded.rows()).toHaveLength(beforeCount + 1);
  });
});

describe("메인의 AI가 다른 컴퓨터의 채팅 읽기 (#407)", () => {
  const setup = async () => {
    const callers = new ChatCallerRegistry(main.database, main.root);
    const remote = new RemoteDelegationService({ database: main.database, federation, sessions: {} });
    const computerAccess = new ComputerAccessService({ database: main.database, federation, changed: () => undefined, findComputer: (value) => remote.findComputer(value) });
    // 맥의 임시 폴더는 경로가 길어 agentSocketPath가 홈 폴더를 고를 수 있다. 짧은 이름으로 임시 폴더에 둔다.
    const socketPath = process.platform === "win32" ? agentSocketPath(main.root) : path.join(main.root, "b.sock");
    const bridge = new AgentBridge({ database: main.database, adapters: main.adapters, historyCache: main.historyCache, sessions: main.sessions as never, remote, computerAccess, callers, socketPath });
    await bridge.start();
    cleanups.push(() => bridge.close());
    const askRaw = (caller: string | undefined, method: string, params: object): Promise<{ ok: boolean; result?: any; error?: string }> => new Promise((resolve, reject) => {
      const client = net.createConnection(socketPath);
      let text = "";
      client.setEncoding("utf8");
      client.on("error", reject);
      client.on("data", (chunk) => {
        text += chunk;
        const newline = text.indexOf("\n");
        if (newline >= 0) { client.end(); resolve(JSON.parse(text.slice(0, newline))); }
      });
      client.on("connect", () => client.write(`${JSON.stringify({ id: 1, method, ...(caller ? { caller } : {}), params })}\n`));
    });
    const ask = async (caller: string | undefined, method: string, params: object): Promise<any> => {
      const reply = await askRaw(caller, method, params);
      if (!reply.ok) throw new Error(reply.error);
      return reply.result;
    };
    const callerOf = (chatId: number): string => callers.environment(chatId).WEB_AGENT_MANAGER_CHAT_REF;
    return { ask, askRaw, callerOf };
  };

  it("프로젝트의 채팅 목록과 닫힌 채팅의 대화를 읽고, 비밀값은 가리고 길이를 줄인다", async () => {
    const { ask, callerOf } = await setup(); const secret = `ghp_${"a1".repeat(18)}`;
    // 메인에도 같은 번호의 채팅이 있어, 잘못 읽으면 드러난다.
    const mainChat = main.chat(1, [["메인의 질문", "메인의 답"]]);
    const ref = callerOf(mainChat);
    const closed = mac.chat(2, [["첫 질문", "가".repeat(5_000)], [`토큰은 ${secret} 입니다`, "결제 오류를 고쳤습니다"]]); mac.link.old = true;
    const list = await ask(ref, "chats.list", { computer: "작업용 맥", projectPath: mac.folders[1], cwd: main.folders[0] });
    expect(list).toMatchObject({ computer: "작업용 맥", project: { name: "shop-work" }, chats: [{ id: closed, provider: "codex", title: "결제 고치기", status: "stopped", busy: false }] });
    const context = await ask(ref, "context.get", { computer: "작업용 맥", chatId: closed, cwd: main.folders[0] });
    expect(context.chat).toMatchObject({ id: closed, status: "stopped" }); expect(context.messages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const text = JSON.stringify(context); expect(text).toContain("결제 오류를 고쳤습니다"); expect(text).not.toContain("메인의"); expect(text).not.toContain(secret); expect(text).toContain("[가림]");
    expect(context.messages[1].content).toHaveLength(4_000 + "\n…(1000자 생략)".length);
    expect(await ask(ref, "context.get", { computer: "작업용 맥", chatId: closed, limit: 1, cwd: main.folders[0] })).toMatchObject({ hasMore: true, messages: [{ content: "결제 오류를 고쳤습니다" }] });
    // 새 도구와 computer_read의 대화는 같은 코드로 읽는다.
    expect((await ask(ref, "computer.read", { computer: "작업용 맥", view: "messages", chatId: closed, lines: 1 })).content).toContain("결제 오류를 고쳤습니다");
  });

  it("대화가 많으면 최근 글부터 담고 앞쪽을 뺀 것을 알린다", async () => {
    const { ask, callerOf } = await setup();
    const ref = callerOf(main.chat(1, [["메인의 질문", "답"]]));
    const chatId = pc.chat(2, Array.from({ length: 30 }, (_, index): [string, string] => [`${index}번째 질문`, "나".repeat(3_900)]));
    const { messages, hasMore } = await ask(ref, "context.get", { computer: "윈도우", chatId, limit: 200, cwd: main.folders[0] });
    expect(hasMore).toBe(true); expect(messages.length).toBeLessThan(35); expect(JSON.stringify(messages)).toContain("29번째 질문"); expect(JSON.stringify(messages)).not.toContain("\"0번째 질문");
  });

  it("worktree 채팅에서도 sourceChatId로 현재 프로젝트를 자동 추론하고, 알 수 없으면 고르게 한다", async () => {
    const { ask, callerOf } = await setup();
    const recent = pc.chat(2, [["질문", "답"]]);
    // 프로젝트 폴더 바깥에 있는 worktree에서 실행되는 채팅의 cwd는 projects.path와 겹치지 않는다.
    const worktree = path.join(main.root, "external-wt-shop"); fs.mkdirSync(worktree);
    const wtChat = main.chat(1, [["워크트리 작업", "답"]], null, "running", worktree);
    const wtRef = callerOf(wtChat);
    expect(await ask(wtRef, "chats.list", { computer: "윈도우", cwd: worktree })).toMatchObject({ project: { name: "shop" }, chats: [{ id: recent }] });
    expect(await ask(wtRef, "context.get", { computer: "윈도우", provider: "codex", cwd: worktree })).toMatchObject({ chat: { id: recent } });
    // 이 컴퓨터의 채팅을 볼 때도 같은 규칙으로 찾는다.
    expect(await ask(wtRef, "chats.list", { cwd: worktree })).toMatchObject({ project: { name: "shop" }, chats: [{ id: wtChat }] });
    // 상대 컴퓨터에 같은 이름의 프로젝트가 없는 채팅(notes)은 projectPath를 요구한다.
    const notesRef = callerOf(main.chat(2, [["메모", "답"]]));
    await expect(ask(notesRef, "chats.list", { computer: "윈도우", cwd: main.folders[1] })).rejects.toThrow("projectPath로 정해 주세요");
    await expect(ask(wtRef, "chats.list", { computer: "없는 컴퓨터", cwd: worktree })).rejects.toThrow("연결된 컴퓨터가 아닙니다");
    main.database.prepare("UPDATE federation_nodes SET access = 'view' WHERE id = 'pc'").run();
    await expect(ask(wtRef, "chats.list", { computer: "윈도우", cwd: worktree })).rejects.toThrow("상태만 볼 수 있게");
    // 읽기만 한다.
    expect([...mac.received, ...pc.received].every((line) => line.startsWith("GET "))).toBe(true);
  });

  it("삭제(비활성) 프로젝트와 시험용 프로젝트(TEST_PROJECT)의 원격 채팅은 읽지 못한다 (#407)", async () => {
    const { ask, callerOf } = await setup();
    const ref = callerOf(main.chat(1, [["질문", "답"]]));
    const deletedDir = path.join(mac.root, "deleted-project"); fs.mkdirSync(deletedDir);
    const testDir = path.join(mac.root, "test-project"); fs.mkdirSync(testDir);
    mac.database.prepare("INSERT INTO projects(id, name, path, active) VALUES (20, 'old', ?, 0)").run(deletedDir);
    mac.database.prepare("INSERT INTO projects(id, name, path, active) VALUES (21, 'qa', ?, ?)").run(testDir, TEST_PROJECT);
    const deletedChat = mac.chat(20, [["삭제 프로젝트 비밀", "비밀 답"]]);
    const testChat = mac.chat(21, [["시험 프로젝트 비밀", "비밀 답"]]);
    mac.received.length = 0;
    for (const targetChatId of [deletedChat, testChat]) {
      await expect(ask(ref, "context.get", { computer: "작업용 맥", chatId: targetChatId })).rejects.toThrow("채팅을 찾을 수 없습니다");
      await expect(ask(ref, "computer.read", { computer: "작업용 맥", view: "messages", chatId: targetChatId })).rejects.toThrow("채팅을 찾을 수 없습니다");
    }
    expect(mac.received.some((line) => line.includes("/messages"))).toBe(false);
  });

  it("어느 채팅이 부르는지 모르는 요청은 소켓에서도 다른 컴퓨터의 대화를 읽지 못하고, 연결된 컴퓨터는 메인을 읽지 못한다", async () => {
    const { askRaw, callerOf } = await setup();
    const ref = callerOf(main.chat(1, [["질문", "답"]]));
    pc.chat(2, [["원격 질문", "원격 답"]]);
    for (const method of ["chats.list", "context.get"]) {
      expect(await askRaw(undefined, method, { computer: "윈도우" })).toMatchObject({ ok: false, error: expect.stringContaining("WAM 채팅에서만") });
      expect(await askRaw(undefined, method, { cwd: main.folders[0] })).toMatchObject({ ok: true });
      expect(await askRaw(ref, method, { computer: "윈도우" })).toMatchObject({ ok: true });
    }
    // 서브 컴퓨터(mac)에는 federation_nodes에 메인이 없으므로 메인의 대화를 읽을 수 없다.
    const macVault = new CredentialVault(mac.database, mac.root);
    const macFederation = new FederationService(mac.database, macVault, "http://10.0.0.2:1"); cleanups.push(() => macFederation.close());
    const macRemote = new RemoteDelegationService({ database: mac.database, federation: macFederation, sessions: {} });
    const macAccess = new ComputerAccessService({ database: mac.database, federation: macFederation, changed: () => undefined, findComputer: (value) => macRemote.findComputer(value) });
    const macBridge = new AgentBridge({ database: mac.database, adapters: mac.adapters, historyCache: mac.historyCache, sessions: mac.sessions as never, remote: macRemote, computerAccess: macAccess, socketPath: agentSocketPath(mac.root) });
    cleanups.push(() => macBridge.close());
    await expect(macBridge.execute({ method: "chats.list", params: { computer: "메인", cwd: mac.folders[1] } })).rejects.toThrow("연결된 컴퓨터가 아닙니다");
    await expect(macBridge.execute({ method: "context.get", params: { computer: "메인", chatId: 1, cwd: mac.folders[1] } })).rejects.toThrow("연결된 컴퓨터가 아닙니다");
  });
});
