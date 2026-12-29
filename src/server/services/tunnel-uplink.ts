import crypto from "node:crypto";
import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { WebSocket } from "ws";
import { createLogger } from "../core/logger";
import type { DirectTransport } from "./direct-transport";
import type { MainRoutes } from "./main-route";
import { securePcSide, tunnelByteStream, TUNNEL_MAX_PAYLOAD } from "./tunnel-crypto";

export type UplinkState = "connecting" | "connected" | "rejected";
// opening은 열고 있는 통로 수, queue는 통로를 기다리는 앱의 접속이다.
interface DirectState { link: string; open: boolean; transport: DirectTransport; opening: number; idle: TLSSocket[]; queue: Array<(secure?: TLSSocket) => void> }
export interface UplinkTarget { mainUrl: string; nodeId: string; psk: Buffer; token: string }

const IDLE_CONNECTIONS = 3;
const MAX_CONNECTIONS = 48;
const VISIT_WAIT_MS = 10_000;
const MAX_RETRY_MS = 60_000;
// 메인이 연결을 해제했을 때의 재시도 간격. 메인이 잘못 응답한 경우를 위해 완전히 멈추지는 않는다.
const REJECTED_RETRY_MS = 10 * 60_000;

const log = createLogger("tunnel");
// 같은 이유로 계속 실패하면 이 간격으로만 기록한다.
const SAME_REASON_LOG_MS = 60 * 60_000;

const tunnelSockets = new WeakMap<object, TunnelUplink>();

// 통로로 들어온 연결인지 본다. 서버는 이런 연결에서 연결 토큰이 있는 요청만 받는다.
export function isTunnelSocket(socket: unknown): boolean {
  return typeof socket === "object" && socket !== null && tunnelSockets.has(socket);
}

// 이 요청이 들어온 통로가 어느 메인과의 연결인지 찾는다.
export function uplinkOf(socket: unknown): TunnelUplink | undefined {
  return typeof socket === "object" && socket !== null ? tunnelSockets.get(socket) : undefined;
}

// PC 쪽 통로. 메인으로 연결 몇 개를 먼저 걸어 두고, 메인이 쓰기 시작하면 이 서버로 넘긴 뒤 새로 채운다(#167).
export class TunnelUplink {
  private readonly sockets = new Set<WebSocket>();
  private waiting = 0;
  private failures = 0;
  private retryTimer?: NodeJS.Timeout;
  private closed = false;
  private currentState: UplinkState = "connecting";
  private direct?: DirectState;
  private failure: { reason: string; loggedAt: number } | null = null;

  // routes가 있으면 직접 연결이 열려 있는 동안 앱이 그 길로 메인을 보게 한다(#334).
  constructor(private readonly target: UplinkTarget, private readonly server: Server, private readonly silenceMs = 70_000, private readonly routes?: MainRoutes) {}

  get state(): UplinkState { return this.currentState; }
  // 연결하지 못하고 있으면 마지막 이유(#180).
  get error(): string | null { return this.currentState === "connected" ? null : this.failure?.reason ?? null; }

  // 연결하지 못한 이유를 기억하고 바뀌었을 때만 기록한다.
  private noteFailure(reason: string): void {
    if (this.failure?.reason === reason && Date.now() - this.failure.loggedAt < SAME_REASON_LOG_MS) return;
    this.failure = { reason, loggedAt: Date.now() };
    log.warn("메인에 연결하지 못했습니다", { main: this.target.mainUrl, reason });
  }

  private noteConnected(): void {
    if (this.currentState === "connected") return;
    log.info(this.failure ? "메인에 다시 연결했습니다" : "메인에 연결했습니다", { main: this.target.mainUrl });
    this.failure = null;
  }

  start(): void { this.fill(); }

  close(): void {
    this.closed = true;
    this.closeDirect();
    clearTimeout(this.retryTimer);
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
  }

  private fill(): void {
    while (!this.closed && !this.retryTimer && this.waiting < IDLE_CONNECTIONS && this.sockets.size < MAX_CONNECTIONS) this.dial();
  }

  // 연결이 실패하면 간격을 늘려 다시 건다. 한꺼번에 몰리지 않게 조금씩 어긋나게 한다.
  private retryLater(rejected: boolean): void {
    if (this.closed || this.retryTimer) return;
    this.currentState = rejected ? "rejected" : "connecting";
    this.failures += 1;
    const delay = rejected ? REJECTED_RETRY_MS : Math.min(MAX_RETRY_MS, 1_000 * 2 ** Math.min(this.failures - 1, 6)) * (0.5 + Math.random() / 2);
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.fill(); }, delay);
    this.retryTimer.unref();
  }

  private dial(): void {
    const { mainUrl, nodeId, psk, token } = this.target;
    const webSocket = new WebSocket(`${mainUrl.replace(/^http/, "ws")}/ws/tunnel`, {
      headers: { Authorization: `Bearer ${nodeId}.${token}` }, handshakeTimeout: 15_000, perMessageDeflate: false, followRedirects: false, maxPayload: TUNNEL_MAX_PAYLOAD,
    });
    this.sockets.add(webSocket);
    this.waiting += 1;
    let ready = false;
    let used = false;
    let rejected = false;
    let reason = "";
    let stream: Duplex | undefined;
    // 메인의 확인 신호가 끊기면 절전이나 망 변경으로 죽은 연결로 보고 새로 건다.
    const goneSilent = (): void => { reason = "메인의 응답이 끊겼습니다."; webSocket.terminate(); };
    let silence = setTimeout(goneSilent, this.silenceMs);
    webSocket.on("ping", () => { clearTimeout(silence); silence = setTimeout(goneSilent, this.silenceMs); });
    webSocket.on("unexpected-response", (_request, response) => { rejected = response.statusCode === 401; reason = rejected ? "메인이 이 컴퓨터의 연결을 거부했습니다(HTTP 401)." : `메인이 HTTP ${response.statusCode}로 응답했습니다.`; response.resume(); webSocket.terminate(); });
    webSocket.on("error", (error) => { reason ||= error.message; webSocket.terminate(); });
    webSocket.on("close", () => {
      clearTimeout(silence);
      stream?.destroy();
      this.sockets.delete(webSocket);
      if (!used) this.waiting -= 1;
      if (this.closed) return;
      if (!ready) { this.noteFailure(reason || "연결이 바로 끊겼습니다."); return this.retryLater(rejected); }
      if (!this.sockets.size) { this.currentState = "connecting"; this.noteFailure(reason || "메인과의 연결이 끊겼습니다."); }
      this.fill();
    });
    webSocket.on("open", () => {
      stream = tunnelByteStream(webSocket);
      stream.on("error", () => webSocket.terminate());
      const secure = this.serve(stream, () => { used = true; this.waiting -= 1; this.fill(); });
      secure.on("error", (error) => { reason ||= `암호화 연결 실패: ${error.message}`; webSocket.terminate(); });
      secure.on("close", () => webSocket.terminate());
      secure.once("secureConnect", () => { ready = true; this.failures = 0; this.noteConnected(); this.currentState = "connected"; });
    });
  }
  // 통로 하나를 암호화하고, 메인이 첫 요청을 보내면 이 서버의 새 연결로 넘긴다. 미리 넘기면 서버가 빈 연결로 보고 끊는다.
  // 직접 연결로 열린 통로도 같은 방식으로 받는다.
  serve(stream: Duplex, used: () => void = () => undefined): TLSSocket {
    const secure = securePcSide(stream, this.target.nodeId, this.target.psk);
    secure.on("error", () => stream.destroy());
    secure.once("readable", () => {
      const first = secure.read() as Buffer | null;
      if (!first) { stream.destroy(); return; }
      used();
      secure.unshift(first);
      tunnelSockets.set(secure, this);
      // 원래 접속자의 접속망은 메인이 헤더로 따로 알린다. 통로 자체는 내부 연결로 본다.
      Object.defineProperty(secure, "remoteAddress", { value: "127.0.0.1" });
      this.server.emit("connection", secure);
    });
    return secure;
  }

  // 메인이 보낸 접속 정보를 받아 직접 연결을 시작한다. 메인마다 하나만 두고, 새로 요청하면 이전 것을 닫는다(#167).
  // visits는 메인이 이 컴퓨터의 앱 접속을 받을 수 있는 버전인지다.
  async answerDirect(transport: DirectTransport, offer: string, stun: string[], visits = false): Promise<string> {
    this.closeDirect();
    const link = crypto.randomUUID();
    const direct: DirectState = { link, open: false, transport, opening: 0, idle: [], queue: [] };
    this.direct = direct;
    return transport.start(link, {
      opened: () => {
        direct.open = true;
        if (!visits || !this.routes || this.direct !== direct) return;
        this.fillVisits(direct);
        this.routes.start(this.target.mainUrl, () => this.visit(direct)).catch((error: Error) => log.warn("앱이 메인을 직접 볼 길을 열지 못했습니다", { reason: error.message }));
      },
      closed: () => { if (this.direct === direct) this.endDirect(); },
      stream: (socket, up) => { if (this.closed) socket.destroy(); else if (up) this.addVisit(direct, socket); else { const secure = this.serve(socket); secure.on("close", () => socket.destroy()); } },
    }, stun, offer);
  }

  closeDirect(): void {
    const direct = this.endDirect();
    direct?.transport.drop(direct.link);
  }

  // 직접 연결이 끝났다. 앱을 원래 길로 돌리고 열어 둔 통로를 정리한다.
  private endDirect(): DirectState | undefined {
    const direct = this.direct;
    this.direct = undefined;
    if (!direct) return undefined;
    this.routes?.stop(this.target.mainUrl);
    direct.open = false;
    for (const secure of direct.idle.splice(0)) secure.destroy();
    for (const waiting of direct.queue.splice(0)) waiting();
    return direct;
  }

  // 메인으로 가는 통로를 몇 개 미리 열어 둔다. 화면을 옮길 때마다 새로 여는 왕복을 줄인다.
  private fillVisits(direct: DirectState): void {
    while (direct.open && direct.idle.length + direct.opening < IDLE_CONNECTIONS + direct.queue.length) { direct.opening += 1; direct.transport.openStream(direct.link); }
  }

  // 메인 쪽으로 열린 통로를 암호화해 기다리는 접속에 주거나 모아 둔다.
  private addVisit(direct: DirectState, socket: Duplex): void {
    const secure = securePcSide(socket, this.target.nodeId, this.target.psk);
    let ready = false;
    const settle = (): void => { if (!ready) { ready = true; direct.opening = Math.max(0, direct.opening - 1); } };
    secure.on("error", () => socket.destroy());
    secure.on("close", () => socket.destroy());
    socket.on("close", () => { settle(); secure.destroy(); const index = direct.idle.indexOf(secure); if (index >= 0) direct.idle.splice(index, 1); });
    secure.once("secureConnect", () => {
      settle();
      if (!direct.open) { socket.destroy(); return; }
      const next = direct.queue.shift();
      if (next) next(secure); else direct.idle.push(secure);
    });
  }

  // 앱의 접속 하나에 쓸 통로를 꺼낸다. 없으면 새로 열리기를 기다린다.
  private visit(direct: DirectState): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const done = (secure?: TLSSocket): void => { clearTimeout(timer); if (secure) resolve(secure); else reject(new Error("직접 연결의 통로를 열지 못했습니다.")); };
      const timer = setTimeout(() => { const index = direct.queue.indexOf(done); if (index >= 0) direct.queue.splice(index, 1); done(); }, VISIT_WAIT_MS);
      const ready = direct.idle.shift();
      if (ready) done(ready); else if (direct.open) direct.queue.push(done); else done();
      this.fillVisits(direct);
    });
  }

  get isDirect(): boolean { return Boolean(this.direct?.open); }
}
