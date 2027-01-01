import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createWebSession, requireAuth, requireCsrf, type AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { errorBody } from "../src/server/core/text-error";
import { createBrowserComputerRouter } from "../src/server/routes/browser-computer-routes";
import { createBrowserRouter } from "../src/server/routes/browser-routes";
import { createCliPromptRouter } from "../src/server/routes/cli-prompt-routes";
import { createFederationRouter } from "../src/server/routes/federation-routes";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { BrowserComputers } from "../src/server/services/browser-computers";
import { findBrowserExecutable } from "../src/server/services/browser-rules";
import { BrowserSeatService } from "../src/server/services/browser-seats";
import { ChatBrowserService, type AgentBrowserResult } from "../src/server/services/chat-browser";
import { ChatDeletionService } from "../src/server/services/chat-deletion";
import { ChatGrants } from "../src/server/services/chat-grants";
import { CliPromptAutomation } from "../src/server/services/cli-prompt-automation";
import { CredentialVault } from "../src/server/services/credential-vault";
import { authenticateFederationAgent, createFederationAgentToken, FederationService } from "../src/server/services/federation";
import { RemoteDelegationService } from "../src/server/services/remote-delegation";
import { RealtimeHub } from "../src/server/services/realtime";
import { ToolApprovals } from "../src/server/services/tool-approvals";
import { closeLeftBrowsers, quietBrowser } from "./quiet-browser";

const executable = quietBrowser(findBrowserExecutable());
const profiles = new Set<string>();
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
afterAll(() => closeLeftBrowsers(profiles));

const listen = async (handler: http.RequestListener, host = "127.0.0.1"): Promise<{ server: http.Server; port: number }> => {
  const server = http.createServer(handler); await new Promise<void>((resolve) => server.listen(0, host, resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { server, port: (server.address() as AddressInfo).port };
};

// WAM 한 대. 브라우저 서비스는 실제 크롬을 켠다.
function machine(name: string, options: { ownUrls?: string[]; lookup?: (host: string) => Promise<string[]> } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wam-seat-"))); const link: { hub?: RealtimeHub } = {}; const notices: Array<{ event: string; chatId?: number }> = [];
  const database = openDatabase({ rootDir: root, homeDir: root, dataDir: root } as AppConfig); const vault = new CredentialVault(database, root);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, ?, ?), (2, '둘째', ?)").run(name, path.join(root, "a"), path.join(root, "b"));
  database.prepare("INSERT INTO chats(id, project_id, provider, title, tmux_name) VALUES (1, 1, 'codex', ?, 't1'), (2, 1, 'grok', '다른 채팅', 't2'), (3, 2, 'claude', '둘째 채팅', 't3')").run(`${name} 채팅`);
  const seats: BrowserSeatService = new BrowserSeatService({ database, dataDir: root, browser: () => browser });
  const browser: ChatBrowserService = new ChatBrowserService({
    database, dataDir: root, vault, ownUrls: options.ownUrls ?? ["http://10.9.9.9:1"], lookup: options.lookup, executable: () => executable, capacity: () => ({ cpuCores: 4, availableMemory: 8e9, cpuUsage: 0 }), seats,
    approvals: new ToolApprovals(database, { notify: async (_id, event, _text, shown) => { notices.push({ event, chatId: shown?.push?.chatId }); } }),
    transport: { browserFrame: (ids, frame) => link.hub?.browserFrame(ids, frame) ?? true, browserState: (state) => { link.hub?.browserState(state); }, browserMirror: () => undefined, mirrorRoom: () => false, framesWanted: () => true },
  });
  cleanups.push(async () => { const folder = path.join(root, "browser-profiles"); if (fs.existsSync(folder)) for (const name of fs.readdirSync(folder)) profiles.add(path.join(folder, name)); await browser.shutdown(); database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  return { root, database, vault, seats, browser, link, notices };
}

// index.ts와 같은 구성으로 API를 단다. 두 대가 같은 것을 써야, 실제 서버에서만 이어지는 길을 시험이 빠뜨리지 않는다.
function mount(app: express.Express, { database, browser, seats }: ReturnType<typeof machine>, computers: BrowserComputers): void {
  app.use("/api", createBrowserRouter(browser, new ChatGrants(database), computers)); app.use("/api", createBrowserComputerRouter(computers, seats));
  app.use("/api", createCliPromptRouter(database, new CliPromptAutomation(database, [], { notify: async () => undefined }, { isUpdating: () => false, update: async () => { throw new Error("unused"); } }), () => { browser.releaseAuto(); return computers.allowanceChanged(); }));
}
const failed = (error: Error & { statusCode?: number }, _request: express.Request, response: express.Response, _next: express.NextFunction): void => { response.status(error.statusCode ?? 400).json(errorBody(error)); };

// 실제 HTTP로 이은 두 대. old면 다른 컴퓨터가 이 기능을 모른다.
async function connect({ old = false, access = "full", mainOwnUrls, pcOwnUrls, pcLookup }: { old?: boolean; access?: string; mainOwnUrls?: string[]; pcOwnUrls?: string[]; pcLookup?: (host: string) => Promise<string[]> } = {}) {
  const pc = machine("윈도우", { ownUrls: pcOwnUrls, lookup: pcLookup }); const app = express(); app.use(express.json()); app.use(authenticateFederationAgent(pc.database)); app.use("/api", requireAuth, requireCsrf);
  const calls: string[] = []; app.use((request, _response, next) => { calls.push(`${request.method} ${request.path}`); next(); });
  const { server, port } = await listen(app);
  const main = machine("메인", { ownUrls: mainOwnUrls }); const federation = new FederationService(main.database, main.vault, "http://10.0.0.1:1"); cleanups.push(() => federation.close());
  const token = main.vault.put("system", "pc", "federation", "agent-token", createFederationAgentToken(pc.database, 1));
  main.database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, access, created_by) VALUES ('pc', 'home-pc', ?, ?, ?, 1)").run(`http://127.0.0.1:${port}`, token, access);
  const remote = new RemoteDelegationService({ database: main.database, federation, sessions: {} as never }); const changed = vi.fn();
  const create = (): BrowserComputers => { const made = new BrowserComputers({ database: main.database, federation, browser: main.browser, findComputer: (value) => remote.findComputer(value), changed, approvals: new ToolApprovals(main.database, { notify: async (_id, event, _text, shown) => { main.notices.push({ event, chatId: shown?.push?.chatId }); } }) }); cleanups.push(() => made.close()); return made; };
  const computers = create();
  const far = new FederationService(pc.database, pc.vault, ""); const farComputers = new BrowserComputers({ database: pc.database, federation: far, browser: pc.browser, findComputer: () => { throw new Error("없음"); }, changed: () => undefined }); cleanups.push(() => { farComputers.close(); return far.close(); });
  if (!old) mount(app, pc, farComputers);
  app.use("/api", (_request, response) => { response.status(404).json({ error: "요청한 API가 없습니다." }); }); app.use(failed);
  // 메인의 화면이 부르는 API (내부망 + 최근 본인 확인 완료된 실제 관리자 세션 기준)
  const own = express(); own.use(express.json()); own.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role: "admin" } as never; request.authSession = { temporary: false } as never; request.trustedNetwork = true; request.recentReauth = true; next(); }); mount(own, main, computers); own.use("/api", createFederationRouter(main.database, federation)); own.use(failed);
  const home = `http://127.0.0.1:${(await listen(own)).port}/api`; const ui = async (route: string, body?: object, method = body ? "POST" : "GET"): Promise<any> => (await fetch(`${home}${route}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) })).json();
  const uiRaw = async (route: string, body?: object, method = body ? "POST" : "GET"): Promise<{ status: number; body: any }> => { const reply = await fetch(`${home}${route}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }); return { status: reply.status, body: await reply.json().catch(() => null) }; };
  // 채팅 설정의 자동 허용. sites는 사이트만, auto는 결제까지다.
  const setting = (name: "sites" | "auto", enabled: boolean, chatId = 1): Promise<any> => ui(`/chats/${chatId}/browser-${name}`, { enabled }, "PUT");
  const bridge = new AgentBridge({ database: main.database, browser: main.browser, browserComputers: computers, config: { dataDir: main.root }, sessions: {}, adapters: [], accounts: {}, historyCache: {} } as never);
  const call = (method: string, params: object = {}, gone?: AbortSignal): Promise<any> => bridge.execute({ method: `browser.${method}`, params: { sourceChatId: 1, ...params } }, gone) as Promise<any>;
  // 그 컴퓨터의 WAM을 껐다가 같은 주소로 다시 켠다.
  const stop = (): Promise<void> => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); const start = (): Promise<void> => new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  // 화면이 메인을 거쳐 그 컴퓨터에 보내는 요청
  const screen = async (route: string, body?: object, method = body ? "POST" : "GET", headers = {}): Promise<any> => { const reply = await federation.request("pc", route, method, body, 20_000, headers); return { status: reply.status, ...JSON.parse(Buffer.from(reply.body).toString("utf8")) }; };
  const seatOf = async (chatId = 1): Promise<number> => (await computers.place(chatId)).chatId;
  const card = async (): Promise<any> => { return vi.waitFor(async () => { const { nodeId, chatId: seat } = await computers.place(1); expect(nodeId).toBe("pc"); const { browser } = await screen(`/chats/${seat}/browser`); expect(browser.approval).not.toBeNull(); return browser.approval; }, { timeout: 15_000, interval: 100 }); };
  const answer = async (allow = true): Promise<any> => { const { id, chatId } = await card(); return screen(`/chats/${chatId}/browser/approval`, { id, allow, keep: true }); };
  return { pc, main, federation, computers, create, changed, calls, server, stop, start, ui, uiRaw, setting, call, screen, seatOf, card, answer };
}

const PAGE = "<!doctype html><title>개발 화면</title><h1>안녕</h1><button onclick=\"document.title='눌림'\">누르기</button><button onclick=\"document.title='결제됨'\">결제하기</button>";
const ref = (content: unknown, name: string): string => new RegExp(`"${name}"[^\\n]*?\\[ref=(\\w+)\\]`).exec(String(content))![1];
const page = async (): Promise<string> => `localhost:${(await listen((request, response) => { response.setHeader("content-type", "text/html; charset=utf-8"); response.end(request.url === "/big" ? `${PAGE}<style>button:first-of-type{position:fixed;inset:0}</style>` : PAGE); }, "0.0.0.0")).port}`;

describe("브라우저를 켤 컴퓨터 고르기 (#396)", () => {
  it("고르면 그 컴퓨터에 숨은 자리를 만들고, 서버를 다시 켜도 같은 자리를 쓴다", async () => {
    const { pc, main, computers, create, changed, calls } = await connect();
    // 고르지 않은 채팅은 다른 컴퓨터에 아무것도 묻지 않는다.
    expect(await computers.place(1)).toEqual({ nodeId: null, name: null, chatId: 1, projectId: 1 }); expect(calls).toEqual([]);
    const place = await computers.choose(1, "pc", 1); expect(place).toMatchObject({ nodeId: "pc", name: "home-pc" }); expect(changed).toHaveBeenCalledWith(1);
    // 같은 프로젝트의 채팅은 로그인을 함께 쓰고, 다른 프로젝트는 따로 쓴다.
    const same = await computers.choose(2, "pc", 1); const other = await computers.choose(3, "pc", 1);
    expect(same.projectId).toBe(place.projectId); expect(same.chatId).not.toBe(place.chatId); expect(other.projectId).not.toBe(place.projectId);
    expect(pc.database.prepare("SELECT id FROM projects WHERE active = 1 ORDER BY id").pluck().all()).toEqual([1, 2]); expect(pc.database.prepare("SELECT COUNT(*) FROM chats WHERE origin = 'user'").pluck().get()).toBe(3);
    expect(pc.database.prepare("SELECT status FROM chats WHERE id = ?").pluck().get(place.chatId)).toBe("stopped");
    expect(await create().place(1)).toEqual(place); expect(main.database.prepare("SELECT details FROM audit_logs WHERE action = 'chat.browser_computer' AND target_id = '1'").pluck().get()).toContain("home-pc");
    expect(await computers.choose(1, null, 1)).toMatchObject({ nodeId: null, chatId: 1 }); expect(await create().place(1)).toMatchObject({ nodeId: null });
  });

  it("꺼졌거나, 옛 버전이거나, 보기만 되거나, 연결을 해제한 컴퓨터면 이유를 알리고 다른 곳에서 열지 않는다", async () => {
    const old = await connect({ old: true }); await expect(old.computers.choose(1, "pc", 1)).rejects.toThrow("home-pc의 WAM이 브라우저를 빌려주지 못하는 이전 버전"); expect(await old.computers.place(1)).toMatchObject({ nodeId: null });
    const view = await connect({ access: "view" }); await expect(view.computers.choose(1, "pc", 1)).rejects.toThrow("상태만 볼 수 있게");
    const { computers, server, main, call, federation } = await connect(); await computers.choose(1, "pc", 1); const local = vi.spyOn(main.browser, "agentOpen");
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(computers.place(1)).rejects.toThrow("home-pc이(가) 꺼져 있거나"); await expect(call("open", { url: "example.com" })).rejects.toThrow("꺼져 있거나"); await expect(call("read")).rejects.toThrow("꺼져 있거나");
    // 꺼진 컴퓨터를 새로 고르면 앞서 고른 곳을 그대로 둔다. 채팅이 도는 컴퓨터로 돌아오는 것은 된다.
    await computers.choose(2, null, 1); await expect(computers.choose(2, "pc", 1)).rejects.toThrow("꺼져 있거나"); expect(await computers.place(2)).toMatchObject({ nodeId: null });
    federation.remove("pc"); await expect(call("open", { url: "example.com" })).rejects.toThrow("연결이 해제됐습니다"); expect(local).not.toHaveBeenCalled(); expect(await computers.choose(1, null, 1)).toMatchObject({ nodeId: null });
  });

  it("허용한 사이트는 로그인이 있는 컴퓨터에만 적고, 이 채팅의 설정에서 함께 보고 거둔다", async () => {
    const { pc, main, computers, seatOf, ui, stop } = await connect(); await computers.choose(1, "pc", 1); const seat = await seatOf(); const inner = pc.browser as any; const project = inner.projectOf(seat);
    const sites = inner.sitesOf(project); sites.logins = { "shop.example": "n1" }; fs.mkdirSync(inner.profileDir(project), { recursive: true }); inner.saveSites(project, sites); inner.grants.add(seat, "site", `${project} shop.example n1`);
    const grant = { kind: "site", target: "shop.example", name: "shop.example", computer: "home-pc", computerId: "pc" };
    expect(await ui("/chats/1/grants")).toEqual({ grants: [grant] }); expect(main.database.prepare("SELECT COUNT(*) FROM chat_grants").pluck().get()).toBe(0);
    expect(await ui("/chats/1/grants/revoke", { kind: "site", target: "shop.example", computerId: "pc" })).toEqual({ grants: [] }); expect(pc.database.prepare("SELECT COUNT(*) FROM chat_grants").pluck().get()).toBe(0);
    // 꺼져 있으면 이 컴퓨터에 허용한 것은 보이고, 읽지 못한 컴퓨터를 알린다.
    main.database.prepare("INSERT INTO chat_allowed_folders(chat_id, path) VALUES (1, '/tmp/x')").run(); await stop();
    expect(await ui("/chats/1/grants")).toMatchObject({ grants: [{ kind: "folder" }], unread: ["home-pc"] });
  });

  it("자동 허용은 부탁받은 동안만 빌리고, 화면이 중계로 켤 수 없고, 늦게 온 앞의 값은 쓰지 않는다", async () => {
    const { pc, computers, screen, seatOf } = await connect(); await computers.choose(1, "pc", 1); const seat = await seatOf(); let finish: (result: AgentBrowserResult) => void = () => undefined;
    const on = { turn: Date.now() + 1_000, auto: true, sites: true }; const allowed = (): unknown => pc.seats.allowanceOf(seat); const off = { auto: false, sites: false };
    vi.spyOn(pc.browser, "agentRead").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    // 그 컴퓨터에서 모두 자동으로 허용해 두었어도 부탁한 채팅의 설정만 본다.
    pc.database.exec("INSERT INTO cli_prompt_automation_settings(id, browser_auto, browser_sites) VALUES (1, 1, 1) ON CONFLICT(id) DO UPDATE SET browser_auto = 1, browser_sites = 1"); expect(pc.browser.allowance(1)).toEqual({ auto: true, sites: true }); expect(pc.browser.allowance(seat)).toEqual(off);
    for (const headers of [{ "x-wam-client-network": "external" }, { "x-wam-client-reauth": "stale" }]) expect((await screen(`/chats/${seat}/browser/agent`, { method: "read", allowance: on }, "POST", headers)).status).toBe(403);
    expect((await screen("/chats/1/browser/agent", { method: "read", allowance: on })).status).toBe(410);
    const run = pc.seats.run(seat, { method: "read", allowance: on }, new AbortController().signal); expect(allowed()).toEqual({ auto: true, sites: true });
    pc.seats.allow(seat, { ...on, turn: on.turn + 2, auto: false }); expect(allowed()).toEqual({ auto: false, sites: true }); pc.seats.allow(seat, { ...on, turn: on.turn + 1 }); expect(allowed()).toEqual({ auto: false, sites: true });
    finish({ url: "" }); await run; expect(allowed()).toEqual(off); pc.seats.allow(seat, { ...on, turn: on.turn + 3 }); expect(allowed()).toEqual(off);
    // 부탁한 쪽의 연결이 끊기면 하던 조작에서도 바로 거둔다.
    const gone = new AbortController(); const cut = pc.seats.run(seat, { method: "read", allowance: { ...on, turn: on.turn + 4 } }, gone.signal); expect(allowed()).toEqual({ auto: true, sites: true }); gone.abort(); expect(allowed()).toEqual(off); finish({ url: "" }); await cut;
    // 같은 채팅의 두 부탁은 마지막으로 들은 값을 함께 쓴다. 하나가 끊겨도 남은 것은 그대로이고, 모두 끝나면 거둔다.
    const ends: Array<() => void> = []; vi.mocked(pc.browser.agentRead).mockImplementation(() => new Promise((resolve) => { ends.push(() => resolve({ url: "" })); })); const lost = new AbortController(); const again = { method: "read", allowance: { ...on, turn: on.turn + 5 } };
    const two = [pc.seats.run(seat, again, lost.signal), pc.seats.run(seat, again, new AbortController().signal)]; lost.abort(); expect(allowed()).toEqual({ auto: true, sites: true }); for (const end of ends) end(); await Promise.all(two); expect(allowed()).toEqual(off);
  });

  it("메인에서 자동 허용을 끄면 하고 있는 조작이 따른 뒤에 끝나고, 전하지 못하면 연결을 끊는다", async () => {
    const { pc, computers, seatOf, call, setting, ui } = await connect(); await computers.choose(1, "pc", 1); const seat = await seatOf(); let finish: (result: AgentBrowserResult) => void = () => undefined; await setting("auto", true);
    vi.spyOn(pc.browser, "agentRead").mockImplementation(() => new Promise((resolve) => { finish = resolve; })); const allowed = (): unknown => pc.seats.allowanceOf(seat); const off = { auto: false, sites: false };
    const first = call("read"); await vi.waitFor(() => expect(allowed()).toMatchObject({ auto: true })); expect(await setting("auto", false)).toEqual({ auto: { enabled: false } }); expect(allowed()).toEqual(off); finish({ url: "x" }); expect(await first).toEqual({ computer: "home-pc", url: "x" });
    // 채팅이 아니라 전체 설정에서 꺼도 같다.
    await ui("/admin/cli-prompt-settings", { browserAuto: true }, "PUT"); const all = call("read"); await vi.waitFor(() => expect(allowed()).toMatchObject({ auto: true })); await ui("/admin/cli-prompt-settings", { browserAuto: false }, "PUT"); expect(allowed()).toEqual(off); finish({ url: "x" }); await all;
    // 고장 났거나 답이 없으면 연결을 끊고서 끝낸다. 화면은 몇 초 넘게 기다리지 않는다.
    const allow = vi.spyOn(pc.seats, "allow"); for (const broken of [() => { throw new Error("고장"); }, () => new Promise(() => undefined)]) {
      allow.mockRestore(); await setting("auto", true); const cut = call("read"); cut.catch(() => undefined); await vi.waitFor(() => expect(allowed()).toMatchObject({ auto: true })); vi.spyOn(pc.seats, "allow").mockImplementation(broken as never);
      const at = Date.now(); await setting("auto", false); expect(Date.now() - at).toBeLessThan(8_000); await expect(cut).rejects.toThrow(/고장|연결이 끊겨/); await vi.waitFor(() => expect(allowed()).toEqual(off)); finish({});
    }
  }, 30_000);

  it("허용한 사이트를 읽지 못해도 하고 있는 조작의 허용을 거두고, 거둔 것이 없으면 조작을 끊지 않는다", async () => {
    const { pc, computers, federation, seatOf, call, setting, ui } = await connect(); await computers.choose(1, "pc", 1); const seat = await seatOf(); let finish: (result: AgentBrowserResult) => void = () => undefined;
    vi.spyOn(pc.browser, "agentRead").mockImplementation(() => new Promise((resolve) => { finish = resolve; })); const allowed = (): unknown => pc.seats.allowanceOf(seat); await setting("auto", true);
    // 설정 창이 그 컴퓨터를 읽지 못한 것은 하고 있는 조작의 자리를 바꾸지 않는다.
    const first = call("read"); await vi.waitFor(() => expect(allowed()).toMatchObject({ auto: true })); const request = federation.request.bind(federation);
    const broken = vi.spyOn(federation, "request").mockImplementation((...args) => args[1].endsWith("/browser/allowance") ? request(...args) : Promise.reject(new Error("고장"))); await ui("/chats/1/grants").catch(() => undefined);
    await setting("auto", false); expect(allowed()).toEqual({ auto: false, sites: false }); broken.mockRestore(); finish({ url: "x" }); await first;
    // 상관없는 설정을 저장하거나 더 허용할 때는 그 컴퓨터가 답하지 못해도 그대로 둔다.
    const second = call("read"); await vi.waitFor(() => expect(pc.seats.allowanceOf(seat)).toBeDefined()); await vi.waitFor(() => expect(pc.browser.agentRead).toHaveBeenCalledTimes(2));
    vi.spyOn(pc.seats, "allow").mockImplementation(() => { throw new Error("고장"); }); await ui("/admin/cli-prompt-settings", { autoTrust: true }, "PUT"); await setting("auto", true);
    await new Promise((resolve) => setTimeout(resolve, 100)); finish({ url: "y" }); expect(await second).toEqual({ computer: "home-pc", url: "y" });
  });

  it("컴퓨터를 바꾼 뒤에는 앞 화면의 ref로 누르지 않고, 읽기 전용 채팅은 바꾸거나 누르지 못한다", async () => {
    const { pc, main, computers, call } = await connect(); const here = vi.spyOn(main.browser, "agentAct").mockResolvedValue({ url: "메인" }); vi.spyOn(main.browser, "agentRead").mockResolvedValue({ url: "메인" });
    const there = vi.spyOn(pc.browser, "agentAct").mockResolvedValue({ url: "윈도우" }); const read = vi.spyOn(pc.browser, "agentRead").mockResolvedValue({ url: "윈도우" });
    expect(await call("act", { action: "click", ref: "e1" })).toEqual({ url: "메인" }); await call("read"); await computers.choose(1, "pc", 1);
    await expect(call("act", { action: "click", ref: "e1" })).rejects.toThrow("컴퓨터가 바뀌었습니다"); read.mockResolvedValueOnce({ status: "waiting_for_user" }); await call("read"); await expect(call("act", { action: "click", ref: "e1" })).rejects.toThrow("컴퓨터가 바뀌었습니다"); expect(there).not.toHaveBeenCalled();
    await call("read"); expect(await call("act", { action: "click", ref: "e1" })).toEqual({ computer: "home-pc", url: "윈도우" }); await computers.choose(1, null, 1); await expect(call("act", { action: "click", ref: "e1" })).rejects.toThrow("컴퓨터가 바뀌었습니다"); expect(here).toHaveBeenCalledOnce();
    const locked = vi.spyOn(main.browser, "assertCanAct").mockImplementation(() => { throw new Error("읽기 전용 채팅은 브라우저를 조작할 수 없습니다."); });
    await expect(call("open", { url: "example.com", computer: "home-pc" })).rejects.toThrow("읽기 전용"); expect(await computers.place(1)).toMatchObject({ nodeId: null }); locked.mockRestore();
    await expect(call("open", { url: "example.com", computer: "없는 컴퓨터" })).rejects.toThrow("home-pc");
    await expect(call("open", { url: "http://10.9.9.9:1/admin", computer: "home-pc" })).rejects.toThrow();
    // 차단된 주소로 다른 컴퓨터를 지정해도 채팅의 브라우저 컴퓨터가 바뀌지 않는다.
    expect(await computers.place(1)).toMatchObject({ nodeId: null });
  });

  it("메인에서 프로젝트를 지우면 그 컴퓨터에 남은 로그인도 지우고, 꺼져 있었으면 다음에 지운다", async () => {
    const { pc, main, computers, federation } = await connect(); const { projectId, chatId } = await computers.choose(1, "pc", 1); const profile = (pc.browser as any).profileDir(projectId); fs.mkdirSync(profile, { recursive: true });
    await computers.tidy(); expect(fs.existsSync(profile)).toBe(true); main.database.exec("UPDATE projects SET active = 0 WHERE id = 1");
    const request = vi.spyOn(federation, "request").mockRejectedValue(Object.assign(new Error("꺼짐"), { statusCode: 502 })); await computers.tidy(); expect(fs.existsSync(profile)).toBe(true); request.mockRestore();
    await computers.tidy(); expect(fs.existsSync(profile)).toBe(false); expect(pc.database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)).toBeUndefined(); expect(main.database.prepare("SELECT COUNT(*) FROM browser_seats").pluck().get()).toBe(0);
  });

  it("지우는 중에 프로젝트를 다시 등록하면, 다 지운 뒤에 새 자리를 만들어 쓰던 것이 지워지지 않는다", async () => {
    const { pc, main, computers, calls } = await connect(); const old = await computers.choose(1, "pc", 1); await computers.choose(3, "pc", 1); const active = (id: number, on: number): unknown => main.database.prepare("UPDATE projects SET active = ? WHERE id = ?").run(on, id); active(1, 0); active(2, 0);
    let release = (): void => undefined; const discard = vi.spyOn(pc.browser, "discard").mockImplementation(() => new Promise<void>((resolve) => { release = resolve; })); const tidying = computers.tidy(); await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
    // 지우는 일이 오래 걸려 메인이 먼저 포기했어도, 그 컴퓨터가 차례를 지킨다.
    active(1, 1); active(2, 1); const direct = pc.seats.open({ owner: main.database.prepare("SELECT owner FROM browser_seat_owner").pluck().get(), project: { id: 1, name: "메인" }, chat: { id: 1, title: "메인 채팅" } }); const placing = computers.place(1); await new Promise((resolve) => setTimeout(resolve, 100)); release(); await tidying;
    const place = await placing; expect(place.chatId).not.toBe(old.chatId); expect(await direct).toEqual({ projectId: place.projectId, chatId: place.chatId }); expect(pc.database.prepare("SELECT 1 FROM chats WHERE id = ?").pluck().get(place.chatId)).toBe(1);
    // 차례를 기다리는 사이 되살아난 둘째 프로젝트는 지우지 않는다. 자리도 다음에 지울 수 있게 적혀 있다.
    expect(discard).toHaveBeenCalledOnce(); expect(calls.filter((call) => call.endsWith("/release"))).toHaveLength(1); expect(main.database.prepare("SELECT project_id FROM browser_seats ORDER BY project_id").pluck().all()).toEqual([1, 2]);
  });

  it("그 컴퓨터의 WAM을 껐다 켜도 같은 자리를 이어 쓰고, 없어진 자리는 한 번만 다시 만든다", async () => {
    const { pc, computers, call, stop, start, calls } = await connect(); const place = await computers.choose(1, "pc", 1); vi.spyOn(pc.browser, "agentRead").mockResolvedValue({ url: "윈도우" });
    await stop(); await expect(call("read")).rejects.toThrow("꺼져 있거나"); await expect(computers.place(1)).rejects.toThrow("꺼져 있거나"); await start(); expect(await computers.place(1)).toEqual(place); expect(await call("read")).toMatchObject({ url: "윈도우" });
    // 고를 때 받은 자리를 그대로 쓴다.
    calls.length = 0; await call("read"); expect(calls.filter((item) => item.endsWith("/browser-seats"))).toEqual([]);
    pc.database.prepare("DELETE FROM chats WHERE id = ?").run(place.chatId); expect(await call("read")).toMatchObject({ url: "윈도우" }); expect(calls.filter((item) => item.endsWith("/browser-seats"))).toHaveLength(1);
  });

  it("승인 알림은 보내지 못하면 다시 보내고, 끝난 부탁의 것은 보내지 않는다", async () => {
    const { pc, main, computers, call, seatOf } = await connect(); await computers.choose(1, "pc", 1); const seat = await seatOf(); let finish: (result: AgentBrowserResult) => void = () => undefined; vi.spyOn(pc.browser, "agentRead").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const approval = { id: "a1", chatId: seat, summary: "읽기" }; const state = vi.spyOn(pc.browser, "state").mockResolvedValue({ approval } as never); const push = vi.spyOn(main.notices, "push").mockImplementationOnce(() => { throw new Error("전송 실패"); });
    const first = call("read"); await vi.waitFor(() => expect(main.notices).toHaveLength(1), { timeout: 10_000 }); expect(push).toHaveBeenCalledTimes(2); finish({ url: "" }); await first;
    let late = (_value: unknown): void => undefined; state.mockImplementation(() => new Promise((resolve) => { late = resolve as never; }) as never); state.mockClear(); const second = call("read"); await vi.waitFor(() => expect(state).toHaveBeenCalled(), { timeout: 10_000 }); finish({ url: "" }); await second; late({ approval: { ...approval, id: "a2" } }); await new Promise((resolve) => setTimeout(resolve, 300)); expect(main.notices).toHaveLength(1);
  }, 30_000);

  it.skipIf(!executable)("읽는 사이 다른 컴퓨터로 갔다가 돌아오면, 늦게 온 화면을 주지 않고 다시 읽게 한다", async () => {
    const { pc, main, computers, call, setting, screen } = await connect(); await setting("sites", true); const site = async (title: string): Promise<string> => `localhost:${(await listen((_request, response) => { response.setHeader("content-type", "text/html; charset=utf-8"); response.end(PAGE.replace("개발 화면", title)); }, "0.0.0.0")).port}`;
    await main.browser.open(1, await site("메인의 화면"), 1); const place = await computers.choose(1, "pc", 1); expect((await screen(`/chats/${place.chatId}/browser/open`, { url: await site("윈도우의 화면") })).browser.running).toBe(true); await computers.choose(1, null, 1);
    // 두 컴퓨터에서 번갈아, 다 읽은 화면을 붙들어 둔 채로 다른 곳에 다녀온다.
    for (const [node, away, browser, title] of [[null, "pc", main.browser, "메인의 화면"], ["pc", null, pc.browser, "윈도우의 화면"]] as const) {
      await computers.choose(1, node, 1); const shown = await call("read"); expect(shown.title).toBe(title); const read = browser.agentRead.bind(browser); let pass = (): void => undefined; const held = new Promise<void>((resolve) => { pass = resolve; }); let done = false;
      const spy = vi.spyOn(browser, "agentRead").mockImplementationOnce(async (...given) => { const result = await read(...given); done = true; await held; return result; });
      const late = call("read"); late.catch(() => undefined); await vi.waitFor(() => expect(done).toBe(true), { timeout: 10_000 }); await computers.choose(1, away, 1); await computers.choose(1, node, 1); pass();
      await expect(late).rejects.toThrow("컴퓨터가 바뀌었습니다"); const press = { action: "click", ref: ref(shown.content, "누르기") }; await expect(call("act", press)).rejects.toThrow("컴퓨터가 바뀌었습니다"); spy.mockRestore();
      const now = await call("read"); expect(now.title).toBe(title); expect(await call("act", { ...press, ref: ref(now.content, "누르기") })).toMatchObject({ title: "눌림" });
    }
  }, 90_000);

  it.skipIf(!executable)("기다리던 부탁이 끝난 뒤 자동 허용을 켜도 남은 승인 카드를 거두어, 같은 프로젝트의 다른 채팅을 막지 않는다", async () => {
    const { computers, call, setting, card, screen, seatOf } = await connect(); await computers.choose(1, "pc", 1); await computers.choose(2, "pc", 1); const url = await page(); await setting("sites", true, 2);
    const asked = call("open", { url }); await card(); expect(await asked).toMatchObject({ status: "waiting_for_user" }); await card();
    // 하고 있는 부탁이 없어도 그 컴퓨터가 카드를 다시 본다. 카드가 남으면 둘째 채팅은 먼저 기다리는 요청이 있다는 답을 받는다.
    await setting("sites", true); const seat = await seatOf(); await vi.waitFor(async () => expect((await screen(`/chats/${seat}/browser`)).browser.approval).toBeNull(), { timeout: 5_000 });
    expect(await call("open", { url, sourceChatId: 2 })).toMatchObject({ title: "개발 화면" });
  }, 90_000);

  it.skipIf(!executable)("기다리는 사이 컴퓨터를 바꾸거나, 채팅을 지우거나, 도구가 끊기면 나중에 허용해도 누르지 않는다", async () => {
    const { pc, main, computers, call, setting, card, screen } = await connect(); await setting("sites", true); const url = await page(); const inner = pc.browser as any;
    const deletion = new ChatDeletionService(main.database, { deleteChat: () => undefined, backupForDeletion: () => undefined, deleteAutoBackups: () => undefined } as never, { stop: async () => undefined } as never, undefined, { broadcast: () => undefined } as never, undefined, () => computers.dropDeleted()); cleanups.push(async () => { deletion.close(); await deletion.settled(); });
    const tool: { gone?: AbortController } = {}; const ends = [() => computers.choose(1, null, 1), () => tool.gone!.abort(), () => deletion.request([1], false, { id: 1 } as never)];
    for (const end of ends) {
      const { chatId, projectId } = await computers.choose(1, "pc", 1); const shown = await call("open", { url }); const target = ref(shown.content, "결제하기"); tool.gone = new AbortController();
      const paying = call("act", { action: "click", ref: target }, tool.gone.signal); paying.catch(() => undefined); const { id } = await card(); await end(); await expect(paying).rejects.toThrow();
      // 카드도 거두었으므로, 보고 있던 카드를 눌러도 아무 일이 없다.
      const look = async (): Promise<any> => (await screen(`/chats/${chatId}/browser`)).browser; await vi.waitFor(async () => expect((await look()).approval).toBeNull(), { timeout: 5_000 }); await screen(`/chats/${chatId}/browser/approval`, { id, allow: true });
      const tab = inner.sessions.get(projectId).page; await new Promise((resolve) => setTimeout(resolve, 500)); expect(await tab.title()).toBe("개발 화면");
      if (main.database.prepare("SELECT delete_requested_at FROM chats WHERE id = 1").pluck().get()) return;
      // 묻지 않는 조작도, 누르기 바로 앞에서 끊기면 누르지 않는다.
      await computers.choose(1, "pc", 1); const again = await call("read"); tool.gone = new AbortController(); let pass = (): void => undefined; const held = new Promise<void>((resolve) => { pass = resolve; });
      const wait = vi.spyOn(tab, "waitForPaint").mockImplementation(() => held); const pressing = call("act", { action: "click", ref: ref(again.content, "누르기") }, tool.gone.signal); pressing.catch(() => undefined); await vi.waitFor(() => expect(wait).toHaveBeenCalled(), { timeout: 10_000 }); await end(); await expect(pressing).rejects.toThrow(); await vi.waitFor(() => expect(inner.sessions.get(projectId).gone?.aborted).toBe(true)); pass(); wait.mockRestore();
      await vi.waitFor(() => expect(inner.sessions.get(projectId).agentChatId).toBeNull(), { timeout: 10_000 }); expect(await tab.title()).toBe("개발 화면");
    }
    throw new Error("채팅을 지우는 것까지 보지 못했습니다.");
  }, 120_000);

  it.skipIf(!executable)("AI가 다른 컴퓨터를 지정해 열고, 읽고, 누른다. 승인은 지금 채팅에 알리고 자동 허용도 지금 채팅의 것을 쓴다", async () => {
    const { pc, main, call, answer, card, seatOf, screen, computers, ui, setting } = await connect(); const url = await page(); const opened = vi.spyOn(main.browser, "agentOpen");
    // 그 컴퓨터의 localhost는 이 채팅이 만든 화면이 아니므로 처음에 묻는다.
    const first = call("open", { url, computer: "home-pc" }); const asked = await card(); expect(asked).toMatchObject({ kind: "site", site: "localhost", summary: "그 컴퓨터의 localhost 읽기", sourceChatId: 1, chatTitle: "메인 채팅" });
    await vi.waitFor(() => expect(main.notices).toEqual([{ event: "approval_requested", chatId: 1 }]), { timeout: 10_000 }); expect(pc.notices).toEqual([]);
    await answer(); const shown = await first; expect(shown).toMatchObject({ computer: "home-pc", title: "개발 화면" }); expect(opened).not.toHaveBeenCalled();
    expect(await call("act", { action: "click", ref: ref(shown.content, "누르기") })).toMatchObject({ computer: "home-pc", title: "눌림" }); expect((await ui("/chats/1/grants")).grants).toMatchObject([{ kind: "site", name: "localhost", computerId: "pc" }]);
    // 거두면 다시 묻고, 기다리는 동안 이 채팅에서 자동 허용을 켜면 이어서 한다. 다 하고 나면 그 컴퓨터에는 남지 않는다.
    expect(await ui("/chats/1/grants/revoke", { kind: "site", target: "localhost", computerId: "pc" })).toEqual({ grants: [] }); const again = call("read"); await card(); await setting("sites", true); expect(await again).toMatchObject({ title: "눌림" }); expect(pc.browser.allowance(await seatOf())).toEqual({ auto: false, sites: false });
    expect(await call("read")).toMatchObject({ title: "눌림" }); await setting("sites", false); const third = call("read"); const { id } = await card(); const seat = await seatOf(); await screen(`/chats/${seat}/browser/approval`, { id, allow: false }); expect(await third).toMatchObject({ status: "denied" });
    // main을 지정하면 채팅이 도는 컴퓨터로 돌아온다. 그 컴퓨터의 브라우저는 그대로 둔다.
    expect(await call("open", { url, computer: "main" })).toMatchObject({ title: "개발 화면" }); expect(opened).toHaveBeenCalledOnce(); expect(await computers.place(1)).toMatchObject({ nodeId: null }); expect((await screen(`/chats/${seat}/browser`)).browser.running).toBe(true);
  }, 90_000);

  it.skipIf(!executable)("화면은 연결된 컴퓨터를 볼 때 쓰는 실시간 연결로 받고, 누른 것도 그 길로 간다", async () => {
    const { pc, main, federation, computers, server, screen } = await connect(); const { chatId, projectId } = await computers.choose(1, "pc", 1); const url = `${await page()}/big`;
    pc.link.hub = new RealtimeHub(server, pc.database); const { browser } = pc;
    pc.link.hub.setBrowserHandlers({ view: (id, size) => void browser.view(id, size), unview: (id) => browser.unview(id), frameSeen: (id) => browser.frameSeen(id), input: (id, input) => browser.input(id, input), mirror: () => undefined, mirrorSeen: () => undefined, shot: () => undefined, reframe: () => undefined });
    const front = await listen(() => undefined); const hub = new RealtimeHub(front.server, main.database, undefined, undefined, 720, federation); cleanups.push(() => { hub.close(); pc.link.hub!.close(); });
    const { token } = createWebSession(main.database, { sessionTtlHours: 1 } as never, 1)!; const socket = new WebSocket(`ws://127.0.0.1:${front.port}/ws?node=pc`, { headers: { cookie: `web_agent_manager_session=${token}` } }); cleanups.push(() => socket.terminate());
    const got: any[] = []; socket.on("message", (raw, binary) => { if (!binary) got.push(JSON.parse(String(raw))); }); await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); }); const send = (message: object): void => socket.send(JSON.stringify({ chatId, ...message }));
    // 사용자가 직접 여는 것은 묻지 않는다.
    expect((await screen(`/chats/${chatId}/browser/open`, { url })).browser).toMatchObject({ running: true, projectId }); send({ type: "browser_view", width: 500, height: 400, scale: 1 });
    await vi.waitFor(() => expect(got.find((item) => item.type === "browser_frame")?.payload.data).toMatch(/^\/9j\//), { timeout: 15_000 });
    for (const type of ["down", "up"]) send({ type: "browser_input", input: { kind: "mouse", type, x: 100, y: 100, button: "left", clicks: 1 } });
    await vi.waitFor(() => expect(got.filter((item) => item.type === "browser_state").at(-1)?.payload).toMatchObject({ projectId, tabs: [{ label: "localhost" }] }), { timeout: 10_000 }); main.browser.setAutoSites(1, true, 1);
    await vi.waitFor(async () => expect(await computers.agent(1, "read", {}, async () => { throw new Error("메인에서 열지 않는다"); })).toMatchObject({ title: "눌림" }), { timeout: 10_000, interval: 300 });
  }, 60_000);

  it.skipIf(!executable)("다른 컴퓨터에서도 결제는 지금 채팅에 묻고, 결제까지 자동 허용하면 묻지 않는다", async () => {
    const { call, card, computers, setting, ui } = await connect(); await computers.choose(1, "pc", 1); await setting("sites", true); const url = await page();
    const shown = await call("open", { url }); const target = ref(shown.content, "결제하기"); const paying = call("act", { action: "click", ref: target }); const asked = await card(); expect(asked).toMatchObject({ kind: "action", sourceChatId: 1 });
    // 화면은 카드가 뜬 컴퓨터가 아니라 물은 채팅이 있는 메인에 답한다(#449).
    expect(await ui("/chats/1/browser-computer/approval", { computer: "pc", id: asked.id, allow: true })).toMatchObject({ browser: { approval: null } }); expect(await paying).toMatchObject({ title: "결제됨" });
    const next = await call("open", { url }); await setting("auto", true); expect(await call("act", { action: "click", ref: ref(next.content, "결제하기") })).toMatchObject({ title: "결제됨" });
  }, 90_000);

  it("내부망·최근 재인증 웹 세션이라도 실제 중계 라우트로는 서버 전용 브라우저 API를 부를 수 없다", async () => {
    const { pc, computers, uiRaw, screen, seatOf, setting, call } = await connect();
    await computers.choose(1, "pc", 1); const seat = await seatOf();
    const poison = { turn: Number.MAX_SAFE_INTEGER, auto: true, sites: true };
    // 실제 createFederationRouter 중계 경로(내부망 + 최근 재인증 세션)로 모든 서버 전용 경로가 403으로 막힌다.
    for (const [method, route, body] of [
      ["POST", "/chats/browser-seats", { owner: "0".repeat(32), project: { id: 1 }, chat: { id: 1 } }],
      ["POST", "/chats/browser-seats/release", { owner: "0".repeat(32), project: 1 }],
      ["POST", "/chats/browser-seats/leave", { owner: "0".repeat(32), project: 1, chat: 1 }],
      ["PUT", `/chats/${seat}/browser/allowance`, poison],
      ["PUT", `/Chats/${seat}/browser/allowance/`, poison],
      ["POST", `/chats/${seat}/browser/agent`, { method: "read", allowance: poison }],
    ] as const) {
      expect((await uiRaw(`/federation/nodes/pc/api${route}`, body, method)).status, `${method} ${route}`).toBe(403);
    }
    // 원격 PC 자체도 중계 표식 헤더(x-wam-client-relayed)가 붙은 요청은 내부망·재인증과 무관하게 거절한다.
    expect((await screen(`/chats/${seat}/browser/allowance`, poison, "PUT", { "x-wam-client-relayed": "1" })).status).toBe(403);
    expect((await screen(`/chats/${seat}/browser/agent`, { method: "read", allowance: poison }, "POST", { "x-wam-client-relayed": "1" })).status).toBe(403);
    // 자동 허용 회수가 오염되지 않았으므로 메인에서 끄면 즉시 반영된다.
    let finish: (result: AgentBrowserResult) => void = () => undefined;
    vi.spyOn(pc.browser, "agentRead").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await setting("auto", true); const active = call("read");
    await vi.waitFor(() => expect(pc.seats.allowanceOf(seat)).toEqual({ auto: true, sites: false }));
    await setting("auto", false); expect(pc.seats.allowanceOf(seat)).toEqual({ auto: false, sites: false });
    finish({ url: "" }); await active;
  });

  it("다른 컴퓨터에서 허용한 사이트는 메인으로 전환한 뒤에도 설정에서 보고 거둘 수 있고, 없어진 자리 캐시도 스스로 복구한다", async () => {
    const { pc, computers, seatOf, ui, stop, start } = await connect();
    await computers.choose(1, "pc", 1); const seat = await seatOf(); const inner = pc.browser as any; const project = inner.projectOf(seat);
    const sites = inner.sitesOf(project); sites.logins = { "shop.example": "n1" }; fs.mkdirSync(inner.profileDir(project), { recursive: true }); inner.saveSites(project, sites); inner.grants.add(seat, "site", `${project} shop.example n1`);
    // 메인으로 전환해도 앞서 pc에 허용한 사이트가 설정에 남아 보이고 거둘 수 있다.
    await computers.choose(1, null, 1);
    const grant = { kind: "site", target: "shop.example", name: "shop.example", computer: "home-pc", computerId: "pc" };
    expect(await ui("/chats/1/grants")).toEqual({ grants: [grant] });
    expect(await ui("/chats/1/grants/revoke", { kind: "site", target: "shop.example", computerId: "pc" })).toEqual({ grants: [] });
    expect(pc.database.prepare("SELECT COUNT(*) FROM chat_grants").pluck().get()).toBe(0);
    // 허용을 모두 거둔 뒤에는 그 컴퓨터가 꺼져도 불필요한 unread 경고가 뜨지 않는다.
    await stop(); expect(await ui("/chats/1/grants")).toEqual({ grants: [] }); await start();
    // 캐시된 자리가 원격 PC에서 지워졌어도 grants()가 자리를 비우고 다시 조회해 복구한다.
    await computers.choose(1, "pc", 1); const freshSeat = await seatOf();
    pc.database.prepare("DELETE FROM chats WHERE id = ?").run(freshSeat);
    expect(await ui("/chats/1/grants")).toEqual({ grants: [] });
  });

  it("백그라운드 allowanceChanged 실패는 나중에 시작된 새 AI 요청을 중단시키지 않고, choose 경합도 덮어쓰지 않는다", async () => {
    const { pc, computers, federation, call, setting, seatOf } = await connect();
    await computers.choose(1, "pc", 1); await seatOf();
    // 실행 중인 조작이 없을 때 자동 허용 변경이 지연 후 실패해도, 그사이 시작된 새 요청은 정상 완료된다.
    let failTell: ((error: Error) => void) | undefined;
    const rawRequest = federation.request.bind(federation);
    const spy = vi.spyOn(federation, "request").mockImplementation((nodeId, route, method, body, timeoutMs, headers, signal) => {
      if (route.endsWith("/browser/allowance")) return new Promise((_, reject) => { failTell = reject; });
      return rawRequest(nodeId, route, method, body, timeoutMs, headers, signal);
    });
    await setting("sites", true);
    await vi.waitFor(() => expect(failTell).toBeDefined());
    let finishRead: ((result: AgentBrowserResult) => void) | undefined;
    vi.spyOn(pc.browser, "agentRead").mockImplementation(() => new Promise((resolve) => { finishRead = resolve; }));
    const reading = call("read");
    await vi.waitFor(() => expect(finishRead).toBeDefined());
    failTell!(new Error("늦게 실패한 이전 알림"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    finishRead!({ url: "ok" });
    expect(await reading).toEqual({ computer: "home-pc", url: "ok" });
    spy.mockRestore();

    // choose 직렬화: 앞선 choose("pc")가 지연되는 사이 choose(null)을 호출하면 마지막 선택(null)이 유지된다.
    await computers.choose(1, null, 1);
    let releaseSeat = (): void => undefined;
    const seatSpy = vi.spyOn(federation, "request").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { releaseSeat = resolve; });
      return rawRequest(...args);
    });
    const first = computers.choose(1, "pc", 1);
    const second = computers.choose(1, null, 1);
    await vi.waitFor(() => expect(seatSpy).toHaveBeenCalledOnce());
    releaseSeat();
    await first; await second;
    expect(await computers.place(1)).toMatchObject({ nodeId: null });
  });

  it("자리 행이 지워져도 원격 PC의 전역 자동 허용이나 localhost 예외로 폴백하지 않고, release 시 메모리를 정리한다", async () => {
    const { pc, computers, seatOf } = await connect();
    await computers.choose(1, "pc", 1); const seat = await seatOf();
    pc.database.exec("INSERT INTO cli_prompt_automation_settings(id, browser_auto, browser_sites) VALUES (1, 1, 1) ON CONFLICT(id) DO UPDATE SET browser_auto = 1, browser_sites = 1");
    // 한 번 자리로 쓰인 채팅의 행이 예기치 않게 지워져도 전역 자동 허용·localhost 예외로 풀리지 않는다(fail-closed).
    pc.seats.allow(seat, { turn: Date.now() + 1_000, auto: true, sites: true });
    pc.database.prepare("DELETE FROM chats WHERE id = ?").run(seat);
    expect(pc.seats.allowanceOf(seat)).toEqual({ auto: false, sites: false });
    expect(pc.browser.allowance(seat)).toEqual({ auto: false, sites: false });
    expect(pc.seats.isSeat(seat)).toBe(true);
    // release 뒤에는 해당 자리의 lease와 기억이 정리된다.
    const owner = (computers as any).owner();
    await pc.seats.release({ owner, project: 1 });
    expect((pc.seats as any).leases.has(seat)).toBe(false);
    expect((pc.seats as any).known.has(seat)).toBe(false);
  });

  it.skipIf(!executable)("원격 브라우저는 메인의 비-로컬 WAM 주소를 리다이렉트·DNS 별칭에서도 차단하고, 원격 localhost는 잘못 막지 않는다", async () => {
    const lan = Object.values(os.networkInterfaces()).flatMap((items) => items ?? []).find((item) => !item.internal && item.family === "IPv4")?.address;
    const mainAdmin = await listen((_request, response) => { response.setHeader("content-type", "text/html; charset=utf-8"); response.end("<!doctype html><title>메인 관리자</title><h1>비밀 설정</h1>"); }, "0.0.0.0");
    const remoteDev = await listen((_request, response) => { response.setHeader("content-type", "text/html; charset=utf-8"); response.end("<!doctype html><title>원격 개발 서버</title><h1>개발 중</h1>"); }, "0.0.0.0");
    const redir = lan ? await listen((_request, response) => { response.writeHead(302, { location: `http://${lan}:${mainAdmin.port}/admin` }); response.end(); }, "0.0.0.0") : null;
    // 메인은 10.9.9.9(및 LAN IP)와 로컬 포트(remoteDev.port)를 자신의 주소로 가지지만, 원격 PC는 다른 포트(1)를 쓴다.
    const { pc, computers, call, setting, seatOf } = await connect({
      mainOwnUrls: [`http://10.9.9.9:${mainAdmin.port}`, ...(lan ? [`http://${lan}:${mainAdmin.port}`] : []), `http://127.0.0.1:${remoteDev.port}`],
      pcOwnUrls: ["http://127.0.0.1:1"],
      pcLookup: async (host) => host === "main-alias.test" ? ["10.9.9.9"] : [],
    });
    await computers.choose(1, "pc", 1); await setting("sites", true);
    // 메인의 127.0.0.1:<remoteDev.port> 때문에 원격 PC의 localhost:<remoteDev.port> 개발 서버가 잘못 막히지 않는다.
    expect(await call("open", { url: `http://localhost:${remoteDev.port}` })).toMatchObject({ title: "원격 개발 서버" });
    // 원격 PC가 DNS 별칭으로 메인 LAN IP를 가리키는 주소와 사용자 열기를 차단한다.
    await expect(call("open", { url: `http://main-alias.test:${mainAdmin.port}/admin` })).rejects.toThrow("WAM 자신의 화면");
    await expect(pc.browser.open(await seatOf(), `http://10.9.9.9:${mainAdmin.port}/admin`, 1)).rejects.toThrow("WAM 자신의 화면");
    // 실제 302 리다이렉트로 메인 LAN 주소에 도착한 뒤에도 원격 브라우저가 읽기를 차단한다.
    if (redir) {
      await expect(call("open", { url: `http://127.0.0.1:${redir.port}/go` })).rejects.toThrow("WAM 자신의 화면");
      await expect(call("read")).rejects.toThrow("WAM 자신의 화면");
    }
  }, 90_000);

  it.skipIf(!executable)("25초 대기 뒤 남은 원격 승인 카드도 컴퓨터 전환·채팅 삭제·재시작 후 전역 자동 허용에서 바로 거둔다", async () => {
    const { pc, main, computers, create, call, setting, card, screen, seatOf, ui } = await connect();
    const { projectId, chatId: seat } = await computers.choose(1, "pc", 1); await computers.choose(2, "pc", 1); const url = await page(); await setting("sites", true, 2);
    // 25초 타임아웃을 기다리지 않고 askUntil을 만료시켜 waiting_for_user로 끝난 고아 승인 카드 상태를 만든다.
    const leaveCard = async (): Promise<void> => {
      const pending = call("open", { url }); await card();
      const session = (pc.browser as any).sessions.get(projectId);
      session.askUntil = 0; for (const wake of session.approval.settle) wake();
      expect(await pending).toMatchObject({ status: "waiting_for_user" });
    };
    await leaveCard();
    // 컴퓨터를 메인으로 바꾸면 남아 있던 원격 승인 카드가 즉시 정리돼 채팅 2가 막히지 않는다.
    await computers.choose(1, null, 1);
    await vi.waitFor(async () => expect((await screen(`/chats/${seat}/browser`)).browser.approval).toBeNull(), { timeout: 5_000 });
    expect(await call("open", { url, sourceChatId: 2 })).toMatchObject({ title: "개발 화면" });
    // 메인 재시작 뒤 전역 자동 허용을 켜도 메모리에 없는 채팅의 원격 승인 카드가 정리된다.
    await computers.choose(1, "pc", 1); await leaveCard();
    const restarted = create();
    main.database.exec("INSERT INTO cli_prompt_automation_settings(id, browser_auto, browser_sites) VALUES (1, 0, 1) ON CONFLICT(id) DO UPDATE SET browser_sites = 1");
    await restarted.allowanceChanged();
    await vi.waitFor(async () => expect((await screen(`/chats/${seat}/browser`)).browser.approval).toBeNull(), { timeout: 5_000 });
    await ui("/admin/cli-prompt-settings", { browserSites: false }, "PUT");
    // 채팅을 삭제할 때도 재시작 직후 빈 stays 상태에서 남아 있던 원격 승인 카드를 정리한다.
    await leaveCard();
    main.database.prepare("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP WHERE id = 1").run();
    create().dropDeleted();
    await vi.waitFor(async () => expect((await screen(`/chats/${seat}/browser`)).browser.approval).toBeNull(), { timeout: 5_000 });
  }, 90_000);

  it("채팅이 도는 컴퓨터에서 떠날 때도 남은 승인 카드를 거둔다", async () => {
    const { pc, main, computers, seatOf, call } = await connect(); vi.spyOn(main.browser, "agentRead").mockResolvedValue({ url: "" }); const [here, there] = [main, pc].map(({ browser }) => vi.spyOn(browser, "clearApproval"));
    await computers.choose(1, "pc", 1); expect(here.mock.calls).toEqual([[1]]); expect(there).not.toHaveBeenCalled(); const seat = await seatOf();
    await computers.choose(1, null, 1); expect(there.mock.calls).toEqual([[seat]]); expect(here).toHaveBeenCalledOnce();
    // 고른 적이 없는 채팅도 지우면 거둔다. 같은 채팅을 되풀이해 알리지 않는다.
    await call("read", { sourceChatId: 2 }); main.database.exec("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP WHERE id IN (1, 2)"); for (let turn = 0; turn < 2; turn += 1) computers.dropDeleted();
    await vi.waitFor(() => expect(there.mock.calls).toEqual([[seat], [seat]])); expect(here.mock.calls.map(([id]) => id).sort()).toEqual([1, 1, 2]);
  });

  it.skipIf(!executable)("실제 크롬에서 결제 단추를 누르기 직전 자동 허용을 끄면 결제가 막히고 승인 카드가 다시 뜬다", async () => {
    const { pc, computers, call, setting, card, screen } = await connect();
    // 사이트는 따로 허용해 둔다. 자동 허용만으로 연 사이트면 끄는 순간 묻지 않고 그만둔다.
    const { projectId } = await computers.choose(1, "pc", 1); await setting("sites", true); await setting("auto", true); const url = await page();
    const shown = await call("open", { url }); const tab = (pc.browser as any).sessions.get(projectId).page;
    let resume = (): void => undefined; const hold = new Promise<void>((resolve) => { resume = resolve; });
    const wait = vi.spyOn(tab, "waitForPaint").mockImplementationOnce(() => hold);
    const paying = call("act", { action: "click", ref: ref(shown.content, "결제하기") });
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await setting("auto", false);
    resume();
    const asked = await card();
    expect(asked).toMatchObject({ kind: "action", sourceChatId: 1 });
    expect(await tab.title()).toBe("개발 화면");
    await screen(`/chats/${asked.chatId}/browser/approval`, { id: asked.id, allow: false });
    await expect(paying).resolves.toMatchObject({ status: "denied" });
    expect(await tab.title()).toBe("개발 화면");
  }, 90_000);
});
