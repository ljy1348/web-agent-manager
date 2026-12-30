import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { NextFunction, Response } from "express";
import type { WebSocket } from "ws";
import { loginClientIp, writeAudit } from "../core/audit";
import { createWebSession, setWebSessionCookie, type AuthenticatedRequest } from "../core/auth";
import type { AppConfig } from "../core/config";
import { deleteExpiredTemporaryUsers, type AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import { addressOrSearch, isInternalPage, isLocalPage, normalizeBrowserUrl } from "./browser-rules";
import { phrase } from "../../shared/i18n";
import type { TestAccessState } from "../../shared/test-access";

const log = createLogger("test-access");
const ENTER_MS = 5_000;
const LIFE_MINUTES = 15;
// 휴대폰은 회선이 바뀌면 잠깐 끊겼다가 다시 붙는다.
const GONE_MS = 15_000;
const FOLDER = "device-qa";
// 앞 연결이 스스로 닫힐 시간을 준다. 그 뒤에도 답하면 두 화면이 함께 열린 것이다.
const TWICE_MS = 2_000;

export interface TestScope { chatId: number; projectId: number }

// 시험 한 번. 계정, 프로젝트, 브라우저를 이때 새로 만들고 끝나면 모두 지우므로 앞뒤 시험과 아무것도 나누지 않는다.
interface Run extends TestScope {
  id: string;
  owner: number;
  hash: string;
  timer: NodeJS.Timeout;
  // 들어온 뒤에만 있다.
  user?: { id: number; agent: string; addresses: Map<4 | 6, string>; startedAt: number; gone?: NodeJS.Timeout };
}

export interface TestAccessDependencies {
  database: AppDatabase;
  config: AppConfig;
  // 계정을 지운 뒤 열려 있는 실시간 연결을 바로 끊는다.
  disconnect: () => void;
  // 시험용 브라우저를 끄고 방문 기록과 로그인까지 지운다.
  discard: (projectId: number) => Promise<void>;
  notify: (key: string, text: string) => void;
}

const digest = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");

// 접속한 곳. IPv6는 기기가 주소를 자주 바꾸므로 회선을 가리키는 앞부분만 본다.
// 일반 요청에는 프록시를 거른 ip가 따로 있고 실시간 연결에는 없다. 같은 기기를 다르게 보지 않게 둘 다 연결과 헤더로만 읽는다.
function placeOf({ headers, socket }: IncomingMessage): { family: 4 | 6; address: string } {
  const ip = loginClientIp({ headers, socket } as IncomingMessage).replace(/^::ffff:/, "");
  return ip.includes(":") ? { family: 6, address: ip.split(":").slice(0, 4).join(":") } : { family: 4, address: ip };
}

// 실제 기기에서 화면을 시험하는 한 번뿐인 계정(#371). 시험할 기기가 비밀값을 만들고 메인에는 그 지문만 알리므로,
// 비밀값이 채팅이나 기록에 남지 않는다. 상태를 메모리에만 두어 서버가 다시 켜지면 모두 사라진다.
export class TestAccessService {
  private run: Run | null = null;
  private last: TestAccessState["last"] = null;
  // 끝난 시험을 지우는 일. 다음 시험은 이것이 끝난 뒤에 시작한다.
  private cleaning: Promise<void> = Promise.resolve();

  constructor(private readonly dependencies: TestAccessDependencies) {
    // 켜져 있던 시험은 서버가 꺼질 때 끝난 것이다.
    const { database, config } = dependencies;
    for (const { username } of database.prepare("SELECT username FROM users WHERE access_scope = 'test_only' AND temporary_expires_at IS NOT NULL").all() as Array<{ username: string }>) this.record(username.replace("시험-", ""), "finish", phrase("서버가 다시 켜져 끝냈습니다."));
    this.removeUsers();
    for (const { id } of database.prepare("SELECT id FROM projects WHERE path LIKE ? ESCAPE '!'").all(`${path.join(config.dataDir, FOLDER).replace(/[!%_]/g, "!$&")}${path.sep}%`) as Array<{ id: number }>) this.removeProject(id);
    fs.rmSync(path.join(config.dataDir, FOLDER), { recursive: true, force: true });
  }

  state(): TestAccessState {
    return { enabled: this.enabled, active: Boolean(this.run?.user), startedAt: this.run?.user?.startedAt ?? null, last: this.last };
  }

  private get enabled(): boolean {
    return (this.dependencies.database.prepare("SELECT enabled FROM test_access_settings WHERE id = 1").get() as { enabled: number } | undefined)?.enabled === 1;
  }

  async setEnabled(enabled: unknown, userId: number): Promise<TestAccessState> {
    if (typeof enabled !== "boolean") throw new TextError("허용 여부를 확인해 주세요.");
    this.dependencies.database.prepare("INSERT INTO test_access_settings(id, enabled) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP").run(enabled ? 1 : 0);
    writeAudit(this.dependencies.database, userId, "test_access.settings", "test_access", "settings", { enabled });
    if (!enabled) await this.end(phrase("관리자가 시험 접속을 껐습니다."));
    return this.state();
  }

  // 시험할 기기가 만든 비밀값의 지문을 받아, 5초 동안만 들어올 수 있게 한다. 앞의 시험은 끝낸다.
  async create(chatId: number, verifier: unknown): Promise<{ run: string; chatId: number; url: string; enterWithinSeconds: number; endsAfterMinutes: number }> {
    if (typeof verifier !== "string" || !/^[0-9a-f]{64}$/.test(verifier)) throw new Error("시험할 기기가 만든 비밀값의 SHA-256 지문(16진수 64자)이 필요합니다.");
    await this.end(phrase("새 시험을 시작했습니다."));
    // 기다리는 동안 꺼지거나 다른 시험이 먼저 시작했을 수 있다.
    if (!this.enabled) throw new Error("시험 접속이 꺼져 있습니다. 사용자가 설정 > 계정 > 실기기 시험 접속에서 켜야 합니다.");
    if (this.run) throw new Error("다른 채팅이 방금 시험을 시작했습니다. 그 시험이 끝난 뒤에 다시 시도하세요.");
    const { database, config } = this.dependencies; const id = crypto.randomUUID().slice(0, 8);
    const run: Run = { id, owner: chatId, hash: verifier, ...this.addProject(id), timer: setTimeout(() => void this.end(phrase("5초 안에 접속하지 않아 시험을 시작하지 못했습니다."), run), ENTER_MS) };
    run.timer.unref(); this.run = run;
    writeAudit(database, null, "test_access.create", "test_access", id, { chatId });
    return { run: id, chatId: run.chatId, url: `${config.publicUrl.replace(/\/$/, "")}/?project=${run.projectId}&chat=${run.chatId}`, enterWithinSeconds: ENTER_MS / 1_000, endsAfterMinutes: LIFE_MINUTES };
  }

  // 비밀값이 맞으면 로그인시킨다. 한 번 쓴 값이 다시 오면 새어 나간 것으로 보고 시험을 끝낸다.
  enter(request: AuthenticatedRequest, response: Response): boolean {
    const secret = (request.body as { secret?: unknown } | undefined)?.secret; const { run } = this;
    if (!run || typeof secret !== "string" || secret.length < 32 || secret.length > 256 || digest(secret) !== run.hash) return false;
    if (run.user) { void this.end(phrase("이미 쓴 접속 값이 다시 와서 끊었습니다."), run, true); return false; }
    clearTimeout(run.timer);
    const { database, config } = this.dependencies;
    const userId = Number(database.prepare(`INSERT INTO users(username, password_hash, role, access_scope, temporary_expires_at)
      VALUES (?, 'test-access-disabled', 'user', 'test_only', datetime('now', ?))`).run(`시험-${run.id}`, `+${LIFE_MINUTES} minutes`).lastInsertRowid);
    const session = createWebSession(database, config, userId, null, { ttlMinutes: LIFE_MINUTES, networkAccessAllowed: false, reauthenticated: false })!;
    const place = placeOf(request);
    run.user = { id: userId, agent: String(request.headers["user-agent"] ?? ""), addresses: new Map([[place.family, place.address]]), startedAt: Date.now() };
    run.timer = setTimeout(() => void this.end(phrase("15분이 지나 끝냈습니다."), run), LIFE_MINUTES * 60_000); run.timer.unref();
    // 들어온 뒤 화면을 열지 않으면 남겨 두지 않는다.
    this.closed(userId);
    setWebSessionCookie(response, config, session.token, LIFE_MINUTES);
    writeAudit(database, null, "test_access.enter", "test_access", run.id, { clientIp: loginClientIp(request) });
    return true;
  }

  // 시작한 채팅이 자기 시험을 끝낸다. 늦게 온 요청이 다음 시험을 끝내지 않게 번호까지 맞아야 한다.
  async finish(chatId: number, run: unknown): Promise<TestAccessState> {
    if (this.run && this.run.id === run && this.run.owner === chatId) await this.end(phrase("시험을 마쳤습니다."));
    else await this.cleaning;
    return this.state();
  }

  // 시험을 끝내고 계정, 로그인, 연결, 브라우저를 모두 없앤다. 사용자가 알아야 할 일이면 알림도 보낸다.
  end(reason: string, target = this.run, alarm = false): Promise<void> {
    const { run } = this;
    if (!run || target !== run) return this.cleaning;
    // 여기서부터 이 시험의 요청은 모두 막힌다.
    this.run = null; clearTimeout(run.timer); clearTimeout(run.user?.gone);
    this.removeUsers(); this.dependencies.disconnect(); this.record(run.id, "finish", reason);
    if (alarm) this.dependencies.notify(`test-access:${run.id}`, reason);
    this.cleaning = this.cleaning.then(() => this.dependencies.discard(run.projectId)).catch((error) => log.warn("시험용 브라우저를 지우지 못했습니다", { error })).then(() => this.removeProject(run.projectId));
    return this.cleaning;
  }

  // 시험 중인 화면의 브라우저를 AI도 조작해 볼 때 쓸 채팅 번호. 그 시험을 시작한 채팅만 쓴다.
  browserChat(chatId: number): number {
    if (!this.run?.user || this.run.owner !== chatId) throw new Error("이 채팅이 시작한 시험이 없습니다. 먼저 시험 접속을 만들고 기기가 들어온 뒤에 쓰세요.");
    return this.run.chatId;
  }

  // 로그인한 사용자가 지금 시험 중인 계정이면 다룰 수 있는 범위를 준다.
  scopeOf(user: { id: number }): TestScope | null {
    return this.run?.user?.id === user.id ? { chatId: this.run.chatId, projectId: this.run.projectId } : null;
  }

  // 들어온 뒤에는 같은 기기, 같은 회선에서만 쓸 수 있다. 다르면 새어 나간 것으로 보고 끝낸다.
  // 한 기기가 IPv4와 IPv6를 함께 쓰므로 종류마다 처음 본 주소를 기억한다.
  accept(request: IncomingMessage): boolean {
    const user = this.run?.user; if (!user) return false;
    const { family, address } = placeOf(request); const known = user.addresses.get(family);
    if (String(request.headers["user-agent"] ?? "") !== user.agent || (known !== undefined && known !== address)) { void this.end(phrase("다른 곳에서 같은 시험 계정을 써서 끊었습니다."), this.run, true); return false; }
    if (known === undefined) user.addresses.set(family, address);
    return true;
  }

  // 화면이 실시간 연결을 열었다. 앞의 연결이 살아 있는 채로 남으면 두 화면이 함께 열린 것이므로 끝낸다.
  opened(userId: number, before: WebSocket[]): void {
    const { run } = this; if (run?.user?.id !== userId) return;
    clearTimeout(run.user.gone); run.user.gone = undefined;
    for (const socket of before) {
      let alive = false; socket.once("pong", () => { alive = true; }); if (socket.readyState === socket.OPEN) socket.ping();
      setTimeout(() => {
        if (socket.readyState !== socket.OPEN) return;
        if (alive) void this.end(phrase("시험 화면이 두 곳에서 열려 끊었습니다."), run, true); else socket.terminate();
      }, TWICE_MS).unref();
    }
  }

  // 화면이 닫혔다. 잠깐 끊긴 것이 아니면 시험을 끝낸다.
  closed(userId: number): void {
    const { run } = this; if (run?.user?.id !== userId) return;
    clearTimeout(run.user.gone); run.user.gone = setTimeout(() => void this.end(phrase("시험하던 화면의 연결이 끊겨 끝냈습니다."), run), GONE_MS); run.user.gone.unref();
  }

  // 시험 계정의 요청을 거른다. 적어 둔 주소만 통과하고, 그때만 관리자처럼 다룬다. 나머지 요청은 모두 막는다.
  readonly guard = (request: AuthenticatedRequest, response: Response, next: NextFunction): void => { this.check(request, response, next).catch(next); };

  private async check(request: AuthenticatedRequest, response: Response, next: NextFunction): Promise<void> {
    const user = request.authUser;
    if (user?.access_scope !== "test_only" || !request.authSession?.temporary) return next();
    const scope = this.scopeOf(user);
    if (!scope || !this.accept(request)) { request.authUser = request.authSession = undefined; response.status(401).json({ error: phrase("시험 접속이 끝났습니다.") }); return; }
    if (request.method === "GET" && !/^\/(?:api|internal|ws)(?:\/|$)/i.test(request.path)) return next();
    const call = `${request.method} ${request.path}`;
    const answer = request.method === "GET" ? EMPTY[request.path] : undefined;
    if (answer) { response.json(answer); return; }
    if (call === "POST /api/auth/logout") { await this.end(phrase("시험을 마쳤습니다.")); response.json({ ok: true }); return; }
    if (!allowed(call, scope.chatId)) { response.status(403).json({ error: phrase("시험 계정은 시험용 채팅과 브라우저만 쓸 수 있습니다.") }); return; }
    const url = (request.body as { url?: unknown } | undefined)?.url;
    if (typeof url === "string" && url.trim() && await isInside(url)) { response.status(403).json({ error: phrase("시험 계정은 이 컴퓨터나 내부망의 화면을 열 수 없습니다.") }); return; }
    // 주소를 확인하는 동안 시험이 끝났으면 브라우저를 새로 켜지 않는다.
    if (!this.scopeOf(user)) { response.status(401).json({ error: phrase("시험 접속이 끝났습니다.") }); return; }
    request.authUser = { ...user, role: "admin", access_scope: "standard", last_project_id: scope.projectId, last_chat_id: scope.chatId };
    request.authSession = { ...request.authSession, temporary: false };
    const send = response.json.bind(response);
    response.json = (body: unknown) => send(narrow(body, scope));
    next();
  }

  // 이번 시험에만 쓰는 프로젝트와 채팅. 사용자의 채팅, 파일, 로그인한 브라우저와 섞이지 않는다.
  private addProject(id: string): TestScope {
    const { database, config } = this.dependencies; const folder = path.join(config.dataDir, FOLDER, id);
    fs.mkdirSync(folder, { recursive: true });
    return database.transaction(() => {
      const projectId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES (?, ?, 'manual')").run("실기기 시험", folder).lastInsertRowid);
      const chatId = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'claude', ?, 'stopped', ?)").run(projectId, `wam-device-qa-${id}`, "실기기 시험").lastInsertRowid);
      return { projectId, chatId };
    })();
  }

  private removeProject(id: number): void {
    const { database } = this.dependencies; const row = database.prepare("SELECT path FROM projects WHERE id = ?").get(id) as { path: string } | undefined;
    if (!row) return;
    database.transaction(() => { database.prepare("DELETE FROM chats WHERE project_id = ?").run(id); database.prepare("DELETE FROM projects WHERE id = ?").run(id); })();
    fs.rmSync(row.path, { recursive: true, force: true });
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

// 화면이 처음 열릴 때 기다리는 정보. 사용자의 것을 보내지 않고 빈 답으로 대신한다.
const EMPTY: Record<string, unknown> = {
  "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
  "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/approvals": { approvals: [] }, "/api/agent-accounts": { accounts: [] },
  "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/security/deployment": { issues: [] }, "/api/quick-prompts": { prompts: [] }, "/api/federation/nodes": { nodes: [] },
};

// 이 컴퓨터나 내부망에서만 열리는 주소인지 본다. 주소창과 같은 규칙으로 읽어야 다르게 적은 주소를 놓치지 않는다.
async function isInside(input: string): Promise<boolean> {
  let url: string;
  try { url = normalizeBrowserUrl(addressOrSearch(input), []); } catch { return false; }
  return isLocalPage(url) || isInternalPage(url, async (host) => (await dns.lookup(host, { all: true })).map((item) => item.address));
}

// 시험 계정이 부를 수 있는 주소. 실행, 설정, 파일, 승인, 다른 채팅은 넣지 않는다.
function allowed(call: string, chatId: number): boolean {
  const chat = `/api/chats/${chatId}`;
  return ["GET /api/auth/me", "GET /api/projects", "GET /api/chats", `GET ${chat}`, `GET ${chat}/messages`, "GET /api/providers/capabilities",
    `GET ${chat}/browser`, `GET ${chat}/browser/problems`, `GET ${chat}/browser/app`,
    ...["open", "command", "pick", "dialog", "close"].map((name) => `POST ${chat}/browser/${name}`)].includes(call);
}

// 목록에서 시험용 프로젝트와 채팅만 남긴다.
function narrow(body: unknown, { chatId, projectId }: TestScope): unknown {
  const answer = body as { projects?: Array<{ id: number }>; chats?: Array<{ id: number }> } | null;
  if (!answer || typeof answer !== "object") return body;
  if (Array.isArray(answer.projects)) return { projects: answer.projects.filter((item) => item.id === projectId) };
  if (Array.isArray(answer.chats)) return { chats: answer.chats.filter((item) => item.id === chatId) };
  return body;
}
