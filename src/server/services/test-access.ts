import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { NextFunction, Response } from "express";
import type { WebSocket } from "ws";
import { loginClientIp, writeAudit } from "../core/audit";
import { createWebSession, requireCsrf, setWebSessionCookie, type AuthenticatedRequest } from "../core/auth";
import type { AppConfig } from "../core/config";
import { deleteExpiredTemporaryUsers, type AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";
import { TEST_PROJECT, type TestAccessState } from "../../shared/test-access";

const log = createLogger("test-access");
const ENTER_MS = 5_000;
const LIFE_MINUTES = 15;
// 휴대폰은 회선이 바뀌면 잠깐 끊겼다가 다시 붙는다.
const GONE_MS = 15_000;
const FOLDER = "device-qa";
// 다시 붙은 것이면 앞 연결이 스스로 닫힐 시간을 준다. 그 뒤에 물어 둘 이상이 답하면 두 화면이 함께 열린 것이다.
const TWICE_MS = 2_000;
const ANSWER_MS = 1_000;
const NAME = "실기기 시험";
const BUSY = "다른 시험을 하고 있습니다. 그 시험이 끝난 뒤에 다시 시도하세요.";

export interface TestScope { chatId: number; projectId: number }

// 시험 한 번. 계정, 프로젝트, 브라우저를 이때 새로 만들고 끝나면 모두 지우므로 앞뒤 시험과 아무것도 나누지 않는다.
interface Run extends TestScope {
  id: string;
  owner: number;
  hash: string;
  until: number;
  timer: NodeJS.Timeout;
  // 들어온 뒤에만 있다.
  user?: { id: number; agent: string; addresses: Map<4 | 6, string>; startedAt: number; sockets: Set<WebSocket>; gone?: NodeJS.Timeout };
}

export interface TestAccessDependencies {
  database: AppDatabase;
  config: AppConfig;
  // 계정을 지운 뒤 열려 있는 실시간 연결을 바로 끊는다.
  disconnect: () => void;
  // 시험용 브라우저를 끄고 방문 기록과 로그인까지 지운다. 그 뒤에는 이 프로젝트의 브라우저를 다시 켜지 않는다.
  discard: (projectId: number) => Promise<void>;
  notify: (key: string, text: string) => void;
}

const digest = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");

// 접속한 곳. IPv6는 기기가 주소를 자주 바꾸므로 회선을 가리키는 앞부분만 본다.
// 일반 요청에는 프록시를 거른 ip가 따로 있고 실시간 연결에는 없다. 같은 기기를 다르게 보지 않게 둘 다 연결과 헤더로만 읽는다.
function placeOf({ headers, socket }: IncomingMessage): { family: 4 | 6; address: string; ip: string } {
  const ip = loginClientIp({ headers, socket } as IncomingMessage).replace(/^::ffff:/, "");
  return ip.includes(":") ? { family: 6, address: ip.split(":").slice(0, 4).join(":"), ip } : { family: 4, address: ip, ip };
}

// 실제 기기에서 화면을 시험하는 한 번뿐인 계정(#371). 시험할 기기가 비밀값을 만들고 메인에는 그 지문만 알리므로,
// 비밀값이 채팅이나 기록에 남지 않는다. 상태를 메모리에만 두어 서버가 다시 켜지면 모두 사라진다.
export class TestAccessService {
  private run: Run | null = null;
  private last: TestAccessState["last"] = null;
  // 끝난 시험을 지우는 일. 실패해도 거부되지 않고, 남은 것은 다음 시험을 시작하기 전에 다시 지운다.
  private cleaning: Promise<void> = Promise.resolve();

  constructor(private readonly dependencies: TestAccessDependencies) {
    // 끝난 기록이 없는 시험은 서버가 꺼질 때 끝난 것이다.
    const lost = dependencies.database.prepare(`SELECT target_id AS id FROM audit_logs made WHERE action = 'test_access.create'
      AND NOT EXISTS (SELECT 1 FROM audit_logs done WHERE done.action = 'test_access.finish' AND done.target_id = made.target_id)`).all() as Array<{ id: string }>;
    for (const { id } of lost) this.record(id, "finish", phrase("서버가 다시 켜져 끝냈습니다."));
    this.removeUsers();
    void this.clean().catch(() => undefined);
  }

  state(): TestAccessState {
    return { enabled: this.enabled, run: this.run?.id ?? null, active: Boolean(this.run?.user), startedAt: this.run?.user?.startedAt ?? null, last: this.last };
  }

  private get enabled(): boolean {
    return (this.dependencies.database.prepare("SELECT enabled FROM test_access_settings WHERE id = 1").get() as { enabled: number } | undefined)?.enabled === 1;
  }

  async setEnabled(enabled: unknown, userId: number): Promise<TestAccessState> {
    if (typeof enabled !== "boolean") throw new TextError("허용 여부를 확인해 주세요.");
    this.dependencies.database.prepare("INSERT INTO test_access_settings(id, enabled) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP").run(enabled ? 1 : 0);
    if (!enabled) this.end(phrase("관리자가 시험 접속을 껐습니다."));
    writeAudit(this.dependencies.database, userId, "test_access.settings", "test_access", "settings", { enabled });
    return this.state();
  }

  // 시험할 기기가 만든 비밀값의 지문을 받아, 5초 동안만 들어올 수 있게 한다. 자기가 시작한 앞의 시험은 끝낸다.
  async create(chatId: number, verifier: unknown, signal?: AbortSignal): Promise<{ run: string; chatId: number; url: string; enterWithinSeconds: number; endsAfterMinutes: number }> {
    if (typeof verifier !== "string" || !/^[0-9a-f]{64}$/.test(verifier)) throw new Error("시험할 기기가 만든 비밀값의 SHA-256 지문(16진수 64자)이 필요합니다.");
    if (this.run && this.run.owner !== chatId) throw new Error(BUSY);
    this.end(phrase("새 시험을 시작했습니다."));
    try { await this.clean(); } catch (error) { throw new Error(`앞 시험의 브라우저를 다 지우지 못해 새 시험을 시작하지 않았습니다: ${error instanceof Error ? error.message : String(error)}`); }
    // 기다리는 동안 꺼지거나 다른 시험이 먼저 시작했을 수 있다.
    if (!this.enabled) throw new Error("시험 접속이 꺼져 있습니다. 사용자가 설정 > 계정 > 실기기 시험 접속에서 켜야 합니다.");
    if (this.run) throw new Error(BUSY);
    if (signal?.aborted) throw new Error("시작을 기다리던 쪽이 떠나 시험을 만들지 않았습니다.");
    const { database, config } = this.dependencies; const id = crypto.randomUUID().slice(0, 8);
    const scope = this.addProject(id); writeAudit(database, null, "test_access.create", "test_access", id, { chatId });
    const run: Run = { id, owner: chatId, hash: verifier, until: Date.now() + ENTER_MS, ...scope, timer: setTimeout(() => this.end(phrase("5초 안에 접속하지 않아 시험을 시작하지 못했습니다."), run), ENTER_MS) };
    run.timer.unref(); this.run = run;
    return { run: id, chatId: run.chatId, url: `${config.publicUrl.replace(/\/$/, "")}/?project=${run.projectId}&chat=${run.chatId}`, enterWithinSeconds: ENTER_MS / 1_000, endsAfterMinutes: LIFE_MINUTES };
  }

  // 비밀값이 맞으면 로그인시킨다. 한 번 쓴 값이 다시 오면 새어 나간 것으로 보고 시험을 끝낸다.
  enter(request: AuthenticatedRequest, response: Response): boolean {
    const secret = (request.body as { secret?: unknown } | undefined)?.secret; const { run } = this;
    if (!run || typeof secret !== "string" || secret.length < 32 || secret.length > 256 || digest(secret) !== run.hash) return false;
    if (run.user) { this.end(phrase("이미 쓴 접속 값이 다시 와서 끊었습니다."), run, true); return false; }
    // 타이머는 늦게 돌 수 있으므로 받는 순간에도 시각을 본다.
    if (Date.now() > run.until) return false;
    const { database, config } = this.dependencies; const place = placeOf(request); let user: { id: number; token: string };
    try {
      user = database.transaction(() => {
        const id = Number(database.prepare(`INSERT INTO users(username, password_hash, role, access_scope, temporary_expires_at)
          VALUES (?, 'test-access-disabled', 'user', 'test_only', datetime('now', ?))`).run(`시험-${run.id}`, `+${LIFE_MINUTES} minutes`).lastInsertRowid);
        writeAudit(database, null, "test_access.enter", "test_access", run.id, { clientIp: place.ip });
        return { id, token: createWebSession(database, config, id, null, { ttlMinutes: LIFE_MINUTES, networkAccessAllowed: false, reauthenticated: false })!.token };
      })();
    } catch (error) { this.end(phrase("시험 계정을 만들지 못해 끝냈습니다."), run); throw error; }
    clearTimeout(run.timer);
    run.user = { id: user.id, agent: String(request.headers["user-agent"] ?? ""), addresses: new Map([[place.family, place.address]]), startedAt: Date.now(), sockets: new Set() };
    run.timer = setTimeout(() => this.end(phrase("15분이 지나 끝냈습니다."), run), LIFE_MINUTES * 60_000); run.timer.unref();
    // 들어온 뒤 화면을 열지 않으면 남겨 두지 않는다.
    this.waitForScreen(run);
    setWebSessionCookie(response, config, user.token, LIFE_MINUTES);
    return true;
  }

  // 보고 있던 시험을 끝낸다. 늦게 온 요청이 다음 시험을 끝내지 않게 번호가 맞아야 하고, 채팅은 자기 시험만 끝낸다.
  async finish(run: unknown, by: { chatId: number } | "admin"): Promise<TestAccessState> {
    if (this.run && this.run.id === run && (by === "admin" || this.run.owner === by.chatId)) this.end(by === "admin" ? phrase("관리자가 끊었습니다.") : phrase("시험을 마쳤습니다."));
    await this.clean();
    return this.state();
  }

  // 시험을 끝낸다. 접속은 이 자리에서 바로 막고, 브라우저와 프로젝트는 이어서 지운다. 사용자가 알아야 할 일이면 알림도 보낸다.
  end(reason: string, target = this.run, alarm = false): void {
    const { run } = this;
    if (!run || target !== run) return;
    this.run = null; clearTimeout(run.timer); clearTimeout(run.user?.gone);
    // 기록이나 삭제가 실패해도 접속은 이미 막혀 있어야 한다. 남은 계정은 정리할 때 다시 지운다.
    for (const socket of run.user?.sockets ?? []) socket.terminate();
    for (const step of [() => this.removeUsers(), this.dependencies.disconnect, () => this.record(run.id, "finish", reason)]) try { step(); } catch (error) { log.warn("시험을 끝내는 일의 일부가 실패했습니다", { run: run.id, error }); }
    if (alarm) this.dependencies.notify(`test-access:${run.id}`, reason);
    void this.clean().catch(() => undefined);
  }

  // 시험 중인 화면의 브라우저를 AI도 조작해 볼 때 쓸 채팅 번호. 그 시험을 시작한 채팅만 쓴다.
  browserChat(chatId: number): number {
    if (!this.run?.user || this.run.owner !== chatId) throw new Error("이 채팅이 시작한 시험이 없습니다. 먼저 시험 접속을 만들고 기기가 들어온 뒤에 쓰세요.");
    return this.run.chatId;
  }

  // 시험용 채팅이면 그 시험을 시작한 채팅. 자동 허용처럼 사용자가 도중에 바꾸는 설정은 늘 그 채팅의 것을 본다.
  ownerOf(chatId: number): number | undefined { return this.run?.chatId === chatId ? this.run.owner : undefined; }

  // 서버가 꺼질 때 시험을 끝내고 다 지울 때까지 기다린다.
  async close(): Promise<void> { this.end(phrase("서버가 꺼져 끝냈습니다.")); await this.clean().catch(() => undefined); }

  // 로그인한 사용자가 지금 시험 중인 계정이면 다룰 수 있는 범위를 준다.
  scopeOf(user: { id: number }): TestScope | null {
    return this.run?.user?.id === user.id ? { chatId: this.run.chatId, projectId: this.run.projectId } : null;
  }

  // 들어온 뒤에는 같은 기기, 같은 회선에서만 쓸 수 있다. 다르면 새어 나간 것으로 보고 끝낸다.
  // 한 기기가 IPv4와 IPv6를 함께 쓰므로 종류마다 처음 본 주소를 기억한다.
  accept(request: IncomingMessage): boolean {
    const user = this.run?.user; if (!user) return false;
    const { family, address } = placeOf(request); const known = user.addresses.get(family);
    if (String(request.headers["user-agent"] ?? "") !== user.agent || (known !== undefined && known !== address)) { this.end(phrase("다른 곳에서 같은 시험 계정을 써서 끊었습니다."), this.run, true); return false; }
    if (known === undefined) user.addresses.set(family, address);
    return true;
  }

  // 화면이 실시간 연결을 열었다. 조작할 수 있는 연결은 늘 하나이므로, 앞의 연결이 없어진 뒤에야 써도 된다고 답한다.
  // 앞의 것과 새것이 둘 다 살아 있으면 두 화면이 열린 것이므로 시험을 끝낸다.
  async opened(userId: number, socket: WebSocket): Promise<boolean> {
    const { run } = this; const user = run?.user; if (!run || user?.id !== userId) return false;
    clearTimeout(user.gone); user.gone = undefined; user.sockets.add(socket);
    socket.on("close", () => { user.sockets.delete(socket); if (this.run === run && !user.sockets.size) this.waitForScreen(run); });
    const others = (): WebSocket[] => [...user.sockets].filter((item) => item !== socket);
    const wait = (ms: number): Promise<void> => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms); timer.unref();
      for (const other of others()) other.once("close", () => { if (!others().length) { clearTimeout(timer); resolve(); } });
    });
    if (others().length) await wait(TWICE_MS);
    if (!user.sockets.has(socket)) return false;
    const before = others();
    if (before.length) {
      const alive = new Set<WebSocket>(); for (const item of [socket, ...before]) { item.once("pong", () => alive.add(item)); if (item.readyState === item.OPEN) item.ping(); }
      await wait(ANSWER_MS);
      // 묻는 사이 새것이 닫혔으면 앞의 것을 그대로 두고, 앞의 것이 답했으면 새것은 쓰지 못한다.
      if (!user.sockets.has(socket)) return false;
      if (before.some((item) => user.sockets.has(item) && alive.has(item))) { if (alive.has(socket)) this.end(phrase("시험 화면이 두 곳에서 열려 끊었습니다."), run, true); return false; }
      for (const item of before) item.terminate();
    }
    return this.run === run && user.sockets.has(socket);
  }

  // 화면이 없는 채로 두지 않는다. 회선이 바뀌어 잠깐 끊긴 것이면 그 안에 다시 붙는다.
  private waitForScreen(run: Run): void {
    const user = run.user!; clearTimeout(user.gone);
    user.gone = setTimeout(() => this.end(phrase("시험하던 화면의 연결이 끊겨 끝냈습니다."), run), GONE_MS); user.gone.unref();
  }

  // 시험 계정의 요청을 거른다. 적어 둔 주소만 통과하고, 그때만 관리자처럼 다룬다. 나머지 요청은 모두 막는다.
  readonly guard = (request: AuthenticatedRequest, response: Response, next: NextFunction): void => this.check(request, response, next);

  private check(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
    const user = request.authUser;
    if (user?.access_scope !== "test_only" || !request.authSession?.temporary) return next();
    const call = `${request.method} ${request.path}`;
    // 쓴 값을 다시 보낸 것은 로그인한 브라우저에서 왔어도 접속 처리기가 보고 끝낸다.
    if (call === "POST /api/test-access/enter") return next();
    const scope = this.scopeOf(user);
    if (!scope || !this.accept(request)) { request.authUser = request.authSession = undefined; response.status(401).json({ error: phrase("시험 접속이 끝났습니다.") }); return; }
    if (request.method === "GET" && !/^\/(?:api|internal|ws)(?:\/|$)/i.test(request.path)) return next();
    const answer = answers(scope)[call];
    if (answer) { response.json(answer); return; }
    if (call === "POST /api/auth/logout") { requireCsrf(request, response, () => void this.leave(response).catch(next)); return; }
    if (!allowed(call, scope.chatId)) { response.status(403).json({ error: phrase("시험 계정은 시험용 채팅과 브라우저만 쓸 수 있습니다.") }); return; }
    request.authUser = { ...user, role: "admin", access_scope: "standard", last_project_id: scope.projectId, last_chat_id: scope.chatId };
    request.authSession = { ...request.authSession, temporary: false };
    next();
  }

  // 시험 계정이 나가면 시험을 끝내고, 다 지웠는지까지 알려 준다.
  private async leave(response: Response): Promise<void> {
    this.end(phrase("시험을 마쳤습니다.")); response.clearCookie("web_agent_manager_session", { path: "/" });
    if (await this.clean().then(() => true, () => false)) response.json({ ok: true }); else response.status(500).json({ error: phrase("시험용 브라우저를 다 지우지 못했습니다.") });
  }

  // 이번 시험에만 쓰는 프로젝트와 채팅. 사용자의 채팅, 파일, 로그인한 브라우저와 섞이지 않는다. 사용자의 채팅, 파일, 로그인한 브라우저와 섞이지 않는다.
  private addProject(id: string): TestScope {
    const { database, config } = this.dependencies; const folder = path.join(config.dataDir, FOLDER, id);
    fs.mkdirSync(folder, { recursive: true });
    return database.transaction(() => {
      const projectId = Number(database.prepare("INSERT INTO projects(name, path, source, active) VALUES (?, ?, 'manual', ?)").run(NAME, folder, TEST_PROJECT).lastInsertRowid);
      const chatId = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, origin) VALUES (?, 'claude', ?, 'stopped', ?, 'delegation')").run(projectId, `wam-device-qa-${id}`, NAME).lastInsertRowid);
      return { projectId, chatId };
    })();
  }

  // 끝났는데 아직 남은 시험용 프로젝트. 이 서비스가 만든 것만 고른다.
  private leftovers(): Array<{ id: number; path: string }> {
    const root = path.join(this.dependencies.config.dataDir, FOLDER);
    return (this.dependencies.database.prepare("SELECT id, path FROM projects WHERE active = ?").all(TEST_PROJECT) as Array<{ id: number; path: string }>).filter((item) => path.dirname(item.path) === root && item.id !== this.run?.projectId);
  }

  // 끝난 시험을 차례를 지켜 지운다. 부른 쪽은 실패를 알 수 있고, 다음 차례는 앞의 실패와 상관없이 다시 해 본다.
  private clean(): Promise<void> {
    const task = this.cleaning.then(() => this.sweep());
    this.cleaning = task.catch((error) => log.warn("끝난 시험을 다 지우지 못했습니다", { error }));
    return task;
  }

  // 끝난 시험의 브라우저, 폴더, 프로젝트를 차례로 지운다. 도중에 실패하면 프로젝트가 남아 다음에 다시 지운다.
  private async sweep(): Promise<void> {
    const { database } = this.dependencies;
    for (const { id, path: folder } of this.leftovers()) {
      await this.dependencies.discard(id);
      fs.rmSync(folder, { recursive: true, force: true });
      database.transaction(() => { database.prepare("DELETE FROM chats WHERE project_id = ?").run(id); database.prepare("DELETE FROM projects WHERE id = ?").run(id); writeAudit(database, null, "test_access.cleaned", "test_access", path.basename(folder)); })();
    }
    // 브라우저를 다 지운 뒤에, 끝낼 때 지우지 못한 계정이 있으면 다시 지운다.
    if (!this.run) this.removeUsers();
  }

  private record(run: string, action: string, reason: string): void {
    this.last = { at: Date.now(), reason };
    writeAudit(this.dependencies.database, null, `test_access.${action}`, "test_access", run, { reason });
  }

  private removeUsers(): void {
    const { database } = this.dependencies;
    database.prepare("UPDATE users SET temporary_expires_at = datetime('now', '-1 second') WHERE access_scope = 'test_only' AND temporary_expires_at IS NOT NULL").run();
    deleteExpiredTemporaryUsers(database);
  }
}

// 화면이 처음 열릴 때 기다리는 정보. 관리자에게 주는 답을 줄이지 않고 시험용 프로젝트와 채팅만 적어 새로 만든다.
function answers({ chatId, projectId }: TestScope): Record<string, unknown> {
  const chat = { id: chatId, project_id: projectId, provider: "claude", status: "stopped", title: NAME, origin: "user", busy: 0 };
  return {
    "GET /api/projects": { projects: [{ id: projectId, name: NAME, path: "", projectless: 0, chat_count: 1 }] }, "GET /api/chats": { chats: [chat] }, [`GET /api/chats/${chatId}`]: { chat },
    [`GET /api/chats/${chatId}/messages`]: { messages: [], hasMore: false, queuedPrompts: [], cliQueue: null, promptSuggestion: null },
    "GET /api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] }, "GET /api/providers/capabilities": { providers: [] },
    "GET /api/usage": { usage: [] }, "GET /api/system": { latest: null }, "GET /api/runtime": {}, "GET /api/approvals": { approvals: [] }, "GET /api/agent-accounts": { accounts: [] },
    "GET /api/slack": { enabled: false }, "GET /api/ntfy": { enabled: false }, "GET /api/security/deployment": { issues: [] }, "GET /api/quick-prompts": { prompts: [] }, "GET /api/federation/nodes": { nodes: [] },
  };
}

// 시험 계정이 부를 수 있는 주소. 실행, 설정, 파일, 승인, 다른 채팅은 넣지 않는다.
function allowed(call: string, chatId: number): boolean {
  const browser = `/api/chats/${chatId}/browser`;
  // 직접 그린 화면이 쓰는 그림과 글꼴(#376)
  if (call.startsWith(`GET ${browser}/asset/`) && /^[\w-]+$/.test(call.slice(`GET ${browser}/asset/`.length))) return true;
  return ["GET /api/auth/me", `GET ${browser}`, `GET ${browser}/problems`, `GET ${browser}/app`, ...["open", "warm", "command", "pick", "dialog", "close"].map((name) => `POST ${browser}/${name}`)].includes(call);
}
