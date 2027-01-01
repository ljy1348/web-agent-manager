import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireAuth, requireCsrf } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createShellRouter } from "../src/server/routes/shell-routes";
import { agentSocketPath } from "../src/server/core/agent-socket";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { ChatShellService } from "../src/server/services/chat-shells";
import { between, ComputerAccessService, wrap } from "../src/server/services/computer-access";
import { ChatGrants } from "../src/server/services/chat-grants";
import { CredentialVault } from "../src/server/services/credential-vault";
import { setTerminalBackend } from "../src/server/services/direct-terminal";
import { authenticateFederationAgent, createFederationAgentToken, FederationService } from "../src/server/services/federation";
import { TerminalScreen } from "../src/server/services/terminal-screen";
import { RealtimeHub } from "../src/server/services/realtime";
import type { ToolApprovals } from "../src/server/services/tool-approvals";
import { lateAnswerKit } from "./late-answer-kit";

const windows = process.platform === "win32"; const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); setTerminalBackend("tmux"); });

// 시험마다 별도 tmux 소켓을 써서 다른 세션에 영향을 주지 않는다.
function useTestTerminal(backend: "tmux" | "direct"): void {
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
  delete process.env.TMUX; process.env.TMUX_TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), "wam-at-"));
  cleanups.push(() => { fs.rmSync(process.env.TMUX_TMPDIR!, { recursive: true, force: true }); for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  setTerminalBackend(backend);
}

// 윈도우의 임시 폴더는 짧은 이름(RUNNER~1)일 수 있어, 셸이 보여 주는 긴 이름으로 맞춘다.
function folder(): { root: string; config: AppConfig; database: ReturnType<typeof openDatabase> } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wam-access-"))); fs.mkdirSync(path.join(root, "작업 폴더"));
  const config = { rootDir: root, homeDir: root, dataDir: root } as AppConfig; const database = openDatabase(config);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'a', ?)").run(path.join(root, "작업 폴더"));
  database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name, status) VALUES (1, 1, 'codex', '멈춘 채팅', 't1', 'running')");
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  return { root, config, database };
}

// 실제 HTTP와 웹소켓으로 이은 두 대. 다른 컴퓨터는 지금 있는 API만 쓴다.
async function connect(access = "full", heartbeat?: { intervalMs: number; timeoutMs: number }) {
  const pc = folder(); const moved = { path: "" }; const inactiveRead = vi.fn(); const machine: { cpu?: object; memory: object } = { memory: { available: 64 * 1024 ** 3 } }; const app = express(); const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const realtime = new RealtimeHub(server, pc.database, url, heartbeat);
  const shells = new ChatShellService({ database: pc.database, transport: realtime, capacity: () => ({ cpuCores: 2 }) }); realtime.setShellHandlers(shells);
  app.use(express.json()); app.use(authenticateFederationAgent(pc.database)); app.use("/api", requireAuth, requireCsrf); app.use("/api", createShellRouter(shells));
  app.get("/api/chats", (_request, response) => response.json({ chats: [{ id: 1, title: "멈춘 채팅", project_name: "a", provider: "codex", status: "running", busy: 1, last_error: null, secret: "x" }] }));
  app.get("/api/system/summary", (_request, response) => response.json(machine));
  app.get("/api/chats/1", (_request, response) => response.json({ chat: { id: 1, project_id: 1, title: "멈춘 채팅", worktree_path: null } }));
  app.get("/api/chats/99", (_request, response) => response.json({ chat: { id: 99, project_id: 999, title: "비활성 프로젝트 채팅", worktree_path: null } }));
  app.get("/api/chats/99/messages", (_request, response) => { inactiveRead("messages"); response.json({ messages: [{ id: "1", role: "user", kind: "text", content: "비밀", createdAt: "2026-12-23T00:00:00Z" }], hasMore: false }); });
  app.get("/api/chats/99/terminal-screen", (_request, response) => { inactiveRead("screen"); response.json({ screen: "비밀 화면" }); });
  app.get("/api/projects", (_request, response) => response.json({ projects: [{ id: 1, name: "a", path: moved.path || path.join(pc.root, "작업 폴더") }] }));
  app.get("/api/chats/1/terminal-screen", (_request, response) => response.json({ screen: `The 'gpt' model is not supported\nTOKEN=ghp_${"a1".repeat(18)}\nQUJDREVGRw==\r\n-----END OPENSSH PRIVATE KEY-----` }));
  app.get("/api/logs/server", (request, response) => response.json({ lines: [`찾은 말 ${request.query.q}, ${request.query.date}`] }));
  cleanups.push(async () => { shells.shutdown(); realtime.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const main = folder(); const vault = new CredentialVault(main.database, main.root); const federation = new FederationService(main.database, vault, "http://10.0.0.1:1"); cleanups.push(() => federation.close());
  const token = vault.put("system", "pc", "federation", "agent-token", createFederationAgentToken(pc.database, 1));
  main.database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, access, created_by) VALUES ('pc', '윈도우', ?, ?, ?, 1)").run(url, token, access);
  const changed = vi.fn();
  const service = new ComputerAccessService({ database: main.database, federation, changed, findComputer: () => ({ id: "pc", name: "윈도우" }) });
  const approve = async (decision: "deny" | "once" | "always" = "once"): Promise<void> => { await vi.waitFor(() => expect(service.approval(1)).not.toBeNull()); service.decide(1, service.approval(1)!.id, decision, 1); };
  return { pc, moved, inactiveRead, machine, main, shells, federation, service, changed, approve };
}

describe("다른 컴퓨터를 직접 보고 명령하기 (#338)", () => {
  it("그쪽 AI를 거치지 않고 채팅 화면과 기록을 읽고, 비밀값은 가린다", async () => {
    const { service } = await connect();
    expect(String((await service.read({ computer: "윈도우", view: "chats" })).content)).toBe(JSON.stringify({ id: 1, title: "멈춘 채팅", project: "a", provider: "codex", status: "running", busy: true, error: null }));
    const { content } = await service.read({ computer: "윈도우", view: "screen", chatId: 1 }); expect(content).toContain("model is not supported"); expect(content).not.toContain("ghp_"); expect(content).not.toContain("QUJDREVGRw");
    expect((await service.read({ computer: "윈도우", view: "log", search: "update&x=1", date: "2026-12-29" })).content).toContain("찾은 말 update&x=1, 2026-12-29");
    await expect(service.read({ computer: "윈도우", view: "screen" })).rejects.toThrow("채팅 번호"); await expect(service.read({ computer: "윈도우", view: "../x" })).rejects.toThrow("view는");
    await expect(service.read({ computer: "윈도우", view: "activity" })).rejects.toThrow("윈도우:");
  });

  it("활성 프로젝트 목록에 없는 채팅은 원격 대화와 화면을 읽지 못한다 (#407)", async () => {
    const { service, inactiveRead } = await connect();
    await expect(service.context({ computer: "윈도우", chatId: 99 })).rejects.toThrow("채팅을 찾을 수 없습니다");
    await expect(service.read({ computer: "윈도우", view: "messages", chatId: 99 })).rejects.toThrow("채팅을 찾을 수 없습니다");
    await expect(service.read({ computer: "윈도우", view: "screen", chatId: 99 })).rejects.toThrow("채팅을 찾을 수 없습니다");
    expect(inactiveRead).not.toHaveBeenCalled();
  });

  for (const backend of ["direct", "tmux"] as const) it.skipIf(backend === "tmux" && (!hasTmux || windows))(`허용하면 명령을 실행해 결과와 끝난 값을 주고, 연 터미널은 닫는다 (${backend})`, async () => {
    useTestTerminal(backend);
    const { service, shells, approve, pc, main, federation } = await connect(); const mine = shells.create(1, 1).shells[0];
    const command = windows ? "'한글 결과'; (Get-Location).Path; 1..300 | ForEach-Object { \"줄 $_\" }; cmd /c exit 3" : "echo '한글 결과'; pwd; seq -f '줄 %g' 300; exit 3";
    const running = service.command(1, { computer: "윈도우", command }); await approve("always");
    const result = await running; expect(result).toMatchObject({ status: "done", computer: "윈도우", exitCode: 3 });
    const lines = String(result.output).split("\n").map((line) => line.trim()); expect(lines[0]).toBe("한글 결과"); expect(lines[1]).toBe(path.join(pc.root, "작업 폴더")); expect(lines.slice(2)).toEqual(Array.from({ length: 300 }, (_, index) => `줄 ${index + 1}`));
    // 계속 허용한 채팅은 다시 묻지 않는다. 다른 채팅은 묻는다.
    expect(await service.command(1, { computer: "윈도우", command: windows ? "'다시'" : "printf 다시" })).toMatchObject({ status: "done", output: "다시" }); expect(service.approval(1)).toBeNull();
    // 서버를 다시 켜도 허용이 남고, 거두면 다시 묻는다(#387).
    const restarted = new ComputerAccessService({ database: main.database, federation, changed: vi.fn(), findComputer: () => ({ id: "pc", name: "윈도우" }) });
    expect(await restarted.command(1, { computer: "윈도우", command: windows ? "'재시작'" : "printf 재시작" })).toMatchObject({ status: "done", output: "재시작" });
    const grants = new ChatGrants(main.database); expect(grants.list(1)).toEqual([{ kind: "computer", target: "pc", name: "윈도우" }]); grants.revoke(1, "computer", "pc", 1); expect(grants.list(1)).toEqual([]);
    const asked = restarted.command(1, { computer: "윈도우", command: "echo 거둔 뒤" }); await vi.waitFor(() => expect(restarted.approval(1)).not.toBeNull()); restarted.decide(1, restarted.approval(1)!.id, "deny", 1); expect(await asked).toMatchObject({ status: "denied" });
    grants.add(1, "computer", "pc");
    // 오래 걸리면 멈추고, 사용자가 쓰던 터미널은 그대로 둔다.
    expect(await service.command(1, { computer: "윈도우", command: windows ? "'시작'; Start-Sleep 30" : "echo 시작; sleep 30", timeoutSeconds: 2 })).toMatchObject({ status: "timeout", output: "시작" });
    expect(shells.state(1).shells.map((item) => item.id)).toEqual([mine.id]); shells.close(1, mine.id, 1);
    expect(main.database.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'computer.command'").get()).toEqual({ count: 4 });
  }, 90_000);

  for (const backend of ["direct", "tmux"] as const) it.skipIf(backend === "tmux" && (!hasTmux || windows))(`명령용 임시 터미널은 사용자의 목록에 넣지도 알리지도 않는다 (${backend}, #381)`, async () => {
    useTestTerminal(backend);
    const { service, shells, approve, pc } = await connect(); const mine = shells.create(1, 1).shells[0];
    const told = vi.spyOn((shells as any).dependencies.transport, "shellState"); const lists: string[][] = []; let most = 0;
    const count = (): number => (pc.database.prepare("SELECT COUNT(*) AS count FROM chat_shells").get() as { count: number }).count;
    const watch = setInterval(() => { most = Math.max(most, count()); lists.push(shells.state(1).shells.map((item) => item.id)); }, 100);
    const first = service.command(1, { computer: "윈도우", command: windows ? "Start-Sleep 1; '하나'" : "sleep 1; echo 하나" }); await approve("always");
    await vi.waitFor(() => expect(count()).toBe(2), 20_000);
    // 도는 동안에도 에이전트가 번호 없이 읽는 터미널은 사용자의 것이고, 새로 여는 터미널의 번호도 밀리지 않는다.
    expect(shells.agentRead(1, {})).toMatchObject({ terminal: 1, terminals: [{ terminal: 1 }] }); expect(() => (shells as any).pick(1, -1)).toThrow("열린 터미널: 1");
    expect(await first).toMatchObject({ status: "done", output: "하나" });
    expect(await service.command(1, { computer: "윈도우", command: "echo two" })).toMatchObject({ status: "done", output: "two" }); clearInterval(watch);
    expect(most).toBe(2); expect(count()).toBe(1); expect(new Set(lists.map(String))).toEqual(new Set([mine.id])); expect(told).not.toHaveBeenCalled();
    // 누가 열고 닫았는지는 그대로 남는다.
    expect(pc.database.prepare("SELECT action, COUNT(*) AS count FROM audit_logs WHERE action LIKE 'shell.%' GROUP BY action ORDER BY action").all()).toEqual([{ action: "shell.close", count: 2 }, { action: "shell.open", count: 3 }]);
  }, 60_000);

  it("임시 터미널을 구분하지 못하는 옛 버전의 컴퓨터에서도 명령을 실행하고 닫는다 (#381)", async () => {
    const { service, shells, approve } = await connect(); setTerminalBackend("direct"); const mine = shells.create(1, 1).shells[0]; const create = shells.create.bind(shells);
    vi.spyOn(shells, "create").mockImplementation((chatId, userId) => { const { opened: _opened, ...state } = create(chatId, userId); return state as ReturnType<typeof create>; });
    const running = service.command(1, { computer: "윈도우", command: "echo old" }); await approve();
    expect(await running).toMatchObject({ status: "done", output: "old" }); expect(shells.state(1).shells.map((item) => item.id)).toEqual([mine.id]);
  }, 60_000);

  it("닫지 못하고 끊긴 명령용 터미널은 저절로 끝낸다 (#381)", async () => {
    const { shells, pc } = await connect(); setTerminalBackend("direct"); const { opened } = shells.create(1, 1, true); const viewer = {};
    const left = (): boolean => { shells.sweep(); return Boolean(pc.database.prepare("SELECT 1 FROM chat_shells WHERE id = ?").get(opened.id)); };
    expect(shells.state(1).shells).toEqual([]); expect(left()).toBe(true);
    // 명령은 길어야 10분이다. 그 안에는 메인이 재시작해 끊겼어도 명령이 돌고 있을 수 있어 끄지 않는다.
    pc.database.exec("UPDATE chat_shells SET created_at = datetime('now', '-11 minutes')"); expect(left()).toBe(true);
    pc.database.exec("UPDATE chat_shells SET created_at = datetime('now', '-16 minutes')");
    shells.view(opened.id, viewer, 80, 24); expect(left()).toBe(true);
    // 윈도우는 켜지는 중인 터미널을 닫으면 미뤄 둔 크기 조절이 뒤늦게 실패한다.
    await vi.waitFor(() => expect((shells as any).live.get(opened.id).screen.logicalText()).not.toBe(""), 15_000);
    shells.unview(opened.id, viewer); expect(left()).toBe(false);
  }, 30_000);

  it("허용하지 않으면 실행하지 않고, 결과를 못 받은 명령은 다시 실행하지 않는다", async () => {
    const { service, approve, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "횟수");
    const request = { computer: "윈도우", command: windows ? "Add-Content 횟수 'x'; '했음'" : "echo x >> 횟수; echo 했음" };
    const refused = service.command(1, request); await vi.waitFor(() => expect(service.approval(1)?.place).toBe(`a · ${path.join(pc.root, "작업 폴더")} · #1 멈춘 채팅`)); await approve("deny"); expect(await refused).toMatchObject({ status: "denied" }); expect(fs.existsSync(file)).toBe(false);
    const gone = new AbortController(); const lost = service.command(1, request, gone.signal); await approve(); gone.abort(); await lost;
    // 끊긴 요청은 바로 돌아오고, 명령은 터미널이 두 번 조용해진 뒤(1.4초 이상)에 들어간다.
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), 20_000); await new Promise((resolve) => setTimeout(resolve, 3_000));
    // 그사이 끝난 결과는 앞서 보낸 명령의 것이라고 밝힌다.
    expect(await service.command(1, request)).toMatchObject({ status: "done", output: "했음", note: expect.stringContaining("다시 실행하지 않았습니다") }); expect(fs.readFileSync(file, "utf8").trim()).toBe("x");
    await expect(service.command(1, { ...request, command: "echo \u202eabc" })).rejects.toThrow("보이지 않는"); await expect(service.command(0, request)).rejects.toThrow("확인할 수 없습니다");
  }, 60_000);

  it("줄을 선 사이 허용을 거두면, 다시 허용했어도 앞서 보낸 명령은 실행하지 않는다 (#387)", async () => {
    const { service, main, approve, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "흔적"); const grants = new ChatGrants(main.database);
    const wanted = vi.spyOn(service as any, "assertWanted"); const first = service.command(1, { computer: "윈도우", command: windows ? "Start-Sleep 3; '가'" : "sleep 3; echo 가" }); await approve("always");
    const request = { computer: "윈도우", command: windows ? "Add-Content 흔적 'x'; '나'" : "echo x >> 흔적; echo 나" }; const second = service.command(1, request);
    await vi.waitFor(() => expect((service as unknown as { lanes: Map<string, { queue: unknown[] }> }).lanes.get("pc")?.queue).toHaveLength(1)); await vi.waitFor(() => expect(wanted).toHaveBeenCalledTimes(4), 20_000);
    grants.revoke(1, "computer", "pc", 1); grants.add(1, "computer", "pc");
    // 이미 넣은 명령은 끝까지 둔다.
    expect(await first).toMatchObject({ status: "done", output: "가" }); expect(await second).toMatchObject({ status: "failed", message: expect.stringContaining("허용을 거둬") }); expect(fs.existsSync(file)).toBe(false);
    // 이번 한 번만 허용한 명령은 계속 허용과 상관없이 실행한다.
    grants.revoke(1, "computer", "pc", 1); const once = service.command(1, request); await approve("once"); expect(await once).toMatchObject({ status: "done", output: "나" }); expect(grants.list(1)).toEqual([]);
  }, 60_000);

  it("그 컴퓨터에 폴더를 묻는 사이 허용을 거두거나 채팅을 멈추면, 다시 허용했어도 실행하지 않는다 (#387)", async () => {
    const { service, main, federation, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "흔적"); const grants = new ChatGrants(main.database); grants.add(1, "computer", "pc");
    const ask = federation.request.bind(federation); const asking = vi.spyOn(federation, "request");
    // 명령을 받고 처음 묻는 것의 답을 붙잡아 둔 사이 change를 한다.
    const during = async (change: () => void): Promise<unknown> => {
      asking.mockClear(); let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
      asking.mockImplementationOnce(async (...values) => { await held; return ask(...values); });
      const sent = service.command(1, { computer: "윈도우", command: windows ? "Add-Content 흔적 'x'; '함'" : "echo x >> 흔적; echo 함" }).catch((error: Error) => error.message);
      await vi.waitFor(() => expect(asking).toHaveBeenCalledTimes(1)); change(); release(); return sent;
    };
    expect(await during(() => { grants.revoke(1, "computer", "pc", 1); grants.add(1, "computer", "pc"); })).toContain("허용을 거둬");
    expect(await during(() => { main.database.exec("INSERT INTO audit_logs(action, target_type, target_id) VALUES ('terminal.stop', 'chat', '1')"); })).toContain("채팅이 멈춰");
    expect(fs.existsSync(file)).toBe(false); expect(service.approval(1)).toBeNull();
    // 허용이 없을 때 받은 명령은, 그 뒤에 계속 허용했으면 카드를 띄우고 기다리던 것과 같이 실행한다.
    grants.revoke(1, "computer", "pc", 1); expect(await during(() => grants.add(1, "computer", "pc"))).toMatchObject({ status: "done", output: "함" });
  }, 60_000);

  it("결과를 받지 못한 채 서버가 다시 켜지면, 같은 명령을 다시 실행하기 전에 이미 실행되었을 수 있다고 알린다 (#387)", async () => {
    const { service, main, federation, approve, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "횟수"); const count = (): number => fs.readFileSync(file, "utf8").trim().split(/\s+/).length;
    const restart = (): ComputerAccessService => new ComputerAccessService({ database: main.database, federation, changed: vi.fn(), findComputer: () => ({ id: "pc", name: "윈도우" }) });
    const request = { computer: "윈도우", command: windows ? "Add-Content 횟수 'x'; '했음'" : "echo x >> 횟수; echo 했음" };
    const gone = new AbortController(); const lost = service.command(1, request, gone.signal); await approve("always"); gone.abort(); await lost; const { jobs } = service as unknown as { jobs: Map<string, { state: string }> }; await vi.waitFor(() => expect([...jobs.values()][0]?.state).toBe("done"), 20_000);
    let after = restart(); expect(await after.command(1, request)).toMatchObject({ status: "unknown", message: expect.stringContaining("이미 실행되었을 수") }); expect(count()).toBe(1); expect(after.approval(1)).toBeNull();
    // 알고도 다시 보내면 실행하고, 결과를 받은 명령은 서버를 다시 켠 뒤에 바로 실행한다. 어느 쪽도 사용자에게 다시 묻지 않는다.
    expect(await after.command(1, request)).toMatchObject({ status: "done" }); expect(count()).toBe(2); after = restart(); expect(await after.command(1, request)).toMatchObject({ status: "done" }); expect(count()).toBe(3);
    expect(main.database.prepare("SELECT COUNT(*) AS count FROM computer_runs").get()).toEqual({ count: 0 });
    // 연결을 지운 컴퓨터의 허용은 남기지 않는다.
    federation.remove("pc"); expect(new ChatGrants(main.database).find(1, "computer", "pc")).toBeNull();
  }, 60_000);

  it("결과를 보내다 연결이 끊기면 전한 것으로 보지 않고, 받은 명령만 다시 실행한다 (#387)", async () => {
    const { service, main, federation, approve, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "횟수"); const count = (): number => fs.readFileSync(file, "utf8").trim().split(/\s+/).length;
    const start = async (computerAccess: ComputerAccessService) => {
      const socketPath = agentSocketPath(main.root); const bridge = new AgentBridge({ database: main.database, adapters: [], historyCache: {}, sessions: {}, socketPath, computerAccess } as never); await bridge.start(); cleanups.push(() => bridge.close());
      let server: net.Socket; (bridge as any).server.on("connection", (socket: net.Socket) => { server = socket; });
      const ask = (params: object): Promise<any> => new Promise((resolve) => {
        const client = net.createConnection(socketPath); let text = ""; client.setEncoding("utf8"); client.on("error", () => undefined); client.on("close", () => resolve(text ? JSON.parse(text) : null));
        client.on("data", (chunk) => { text += chunk; if (text.endsWith("\n")) client.end(); }); client.on("connect", () => client.write(`${JSON.stringify({ id: 1, method: "computer.command", params: { sourceChatId: 1, computer: "윈도우", ...params } })}\n`));
      });
      // 결과는 나왔지만 보내기 바로 앞에서 끊긴다.
      const lose = (): void => { const execute = bridge.execute.bind(bridge); vi.spyOn(bridge, "execute").mockImplementationOnce(async (...values) => { const result = await execute(...values); server.destroy(); return result; }); };
      return { bridge, ask, lose };
    };
    const request = { command: windows ? "Add-Content 횟수 'x'; '했음'" : "echo x >> 횟수; echo 했음" }; let now = await start(service);
    now.lose(); const lost = now.ask(request); await approve("always"); expect(await lost).toBeNull(); expect(count()).toBe(1);
    // 서버가 그대로면 앞의 결과를 주고, 받은 뒤에는 새로 실행한다.
    expect((await now.ask(request)).result).toMatchObject({ status: "done", output: "했음", note: expect.stringContaining("다시 실행하지 않았습니다") }); expect(count()).toBe(1);
    now.lose(); expect(await now.ask(request)).toBeNull(); expect(count()).toBe(2); await now.bridge.close();
    // 서버가 다시 켜졌으면 먼저 알린다. 알리는 답도 보내지 못했으면 다시 알린다.
    now = await start(new ComputerAccessService({ database: main.database, federation, changed: vi.fn(), findComputer: () => ({ id: "pc", name: "윈도우" }) }));
    now.lose(); expect(await now.ask(request)).toBeNull(); expect((await now.ask(request)).result).toMatchObject({ status: "unknown" }); expect(count()).toBe(2);
    expect((await now.ask(request)).result).toMatchObject({ status: "done" }); expect(count()).toBe(3); expect((await now.ask(request)).result).not.toHaveProperty("note"); expect(count()).toBe(4);
  }, 90_000);

  it("다시 켠 뒤 같은 명령이 함께 들어오면 모두에게 알리고, 알고 다시 보낸 것만 실행한다 (#387)", async () => {
    const { service, main, federation, approve, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "횟수"); const count = (): number => fs.readFileSync(file, "utf8").trim().split(/\s+/).length;
    const request = { computer: "윈도우", command: windows ? "Add-Content 횟수 'x'; '했음'" : "echo x >> 횟수; echo 했음" };
    const first = service.command(1, request, undefined, () => undefined); await approve("always"); await first; expect(count()).toBe(1);
    const restart = (): ComputerAccessService => new ComputerAccessService({ database: main.database, federation, changed: vi.fn(), findComputer: () => ({ id: "pc", name: "윈도우" }) });
    // 답이 나갔다는 알림을 붙잡아 두었다가 늦게 부른다.
    const sent: Array<() => void> = []; const late = (run: () => void): void => { sent.push(run); };
    let after = restart(); const warned = await Promise.all([after.command(1, request, undefined, late), after.command(1, request, undefined, late)]);
    expect(warned.map(({ status }) => status)).toEqual(["unknown", "unknown"]);
    // 경고가 아직 나가지 않았으면 그 뒤에 온 요청도 경고를 받는다.
    expect(await after.command(1, request, undefined, () => undefined)).toMatchObject({ status: "unknown" }); expect(count()).toBe(1);
    sent[0](); expect(await after.command(1, request, undefined, late)).toMatchObject({ status: "done" }); expect(count()).toBe(2);
    // 앞선 경고의 알림이 늦게 와도 그 뒤에 새로 실행한 명령의 기록은 지우지 않는다.
    sent[1](); after = restart(); expect(await after.command(1, request)).toMatchObject({ status: "unknown" }); expect(count()).toBe(2);
    // 앞선 실행의 결과를 전했다는 알림도 마찬가지다.
    expect(await after.command(1, request, undefined, () => undefined)).toMatchObject({ status: "done" }); expect(count()).toBe(3);
    sent[2](); after = restart(); expect(await after.command(1, request)).toMatchObject({ status: "unknown" }); expect(count()).toBe(3);
    expect(await after.command(1, request)).toMatchObject({ status: "done" }); expect(count()).toBe(4);
  }, 60_000);

  it("한 채팅의 여러 에이전트가 보낸 명령을 함께 실행하고, 결과는 보낸 명령에만 준다 (#363)", async () => {
    const { service, approve, main, machine } = await connect(); setTerminalBackend("direct");
    machine.cpu = { cores: 6, percent: 0 };
    const say = (name: string): string => windows ? `Start-Sleep 2; '${name}'` : `sleep 2; echo ${name}`;
    // 한 번 계속 허용하면 함께 기다리던 명령도 다시 묻지 않는다.
    const sent = ["가", "나", "다", "라", "마"].map((name) => service.command(1, { computer: "윈도우", command: say(name) }));
    await vi.waitFor(() => expect(service.approval(1)).not.toBeNull()); await approve("always"); let most = 0;
    const count = setInterval(() => { most = Math.max(most, (service as unknown as { lanes: Map<string, { running: number }> }).lanes.get("pc")?.running ?? 0); }, 20);
    const results = await Promise.all(sent); clearInterval(count);
    expect(results.map((item) => [item.status, item.output])).toEqual([["done", "가"], ["done", "나"], ["done", "다"], ["done", "라"], ["done", "마"]]);
    // 코어 6개면 셋까지 함께 돌고 나머지는 거절하지 않고 기다린다.
    expect(most).toBe(3); expect(service.approval(1)).toBeNull();
    expect(main.database.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'computer.command'").get()).toEqual({ count: 5 });
  }, 90_000);

  it("바쁘거나 사양을 모르는 컴퓨터에서는 하나씩 실행한다 (#363)", async () => {
    const { service, machine } = await connect(); const slots = (): Promise<number> => (service as unknown as { slots(computer: { id: string; name: string }): Promise<number> }).slots({ id: "pc", name: "윈도우" });
    expect(await slots()).toBe(1);
    machine.cpu = { cores: 16, percent: 10 }; expect(await slots()).toBe(8);
    machine.cpu = { cores: 16, percent: 80 }; expect(await slots()).toBe(3);
    machine.cpu = { cores: 16, percent: 100 }; expect(await slots()).toBe(1);
    machine.cpu = { cores: 16, percent: 0 }; machine.memory = { available: 2.5 * 1024 ** 3 }; expect(await slots()).toBe(2);
    // 컨테이너의 몫이 컴퓨터보다 작으면 그것을 따른다.
    Object.assign(machine, { memory: { available: 64 * 1024 ** 3 }, limit: { cores: 4, cpuPercent: 0, memoryAvailable: 8 * 1024 ** 3 } }); expect(await slots()).toBe(2);
  });

  it("허용한 뒤나 다른 에이전트가 결과를 받아 간 뒤에 작업 번호로 와도 다시 실행하지 않는다 (#363)", async () => {
    const { service, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "횟수"); const { jobs } = service as unknown as { jobs: Map<string, { expiresAt: number; state: string }> };
    const request = { computer: "윈도우", command: windows ? "Add-Content 횟수 'x'; '했음'" : "echo x >> 횟수; echo 했음" }; const collect = vi.spyOn(service as any, "collect");
    // 허용을 기다리다 돌아간 에이전트
    collect.mockResolvedValueOnce({ status: "waiting_for_user" }); const { job } = await service.command(1, request); expect(jobs.has(String(job))).toBe(true);
    service.decide(1, job, "always", 1); await vi.waitFor(() => expect(jobs.get(String(job))?.state).toBe("done"), 20_000);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    try {
      // 다른 에이전트가 번호 없이 먼저 받아 가도 번호로 다시 받는다.
      expect(await service.command(1, request)).toMatchObject({ status: "done", output: "했음", note: expect.stringContaining("11분 전") });
      expect(await service.command(1, { ...request, job })).toMatchObject({ status: "done", output: "했음" }); expect(fs.readFileSync(file, "utf8").trim()).toBe("x");
    } finally { vi.mocked(Date.now).mockRestore(); }
    await expect(service.command(1, { ...request, job: "없는 번호" })).rejects.toThrow("이미 실행되었을 수"); await expect(service.command(2, { ...request, job })).rejects.toThrow(); await expect(service.command(1, { ...request, command: "echo 다른 것", job })).rejects.toThrow("다른 것입니다");
    // 실행한 뒤 이름을 바꾼 컴퓨터의 결과도 앞의 이름과 번호로 받는다.
    const find = vi.spyOn((service as any).dependencies, "findComputer").mockImplementation((name) => { if (name === "윈도우") throw new Error("연결된 컴퓨터가 아닙니다"); return { id: "다른 것", name }; });
    expect(await service.command(1, { ...request, job })).toMatchObject({ status: "done", output: "했음" }); await expect(service.command(1, { ...request, computer: "맥", job })).rejects.toThrow("윈도우에서 실행한"); find.mockRestore();
    // 받아 간 결과를 끝없이 쌓아 두지 않는다. 지운 뒤에 번호로 와도 새로 실행하지 않는다.
    const [kept] = jobs.values(); for (let index = 0; index < 150; index += 1) jobs.set(`옛 ${index}`, { ...kept!, delivered: true } as never); await expect(service.command(1, { ...request, job })).rejects.toThrow("이미 실행되었을 수"); expect(jobs.size).toBeLessThanOrEqual(101);
    // 결과를 받은 뒤 번호 없이 부르면 새로 실행한다.
    expect(await service.command(1, request)).toMatchObject({ status: "done" }); expect(fs.readFileSync(file, "utf8").trim().split(/\s+/)).toEqual(["x", "x"]);
  }, 60_000);

  it("AI가 돌아간 뒤 허용하면 그 명령을 한 번만 실행하고 작업 번호를 채팅에 알린다 (#449)", async () => {
    const { service, main, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "작업 폴더", "횟수"); const kit = lateAnswerKit(main.database); cleanups.push(kit.close);
    const approvals = (service as unknown as { approvals: ToolApprovals }).approvals; approvals.connect(kit.late); cleanups.push(() => approvals.close()); const wait = vi.spyOn(approvals, "wait");
    const request = { computer: "윈도우", command: windows ? "Add-Content 횟수 'x'; '했음'" : "echo x >> 횟수; echo 했음" };
    wait.mockResolvedValueOnce(undefined); const { job, message } = await service.command(1, request); expect(message).toContain("새 메시지"); service.decide(1, job, "once", 1);
    await vi.waitFor(() => expect(kit.sent).toEqual([{ chatId: 1, text: expect.stringContaining(String(job)) }]), { timeout: 5_000 });
    expect(await service.command(1, { ...request, job })).toMatchObject({ status: "done", output: "했음" }); expect(() => service.decide(1, job, "once", 1)).toThrow("이미 끝난"); expect(fs.readFileSync(file, "utf8").trim()).toBe("x");
    // 사용자가 다른 말을 했으면 실행하지 않고 카드를 둔다.
    wait.mockResolvedValueOnce(undefined); const moved = await service.command(1, request); main.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now() + 1_000);
    expect(() => service.decide(1, moved.job, "once", 1)).toThrow("다른 말을 해서"); expect(service.approval(1)?.id).toBe(moved.job); expect(fs.readFileSync(file, "utf8").trim()).toBe("x"); expect(kit.sent).toHaveLength(1);
  }, 60_000);

  it("승인 알림에는 명령에 적힌 비밀값을 가려 보낸다 (#431)", async () => {
    const { service } = await connect(); const approvals = (service as unknown as { approvals: ToolApprovals }).approvals; vi.spyOn(approvals, "wait").mockResolvedValue(undefined); const announce = vi.spyOn(approvals, "announce");
    await service.command(1, { computer: "윈도우", command: `deploy --token ghp_${"a1".repeat(18)} now` }); expect(announce).toHaveBeenCalledOnce(); expect(announce.mock.calls[0]!.at(-1)).toContain("[가림]"); expect(JSON.stringify(announce.mock.calls[0]!.slice(1))).not.toContain("a1a1");
  }, 60_000);

  it("차례를 기다리는 동안 채팅을 멈추거나 도구가 끊기면 시작하지 않고, 기록에 실패해도 다음 명령은 돈다 (#363)", async () => {
    const { service, main, approve } = await connect(); setTerminalBackend("direct"); const { database } = main;
    database.exec("INSERT OR IGNORE INTO projects(id, name, path) VALUES (1, 'a', '/a')"); database.exec("INSERT OR IGNORE INTO chats(id, project_id, provider, title, tmux_name, status) VALUES (1, 1, 'codex', 'm', 'm1', 'running')");
    const say = (name: string, wait = 0): string => windows ? `Start-Sleep ${wait}; '${name}'` : `sleep ${wait}; echo ${name}`; const count = (): unknown => (database.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'computer.command'").get() as { count: number }).count;
    const wanted = vi.spyOn(service as any, "assertWanted"); const first = service.command(1, { computer: "윈도우", command: say("가", 3) }); await approve("always"); const gone = new AbortController();
    const second = service.command(1, { computer: "윈도우", command: say("나") }); const third = service.command(1, { computer: "윈도우", command: say("다") }, gone.signal);
    await vi.waitFor(() => expect((service as unknown as { lanes: Map<string, { queue: unknown[] }> }).lanes.get("pc")?.queue).toHaveLength(2)); gone.abort(); await third;
    // 터미널에 넣기 바로 앞에서도 본다. 이미 넣은 명령은 끝까지 둔다.
    await vi.waitFor(() => expect(wanted).toHaveBeenCalledTimes(5), 20_000); database.exec("UPDATE chats SET status = 'stopped' WHERE id = 1");
    expect(await first).toMatchObject({ status: "done", output: "가" }); expect(await second).toMatchObject({ status: "failed", message: expect.stringContaining("채팅이 멈춰") }); expect(count()).toBe(1); database.exec("UPDATE chats SET status = 'running' WHERE id = 1");
    // 줄을 선 사이 멈췄다 다시 켰어도 멈추기 전의 명령은 실행하지 않는다.
    const long = service.command(1, { computer: "윈도우", command: say("바", 3) }); await vi.waitFor(() => expect(count()).toBe(2)); const later = service.command(1, { computer: "윈도우", command: say("사") });
    await vi.waitFor(() => expect((service as unknown as { lanes: Map<string, { queue: unknown[] }> }).lanes.get("pc")?.queue).toHaveLength(1)); database.exec("INSERT INTO audit_logs(action, target_type, target_id) VALUES ('terminal.stop', 'chat', '1')");
    await long; expect(await later).toMatchObject({ status: "failed", message: expect.stringContaining("채팅이 멈춰") });
    database.exec("CREATE TRIGGER full BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, '디스크 부족'); END");
    expect(await service.command(1, { computer: "윈도우", command: say("라") })).toMatchObject({ status: "failed", message: expect.stringContaining("디스크 부족") });
    database.exec("DROP TRIGGER full"); expect(await service.command(1, { computer: "윈도우", command: say("마") })).toMatchObject({ status: "done", output: "마" });
  }, 60_000);

  it("실행한 명령을 그 컴퓨터의 셸 기록에 남기지 않는다 (#350)", async () => {
    const { service, approve, pc } = await connect(); setTerminalBackend("direct"); const file = path.join(pc.root, "기록"); const { SHELL, HISTFILE } = process.env;
    cleanups.push(() => { for (const [key, value] of Object.entries({ SHELL, HISTFILE })) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    if (!windows) Object.assign(process.env, { SHELL: "/bin/bash", HISTFILE: file });
    const running = service.command(1, { computer: "윈도우", command: windows ? "(Get-PSReadLineOption).HistorySaveStyle" : "echo $HISTFILE" }); await approve();
    expect(await running).toMatchObject({ status: "done", output: windows ? "SaveNothing" : "/dev/null" });
    if (!windows) { await new Promise((resolve) => setTimeout(resolve, 500)); expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").not.toContain("wam-cmd"); }
  }, 60_000);

  it("화면에 아무것도 적지 않고 오래 도는 명령도 끊기지 않는다", async () => {
    const { service, approve } = await connect("full", { intervalMs: 200, timeoutMs: 1_800 }); setTerminalBackend("direct");
    const running = service.command(1, { computer: "윈도우", command: windows ? "Start-Sleep 3; '끝남'" : "sleep 3; echo 끝남" }); await approve(); expect(await running).toMatchObject({ status: "done", output: "끝남" });
  }, 60_000);

  it("깨진 메시지가 와도 메인이 꺼지지 않고, 터미널을 닫지 못했으면 멈췄다고 하지 않는다", async () => {
    const { service, federation, shells, approve } = await connect(); setTerminalBackend("direct"); const open = federation.openSocket.bind(federation);
    vi.spyOn(federation, "openSocket").mockImplementation(async (id) => { const socket = await open(id); setTimeout(() => { for (const raw of ["{", "null", '{"type":"shell_output"}', '{"type":"shell_output","payload":null}']) socket.emit("message", Buffer.from(raw), false); }, 50); return socket; });
    const running = service.command(1, { computer: "윈도우", command: windows ? "Start-Sleep 1; '했음'" : "sleep 1; echo 했음" }); await approve("always"); expect(await running).toMatchObject({ status: "done", output: "했음" });
    const close = vi.spyOn(shells, "close").mockImplementation(() => { throw new Error("닫지 못함"); });
    expect(await service.command(1, { computer: "윈도우", command: windows ? "Start-Sleep 30" : "sleep 30", timeoutSeconds: 2 })).toMatchObject({ status: "unknown", message: expect.stringContaining("아직 돌고 있을 수") });
    close.mockRestore();
  }, 60_000);

  it("승인을 기다리는 사이 작업 폴더가 바뀌면 실행하지 않고 연 터미널을 닫는다", async () => {
    const { service, shells, approve, moved, pc } = await connect(); setTerminalBackend("direct");
    const running = service.command(1, { computer: "윈도우", command: "echo x > 흔적" }); await vi.waitFor(() => expect(service.approval(1)).not.toBeNull()); moved.path = path.join(pc.root, "다른 폴더"); await approve();
    expect(await running).toMatchObject({ status: "failed", message: expect.stringContaining("작업 폴더가 바뀌어") }); expect(shells.state(1).shells).toHaveLength(0); expect(fs.existsSync(path.join(pc.root, "작업 폴더", "흔적"))).toBe(false);
  }, 60_000);

  it("상태만 볼 수 있게 연결한 컴퓨터에는 아무것도 요청하지 않는다", async () => {
    const { service, federation } = await connect("view");
    await expect(service.read({ computer: "윈도우", view: "chats" })).rejects.toThrow("상태만 볼 수 있게"); await expect(federation.openSocket("pc")).rejects.toThrow("상태만 볼 수 있게");
    // 실행할 수 없는 컴퓨터면 사용자에게 묻지도 않는다.
    await expect(service.command(1, { computer: "윈도우", command: "echo x" })).rejects.toThrow("상태만 볼 수 있게"); expect(service.approval(1)).toBeNull();
  });

  // 말없이 빼면 나눠 받은 파일이 깨진 까닭을 알 수 없다(#375).
  for (const backend of ["direct", "tmux"] as const) it.skipIf(windows || (backend === "tmux" && !hasTmux))(`긴 결과의 앞부분을 빼면 얼마나 뺐는지 알리고, 안내한 크기로 나누면 빠지지 않는다 (${backend})`, async () => {
    useTestTerminal(backend);
    const { service, approve } = await connect();
    // 지정한 바이트 수만큼 줄바꿈을 넣어 보낸다.
    const run = (bytes: number): Promise<any> => service.command(1, { computer: "윈도우", command: `head -c ${bytes} /dev/zero | tr '\\0' a | fold -w 1000` });
    const long = run(50_000); await approve("always"); const cut = await long; expect(cut).toMatchObject({ status: "done", omitted: 2_049, message: expect.stringContaining("2,049") }); expect(cut.output.replace(/\s/g, "").length).toBeLessThan(48_000);
    const whole = await run(40_000); expect(whole.omitted).toBeUndefined(); expect(whole.message).toBeUndefined(); expect(whole.output.replace(/\s/g, "")).toHaveLength(40_000);
    // 많이 찍고 끝나지 않은 명령은 남은 뒤쪽을 준다.
    const stuck: any = await service.command(1, { computer: "윈도우", command: "seq -f '줄 %g' 12000; sleep 30", timeoutSeconds: 4 }); expect(stuck.status).toBe("timeout"); expect(stuck.output).toContain("줄 12000"); expect(stuck.omitted).toBe("unknown"); expect(stuck.message).toContain("앞부분");
    const key = await service.command(1, { computer: "윈도우", command: "echo '-----BEGIN OPENSSH PRIVATE KEY-----'; echo QUJDREVGRw==; echo '-----END OPENSSH PRIVATE KEY-----'; head -c 47940 /dev/zero | tr '\\0' a" });
    expect(key.omitted).toBeGreaterThan(0); expect(key.output).toContain("[가림]"); expect(key.output).not.toContain("QUJDREVGRw");
  }, 60_000);

  it.skipIf(windows)("임시 파일 생성·쓰기 실패를 빈 성공으로 보지 않고 파일이 사라져도 종료값을 받는다 (#375)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-wrap-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    // 시험 전용 폴더 안에서 실제 셸에 명령을 넣고 화면에 나온 줄을 읽는다.
    const run = (command: string, tmpdir = root) => {
      const line = wrap(command, "test", false);
      const result = spawnSync("/bin/sh", ["-c", `${line} 2>&1`], { encoding: "utf8", env: { ...process.env, TMPDIR: tmpdir, PATH: `${root}:${process.env.PATH}` } });
      return between(result.stdout, "test");
    };
    expect(run("echo 실행됨; exit 4", path.join(root, "missing"))).toEqual({ ended: true, code: 4, text: "실행됨" });
    expect(run("echo 지웠습니다; rm -f \"$TMPDIR\"/wam-cmd-*; exit 3")).toMatchObject({ ended: true, code: 3, text: "지웠습니다" });
    expect(run("true")).toEqual({ ended: true, code: 0, text: "", omitted: 0 });
    // 디스크에 한 바이트도 적지 못한 tee를 시험 폴더에서만 대신한다.
    fs.writeFileSync(path.join(root, "tee"), "#!/bin/sh\ncat\necho 'write failed' >&2\nexit 1\n", { mode: 0o755 });
    expect(run("echo 남은글")).toMatchObject({ ended: true, text: "남은글\nwrite failed", issue: expect.stringContaining("저장하지 못해") });
  });

  it("작은 대체 화면에서 결과의 시작이 밀리거나 전송이 잘리면 인코딩 조각을 주지 않는다 (#375)", async () => {
    const screen = new TerminalScreen({ cols: 100, rows: 30 });
    cleanups.push(() => screen.dispose());
    const data = Buffer.from("x".repeat(30000)).toString("base64").match(/.{1,390}/g)!.join("\r\n");
    await new Promise<void>((done) => screen.write(`\x1b[?1049hWAM-DATA test\r\n${data}\r\nWAM-END test 0 30000!\r\n`, done));
    expect(screen.logicalText()).not.toContain("WAM-DATA");
    for (const shown of [screen.logicalText(), "WAM-DATA test\nYWJj\nWAM-END test 0 4!", "WAM-DATA test\nYW?Jj\nWAM-END test 0 3!"]) {
      expect(between(shown, "test")).toMatchObject({ text: "", ended: true, code: 0, issue: expect.stringContaining("온전히") });
    }
  });

  it("결과가 한글 중간에서 잘리면 다음 글자부터 주고 건너뛴 바이트도 센다 (#375)", () => {
    const source = Buffer.from("한".repeat(16000) + "a");
    const result = between(`WAM-DATA test\n${source.subarray(-48000).toString("base64")}\nWAM-END test 0 48001!`, "test");
    expect(result.omitted).toBe(3); expect(result.text).toBe("한".repeat(15999) + "a");
  });

  it("셸의 늦은 인사말은 빼고, 실행 중인 긴 출력은 작업 번호와 누락 안내를 함께 준다 (#375)", async () => {
    setTerminalBackend("direct");
    const { service, federation, approve } = await connect();
    const socket = new EventEmitter();
    let shell = ""; let marker = "";
    // 시작 전에는 화면을 비웠다가 셸 배너를 다시 그린다.
    const show = (data: string): void => { socket.emit("message", JSON.stringify({ type: "shell_output", payload: { shellId: shell, data } })); };
    // 터미널을 열고 명령을 넘기는 순서대로 화면 응답을 보낸다.
    const send = (raw: string): void => {
      const msg = JSON.parse(raw);
      shell = msg.shellId;
      marker = /BEGIN ([0-9a-f]+)/.exec(msg.data ?? "")?.[1] ?? "";
      show(marker ? "\x1bc늦은 인사말\r\nPS> 일부 입력" : "");
    };
    vi.spyOn(federation, "openSocket").mockResolvedValue(Object.assign(socket, { send, close: () => socket.emit("close") }) as unknown as Awaited<ReturnType<typeof federation.openSocket>>);
    const running = service.command(1, { computer: "윈도우", command: "echo hello", timeoutSeconds: 180 });
    await vi.waitFor(() => expect(service.approval(1)).not.toBeNull());
    const job = service.approval(1)!.id;
    await approve(); await vi.waitFor(() => expect(marker).not.toBe(""), 8000);
    // 중간 조회 하나가 기다리는 45초만 앞당긴다.
    const read = async () => {
      vi.useFakeTimers();
      try {
        const pending = service.command(1, { job });
        await vi.advanceTimersByTimeAsync(45_000);
        return await pending;
      } finally { vi.useRealTimers(); }
    };
    const idle = await read();
    expect(idle).toMatchObject({ status: "running", job, output: "" }); expect(idle.omitted).toBeUndefined();
    show(`\r\nWAM-BEGIN ${marker}\r\n한글`);
    await vi.waitFor(async () => expect((await read()).output).toBe("한글"));
    show("\x1bc" + "한".repeat(60002));
    await vi.waitFor(async () => {
      const result = await read();
      expect(result).toMatchObject({ status: "running", job, omitted: "unknown", message: expect.stringContaining("앞부분") });
      expect(result.output).toHaveLength(60000);
    });
    show(`\r\nWAM-DA`); show(`TA ${marker}\r\nYWJj\r\n\x1bcYWJj`);
    await vi.waitFor(async () => expect(await read()).toMatchObject({ status: "running", output: "", omitted: "unknown" }));
    show(`\x1bcWAM-BEGIN ${marker}\r\n${"한".repeat(60002)}\r\nWAM-END ${marker} 0 screen!\r\n`);
    expect(await running).toMatchObject({ status: "done", omitted: 6, message: expect.stringContaining("6바이트") });
  }, 20_000);

  it("입력 줄과 시작 전 화면을 무시하고 시작을 본 뒤에만 밀려난 결과를 알린다", () => {
    const id = crypto.randomBytes(6).toString("hex");
    for (const os of [true, false]) { const line = wrap("echo '안녕'\necho 2", id, os); expect(line).not.toMatch(/[\n안]/); expect(between(`PS> ${line}`, id)).toEqual({ text: "", ended: false, code: null }); }
    expect(between(`입력\nWAM-BEGIN ${id}\n결과\n둘\nWAM-END ${id} 1 screen!\nPS>`, id)).toEqual({ text: "결과\n둘", ended: true, code: 1 });
    expect(between("인사말\n긴 입력 앞부분", id)).toEqual({ text: "", ended: false, code: null });
    expect(between("줄 200\n줄 201", id, "running")).toEqual({ text: "줄 200\n줄 201", ended: false, code: null, omitted: Infinity });
    expect(between(`줄 200\nWAM-DATA ${id}\n7KSE`, id)).toEqual({ text: "줄 200", ended: false, code: null, omitted: Infinity });
    expect(between(`줄 200\nWAM-END ${id} 0 screen!`, id)).toEqual({ text: "줄 200", ended: true, code: 0, omitted: Infinity });
  });
});
