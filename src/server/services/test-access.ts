import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { NextFunction, Response } from "express";
import { loginClientIp, writeAudit } from "../core/audit";
import { createWebSession, setWebSessionCookie, type AuthenticatedRequest } from "../core/auth";
import type { AppConfig } from "../core/config";
import { deleteExpiredTemporaryUsers, type AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";
import { addressOrSearch, isInternalPage, isLocalPage, normalizeBrowserUrl } from "./browser-rules";
import { phrase } from "../../shared/i18n";
import type { TestAccessState } from "../../shared/test-access";

const ENTER_MS = 5_000;
const LIFE_MINUTES = 15;
// 휴대폰은 회선이 바뀌면 잠깐 끊겼다가 다시 붙는다.
const GONE_MS = 15_000;
const FOLDER = "device-qa";
const TERMINAL = "wam-device-qa";

interface Active { userId: number; hash: string; agent: string; addresses: Map<4 | 6, string>; startedAt: number; life: NodeJS.Timeout; gone?: NodeJS.Timeout }
export interface TestScope { chatId: number; projectId: number }

export interface TestAccessDependencies {
  database: AppDatabase;
  config: Pick<AppConfig, "dataDir" | "publicUrl"> & AppConfig;
  // 계정을 지운 뒤 열려 있는 실시간 연결을 바로 끊는다.
  disconnect: () => void;
  // 시험이 끝난 채팅의 브라우저를 끈다.
  release: (chatId: number) => void;
  notify: (key: string, text: string) => void;
}

const digest = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");

// 접속한 곳. IPv6는 기기가 주소를 자주 바꾸므로 회선을 가리키는 앞부분만 본다.
function placeOf(request: IncomingMessage): { family: 4 | 6; address: string } {
  const ip = loginClientIp(request).replace(/^::ffff:/, "");
  return ip.includes(":") ? { family: 6, address: ip.split(":").slice(0, 4).join(":") } : { family: 4, address: ip };
}

// 실제 기기에서 화면을 시험하는 한 번뿐인 계정(#371). 시험할 기기가 비밀값을 만들고 메인에는 그 지문만 알리므로,
// 비밀값이 채팅이나 기록에 남지 않는다. 상태를 메모리에만 두어 서버가 다시 켜지면 모두 사라진다.
export class TestAccessService {
  private pending: { hash: string; until: number; timer: NodeJS.Timeout } | null = null;
  private active: Active | null = null;
  private last: TestAccessState["last"] = null;
  // 이 시험을 시작한 채팅. 그 채팅의 AI만 시험용 브라우저를 함께 쓴다.
  private owner: number | null = null;

  constructor(private readonly dependencies: TestAccessDependencies) {
    // 켜져 있던 시험은 서버가 꺼질 때 끝난 것이다.
    this.removeUsers();
  }

  state(): TestAccessState {
    return { enabled: this.enabled, active: Boolean(this.active), startedAt: this.active?.startedAt ?? null, last: this.last };
  }

  private get enabled(): boolean {
    return (this.dependencies.database.prepare("SELECT enabled FROM test_access_settings WHERE id = 1").get() as { enabled: number } | undefined)?.enabled === 1;
  }

  setEnabled(enabled: unknown, userId: number): TestAccessState {
    if (typeof enabled !== "boolean") throw new TextError("허용 여부를 확인해 주세요.");
    this.dependencies.database.prepare("INSERT INTO test_access_settings(id, enabled) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP").run(enabled ? 1 : 0);
    writeAudit(this.dependencies.database, userId, "test_access.settings", "test_access", "1", { enabled });
    if (!enabled) this.finish(phrase("관리자가 시험 접속을 껐습니다."));
    return this.state();
  }

  // 시험할 기기가 만든 비밀값의 지문을 받아, 5초 동안만 들어올 수 있게 한다. 앞의 시험은 끝낸다.
  create(chatId: number, verifier: unknown): { chatId: number; url: string; enterWithinSeconds: number; endsAfterMinutes: number } {
    if (!this.enabled) throw new Error("시험 접속이 꺼져 있습니다. 사용자가 설정 > 계정 > 실기기 시험 접속에서 켜야 합니다.");
    if (typeof verifier !== "string" || !/^[0-9a-f]{64}$/.test(verifier)) throw new Error("시험할 기기가 만든 비밀값의 SHA-256 지문(16진수 64자)이 필요합니다.");
    this.finish(phrase("새 시험을 시작했습니다."));
    const scope = this.scope(true)!; this.owner = chatId;
    this.pending = { hash: verifier, until: Date.now() + ENTER_MS, timer: setTimeout(() => { this.pending = null; this.record("enter_expired", phrase("5초 안에 접속하지 않아 시험을 시작하지 못했습니다.")); }, ENTER_MS) };
    this.pending.timer.unref();
    writeAudit(this.dependencies.database, null, "test_access.create", "chat", String(chatId), { testChatId: scope.chatId });
    return { chatId: scope.chatId, url: `${this.dependencies.config.publicUrl.replace(/\/$/, "")}/?project=${scope.projectId}&chat=${scope.chatId}`, enterWithinSeconds: ENTER_MS / 1_000, endsAfterMinutes: LIFE_MINUTES };
  }

  // 비밀값이 맞으면 로그인시킨다. 한 번 쓴 값이 다시 오면 새어 나간 것으로 보고 시험을 끝낸다.
  enter(request: AuthenticatedRequest, response: Response): boolean {
    const secret = (request.body as { secret?: unknown } | undefined)?.secret;
    if (typeof secret !== "string" || secret.length < 32 || secret.length > 256) return false;
    const hash = digest(secret); const { pending, active } = this;
    if (active && active.hash === hash) { this.finish(phrase("이미 쓴 접속 값이 다시 와서 끊었습니다."), true); return false; }
    if (!pending || pending.hash !== hash || Date.now() > pending.until || !this.enabled) return false;
    clearTimeout(pending.timer); this.pending = null;
    const { database, config } = this.dependencies;
    const userId = Number(database.prepare(`INSERT INTO users(username, password_hash, role, access_scope, temporary_expires_at)
      VALUES (?, 'test-access-disabled', 'user', 'test_only', datetime('now', ?))`).run(`시험-${crypto.randomUUID().slice(0, 8)}`, `+${LIFE_MINUTES} minutes`).lastInsertRowid);
    const session = createWebSession(database, config, userId, null, { ttlMinutes: LIFE_MINUTES, networkAccessAllowed: false, reauthenticated: false });
    if (!session) { this.removeUsers(); return false; }
    const place = placeOf(request);
    const life = setTimeout(() => this.finish(phrase("15분이 지나 끝냈습니다.")), LIFE_MINUTES * 60_000); life.unref();
    this.active = { userId, hash, agent: String(request.headers["user-agent"] ?? ""), addresses: new Map([[place.family, place.address]]), startedAt: Date.now(), life };
    // 들어온 뒤 화면을 열지 않으면 남겨 두지 않는다.
    this.closed(userId);
    setWebSessionCookie(response, config, session.token, LIFE_MINUTES);
    writeAudit(database, null, "test_access.enter", "test_access", String(userId), { clientIp: loginClientIp(request) });
    return true;
  }

  // 시험을 끝내고 계정, 로그인, 열린 연결을 모두 없앤다. 사용자가 알아야 할 일이면 알림도 보낸다.
  finish(reason: string, alarm = false): TestAccessState {
    if (this.pending) { clearTimeout(this.pending.timer); this.pending = null; }
    const { active } = this;
    if (active) {
      this.active = null; clearTimeout(active.life); clearTimeout(active.gone);
      this.removeUsers(); this.dependencies.disconnect();
      const scope = this.scope(false); if (scope) this.dependencies.release(scope.chatId);
      this.record("finish", reason);
      if (alarm) this.dependencies.notify(`test-access:${active.userId}`, reason);
    }
    return this.state();
  }

  // 시험 중인 화면의 브라우저를 AI도 조작해 볼 때 쓸 채팅 번호.
  browserChat(chatId: number): number {
    const scope = this.active && this.owner === chatId ? this.scope(false) : null;
    if (!scope) throw new Error("이 채팅이 시작한 시험이 없습니다. 먼저 시험 접속을 만들고 기기가 들어온 뒤에 쓰세요.");
    return scope.chatId;
  }

  // 로그인한 사용자가 지금 시험 중인 계정이면 다룰 수 있는 범위를 준다.
  scopeOf(user: { id: number; access_scope?: string }): TestScope | null {
    return this.active?.userId === user.id ? this.scope(false) : null;
  }

  // 들어온 뒤에는 같은 기기, 같은 회선에서만 쓸 수 있다. 다르면 새어 나간 것으로 보고 끝낸다.
  // 한 기기가 IPv4와 IPv6를 함께 쓰므로 종류마다 처음 본 주소를 기억한다.
  accept(request: IncomingMessage): boolean {
    const { active } = this; if (!active) return false;
    const { family, address } = placeOf(request); const known = active.addresses.get(family);
    if (String(request.headers["user-agent"] ?? "") !== active.agent || (known !== undefined && known !== address)) { this.finish(phrase("다른 곳에서 같은 시험 계정을 써서 끊었습니다."), true); return false; }
    if (known === undefined) active.addresses.set(family, address);
    return true;
  }

  // 화면이 실시간 연결을 열었다.
  opened(userId: number): void { if (this.active?.userId === userId) { clearTimeout(this.active.gone); this.active.gone = undefined; } }

  // 화면이 닫혔다. 잠깐 끊긴 것이 아니면 시험을 끝낸다.
  closed(userId: number): void {
    const { active } = this; if (active?.userId !== userId) return;
    clearTimeout(active.gone); active.gone = setTimeout(() => this.finish(phrase("시험하던 화면의 연결이 끊겨 끝냈습니다.")), GONE_MS); active.gone.unref();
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
    if (call === "POST /api/auth/logout") { this.finish(phrase("시험을 마쳤습니다.")); response.json({ ok: true }); return; }
    if (!allowed(call, scope.chatId)) { response.status(403).json({ error: phrase("시험 계정은 시험용 채팅과 브라우저만 쓸 수 있습니다.") }); return; }
    const url = (request.body as { url?: unknown } | undefined)?.url;
    if (typeof url === "string" && url.trim() && await isInside(url)) { response.status(403).json({ error: phrase("시험 계정은 이 컴퓨터나 내부망의 화면을 열 수 없습니다.") }); return; }
    request.authUser = { ...user, role: "admin", access_scope: "standard", last_project_id: scope.projectId, last_chat_id: scope.chatId };
    request.authSession = { ...request.authSession, temporary: false };
    const send = response.json.bind(response);
    response.json = (body: unknown) => send(narrow(body, scope));
    next();
  }

  // 시험에만 쓰는 프로젝트와 채팅. 사용자의 채팅, 파일, 로그인한 브라우저와 섞이지 않는다.
  private scope(create: boolean): TestScope | null {
    const { database, config } = this.dependencies; const folder = path.join(config.dataDir, FOLDER);
    const find = (): TestScope | undefined => database.prepare("SELECT c.id AS chatId, c.project_id AS projectId FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.tmux_name = ? AND p.path = ? AND c.delete_requested_at IS NULL").get(TERMINAL, folder) as TestScope | undefined;
    const known = find(); if (known || !create) return known ?? null;
    fs.mkdirSync(folder, { recursive: true });
    database.transaction(() => {
      database.prepare("INSERT INTO projects(name, path, source) VALUES (?, ?, 'manual') ON CONFLICT(path) DO UPDATE SET active = 1").run("실기기 시험", folder);
      const { id } = database.prepare("SELECT id FROM projects WHERE path = ?").get(folder) as { id: number };
      database.prepare("DELETE FROM chats WHERE tmux_name = ?").run(TERMINAL);
      database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'claude', ?, 'stopped', ?)").run(id, TERMINAL, "실기기 시험");
    })();
    return find()!;
  }

  private record(action: string, reason: string): void {
    this.last = { at: Date.now(), reason };
    writeAudit(this.dependencies.database, null, `test_access.${action}`, "test_access", "1", { reason });
  }

  private removeUsers(): void {
    const { database } = this.dependencies;
    database.prepare("UPDATE users SET temporary_expires_at = datetime('now', '-1 second') WHERE access_scope = 'test_only' AND temporary_expires_at IS NOT NULL").run();
    deleteExpiredTemporaryUsers(database);
  }
}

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
