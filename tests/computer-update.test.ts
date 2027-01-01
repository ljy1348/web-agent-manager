import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellRequests } from "../src/client/features/shell/ShellPanel";
import { createRecentReauthenticationGuard, requireAuth, requireCsrf, requiresRecentReauthentication, restrictTestOnlyMutations } from "../src/server/core/auth";
import { agentSocketPath } from "../src/server/core/agent-socket";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createRequiredUpdateGate, createUpdateRouter } from "../src/server/routes/update-routes";
import { restrictTunnelRequests } from "../src/server/routes/federation-routes";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { ChatCallerRegistry } from "../src/server/services/chat-caller";
import { ChatGrants } from "../src/server/services/chat-grants";
import { ComputerAccessService } from "../src/server/services/computer-access";
import { CredentialVault } from "../src/server/services/credential-vault";
import { authenticateFederationAgent, createFederationAgentToken, FederationService } from "../src/server/services/federation";
import { RemoteDelegationService } from "../src/server/services/remote-delegation";
import { SelfUpdateService } from "../src/server/services/self-update";
import { ToolApprovals } from "../src/server/services/tool-approvals";
import { lateAnswerKit } from "./late-answer-kit";

const OLD = "1.0.0-preview.75"; const NEW = "1.0.0-preview.76";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// 데이터베이스와 폴더가 따로인 컴퓨터 한 대
function folder(): { root: string; database: ReturnType<typeof openDatabase> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-update-")); const database = openDatabase({ rootDir: root, homeDir: root, dataDir: root } as AppConfig);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'a', ?)").run(root);
  database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name, status) VALUES (1, 1, 'codex', '부탁한 채팅', 't1', 'running'), (2, 1, 'claude', '다른 채팅', 't2', 'running')");
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  return { root, database };
}

// preview.75와 같은 순서로 검사하고 답하는 컴퓨터와 메인을 잇는다. 업데이트 코드는 그 버전과 주석만 다르다.
async function connect({ access = "full", releases = [OLD, NEW], stopsChats = true, policy = null as object | null } = {}) {
  const pc = folder(); const state = { down: false, loseReply: false, busy: false, releases, download: null as null | ((error: Error) => void), policy, calls: [] as string[] };
  const release = (version: string) => ({ tag_name: `v${version}`, draft: false, prerelease: version.includes("-"), assets: [{ name: "SHA256SUMS" }] });
  const fetcher = (async (input: string) => {
    if (input.includes("/releases?")) return Response.json(state.releases.map(release));
    if (input.includes("update-policy")) return state.policy ? Response.json(state.policy) : new Response("", { status: 404 });
    // 내려받기는 시험이 끝낼 때까지 이어진다.
    return new Promise<Response>((_resolve, reject) => { state.download = reject; });
  }) as typeof fetch;
  // 그 버전의 앱을 켠다. 다시 켜면 메모리의 진행 상태는 없어진다.
  const boot = (version: string): SelfUpdateService => {
    fs.writeFileSync(path.join(pc.root, "package.json"), JSON.stringify({ version }));
    return new SelfUpdateService({ rootDir: pc.root, dataDir: pc.root, enabled: true, notifications: { notify: async () => undefined } as never, isIdle: () => !state.busy, backupDatabase: async () => undefined, restart: () => undefined, restartStopsChats: stopsChats, installKind: "archive", launcher: true, fetcher });
  };
  const app = { updates: boot(OLD) }; await app.updates.check();
  const installs = (): number => state.calls.filter((call) => call === "POST /api/admin/updates/install").length;
  const server = http.createServer((request, response) => {
    if (state.down) { request.socket.destroy(); return; }
    state.calls.push(`${request.method} ${request.url}`);
    if (state.loseReply && request.url?.endsWith("/install")) { state.loseReply = false; response.end = (() => { request.socket.destroy(); return response; }) as never; }
    const web = express(); web.use(express.json()); web.use(authenticateFederationAgent(pc.database)); web.use(restrictTunnelRequests);
    web.use("/api", requireAuth, requireCsrf); web.use("/api", restrictTestOnlyMutations); const guard = createRecentReauthenticationGuard(pc.database);
    web.use("/api", (incoming, outgoing, next) => requiresRecentReauthentication(incoming.method, incoming.path) ? guard(incoming, outgoing, next) : next());
    web.use("/api", createRequiredUpdateGate(app.updates), createUpdateRouter(pc.database, app.updates));
    web.get("/api/chats", (_request, reply) => { reply.json({ chats: [{ id: 7, title: "긴 작업", project_name: "가게", status: "running", busy: state.busy ? 1 : 0 }, { id: 8, title: "쉬는 채팅", status: "running", busy: 0 }] }); });
    web(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { state.download?.(new Error("시험 끝")); await new Promise((resolve) => setTimeout(resolve, 20)); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const main = folder(); const vault = new CredentialVault(main.database, main.root); const federation = new FederationService(main.database, vault, "http://10.0.0.1:1"); cleanups.push(() => federation.close());
  const token = vault.put("system", "pc", "federation", "agent-token", createFederationAgentToken(pc.database, 1, access as "full"));
  main.database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, access, created_by) VALUES ('pc', '윈도우', ?, ?, ?, 1)").run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, token, access);
  // 컴퓨터를 찾고 권한을 보는 일은 실제 코드로 한다.
  const finder = Object.assign(Object.create(RemoteDelegationService.prototype), { dependencies: { federation } }) as Pick<RemoteDelegationService, "findComputer">;
  const kit = lateAnswerKit(main.database); cleanups.push(() => kit.close());
  const open = (): ComputerAccessService => { const approvals = new ToolApprovals(main.database); approvals.connect(kit.late); cleanups.push(() => approvals.close()); return new ComputerAccessService({ database: main.database, federation, approvals, changed: () => undefined, findComputer: (value) => finder.findComputer(value) }); };
  const service = open();
  const decide = async (decision: "deny" | "once" | "always", chat = 1): Promise<void> => { await vi.waitFor(() => expect(service.approval(chat)).not.toBeNull()); service.decide(chat, service.approval(chat)!.id, decision, 1); };
  const view = async (from = service): Promise<any> => JSON.parse(String((await from.read({ computer: "윈도우", view: "update" })).content));
  // 그 컴퓨터가 다시 켜진 뒤의 상태. error가 있으면 되돌린 것이다.
  const restart = (version: string, error: string | null): void => {
    fs.mkdirSync(path.join(pc.root, ".update"), { recursive: true });
    fs.writeFileSync(path.join(pc.root, ".update", "result.json"), JSON.stringify({ from: OLD, to: NEW, ok: error === null, error, at: new Date().toISOString() }));
    app.updates = boot(version); state.down = false;
  };
  const audits = (): Array<Record<string, unknown>> => (main.database.prepare("SELECT target_id, details FROM audit_logs WHERE action = 'computer.update' ORDER BY id").all() as Array<{ target_id: string; details: string }>).map((row) => ({ chat: row.target_id, ...JSON.parse(row.details) }));
  return { pc, main, app, state, service, open, decide, view, restart, installs, audits, federation, sent: kit.sent };
}

const request = { computer: "윈도우", version: NEW };

describe("연결된 컴퓨터의 WAM 업데이트 (#463)", () => {
  it("지금 버전, 내놓은 버전, 진행, 작업 중인 채팅을 읽기만 한다", async () => {
    const { view, state } = await connect();
    expect(await view()).toMatchObject({ state: "idle", current: OLD, offers: [{ version: NEW, source: "preview" }], canInstall: true, progress: null, installError: null, working: [] });
    state.busy = true;
    expect((await view()).working).toEqual([{ kind: "chat", name: "#7 긴 작업 · 가게" }]);
    expect(state.calls.every((call) => call.startsWith("GET "))).toBe(true);
  });

  it("허용하면 설치를 시작하고 바로 돌아오며, 누가 무엇을 바꿨는지 적는다", async () => {
    const { service, decide, view, restart, state, installs, audits, main } = await connect();
    const asked = service.update(1, { ...request, version: `v${NEW}` }); await vi.waitFor(() => expect(service.approval(1)).toMatchObject({ computer: "윈도우", input: `v${OLD} → v${NEW}`, update: { source: "preview", stopsChats: true, working: [] } }));
    expect(installs()).toBe(0); await decide("once");
    expect(await asked).toMatchObject({ status: "started", computer: "윈도우", from: OLD, to: NEW });
    expect(installs()).toBe(1); expect(audits()).toEqual([{ chat: "1", computer: "윈도우", computerId: "pc", from: OLD, to: NEW, stopRunningChats: false, resultAt: null }]);
    expect(main.database.prepare("SELECT user_id, details FROM audit_logs WHERE action = 'computer.command_approval'").get()).toEqual({ user_id: 1, details: JSON.stringify({ computer: "윈도우", decision: "once", update: NEW }) });
    expect(await view()).toMatchObject({ state: "installing", progress: { version: NEW } });
    state.down = true; expect(await view()).toMatchObject({ state: "restarting", from: OLD, to: NEW });
    // 다시 시작하는 사이에 또 불러도 카드를 띄우거나 설치하지 않는다.
    expect(await service.update(1, request)).toMatchObject({ status: "already_updating" }); expect(service.approval(1)).toBeNull();
    restart(NEW, null); expect(await view()).toMatchObject({ state: "updated", current: NEW, offers: [] });
    expect(await service.update(1, request)).toMatchObject({ status: "already_installed" }); expect(installs()).toBe(1);
  });

  it("이전 버전으로 돌아왔거나 준비하다 실패하면 까닭을 알리고, 메인을 다시 켜도 안다", async () => {
    const { service, open, decide, view, restart, state } = await connect();
    const first = service.update(1, request); await decide("always"); await first;
    await vi.waitFor(() => expect(state.download).not.toBeNull()); state.download!(new Error("내려받기 실패"));
    await vi.waitFor(async () => expect(await view()).toMatchObject({ state: "failed", message: expect.stringContaining("내려받기 실패") }));
    // 계속 허용했으므로 다시 묻지 않고, 실패한 뒤에는 다시 시작할 수 있다.
    expect(await service.update(1, request)).toMatchObject({ status: "started" });
    state.down = true; expect(await view(open())).toMatchObject({ state: "restarting" });
    restart(OLD, "새 앱이 켜지지 않았습니다."); expect(await view(open())).toMatchObject({ state: "reverted", current: OLD, message: expect.stringContaining("새 앱이 켜지지 않았습니다.") });
  });

  it("시킨 업데이트가 없거나 오래됐으면 답하지 않는 컴퓨터를 다시 시작하는 중으로 보지 않는다", async () => {
    const { service, main, decide, view, state } = await connect(); state.down = true;
    await expect(view()).rejects.toThrow(); await expect(service.update(1, request)).rejects.toThrow();
    state.down = false; const asked = service.update(1, request); await decide("once"); await asked;
    main.database.exec("UPDATE audit_logs SET created_at = datetime('now', '-16 minutes')"); state.down = true;
    await expect(view()).rejects.toThrow();
  });

  it("작업 중인 채팅과 명령이 있으면 목록을 주고 거절하며, 멈춰도 된다고 하면 카드에 알린다", async () => {
    const { service, decide, state, installs } = await connect(); state.busy = true;
    expect(await service.update(1, request)).toMatchObject({ status: "busy", working: [{ kind: "chat", name: "#7 긴 작업 · 가게" }] }); expect(service.approval(1)).toBeNull();
    // 메인이 그 컴퓨터에서 실행 중인 명령도 센다.
    state.busy = false; (service as any).jobs.set("x", { computer: { id: "pc" }, chatId: 2, state: "running", command: "npm test", signature: "", delivered: false });
    expect(await service.update(1, request)).toMatchObject({ status: "busy", working: [{ kind: "command", name: "npm test" }] });
    state.busy = true; const asked = service.update(1, { ...request, stopRunningChats: true });
    await vi.waitFor(() => expect(service.approval(1)?.update).toEqual({ source: "preview", stopsChats: true, working: [{ kind: "chat", name: "#7 긴 작업 · 가게" }, { kind: "command", name: "npm test" }] }));
    await decide("once"); expect(await asked).toMatchObject({ status: "started" }); expect(installs()).toBe(1);
  });

  it("카드를 기다리는 사이 작업이 시작됐으면 설치하지 않는다", async () => {
    const { service, decide, state, installs } = await connect(); const asked = service.update(1, request);
    await vi.waitFor(() => expect(service.approval(1)).not.toBeNull()); state.busy = true; await decide("once");
    expect(await asked).toMatchObject({ status: "busy" }); expect(installs()).toBe(0);
  });

  it("같은 요청을 겹쳐 보내거나 두 채팅이 함께 눌러도 한 번만 설치한다", async () => {
    const { service, decide, state, installs, restart, audits } = await connect();
    const both = [service.update(1, request), service.update(1, request)]; const other = service.update(2, request);
    await vi.waitFor(() => expect(service.approval(2)).not.toBeNull()); await decide("once");
    expect((await Promise.all(both)).map((item) => item.status)).toEqual(["started", "started"]); expect(installs()).toBe(1);
    // 그사이 되돌아왔어도, 그 전에 물은 카드로 또 설치하지 않는다.
    state.down = true; restart(OLD, "실패"); await decide("once", 2);
    expect(await other).toMatchObject({ status: "already_started" }); expect(installs()).toBe(1); expect(audits()).toHaveLength(1);
  });

  it("계속 허용한 두 채팅이 같은 순간에 부르면 그 컴퓨터가 하나만 받는다", async () => {
    const { service, main, app } = await connect(); const install = vi.spyOn(app.updates, "install");
    for (const chat of [1, 2]) new ChatGrants(main.database).add(chat, "computer", "pc");
    const results = await Promise.all([service.update(1, request), service.update(2, request)]);
    expect(results.map((item) => item.status)).toContain("started"); expect(results.every((item) => ["started", "already_updating", "already_started"].includes(String(item.status)))).toBe(true);
    expect(install.mock.results.filter((result) => result.type === "return")).toHaveLength(1);
  });

  it("설치 요청의 답을 잃어도 다시 보내지 않고 그 컴퓨터의 상태로 확인한다", async () => {
    const { service, decide, state, installs } = await connect(); state.loseReply = true;
    const asked = service.update(1, request); await decide("once"); expect(await asked).toMatchObject({ status: "started" }); expect(installs()).toBe(1);
  });

  it("그 컴퓨터가 내놓지 않은 버전은 묻지도 않고 거절하고, 방금 나온 버전은 목록을 다시 읽어 찾는다", async () => {
    const { service, decide, state, installs } = await connect({ releases: [OLD] });
    for (const version of ["9.9.9", "https://example.com/a.zip", "../x", ""]) await expect(service.update(1, { ...request, version })).rejects.toThrow("설치할 수 있는 버전이 아닙니다");
    expect(service.approval(1)).toBeNull(); expect(installs()).toBe(0);
    state.releases = [OLD, NEW]; const asked = service.update(1, request); await decide("once"); expect(await asked).toMatchObject({ status: "started" });
  });

  it("필수 업데이트 때문에 채팅 목록을 거절하는 컴퓨터도 업데이트한다", async () => {
    const { service, decide, state, view } = await connect({ releases: [OLD, "1.0.0"], policy: { schema: 1, advisories: [{ id: "x", title: "치명적인 문제", fixedIn: ["1.0.0"] }] } });
    state.busy = true; expect(await view()).toMatchObject({ offers: [{ version: "1.0.0", source: "official" }], working: [{ kind: "other", name: "" }] });
    const asked = service.update(1, { ...request, version: "1.0.0", stopRunningChats: true }); await decide("once"); expect(await asked).toMatchObject({ status: "started", to: "1.0.0" });
  });

  it("거절하면 설치하지 않고, AI가 돌아간 뒤에 허용하면 시작하고 채팅에 알린다", async () => {
    const { service, decide, installs, sent } = await connect(); const refused = service.update(1, request); await decide("deny");
    expect(await refused).toMatchObject({ status: "denied" }); expect(installs()).toBe(0);
    const gone = new AbortController(); const left = service.update(2, request, gone.signal); await vi.waitFor(() => expect(service.approval(2)).not.toBeNull()); gone.abort(); await left;
    await decide("once", 2); await vi.waitFor(() => expect(installs()).toBe(1));
    await vi.waitFor(() => expect(sent).toEqual([{ chatId: 2, text: expect.stringContaining("다른 컴퓨터의 업데이트 요청을 사용자가 허용했습니다") }]));
    expect(await service.update(2, request)).toMatchObject({ status: "started" }); expect(installs()).toBe(1);
  });

  it("명령을 할 수 없는 채팅과 보기만 되는 컴퓨터에서는 쓸 수 없다", async () => {
    const { service, main } = await connect(); await expect(service.update(0, request)).rejects.toThrow("확인할 수 없습니다");
    await expect(service.update(1, { ...request, computer: "없는 컴퓨터" })).rejects.toThrow("연결된 컴퓨터가 아닙니다");
    const refusal = (run: Promise<unknown>): Promise<string> => run.then(() => "허용", (error: Error) => error.message);
    main.database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 2").run(JSON.stringify({ taskKind: "analysis", permissions: { sandbox: "read-only" }, runtime: {} }));
    const locked = await refusal(service.command(2, { computer: "윈도우", command: "echo" })); expect(locked).toContain("읽기 전용 채팅은"); expect(await refusal(service.update(2, request))).toBe(locked);
    main.database.exec("UPDATE federation_nodes SET access = 'view'");
    const viewOnly = await refusal(service.command(1, { computer: "윈도우", command: "echo" })); expect(viewOnly).toContain("상태만 볼 수 있게");
    expect(await refusal(service.update(1, request))).toBe(viewOnly); expect(await refusal(service.read({ computer: "윈도우", view: "update" }))).toBe(viewOnly);
  });

  it("카드에 바뀌는 버전과 멈추는 작업을 보인다", () => {
    const card = (stopsChats: boolean): string => renderToStaticMarkup(React.createElement(ShellRequests, { chatId: 1, onState: () => undefined, state: { chatId: 1, shells: [], approval: {
      id: "a", chatId: 1, number: 0, command: null, kind: "run", input: `v${OLD} → v${NEW}`, computer: "윈도우", place: "", update: { source: "preview", stopsChats, working: [{ kind: "chat", name: "#7 긴 작업" }, { kind: "command", name: "npm test" }, { kind: "other", name: "" }] },
    } } }));
    const stops = card(true); for (const text of ["윈도우의 WAM을 업데이트하려고 합니다", `v${OLD} → v${NEW}`, "시험용 프리뷰", "실행 중인 채팅이 꺼지며", "멈춥니다: #7 긴 작업, npm test, 뒤에서 하는 작업", "묻지 않고 명령하고 업데이트합니다"]) expect(stops).toContain(text);
    expect(stops).not.toContain("넣고 바로 실행");
    // 다시 시작해도 채팅이 남는 컴퓨터에서는 채팅이 멈춘다고 하지 않는다.
    const keeps = card(false); expect(keeps).toContain("실행 중인 채팅은 유지됩니다."); expect(keeps).toContain("멈춥니다: npm test, 뒤에서 하는 작업");
  });

  it.each(["claude", "codex", "grok", "antigravity"])("%s 채팅이 도구로 부르면 같은 길로 설치를 시작한다", async (provider) => {
    const { service, main, decide, installs } = await connect(); main.database.prepare("UPDATE chats SET provider = ? WHERE id = 1").run(provider);
    const callers = new ChatCallerRegistry(main.database, main.root); const ref = callers.environment(1).WEB_AGENT_MANAGER_CHAT_REF; const socketPath = agentSocketPath(main.root);
    const bridge = new AgentBridge({ database: main.database, adapters: [], historyCache: {}, sessions: {}, socketPath, computerAccess: service, callers } as never); await bridge.start(); cleanups.push(() => bridge.close());
    const ask = (caller?: string): Promise<any> => new Promise((resolve) => {
      const client = net.createConnection(socketPath); let text = ""; client.setEncoding("utf8");
      client.on("data", (chunk) => { text += chunk; if (text.endsWith("\n")) { client.end(); resolve(JSON.parse(text)); } }); client.on("connect", () => client.write(`${JSON.stringify({ id: "1", method: "computer.update", caller, params: request })}\n`));
    });
    expect(await ask()).toMatchObject({ ok: false });
    const asked = ask(ref); await decide("once"); expect(await asked).toMatchObject({ ok: true, result: { status: "started", to: NEW } }); expect(installs()).toBe(1);
  });
});
