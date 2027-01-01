import crypto from "node:crypto";
import { applyClientNetwork, CLIENT_REAUTH_HEADER, DEFAULT_TRUSTED_NETWORKS, isTrustedNetworkAddress } from "../core/network";
import type { NextFunction, Request, Response } from "express";
import type { AppDatabase } from "../core/database";
import { loginClientIp } from "../core/audit";
import { errorBody, TextError } from "../core/text-error";
import type { ConnectionAccess } from "../../shared/computer-status";
import type { AuthenticatedRequest } from "../core/auth";
import { createToken, hashToken } from "../core/security";
import type { CredentialVault } from "./credential-vault";
import { Agent } from "undici";
import { WebSocket } from "ws";
import { Readable, type Duplex } from "node:stream";
import type { IncomingMessage, Server } from "node:http";
import { isIP } from "node:net";
import { ChatGrants } from "./chat-grants";
import { DirectLinks, type DirectLinkSettings } from "./direct-links";
import type { DirectTransport } from "./direct-transport";
import { acceptVisit } from "./main-route";
import { TunnelHub } from "./tunnel-hub";

export interface FederationNode {
  id: string;
  name: string;
  base_url: string;
  token_credential_id: string;
  settings_mode: "follow" | "independent";
  tunnel_key_credential_id: string | null;
  tunnel_token_hash: string | null;
  access: ConnectionAccess;
  // 이 컴퓨터를 연결한 사람
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

// 화면에 보내는 컴퓨터 정보. 열쇠와 토큰을 가리키는 값은 뺀다.
export type FederationNodeSummary = Pick<FederationNode, "id" | "name" | "base_url" | "settings_mode" | "access" | "created_at" | "updated_at"> & { tunnel: number };

export function normalizeFederationUrl(input: string): string {
  const url = new URL(input);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new TextError("WAM 주소는 경로·쿼리·계정 정보 없이 입력하세요.");
  const address = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (address === "localhost" || isTrustedNetworkAddress(address, DEFAULT_TRUSTED_NETWORKS)))) {
    throw new TextError("HTTP 연결은 로컬·사설망·Tailnet IP 주소에만 허용됩니다. 공개 주소나 DNS 이름에는 HTTPS를 사용하세요.");
  }
  return url.origin;
}

// 링크로 연결한 컴퓨터의 주소. 실제 주소가 아니라 그 컴퓨터가 걸어 둔 통로를 쓴다는 표시다(#167).
export const TUNNEL_BASE_URL = "http://tunnel.invalid";

export function createFederationAgentToken(database: AppDatabase, userId: number, access: ConnectionAccess = "full"): string {
  const token = createToken(32);
  database.prepare("INSERT INTO federation_agent_tokens(id, token_hash, access, created_by) VALUES (?, ?, ?, ?)")
    .run(crypto.randomUUID(), hashToken(token), access, userId);
  return token;
}

// 이미 준 토큰으로 할 수 있는 일을 바꾼다. 다음 요청부터 적용된다(#275).
export function setFederationTokenAccess(database: AppDatabase, id: string, access: ConnectionAccess): boolean {
  return database.prepare("UPDATE federation_agent_tokens SET access = ? WHERE id = ? AND revoked_at IS NULL").run(access, id).changes > 0;
}

// 보기만 되는 연결에 여는 API 전부. 새 API는 여기에 적기 전까지 닫혀 있다(#275).
const VIEW_ROUTES = new Set(["GET /federation/ping", "GET /system/summary", "GET /system/services", "GET /system/services/logs", "GET /system/services/history"]);
const allowedForView = (method: string, path: string): boolean => VIEW_ROUTES.has(`${method} ${path.split("?", 1)[0]}`);
const viewOnlyError = (): TextError => new TextError("이 컴퓨터는 상태만 볼 수 있게 연결돼 있습니다. 바꾸려면 그 컴퓨터의 설정 → 컴퓨터 연결에서 권한을 바꿔 주세요.", {}, 403);
// 토큰으로 온 요청에 답할 때마다 지금 권한을 함께 알린다. 옛 버전의 응답에는 없다.
const ACCESS_HEADER = "x-web-agent-manager-access";

// 연결된 컴퓨터의 인터넷 주소를 모를 때 남기는 값. 내부망으로 보지 않는다.
const UNKNOWN_ADDRESS = "0.0.0.0";

// 원격 WAM에 중계·토큰 인증을 허용하는 워크스페이스 API 경로. 인증·관리자 보안·클라이언트 로그는 제외한다.
// Node fetch(undici)가 응답 헤더를 기다리는 기본 한도.
const FETCH_HEADERS_TIMEOUT_MS = 5 * 60_000;
const FEDERATION_ALLOWED_PREFIX = "(?:federation\\/(?:ping|push-events|direct)|projects|chats|providers|usage|approvals|system|runtime|slack|ntfy|security|agent-accounts|agent-delegations|agent-integrations|session-backups|files|folders|logs\\/server|provider-settings|project-transfer|credential-sync|cli-auth|models|instructions|github|prompt-schedules|tools|token-usage|watches|phones\\/relay|webhook\\/test|device-tests|admin\\/(?:updates|problem-report|cli-prompt-settings|idle-chat-settings|work-routing|review-models|slack-settings|ntfy-settings|webhook-settings|messengers|full-backups|audit-logs|data-summary))";
const FEDERATION_AUTH_URL_PATTERN = new RegExp(`^\\/api\\/${FEDERATION_ALLOWED_PREFIX}(?:\\/|\\?|$)`);
const FEDERATION_REMOTE_ROUTE_PATTERN = new RegExp(`^\\/${FEDERATION_ALLOWED_PREFIX}(?:\\/|$)`);

// 다른 컴퓨터에 보낼 수 있는 API 주소인지 확인한다. 허용 목록에 없거나 경로를 속이는 주소는 막는다.
export function assertRemoteRoute(path: string): void {
  // 물음표 뒤의 값은 어떤 API로 갈지 바꾸지 못한다. 첨부 사진처럼 파일 경로가 담겨 오므로 검사하지 않는다(#208).
  const route = path.split("?", 1)[0];
  if (!route.startsWith("/") || route.startsWith("//") || /\\|%2f|%5c|%25|\.\./i.test(route)) throw new TextError("잘못된 원격 API 경로입니다.");
  let decodedRoute: string;
  try { decodedRoute = decodeURIComponent(route); } catch { throw new TextError("잘못된 원격 API 경로입니다."); }
  if (decodedRoute.split("/").some((segment) => segment === "." || segment === "..") || decodedRoute.includes("\\")) throw new TextError("잘못된 원격 API 경로입니다.");
  if (!FEDERATION_REMOTE_ROUTE_PATTERN.test(route)) {
    throw new TextError("이 API는 원격 관리 경로에서 사용할 수 없습니다.", {}, 403);
  }
}

export function authenticateFederationAgent(database: AppDatabase) {
  return (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    if (!FEDERATION_AUTH_URL_PATTERN.test(request.originalUrl)) return next();
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) return next();
    const token = authorization.slice(7);
    if (token.length < 32 || token.length > 256) return next();
    const found = database.prepare(`SELECT t.access, u.id, u.username, u.role, u.access_scope, u.last_project_id,
      u.last_chat_id, u.chat_view_mode FROM federation_agent_tokens t JOIN users u ON u.id = t.created_by
      WHERE t.token_hash = ? AND t.revoked_at IS NULL AND u.role = 'admin'
        AND u.temporary_expires_at IS NULL`).get(hashToken(token)) as (NonNullable<AuthenticatedRequest["authUser"]> & { access: ConnectionAccess }) | undefined;
    if (found) {
      const { access, ...user } = found;
      response.setHeader(ACCESS_HEADER, access);
      if (access === "view" && !allowedForView(request.method, request.originalUrl.slice("/api".length))) {
        const error = viewOnlyError();
        response.status(error.statusCode).json(errorBody(error));
        return;
      }
      request.authUser = user;
      request.authSession = { id: -1, csrfToken: "", expiresAt: "", temporary: false, reauthenticatedAt: null };
      request.federationAuthenticated = true;
      // 같은 요청에 든 쿠키 세션이 얻은 MFA·앱 기기 자격은 토큰의 자격이 아니다.
      request.mfa = undefined;
      request.appTrusted = false;
      request.trustedNetwork = request.networkOriginTrusted === true;
      request.recentReauth = request.headers[CLIENT_REAUTH_HEADER] !== "stale";
      applyClientNetwork(request);
    }
    next();
  };
}

export class FederationService {
  private readonly sockets = new Set<WebSocket>();
  private readonly tunnelKeys = new Map<string, Buffer>();
  private direct?: DirectLinks;
  // 연결된 컴퓨터의 인터넷 주소. 그 컴퓨터의 앱이 직접 연결로 접속했을 때 로그인 기록과 시도 제한에 쓴다.
  private readonly addresses = new Map<string, string>();
  constructor(private readonly database: AppDatabase, private readonly vault: CredentialVault, private readonly publicUrl: string, private readonly tunnels = new TunnelHub()) {}

  list(): FederationNodeSummary[] {
    return this.database.prepare(`SELECT id, name, base_url, settings_mode, access, tunnel_key_credential_id IS NOT NULL AS tunnel, created_at, updated_at FROM federation_nodes ORDER BY name`)
      .all() as FederationNodeSummary[];
  }

  get(id: string): FederationNode | undefined {
    return this.database.prepare("SELECT * FROM federation_nodes WHERE id = ?").get(id) as FederationNode | undefined;
  }

  async add(name: string, inputUrl: string, token: string, userId: number): Promise<FederationNode> {
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 80) throw new TextError("컴퓨터 이름은 1~80자로 입력하세요.");
    if (token.length < 32 || token.length > 256) throw new TextError("연결 토큰 형식이 올바르지 않습니다.");
    const baseUrl = normalizeFederationUrl(inputUrl);
    if (baseUrl === new URL(this.publicUrl).origin) throw new TextError("현재 WAM을 자기 자신에게 연결할 수 없습니다.");
    const reply = await fetch(`${baseUrl}/api/federation/ping`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: "manual", signal: AbortSignal.timeout(10_000),
    });
    if (!reply.ok || (await reply.json().catch(() => null))?.protocol !== 1) throw new TextError("원격 WAM 연결 또는 토큰 검증에 실패했습니다.");
    const id = crypto.randomUUID();
    const credentialId = this.vault.put("system", id, "federation", "agent-token", token);
    try {
      this.database.prepare(`INSERT INTO federation_nodes(id, name, base_url, token_credential_id, access, created_by)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, trimmedName, baseUrl, credentialId, reply.headers.get(ACCESS_HEADER) === "view" ? "view" : "full", userId);
    } catch (error) {
      this.vault.remove(credentialId);
      throw error;
    }
    return this.get(id)!;
  }

  // 링크로 짝을 맺은 컴퓨터를 등록한다. 같은 이름이 있으면 번호를 붙인다(#167).
  addTunnel(name: string, agentToken: string, tunnel: { psk: Buffer; token: string }, userId: number, access: ConnectionAccess = "full"): FederationNode {
    const base = name.trim().slice(0, 76) || "새 컴퓨터";
    if (agentToken.length < 32 || agentToken.length > 256) throw new TextError("연결 토큰 형식이 올바르지 않습니다.");
    const taken = new Set(this.list().map((node) => node.name));
    let unique = base;
    for (let index = 2; taken.has(unique); index += 1) unique = `${base} ${index}`;
    const id = crypto.randomUUID();
    this.database.transaction(() => {
      const credentialId = this.vault.put("system", id, "federation", "agent-token", agentToken);
      const keyId = this.vault.put("system", id, "federation", "tunnel-key", tunnel.psk.toString("base64url"));
      this.database.prepare(`INSERT INTO federation_nodes(id, name, base_url, token_credential_id, tunnel_key_credential_id, tunnel_token_hash, access, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, unique, TUNNEL_BASE_URL, credentialId, keyId, hashToken(tunnel.token), access, userId);
    })();
    return this.get(id)!;
  }

  // 컴퓨터가 메인으로 걸어 온 통로를 받는다. 등록된 접속 토큰이 아니면 401로 알려 재시도를 늦추게 한다(#167).
  async acceptTunnel(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const [nodeId, token] = String(request.headers.authorization ?? "").replace(/^Bearer /, "").split(".", 2);
    const node = nodeId && token && token.length <= 256 ? this.get(nodeId) : undefined;
    if (!node?.tunnel_key_credential_id || !node.tunnel_token_hash || node.tunnel_token_hash !== hashToken(token)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (!this.tunnelKeys.has(nodeId)) {
      await this.vault.withSecret(node.tunnel_key_credential_id, `federation-tunnel:${nodeId}`, async (key) => { this.tunnelKeys.set(nodeId, Buffer.from(key, "base64url")); });
    }
    // 열쇠를 읽는 사이에 연결이 해제됐으면 받지 않는다.
    if (!this.get(nodeId) || socket.destroyed) { this.tunnelKeys.delete(nodeId); socket.destroy(); return; }
    const address = loginClientIp(request);
    this.addresses.set(nodeId, isIP(address) && !isTrustedNetworkAddress(address, DEFAULT_TRUSTED_NETWORKS) ? address : UNKNOWN_ADDRESS);
    this.tunnels.accept(nodeId, this.tunnelKeys.get(nodeId)!, request, socket, head);
  }

  remove(id: string): boolean {
    const node = this.get(id);
    if (!node) return false;
    this.database.prepare("DELETE FROM federation_nodes WHERE id = ?").run(id);
    new ChatGrants(this.database).drop("computer", id);
    this.vault.remove(node.token_credential_id);
    if (node.tunnel_key_credential_id) this.vault.remove(node.tunnel_key_credential_id);
    this.tunnelKeys.delete(id);
    this.addresses.delete(id);
    this.tunnels.disconnect(id);
    return true;
  }

  // 원격 API 경로가 허용 목록 안이고 경로 조작이 없는지 확인한 뒤 노드를 돌려준다. 그쪽이 거절할 요청은 보내지 않는다.
  private resolveRemote(nodeId: string, path: string, method: string): FederationNode {
    const node = this.get(nodeId);
    if (!node) throw new TextError("연결된 컴퓨터를 찾을 수 없습니다.", {}, 404);
    assertRemoteRoute(path);
    if (node.access === "view" && !allowedForView(method, path)) throw viewOnlyError();
    return node;
  }

  // 그 컴퓨터가 알려 준 권한이 바뀌었으면 기억한다. 다시 관리할 수 있게 되면 직접 통신도 새로 시도한다.
  private noteAccess(node: FederationNode, access: string | null): void {
    if ((access !== "view" && access !== "full") || access === node.access) return;
    this.database.prepare("UPDATE federation_nodes SET access = ? WHERE id = ?").run(access, node.id);
    if (access === "full" && this.tunnels.isConnected(node.id)) this.tunnels.onReady?.(node.id);
  }

  // 링크로 연결한 컴퓨터면 그 통로를 쓰는 연결 관리자를 준다.
  private tunnelAgent(node: FederationNode): Agent | undefined {
    return node.tunnel_key_credential_id ? this.tunnels.agent(node.id) : undefined;
  }

  // 통로가 끊긴 경우 fetch는 원인을 감춘 오류를 던진다. 사용자가 볼 이유를 꺼내 다시 던진다.
  private async send(node: FederationNode, path: string, init: RequestInit & { dispatcher?: Agent; duplex?: "half" }): Promise<globalThis.Response> {
    try {
      const reply = await fetch(`${node.base_url}/api${path}`, init as RequestInit);
      const access = reply.headers.get(ACCESS_HEADER);
      this.noteAccess(node, access);
      // 권한이 줄어든 것을 이 답으로 처음 알았어도, 미리 알고 보내지 않은 때와 같은 오류로 알린다. 부르는 쪽이 둘을 따로 다루지 않게 한다.
      if (reply.status === 403 && access === "view" && !allowedForView(init.method ?? "GET", path)) { await reply.body?.cancel().catch(() => undefined); throw viewOnlyError(); }
      return reply;
    } catch (error) {
      const cause = (error as Error).cause as (Error & { statusCode?: number }) | undefined;
      throw cause?.statusCode ? cause : error;
    }
  }

  async request(
    nodeId: string,
    path: string,
    method = "GET",
    body?: unknown,
    timeoutMs = 120_000,
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<{ status: number; body: Uint8Array; contentType: string; contentDisposition?: string }> {
    const node = this.resolveRemote(nodeId, path, method);
    let result!: { status: number; body: Uint8Array; contentType: string; contentDisposition?: string };
    // fetch는 지정한 제한 시간과 별개로 응답 헤더를 5분만 기다린다. 압축 해제처럼 더 오래 걸리는 요청은 그 한도를 함께 늘린다(#110).
    const longRequest = !node.tunnel_key_credential_id && timeoutMs > FETCH_HEADERS_TIMEOUT_MS ? new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs }) : undefined;
    const dispatcher = longRequest ?? this.tunnelAgent(node);
    await this.vault.withSecret(node.token_credential_id, `federation:${nodeId}`, async (token) => {
      try {
        const reply = await this.send(node, path, {
          ...(dispatcher ? { dispatcher } : {}),
          method,
          headers: { ...extraHeaders, Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
        const contentDisposition = reply.headers.get("content-disposition") ?? undefined;
        result = { status: reply.status, body: new Uint8Array(await reply.arrayBuffer()), contentType: reply.headers.get("content-type") ?? "application/json", ...(contentDisposition ? { contentDisposition } : {}) };
      } finally {
        await longRequest?.destroy();
      }
    });
    return result;
  }

  // 큰 본문(프로젝트 압축 스트림·첨부 멀티파트 등)을 메모리에 올리지 않고 원격 API로 흘려보낸다(#137).
  async upload(
    nodeId: string,
    path: string,
    body: Readable,
    headers: Record<string, string>,
    timeoutMs = 6 * 60 * 60_000,
    method = "POST",
  ): Promise<{ status: number; body: Uint8Array; contentType: string; contentDisposition?: string }> {
    const node = this.resolveRemote(nodeId, path, method);
    let result!: { status: number; body: Uint8Array; contentType: string; contentDisposition?: string };
    await this.vault.withSecret(node.token_credential_id, `federation-upload:${nodeId}`, async (token) => {
      const dispatcher = this.tunnelAgent(node);
      const reply = await this.send(node, path, {
        ...(dispatcher ? { dispatcher } : {}), method, headers: { ...headers, Authorization: `Bearer ${token}` },
        body: Readable.toWeb(body) as ReadableStream, duplex: "half", redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      });
      const contentDisposition = reply.headers.get("content-disposition") ?? undefined;
      result = { status: reply.status, body: new Uint8Array(await reply.arrayBuffer()), contentType: reply.headers.get("content-type") ?? "application/json", ...(contentDisposition ? { contentDisposition } : {}) };
    });
    return result;
  }

  // 서버가 직접 쓸 실시간 연결을 연다(#338). 화면을 이어 주는 relaySocket과 같은 주소와 권한을 쓴다.
  async openSocket(nodeId: string): Promise<WebSocket> {
    const node = this.get(nodeId);
    if (!node) throw new TextError("연결된 컴퓨터를 찾을 수 없습니다.");
    if (node.access === "view") throw viewOnlyError();
    const tunnel = node.tunnel_key_credential_id ? await this.tunnels.take(nodeId) : undefined;
    if (tunnel === null) throw new TextError("컴퓨터가 연결돼 있지 않습니다.");
    let socket!: WebSocket;
    await this.vault.withSecret(node.token_credential_id, `federation-ws:${nodeId}`, async (token) => { socket = this.upstream(node, token, tunnel); });
    this.sockets.add(socket); socket.once("close", () => this.sockets.delete(socket));
    // 그 컴퓨터는 55초 동안 답이 없는 연결을 끊는다. 화면은 스스로 답하지만 여기에는 화면이 없으므로, 오래 조용한 명령이 끊기지 않게 대신 답한다(#338).
    socket.on("message", (raw) => { if (String(raw).startsWith('{"type":"ping"')) socket.send('{"type":"pong"}'); });
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); socket.once("close", () => reject(new TextError("컴퓨터와 연결이 끊겼습니다."))); });
    return socket;
  }

  private upstream(node: FederationNode, token: string, tunnel: Duplex | undefined): WebSocket {
    return new WebSocket(`${node.base_url.replace(/^http/, "ws")}/ws/federation`, {
      ...(tunnel ? { createConnection: (() => tunnel) as never } : {}),
      headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10_000, maxPayload: 2 * 1024 * 1024,
    });
  }

  // allow가 false를 돌려주면 그 메시지는 보내지 않는다. 로그아웃된 화면의 입력이 섞여 나가지 않게 보내기 직전에 확인한다.
  async relaySocket(nodeId: string, browser: WebSocket, allow: (data: Buffer) => boolean = () => true): Promise<void> {
    const node = this.get(nodeId);
    if (!node) { browser.close(1011, "연결된 컴퓨터를 찾을 수 없습니다."); return; }
    if (node.access === "view") { browser.close(1011, "상태만 볼 수 있는 컴퓨터입니다."); return; }
    // 통로를 꺼내는 동안 브라우저가 보낸 메시지를 잃지 않게 잠시 멈춘다.
    browser.pause();
    const tunnel = node.tunnel_key_credential_id ? await this.tunnels.take(nodeId).catch(() => null) : undefined;
    browser.resume();
    if (tunnel === null) { browser.close(1011, "컴퓨터가 연결돼 있지 않습니다."); return; }
    if (tunnel && browser.readyState !== WebSocket.OPEN) { tunnel.destroy(); return; }
    await this.vault.withSecret(node.token_credential_id, `federation-ws:${nodeId}`, async (token) => {
      const upstream = this.upstream(node, token, tunnel);
      this.sockets.add(upstream);
      const pending: Array<{ data: Buffer; binary: boolean }> = [];
      let pendingBytes = 0;
      const close = (): void => {
        this.sockets.delete(upstream);
        if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
        if (browser.readyState === WebSocket.OPEN) browser.close(1011, "원격 연결이 종료되었습니다.");
      };
      browser.on("message", (data, binary) => {
        const bytes = Buffer.from(data as Buffer);
        if (!allow(bytes)) return;
        if (upstream.readyState === WebSocket.OPEN) {
          if (upstream.bufferedAmount > 4 * 1024 * 1024) return close();
          upstream.send(bytes, { binary });
        } else if (upstream.readyState === WebSocket.CONNECTING && pendingBytes + bytes.length <= 1024 * 1024) {
          pending.push({ data: bytes, binary });
          pendingBytes += bytes.length;
        } else close();
      });
      browser.on("close", close);
      upstream.on("open", () => { for (const item of pending) if (allow(item.data)) upstream.send(item.data, { binary: item.binary }); pending.length = 0; });
      upstream.on("message", (data, binary) => {
        if (browser.readyState !== WebSocket.OPEN || browser.bufferedAmount > 4 * 1024 * 1024) return close();
        browser.send(data, { binary });
      });
      upstream.on("close", close);
      upstream.on("error", close);
    });
  }

  // 직접 연결을 켠다. 접속 정보는 이미 있는 통로로 주고받으므로 다른 사람이 끼어들 수 없다(#167).
  // server를 넘기면 연결된 컴퓨터의 앱이 이 길로 메인 화면을 볼 수 있다(#334).
  enableDirect(transport: DirectTransport, settings: DirectLinkSettings, stun?: string[], server?: Server): DirectLinks {
    this.direct = new DirectLinks(transport, this.tunnels, settings, (nodeId) => this.get(nodeId)?.access === "view" ? undefined : this.tunnelKeys.get(nodeId), async (nodeId, sdp) => {
      const reply = await this.request(nodeId, "/federation/direct", "POST", { sdp, visits: Boolean(server) }, 25_000);
      const body = reply.status === 200 ? JSON.parse(Buffer.from(reply.body).toString("utf8")) as { sdp?: unknown } : {};
      return { status: reply.status, ...(typeof body.sdp === "string" ? { sdp: body.sdp } : {}) };
    }, stun, server && ((nodeId, psk, socket) => acceptVisit(server, nodeId, psk, socket, this.addresses.get(nodeId) ?? UNKNOWN_ADDRESS)));
    return this.direct;
  }

  isDirect(nodeId: string): boolean { return this.direct?.isOpen(nodeId) ?? false; }

  close(): void {
    this.direct?.close();
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
    this.tunnels.close();
  }
}
