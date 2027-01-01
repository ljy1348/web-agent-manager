import type { PhoneState } from "../../shared/phones";
import crypto from "node:crypto";
import { createLogger } from "../core/logger";
import type { IncomingMessage } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { AppDatabase } from "../core/database";
import { isRecentlyReauthenticated } from "../core/auth";
import { hashToken, parseCookies, timingSafeEqualString } from "../core/security";
import type { AuthUser } from "../../shared/types";
import { withoutProcesses, type SystemSnapshot } from "./system-metrics";
import type { FederationService } from "./federation";
import { stunServers, type DirectLinkSettings } from "./direct-links";
import { PeerScreen, type ScreenSocket } from "./direct-screen";
import type { DirectTransport } from "./direct-transport";
import { isTunnelSocket } from "./tunnel-uplink";
import type { ShellState } from "../../shared/shells";
import type { TestAccessService, TestScope } from "./test-access";
import { MirrorViewer, type MirrorAudience, type MirrorBody } from "./mirror-viewer";
import type { MirrorShot } from "../../shared/browser-mirror";
import { parseBrowserInput, type BrowserInput, type BrowserState, type BrowserViewport } from "../../shared/browser";

// 시청자마다 따로 세는 장면. sent는 보냈지만 봤다는 답이 없는 장면이고, latest는 자리가 나면 보낼 가장 새 장면이다.
// window는 답을 기다리지 않고 이어 보낼 장수, base는 요즘 가장 빨랐던 답의 시간이다. acked는 답이 온 가장 새 장면의 번호, lane은 그 장면을 보낸 길이다. last는 가장 나중에 보낸 장면으로, 받기 전에 그 길이 끊기면 다시 보낸다.
interface ViewerFrames { next: number; acked?: number; lastAt?: number; sent: Array<{ id: number; at: number; still: boolean; lane?: ScreenSocket }>; last?: { id: number; lane: ScreenSocket; frame: BrowserFrame }; latest: BrowserFrame | null; window: number; base: number; basedAt: number; low?: number; seen?: number; before?: { window: number; late: number }; note?: { from: number; to: number; made: number; waits: number[]; bytes: number }; retry?: NodeJS.Timeout }
// 장면만 나르는 보조 길. attempt는 화면이 붙인 시도의 번호라, 앞 시도의 늦은 답을 가려낸다.
interface Lane { link: string; attempt?: number; screen?: PeerScreen }
const newFrames = (next = 1): ViewerFrames => ({ next, sent: [], latest: null, window: FRAME_WINDOW_START, base: Infinity, basedAt: 0 });

interface ClientState {
  socket: WebSocket;
  user: AuthUser;
  terminalChatId: number | null;
  // 이 화면이 원하는 채팅 터미널의 줄 수와 사람이 마지막으로 쓴 때(#358)
  terminalRows?: number;
  terminalUsedAt?: number;
  // 이 화면이 보고 있는 브라우저의 채팅(#288)
  browserChatId?: number | null;
  frames?: ViewerFrames;
  // 페이지를 직접 그리는 화면이 어디까지 받았는지(#376)
  mirror?: MirrorViewer;
  // 장면을 얼마나 원하는지. 직접 그리는 동안에는 옮겨 그릴 수 없는 곳이 보일 때만 받는다.
  wants?: "all" | "none";
  // 이 화면이 보고 있는 채팅 옆 터미널(#313)
  shellId?: string | null;
  authProvider: string | null;
  // 마지막으로 이 클라이언트가 살아있다고 확인된 시각(pong 또는 아무 메시지 수신).
  lastSeenAt: number;
  sessionExpiresAt: number;
  temporary: boolean;
  sessionId: number;
  mobileTrustedDeviceId: string | null;
  networkAccessAllowed: number;
  lastAuthValidatedAt: number;
  lastActivityPersistedAt: number;
  serviceTokenId?: string;
  proxyNodeId?: string;
  // 실기기 시험 계정이 다룰 수 있는 범위(#371). 이 채팅의 브라우저 말고는 보내지도 받지도 않는다.
  test?: TestScope;
  // 앞의 시험 화면이 없어지기를 기다리는 동안 받은 것. 이 동안에는 아무것도 다루지 못한다.
  waiting?: RawData[];
  // 메인을 거쳐 온 화면이 이 컴퓨터에 있으면 바로 붙는 지름길(#331). 표는 한 번만 쓴다.
  ticket?: { value: string; expiresAt: number };
  directWaiting?: ScreenSocket;
  direct?: ScreenSocket;
  // 중계 서비스나 메인을 거쳐 온 화면. 이런 화면만 직접 연결을 시도한다(#367).
  relayed?: boolean;
  peer?: string;
  // 직접 연결로 옮긴 때. 얼마나 버텼는지 기록에 남긴다(#378).
  directSince?: number;
  // 장면을 글자로 바꾸지 않고 받을 수 있는 화면인지
  binary?: boolean;
  // 장면만 나르는 보조 길. 신호가 빠져 한 길이 막혀도 다음 장면은 다른 길로 간다(#369).
  lanes?: Map<string, Lane>;
  // 화면이 스스로 정한 번호. 회선이 바뀌어 다시 붙은 같은 화면을 알아본다(#378).
  screenId?: string;
  // 이 화면이 원격 브라우저에 대고 있는 손가락
  finger?: string;
  receive?: (raw: RawData, direct: boolean) => void;
}

interface AuthenticatedSocketSession {
  user: AuthUser;
  expiresAt: number;
  temporary: boolean;
  sessionId: number;
  mobileTrustedDeviceId: string | null;
  networkAccessAllowed: number;
  serviceTokenId?: string;
}

// 모바일 네트워크에서는 NAT 유휴 타임아웃이나 셀룰러↔WiFi 전환으로 TCP가 close 프레임 없이 조용히
// 끊긴다. 하트비트가 없으면 서버는 죽은 클라이언트를 계속 broadcast 대상으로 들고 있고, 클라이언트는
// readyState가 OPEN인 좀비 소켓을 붙잡은 채 이벤트가 안 오는 상태가 된다(실사용 보고 #54:
// "나갔다 들어오든 그냥 대기하든 자꾸 끊긴다"). 브라우저 WebSocket API는 프로토콜 ping/pong을
// 노출하지 않아 클라이언트가 프로토콜 ping을 볼 수 없으므로, 애플리케이션 레벨 메시지로 주고받아
// 양쪽 모두 상대의 침묵을 감지할 수 있게 한다(프록시 통과에도 유리하다).
const HEARTBEAT_INTERVAL_MS = 25_000;
// 이 시간 동안 pong이든 다른 메시지든 아무것도 못 받으면 죽은 연결로 보고 정리한다.
// 하트비트 두 번을 놓칠 여유를 준다.
const HEARTBEAT_TIMEOUT_MS = HEARTBEAT_INTERVAL_MS * 2 + 5_000;
const AUTH_REVALIDATE_INTERVAL_MS = 1_000;
const TICKET_LIFE_MS = 10_000;
// 휴대폰과 직접 이을 길을 이만큼 찾아보고, 없으면 원래 연결을 쓴다(#367).
const PEER_OPEN_MS = 20_000;
// 한 화면이 더 열 수 있는 보조 길의 수
const MAX_LANES = 3;
// 휴대폰이 받았다고 알리기 전에 보내 둘 양. 많이 쌓으면 화면과 터미널이 그만큼 늦게 따라온다.
const PEER_WINDOW_BYTES = 256 * 1024;
// 화면이 직접 연결을 닫으며 알려 준 까닭. 회선이 끊긴 것과 스스로 닫은 것을 기록에서 가른다(#378).
const DIRECT_ENDS: Record<string, string> = {
  idle: "보는 화면이 없어 닫았습니다.", lost: "화면 쪽에서 연결이 끊겼습니다.", timeout: "시간 안에 이어지지 않았습니다.", failed: "화면이 접속 정보를 처리하지 못했습니다.", gone: "서버 쪽에서 끊겼습니다.",
};
// 지름길로 오가는 것은 터미널과 브라우저뿐이다. 나머지는 원래 연결을 쓴다.
const DIRECT_MESSAGE = /^(?:shell_|terminal_|browser_|(?:un)?subscribe_terminal$)/;

// 터미널이 묻는 말에 화면이 저절로 답한 것(위치·색·초점). 사람이 쓴 것이 아니라 크기를 정할 때 세지 않는다(#358).
const TERMINAL_REPLY = /^(?:\x1b(?:\[[?>]?[\d;]*\$?[cnRtyIO]|[\]P][^\x07\x1b]*(?:\x07|\x1b\\)))+$/;

// Origin의 호스트와 프로토콜이 실제 또는 프록시 외부 요청 주소와 같은지 확인한다.
export function isSameOrigin(request: IncomingMessage, publicUrl?: string): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    if (originUrl.host !== request.headers.host) return false;
    let expectedProtocol = (request.socket as IncomingMessage["socket"] & { encrypted?: boolean }).encrypted ? "https:" : "http:";
    const forwardedProto = String(request.headers["x-forwarded-proto"] ?? "").split(",", 1)[0].trim().toLowerCase();
    if (["http", "https"].includes(forwardedProto)) expectedProtocol = `${forwardedProto}:`;
    if (publicUrl) {
      const configuredUrl = new URL(publicUrl);
      if (configuredUrl.host === request.headers.host) expectedProtocol = configuredUrl.protocol;
    }
    return originUrl.protocol === expectedProtocol;
  } catch {
    return false;
  }
}

const log = createLogger("realtime");

// 답을 기다리지 않고 이만큼까지 이어 보낸다. 왕복이 긴 회선에서도 끊겨 보이지 않는다(#333).
const FRAME_WINDOW = 8;
// 답이 사라져도 이 시간이 지나면 다시 보낸다. 느린 회선에서는 답이 1초 넘게 걸리기도 한다.
const FRAME_ACK_MS = 5_000;
// 보내지 못한 채 쌓인 양이 이보다 많으면 장면을 더 넣지 않고, 이 간격으로 비었는지 다시 본다.
const FRAME_BUFFER_BYTES = 1024 * 1024;
const FRAME_RETRY_MS = 100;
// 처음에 이어 보낼 장수. 답이 늦어지기 시작하면 줄이고, 여유가 있으면 FRAME_WINDOW까지 늘린다(#366).
const FRAME_WINDOW_START = 2;
// 가장 빨랐던 답보다 이만큼 늦은 것은 회선이 흔들린 것으로 보고, 그보다 늦으면 앞의 장면이 줄을 선 것으로 본다. 줄 선 만큼 화면이 늦게 보인다(#369).
const FRAME_SMOOTH_MS = 50;
const lateAnswer = (base: number): number => Math.max(base + FRAME_SMOOTH_MS, base * 1.25 + 25);
// 답이 이만큼 더 늦도록 오지 않으면 지금 막힌 것이다. 답을 기다려 줄이면 그사이 여러 장이 더 줄을 선다.
const FRAME_STUCK_MS = 30;
// 가장 빨랐던 답을 이만큼 지나면 다시 잰다. 와이파이에서 이동통신으로 바뀌면 기준도 바뀐다.
const FRAME_BASE_MS = 15_000;
// 줄이 생겼는지는 이만큼 받은 답 가운데 가장 빠른 것으로 본다. 이동통신은 답마다 수십 ms씩 흔들려, 한 번 늦은 것으로 줄이면 장면이 절반만 간다(#366).
const FRAME_ROUND = 5;
// 화면이 움직이는 동안 이 간격으로, 실제 회선에서 장면이 얼마나 갔는지 로그에 남긴다.
const FRAME_NOTE_MS = 10_000;
// still은 화면이 멎은 뒤에 보내는 선명한 장면이다. 앞의 장면이 모두 간 뒤에만 보내 움직임을 막지 않는다.
// scrollY는 이 장면에서 page 문서가 굴러간 위치다. 화면이 새 장면을 기다리지 않고 먼저 밀 때 쓴다(#369).
export interface BrowserFrame { data: string; width: number; height: number; still?: boolean; scrollY?: number; page?: string }

// 글자로 온 사진을 바이트로 바꾼 것. 여러 화면에 보낼 때 한 번만 바꾼다.
const pictures = new WeakMap<BrowserFrame, Buffer>();
const pictureOf = (frame: BrowserFrame): Buffer => { const made = pictures.get(frame) ?? Buffer.from(frame.data, "base64"); pictures.set(frame, made); return made; };

export interface BrowserHandlers {
  view(chatId: number, viewport: BrowserViewport): void;
  unview(chatId: number): void;
  frameSeen(chatId: number): void;
  input(chatId: number, input: BrowserInput): void;
  // 페이지를 직접 그리기 시작·끝, 보낸 것을 받았다는 답, 장면을 다시 받기(#376)
  mirror(chatId: number, on: boolean): void;
  mirrorSeen(chatId: number): void;
  // 이 구멍들을 한 장 찍어 달라는 요청. 찍은 것은 청한 화면에만 답한다.
  shot(chatId: number, page: string, nodes: number[], answer: (shot: MirrorShot) => void): void;
  // fresh면 이 화면이 장면을 새로 받기 시작한 것이고, 아니면 장면을 받는 화면이 줄어든 것이다.
  reframe(chatId: number, fresh: boolean): void;
}

export interface ShellHandlers {
  view(shellId: string, viewer: object, cols: unknown, rows: unknown): void;
  unview(shellId: string, viewer: object): void;
  input(shellId: string, viewer: object, data: string): void;
  scroll(shellId: string, viewer: object, lines: number): void;
  resize(shellId: string, viewer: object, cols: unknown, rows: unknown): void;
}

// HTTP 서버에 인증된 실시간 이벤트와 터미널 채널을 연결한다.
export class RealtimeHub {
  private readonly server = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<ClientState>();
  private inputHandler?: (chatId: number, data: string, user: AuthUser) => void;
  private subscribeHandler?: (chatId: number, user: AuthUser, rows?: number) => void;
  private scrollHandler?: (chatId: number, lines: number, user: AuthUser) => void;
  private resizeHandler?: (chatId: number, rows: number) => void;
  private releaseHandler?: (chatId: number) => void;
  private terminalUsedAt = 0;
  private browserHandlers?: BrowserHandlers;
  private testAccess?: Pick<TestAccessService, "scopeOf" | "accept" | "opened">;
  private shellHandlers?: ShellHandlers;
  private authInputHandler?: (provider: string, data: string, user: AuthUser) => void;
  private authSubscribeHandler?: (provider: string, user: AuthUser) => void;
  private heartbeatTimer?: NodeJS.Timeout;
  private peers?: { transport: DirectTransport; settings: DirectLinkSettings; stun: string[] };
  private authTimer?: NodeJS.Timeout;
  private readonly heartbeatTimeoutMs: number;
  private readonly idleMinutes: number;
  private readonly activityPersistIntervalMs: number;

  // heartbeat 옵션은 테스트에서 실제 25초를 기다리지 않고 동작을 확인하기 위한 것이다.
  constructor(private readonly httpServer: Server, private readonly database: AppDatabase, publicUrl?: string, heartbeat?: { intervalMs: number; timeoutMs: number; authRevalidateMs?: number }, idleMinutes = 720, private readonly federation?: FederationService, private readonly reauthMinutes = 15) {
    this.heartbeatTimeoutMs = heartbeat?.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.idleMinutes = idleMinutes;
    this.activityPersistIntervalMs = Math.max(30_000, Math.min(5 * 60_000, idleMinutes * 30_000));
    this.heartbeatTimer = setInterval(() => this.sweepHeartbeat(), heartbeat?.intervalMs ?? HEARTBEAT_INTERVAL_MS);
    // 하트비트 때문에 프로세스가 종료되지 못하는 일이 없도록 이벤트 루프를 붙잡지 않는다.
    this.heartbeatTimer.unref();
    this.authTimer = setInterval(() => this.sweepAuthorization(), heartbeat?.authRevalidateMs ?? AUTH_REVALIDATE_INTERVAL_MS);
    this.authTimer.unref();
    httpServer.on("upgrade", (request, socket, head) => {
      // 로그인 전에 도달하는 경로다. 끊긴 소켓이나 깨진 요청 하나가 서버 전체를 끝내지 못하게 한다(#176).
      socket.on("error", () => socket.destroy());
      try {
        const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
        // 다른 컴퓨터가 메인으로 걸어 온 통로. 브라우저 세션이 아니라 등록된 접속 토큰으로 확인한다(#167).
        if (pathname === "/ws/tunnel" && this.federation && !isTunnelSocket(request.socket)) {
          this.federation.acceptTunnel(request, socket, head).catch(() => socket.destroy());
          return;
        }
        if (pathname === "/ws/direct") { this.acceptDirect(request, socket, head); return; }
        if (!["/ws", "/ws/federation"].includes(pathname) || (isTunnelSocket(request.socket) && pathname !== "/ws/federation") || !isSameOrigin(request, publicUrl)) {
          socket.destroy();
          return;
        }
        const session = this.authenticate(request);
        if (!session) {
          socket.destroy();
          return;
        }
        const test = session.temporary && session.user.access_scope === "test_only";
        if (test && (pathname !== "/ws" || !this.testAccess?.scopeOf(session.user) || !this.testAccess.accept(request))) { socket.destroy(); return; }
        const nodeId = pathname === "/ws" ? new URL(request.url!, "http://localhost").searchParams.get("node") : null;
        if (nodeId && (!this.federation || session.user.role !== "admin" || session.temporary || session.serviceTokenId)) {
          socket.destroy();
          return;
        }
        this.server.handleUpgrade(request, socket, head, (webSocket) => nodeId
          ? this.acceptProxy(webSocket, session, nodeId)
          : this.accept(webSocket, session, request.headers["x-forwarded-for"] !== undefined));
      } catch {
        socket.destroy();
      }
    });
  }

  // 터미널 입력·구독·기록 스크롤·세로 리사이즈 요청과, 보는 화면이 없어진 때를 처리할 콜백을 등록한다.
  setTerminalHandlers(
    inputHandler: (chatId: number, data: string, user: AuthUser) => void,
    subscribeHandler: (chatId: number, user: AuthUser, rows?: number) => void,
    scrollHandler?: (chatId: number, lines: number, user: AuthUser) => void,
    resizeHandler?: (chatId: number, rows: number) => void,
    releaseHandler?: (chatId: number) => void,
  ): void {
    this.releaseHandler = releaseHandler;
    this.inputHandler = inputHandler;
    this.subscribeHandler = subscribeHandler;
    this.scrollHandler = scrollHandler;
    this.resizeHandler = resizeHandler;
  }

  // 채팅 옆 브라우저의 구독과 조작을 처리할 콜백을 등록한다(#288).
  setBrowserHandlers(handlers: BrowserHandlers): void { this.browserHandlers = handlers; }

  // 브라우저 장면을 보고 있는 관리자에게 보낸다. 받는 쪽이 밀려 있으면 가장 새 장면만 남겨 두었다가 보낸다.
  // 한 명이라도 다음 장면을 받을 수 있으면 true를 준다.
  browserFrame(chatIds: ReadonlySet<number>, frame: BrowserFrame): boolean {
    let ready = false;
    for (const client of [...this.clients]) {
      const chatId = client.browserChatId;
      if (!chatId || !chatIds.has(chatId) || !this.isUsable(client)) continue;
      const frames = client.frames ??= newFrames();
      frames.latest = frame; if (!frame.still) this.noteFrame(client, frames);
      ready = this.sendLatestFrame(client) || ready;
    }
    return ready;
  }

  // 장면을 받는 화면이 하나라도 있는지. 모두 직접 그리고 있으면 장면을 만들 까닭이 없다(#376).
  framesWanted(chatIds: ReadonlySet<number>): boolean {
    return [...this.clients].some((client) => client.browserChatId && chatIds.has(client.browserChatId) && client.wants !== "none");
  }

  // 기다리던 가장 새 장면을 보내고, 다음 장면도 바로 보낼 수 있으면 true를 준다.
  // 자리가 없으면 자리가 날 때까지 스스로 다시 보고, 나면 다음 장면을 달라고 한다. 그래야 화면이 멈춘 뒤에도 마지막 장면이 간다.
  private sendLatestFrame(client: ClientState): boolean {
    // 장면은 모두 여기로 나가므로 권한도 여기서 본다. 늦게 끊긴 길이나 타이머가 불러도 권한이 끝난 화면에는 보내지 않는다.
    const { frames } = client; if (!frames || client.wants === "none" || !this.clients.has(client) || !this.isUsable(client)) return false;
    const lanes = this.frameLanes(client);
    // 다음 장면을 보낼 길. 보낼 자리가 없으면 없다. 한 번의 판단에는 같은 시각을 쓴다.
    const pick = (): ScreenSocket | undefined => {
      const now = Date.now(); const acked = frames.acked ?? 0;
      // 답을 기다리는 시간은 장면마다 따로 잰다. 하나가 늦었다고 방금 보낸 것까지 받은 것으로 보지 않는다.
      const lost = frames.sent.filter(({ at }) => now - at > FRAME_ACK_MS);
      if (lost.some(({ id }) => id > acked)) frames.window = 1;
      if (lost.length) frames.sent = frames.sent.filter((frame) => !lost.includes(frame));
      // 답이 늦는 장면. 그 길은 신호가 빠져 막힌 것일 수 있어 고르지 않는다.
      const late = frames.base === Infinity ? [] : frames.sent.filter(({ at }) => now - at > lateAnswer(frames.base) + FRAME_STUCK_MS);
      // 뒤에 보낸 장면이 먼저 도착했으면 앞의 것은 그 길만 막힌 것이다. 회선에 줄 선 것으로 세지 않는다.
      // 한 길만 늦으면 다른 길로 가장 새 장면을 한 장 보내 본다. 그것도 늦으면 회선에 줄이 선 것이므로 멈춘다.
      const slow = new Set(late.filter(({ id }) => id > acked).map(({ lane }) => lane)); if (slow.size > 1) return undefined;
      const ahead = frames.sent.filter(({ id, lane }) => id > acked && !slow.has(lane)).length;
      if (ahead >= (frames.latest?.still || slow.size ? 1 : Math.floor(frames.window))) return undefined;
      // 막히지 않은 길 가운데 가장 한가한 길
      const load = (lane: ScreenSocket): number => frames.sent.filter((frame) => frame.lane === lane).length;
      return lanes.filter((lane) => lane.bufferedAmount <= FRAME_BUFFER_BYTES && !late.some((frame) => frame.lane === lane)).sort((a, b) => load(a) - load(b))[0];
    };
    const lane = frames.latest ? pick() : undefined;
    if (frames.latest && lane) {
      const id = frames.next++; frames.lastAt = Date.now(); const { latest } = frames; const { data, ...about } = latest; const head = { chatId: client.browserChatId, id, ...about };
      frames.sent.push({ id, at: Date.now(), still: Boolean(latest.still), lane });
      // 직접 이은 길로는 사진을 그대로 보낸다. 글자로 바꾸면 3분의 1이 커진다.
      const bytes = client.binary && lane instanceof PeerScreen ? pictureOf(latest) : undefined;
      if (frames.note && !latest.still) frames.note.bytes += bytes?.length ?? data.length;
      if (bytes) (lane as PeerScreen).sendFrame(head, bytes); else lane.send(JSON.stringify({ type: "browser_frame", payload: { ...head, data } }));
      frames.last = { id, lane, frame: latest }; frames.latest = null;
    }
    if (pick()) { clearTimeout(frames.retry); frames.retry = undefined; return true; }
    frames.retry ??= setTimeout(() => { frames.retry = undefined; if (client.frames === frames) this.resumeFrames(client); }, FRAME_RETRY_MS);
    frames.retry.unref();
    return false;
  }

  // 끊긴 길로 보낸 것은 답을 기다리지 않는다. 가장 새 장면이 그 길에 있었으면 다시 보낸다. 멎은 페이지는 새 장면을 주지 않아 옛 화면이 남는다.
  private leaveLane(client: ClientState, lane: ScreenSocket): void {
    const { frames } = client; if (!frames) return;
    frames.sent = frames.sent.filter((frame) => frame.lane !== lane);
    if (frames.last?.lane === lane && frames.last.id > (frames.acked ?? 0)) frames.latest ??= frames.last.frame;
    this.resumeFrames(client);
  }

  // 장면을 보낼 수 있는 길. 보조 길은 직접 이은 동안에만 쓴다.
  private frameLanes(client: ClientState): ScreenSocket[] {
    const extra = client.direct && client.binary ? [...client.lanes?.values() ?? []].flatMap(({ screen }) => screen?.readyState === 1 ? [screen] : []) : [];
    return [this.screenSocket(client), ...extra];
  }

  // 만든 장면 수, 보낸 장면 수, 답이 걸린 시간을 모아 남긴다. 느리다는 말이 회선 탓인지 서버 탓인지 가르는 데 쓴다(#366).
  private noteFrame(client: ClientState, frames: ViewerFrames): void {
    const now = Date.now(); const note = frames.note ??= { from: now, to: now, made: 0, waits: [], bytes: 0 };
    // 쉰 시간은 세지 않는다.
    if (now - note.from >= FRAME_NOTE_MS || now - note.to > 1_000) {
      const waits = [...note.waits].sort((a, b) => a - b); const at = (part: number): number => waits[Math.min(waits.length - 1, Math.floor(waits.length * part))] ?? -1;
      if (note.made > 10) log.info("브라우저 장면을 보냈습니다", { chatId: client.browserChatId, seconds: Math.round((note.to - note.from) / 100) / 10, made: note.made, seen: waits.length, answerMs: [at(0), at(0.5), at(0.95)], lanes: this.frameLanes(client).length, window: Math.round(frames.window * 10) / 10, kb: Math.round(note.bytes / 1_024) });
      frames.note = { from: now, to: now, made: 0, waits: [], bytes: 0 };
    }
    frames.note!.made += 1; frames.note!.to = now;
  }

  // 답이 온 시간으로 이어 보낼 장수를 맞춘다. 회선보다 많이 넣으면 앞의 장면들이 줄을 서서 화면이 그만큼 늦게 보인다(#366).
  private paceFrames(frames: NonNullable<ClientState["frames"]>, seen?: { at: number; still: boolean }): void {
    if (!seen || seen.still) return;
    const now = Date.now(); const took = now - seen.at; frames.note?.waits.push(took);
    // 다시 잴 때는 한 장씩만 보낸다. 줄 선 시간이 기준에 섞이면 밀린 상태를 정상으로 안다.
    if (now - frames.basedAt > FRAME_BASE_MS && frames.base !== Infinity) { frames.before = { window: frames.window, late: lateAnswer(frames.base) }; frames.window = 1; frames.base = Infinity; frames.basedAt = now; }
    if (frames.base === Infinity && seen.at < frames.basedAt) return;
    if (took <= frames.base) { frames.base = took; frames.basedAt = now; }
    // 다시 재느라 잠깐 줄인 것은 되돌린다. 그사이 회선이 느려졌으면 한 장부터 다시 늘린다.
    if (frames.before) { if (took <= frames.before.late) frames.window = frames.before.window; frames.before = undefined; frames.seen = 0; frames.low = Infinity; }
    const late = lateAnswer(frames.base);
    if (took <= late) frames.window = Math.min(FRAME_WINDOW, frames.window + 1 / Math.floor(frames.window));
    frames.low = Math.min(frames.low ?? Infinity, took); frames.seen = (frames.seen ?? 0) + 1;
    if (frames.seen < FRAME_ROUND) return;
    // 가장 빠른 답까지 늦었으면 흔들림이 아니라 앞의 장면이 줄을 선 것이다.
    if (frames.low > late) frames.window = Math.max(1, frames.low > late * 2 ? Math.floor(frames.window / 2) : Math.floor(frames.window) - 1);
    frames.seen = 0; frames.low = Infinity;
  }

  // 자리가 났으면 밀린 장면을 보내고 다음 장면을 달라고 한다.
  private resumeFrames(client: ClientState): void {
    if (client.browserChatId && this.sendLatestFrame(client)) this.browserHandlers?.frameSeen(client.browserChatId);
  }

  // 보던 화면이 바뀌면 앞서 보낸 장면의 답은 오지 않는다. 늦게 온 답은 번호가 달라 세지 않는다.
  private resetFrames(client: ClientState): void {
    if (!client.frames) return;
    clearTimeout(client.frames.retry);
    client.frames = { ...client.frames, sent: [], last: undefined, latest: null, retry: undefined };
  }

  // 채팅 옆 터미널의 구독과 입력을 처리할 콜백을 등록한다(#313).
  setShellHandlers(handlers: ShellHandlers): void { this.shellHandlers = handlers; }

  // 터미널 출력을 그 터미널을 보고 있는 관리자 화면 하나에 보내고, 아직 나가지 못한 양을 돌려준다.
  shellOutput(viewer: object, shellId: string, payload: { data: string; cols: number; rows: number }): number {
    const client = viewer as ClientState;
    if (!this.clients.has(client) || client.shellId !== shellId || !this.isUsable(client)) return 0;
    const socket = this.screenSocket(client);
    socket.send(JSON.stringify({ type: "shell_output", payload: { shellId, ...payload } }));
    return socket.bufferedAmount;
  }

  shellBacklog(viewer: object): number { return this.screenSocket(viewer as ClientState).bufferedAmount; }

  // 터미널 목록과 승인 요청을 관리자에게만 보낸다.
  shellState(payload: ShellState): void { this.sendToAdmins("shell_state", payload); }

  // 채팅의 AI가 휴대폰을 쓰는지와 승인 요청(#372)
  phoneState(payload: PhoneState): void { this.sendToAdmins("phone_state", payload); }

  // 열린 주소와 승인 요청이 실려 있어 관리자에게만 보낸다.
  // 이 브라우저를 직접 그리는 화면들
  private mirrorViewers(chatIds: ReadonlySet<number>): MirrorViewer[] {
    return [...this.clients].flatMap((client) => client.mirror && client.browserChatId && chatIds.has(client.browserChatId) && this.isUsable(client) ? [client.mirror] : []);
  }

  // 직접 그리는 화면에 바뀐 것을 보낸다(#376). 번호는 화면마다 따로 매겨, 건너뛴 화면이 스스로 알아차리게 한다.
  browserMirror(chatIds: ReadonlySet<number>, body: MirrorBody, audience: MirrorAudience): void {
    for (const viewer of this.mirrorViewers(chatIds)) viewer.send(body, audience);
  }

  // 다음 묶음을 바로 받을 수 있는 화면이 하나라도 있는지. 느린 화면의 것은 그 화면의 줄에 쌓인다.
  mirrorRoom(chatIds: ReadonlySet<number>): boolean { return this.mirrorViewers(chatIds).some((viewer) => viewer.ready); }

  // 직접 그리기를 켜고 끄는 것과 받았다는 답을 처리한다.
  private handleMirrorMessage(client: ClientState, chatId: number, message: Record<string, unknown>): void {
    if (message.type === "browser_mirror") {
      client.mirror = message.on === true ? new MirrorViewer(chatId, (text) => this.screenSocket(client).send(text)) : undefined;
      if (client.mirror || ![...this.clients].some((other) => other.browserChatId === chatId && other.mirror)) this.browserHandlers?.mirror(chatId, Boolean(client.mirror));
    }
    if (message.type === "browser_mirror_ack" && client.mirror) {
      // 느리거나 앱을 뒤로 보내 변화를 버렸던 화면이 돌아왔다. 그 화면에만 처음부터 준다.
      if (client.mirror.seen(Number(message.id))) this.browserHandlers?.mirror(chatId, true); else this.browserHandlers?.mirrorSeen(chatId);
    }
    if (message.type === "browser_shot" && client.mirror && typeof message.page === "string" && Array.isArray(message.nodes)) {
      const nodes = message.nodes.filter((node) => Number.isInteger(node)).slice(0, 20); const { mirror } = client;
      if (nodes.length) this.browserHandlers?.shot(chatId, message.page, nodes, (shot) => { if (this.clients.has(client) && client.mirror === mirror && this.isUsable(client)) mirror.shot(shot, message.blank === true); });
    }
    if (message.type === "browser_frames" && (message.want === "all" || message.want === "none")) {
      const before = client.wants ?? "all"; client.wants = message.want;
      if (before === "none" && client.wants !== "none") { this.resetFrames(client); this.browserHandlers?.reframe(chatId, true); }
      else if (before !== "none" && client.wants === "none") this.browserHandlers?.reframe(chatId, false);
    }
  }

  browserState(payload: BrowserState): void {
    this.sendToAdmins("browser_state", payload);
    for (const client of [...this.clients]) if (client.test?.projectId === payload.projectId && !client.waiting && this.isUsable(client)) client.socket.send(JSON.stringify({ type: "browser_state", payload }));
  }

  // 실기기 시험 계정이 쓸 수 있는 범위를 알려 줄 곳을 등록한다(#371).
  setTestAccess(access: Pick<TestAccessService, "scopeOf" | "accept" | "opened">): void { this.testAccess = access; }

  private sendToAdmins(type: string, payload: unknown): void {
    const encoded = JSON.stringify({ type, payload });
    for (const client of [...this.clients]) {
      if (!client.proxyNodeId && !client.temporary && client.user.role === "admin" && this.isUsable(client)) client.socket.send(encoded);
    }
  }

  // CLI 인증 터미널의 입력과 구독 콜백을 등록한다.
  setAuthTerminalHandlers(
    inputHandler: (provider: string, data: string, user: AuthUser) => void,
    subscribeHandler: (provider: string, user: AuthUser) => void,
  ): void {
    this.authInputHandler = inputHandler;
    this.authSubscribeHandler = subscribeHandler;
  }

  // 모든 로그인 클라이언트에 애플리케이션 이벤트를 전송한다.
  // skipTemporary는 일회용 코드로 만든 임시 세션과 테스트 전용 계정을 제외한다. 승인 요청처럼 payload에 도구 이름과
  // 인자가 실리는 이벤트는 HTTP GET을 막아도 이 채널로 그대로 새기 때문에 같이 닫아야 한다.
  broadcast(type: string, payload: unknown, options?: { skipTemporary?: boolean }): void {
    const encoded = JSON.stringify({ type, payload });
    let limited: string | null | undefined;
    for (const client of [...this.clients]) {
      if (client.proxyNodeId || client.test) continue;
      if (client.temporary || client.user.access_scope === "test_only") {
        if (limited === undefined) limited = options?.skipTemporary ? null : this.limitedMessage(type, payload);
        if (limited !== null && this.isUsable(client)) client.socket.send(limited);
        continue;
      }
      if (this.isUsable(client)) client.socket.send(encoded);
    }
  }

  // 손님에게 보낼 이벤트. 맡긴 작업처럼 목록에 없는 채팅의 이벤트는 보내지 않고, 자원 정보에서는 프로세스를 뺀다.
  private limitedMessage(type: string, payload: unknown): string | null {
    const chatId = (payload as { chatId?: unknown } | null | undefined)?.chatId;
    if (typeof chatId === "number") {
      const chat = this.database.prepare("SELECT origin FROM chats WHERE id = ?").get(chatId) as { origin: string } | undefined;
      // 이미 지운 채팅은 번호만 담긴 삭제 알림만 보낸다.
      if (chat ? chat.origin !== "user" : type !== "chat_deleted") return null;
    }
    return JSON.stringify({ type, payload: type === "system_metrics" ? withoutProcesses(payload as SystemSnapshot) : payload });
  }

  // 특정 채팅 터미널을 구독한 클라이언트에 출력 데이터를 보낸다. 줄 수가 다른 화면이 따라 그리게 크기도 싣는다(#358).
  terminal(chatId: number, data: string, rows?: number): void {
    const encoded = JSON.stringify({ type: "terminal_output", payload: { chatId, data, rows } });
    for (const client of [...this.clients]) {
      if (client.terminalChatId === chatId && this.isUsable(client)) this.screenSocket(client).send(encoded);
    }
  }

  // 선택한 CLI 인증 터미널을 구독한 관리자에게만 출력 데이터를 보낸다.
  authTerminal(provider: string, data: string): void {
    const encoded = JSON.stringify({ type: "auth_terminal_output", payload: { provider, data } });
    for (const client of [...this.clients]) {
      if (client.authProvider === provider && this.isUsable(client)) client.socket.send(encoded);
    }
  }

  // 종료 시 열린 실시간 연결과 업그레이드 서버를 닫는다. 승격된 WebSocket 소켓이 남아 있으면 http 서버의
  // close 콜백이 끝내 호출되지 않아 프로세스가 종료되지 못하므로, 정상 종료 핸드셰이크를 기다리지 않고 바로 끊는다.
  close(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.authTimer) clearInterval(this.authTimer);
    for (const client of this.clients) { client.socket.terminate(); this.stopDirect(client, "서버가 종료됐습니다."); }
    this.clients.clear();
    this.server.close();
  }

  // 살아있는 클라이언트에는 ping을 보내고, 정해진 시간 동안 아무 응답도 없는 연결은 끊어 정리한다.
  // 죽은 연결을 계속 들고 있으면 broadcast가 허공에 나가고, 클라이언트도 자기가 끊긴 걸 모른다.
  private sweepHeartbeat(): void {
    const now = Date.now();
    for (const client of [...this.clients]) {
      if (client.socket.readyState !== WebSocket.OPEN) {
        this.clients.delete(client);
        continue;
      }
      if (now >= client.sessionExpiresAt) {
        this.clients.delete(client);
        client.socket.terminate();
        continue;
      }
      if (now - client.lastSeenAt > this.heartbeatTimeoutMs) {
        // 정상 종료 핸드셰이크를 기다리면 이미 끊긴 연결에서는 끝내 완료되지 않으므로 바로 끊는다.
        this.clients.delete(client);
        client.socket.terminate();
        continue;
      }
      try {
        client.socket.send(JSON.stringify({ type: "ping", payload: { at: now } }));
      } catch {
        // 전송 실패 자체가 죽은 연결이라는 신호다. 다음 주기의 타임아웃에서 정리된다.
      }
    }
  }

  // 권한이 없어진 연결을 끊는다. 주기마다 부르고, 권한을 줄이거나 연결을 해제한 쪽은 바로 부른다.
  sweepAuthorization(): void {
    const off = [...this.clients].some((client) => client.peer) && !this.peers?.settings.enabled;
    for (const client of [...this.clients]) {
      this.isUsable(client, true);
      // 설정에서 직접 연결을 끄면 이미 이은 것도 닫는다(#367).
      if (off && client.peer) this.peers?.transport.drop(client.peer, "직접 연결을 껐습니다.");
    }
  }

  // 세션 Cookie로 WebSocket 요청 사용자를 확인한다.
  private authenticate(request: IncomingMessage): AuthenticatedSocketSession | null {
    if (new URL(request.url ?? "/", "http://localhost").pathname === "/ws/federation") {
      const authorization = request.headers.authorization;
      if (!authorization?.startsWith("Bearer ")) return null;
      const token = authorization.slice(7);
      if (token.length < 32 || token.length > 256) return null;
      const row = this.database.prepare(`SELECT t.id AS token_id, u.id, u.username, u.role, u.access_scope,
        u.last_project_id, u.last_chat_id, u.chat_view_mode FROM federation_agent_tokens t JOIN users u ON u.id = t.created_by
        WHERE t.token_hash = ? AND t.access = 'full' AND t.revoked_at IS NULL AND u.role = 'admin' AND u.temporary_expires_at IS NULL`)
        .get(hashToken(token)) as (AuthUser & { token_id: string }) | undefined;
      return row ? { user: row, expiresAt: Infinity, temporary: false, sessionId: -1, mobileTrustedDeviceId: null, networkAccessAllowed: 1, serviceTokenId: row.token_id } : null;
    }
    const cookies = parseCookies(request.headers.cookie);
    const token = cookies.web_agent_manager_session ?? cookies.myagent_session;
    if (!token) return null;
    const row = this.database.prepare(`
      SELECT u.id, u.username, u.role, u.access_scope, s.id AS session_id, s.expires_at, s.mobile_trusted_device_id,
        s.network_access_allowed, d.active AS mobile_device_active, u.temporary_expires_at FROM web_sessions s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN mobile_trusted_devices d ON d.id = s.mobile_trusted_device_id AND d.user_id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > datetime('now')
        AND COALESCE(s.last_seen_at, s.created_at) > datetime('now', ?)
        AND (u.temporary_expires_at IS NULL OR u.temporary_expires_at > datetime('now'))
    `).get(hashToken(token), `-${this.idleMinutes} minutes`) as (AuthUser & { session_id: number; expires_at: string; temporary_expires_at: string | null; mobile_trusted_device_id: string | null; network_access_allowed: number; mobile_device_active: number | null }) | undefined;
    if (!row) return null;
    if (row.mobile_trusted_device_id !== null && row.mobile_device_active !== 1) return null;
    const expiresAt = Date.parse(`${row.expires_at.replace(" ", "T")}Z`);
    if (!Number.isFinite(expiresAt)) return null;
    return { user: row, expiresAt, temporary: row.temporary_expires_at !== null, sessionId: Number(row.session_id), mobileTrustedDeviceId: row.mobile_trusted_device_id, networkAccessAllowed: row.network_access_allowed };
  }

  // 새 WebSocket 클라이언트와 메시지 핸들러를 등록한다.
  private accept(socket: WebSocket, session: AuthenticatedSocketSession, forwarded = false): void {
    const user = session.user;
    const client: ClientState = { socket, relayed: forwarded || Boolean(session.serviceTokenId), user, terminalChatId: null, authProvider: null, lastSeenAt: Date.now(), sessionExpiresAt: session.expiresAt, temporary: session.temporary, sessionId: session.sessionId, mobileTrustedDeviceId: session.mobileTrustedDeviceId, networkAccessAllowed: session.networkAccessAllowed, lastAuthValidatedAt: Date.now(), lastActivityPersistedAt: Date.now(), serviceTokenId: session.serviceTokenId };
    if (session.temporary && user.access_scope === "test_only") {
      client.test = this.testAccess?.scopeOf(user) ?? undefined;
      client.waiting = [];
      void Promise.resolve(this.testAccess?.opened(user.id, socket)).then((mine) => {
        const messages = client.waiting ?? []; client.waiting = undefined;
        if (!mine) { socket.terminate(); return; }
        for (const message of messages) client.receive?.(message, false);
      });
    }
    this.clients.add(client);
    // 처리기가 없으면 잘못된 프레임 하나가 처리되지 않은 예외가 된다(#176).
    socket.on("error", () => socket.terminate());
    socket.on("close", () => { this.clients.delete(client); client.ticket = undefined; this.stopDirect(client, "원래 연결이 끊겼습니다."); this.releaseTerminal(client); this.releaseBrowser(client); this.releaseShell(client); });
    // 브라우저가 프로토콜 ping에 자동으로 답하는 pong도 생존 신호로 받는다.
    socket.on("pong", () => { client.lastSeenAt = Date.now(); });
    client.receive = (raw, direct) => {
      if (!this.isUsable(client, true)) return;
      // 어떤 메시지든 도착했다면 연결은 살아있다.
      client.lastSeenAt = Date.now();
      if (!client.serviceTokenId && client.lastSeenAt - client.lastActivityPersistedAt >= this.activityPersistIntervalMs) {
        this.database.prepare("UPDATE web_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?").run(client.sessionId);
        client.lastActivityPersistedAt = client.lastSeenAt;
      }
      try {
        const message = JSON.parse(raw.toString()) as { type?: string; chatId?: number; provider?: string; data?: string; lines?: number; rows?: number; cols?: number; shellId?: string; idleMs?: number };
        // 화면 번호는 기다리지 않고 받는다. 같은 화면이 다시 붙은 것이면 앞의 연결을 바로 닫아 이어 쓴다. 나머지는 차례를 기다린다.
        if (client.waiting && message.type !== "screen_id") { if (client.waiting.length < 100) client.waiting.push(raw); return; }
        if (message.type === "screen_id") { if (!direct) this.replaceScreen(client, (message as { id?: unknown }).id); return; }
        if (/^direct_/.test(message.type ?? "")) { if (!direct) this.prepareDirect(client, message as { type: string; sdp?: string; why?: string; lane?: unknown; attempt?: unknown }); return; }
        // 지름길로 옮긴 뒤 원래 연결로 늦게 온 터미널 요청은 옮기기 전의 것이다.
        if (direct ? !DIRECT_MESSAGE.test(message.type ?? "") : client.direct && DIRECT_MESSAGE.test(message.type ?? "")) return;
        // 클라이언트가 우리 ping에 답한 것. 위에서 이미 생존 시각을 갱신했으므로 더 할 일이 없다.
        if (message.type === "pong") return;
        // 클라이언트가 먼저 살아있는지 물어보는 경우엔 즉시 답해 준다.
        if (message.type === "ping") {
          socket.send(JSON.stringify({ type: "pong", payload: { at: Date.now() } }));
          return;
        }
        if (message.type === "subscribe_terminal" && Number.isInteger(message.chatId)) {
          if (user.role !== "admin") {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 터미널을 구독할 수 있습니다." } }));
            return;
          }
          if (client.terminalChatId !== message.chatId) this.releaseTerminal(client);
          client.terminalChatId = message.chatId!;
          client.terminalRows = Number.isInteger(message.rows) ? message.rows : undefined;
          this.markTerminalUse(client, message.idleMs);
          this.subscribeHandler?.(message.chatId!, user, this.latestTerminalViewer(message.chatId!)?.terminalRows);
        }
        if (message.type === "unsubscribe_terminal" && client.terminalChatId === message.chatId) this.releaseTerminal(client);
        if (message.type === "terminal_input" && Number.isInteger(message.chatId) && typeof message.data === "string") {
          if (user.role !== "admin") {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 터미널에 입력할 수 있습니다." } }));
            return;
          }
          if (!TERMINAL_REPLY.test(message.data)) this.useTerminal(client, message.chatId!);
          this.inputHandler?.(message.chatId!, message.data, user);
        }
        // 기록 스크롤은 화면을 되짚어 보는 읽기 동작이지만 결국 그 채팅의 tmux pane을 움직이므로
        // 입력과 같은 관리자 권한을 요구한다.
        if (message.type === "terminal_scroll" && Number.isInteger(message.chatId) && Number.isFinite(message.lines)) {
          if (user.role !== "admin") {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 터미널을 조작할 수 있습니다." } }));
            return;
          }
          this.useTerminal(client, message.chatId!);
          this.scrollHandler?.(message.chatId!, message.lines!, user);
        }
        // 세로 리사이즈도 공유 tmux pane의 상태를 바꾸므로 터미널 입력과 같은 관리자 권한을 요구한다.
        if (message.type === "terminal_resize" && Number.isInteger(message.chatId) && Number.isInteger(message.rows)) {
          if (user.role !== "admin") {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 터미널을 조작할 수 있습니다." } }));
            return;
          }
          if (client.terminalChatId !== message.chatId) return;
          client.terminalRows = message.rows!;
          this.markTerminalUse(client, message.idleMs);
          // 다른 화면을 쓰는 중이면 그 줄 수로 다시 그려 준다.
          this.resizeHandler?.(message.chatId!, this.latestTerminalViewer(message.chatId!)!.terminalRows!);
        }
        if (message.type?.startsWith("browser_") && Number.isInteger(message.chatId)) {
          if ((user.role !== "admin" || client.temporary) && client.test?.chatId !== message.chatId) {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 브라우저를 쓸 수 있습니다." } }));
            return;
          }
          this.handleBrowserMessage(client, message.chatId!, message as Record<string, unknown>);
          return;
        }
        if (message.type?.startsWith("shell_") && typeof message.shellId === "string") {
          if (user.role !== "admin" || client.temporary) {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 터미널을 쓸 수 있습니다." } }));
            return;
          }
          this.handleShellMessage(client, message.shellId, message);
          return;
        }
        if (message.type === "subscribe_auth_terminal" && typeof message.provider === "string") {
          if (user.role !== "admin") {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 인증 터미널을 구독할 수 있습니다." } }));
            return;
          }
          // 인증 창은 채팅 터미널 위에 뜬다. 여기서 채팅 구독을 끊으면 창을 닫은 뒤 화면이 멈춘다(#286).
          client.authProvider = message.provider;
          this.authSubscribeHandler?.(message.provider, user);
        }
        if (message.type === "unsubscribe_auth_terminal" && client.authProvider === message.provider) client.authProvider = null;
        if (message.type === "auth_terminal_input" && typeof message.provider === "string" && typeof message.data === "string") {
          if (user.role !== "admin") {
            socket.send(JSON.stringify({ type: "error", payload: { message: "관리자만 인증 터미널에 입력할 수 있습니다." } }));
            return;
          }
          if (this.needsReauthentication(client, message)) return;
          this.authInputHandler?.(message.provider, message.data, user);
        }
      } catch {
        socket.send(JSON.stringify({ type: "error", payload: { message: "잘못된 실시간 요청입니다." } }));
      }
    };
    socket.on("message", (raw) => client.receive!(raw, false));
  }

  // 휴대폰과 일반 브라우저도 서버와 직접 이을 수 있게 한다(#367).
  enablePeers(transport: DirectTransport, settings: DirectLinkSettings, stun = stunServers()): void { this.peers = { transport, settings, stun }; }

  // 터미널과 브라우저의 장면을 보낼 연결
  private screenSocket(client: ClientState): ScreenSocket { return client.direct ?? client.socket; }

  // 서버와 직접 이을 수 있는 화면인지. 시험 계정도 실제와 같은 길로 시험한다(#371).
  private mayPeer(client: ClientState): boolean { return Boolean(client.test) || (client.user.role === "admin" && !client.temporary); }

  // 화면이 더 빠른 길로 옮기게 돕는다. 이 컴퓨터의 앱이면 바로 붙을 표를 주고(#331), 아니면 WebRTC로 직접 잇는다(#367).
  // 권한은 원래 연결의 것을 그대로 쓰고, 원래 연결이 끊기면 함께 끊긴다.
  private prepareDirect(client: ClientState, message: { type: string; sdp?: string; why?: string; lane?: unknown; attempt?: unknown }): void {
    const { type } = message;
    if (type === "direct_request") {
      const peer = client.relayed && this.mayPeer(client) && Boolean(this.peers?.settings.enabled);
      if (!client.serviceTokenId && !peer) return;
      if (client.serviceTokenId) client.ticket = { value: crypto.randomBytes(32).toString("base64url"), expiresAt: Date.now() + TICKET_LIFE_MS };
      const port = client.serviceTokenId ? (this.httpServer.address() as AddressInfo).port : 0;
      client.socket.send(JSON.stringify({ type: "direct_offer", payload: { port, ticket: client.ticket?.value ?? "", peer } }));
      return;
    }
    if (type === "direct_peer") { void this.startPeer(client); return; }
    if (type === "direct_answer") {
      if (client.peer) try { this.peers?.transport.answer(client.peer, message.sdp ?? ""); } catch { this.stopDirect(client, "화면이 보낸 접속 정보를 읽지 못했습니다."); }
      return;
    }
    if (type === "direct_lane") { void this.startLane(client, message.lane, message.attempt); return; }
    if (type === "direct_lane_answer") {
      const lane = client.lanes?.get(String(message.lane));
      // 앞 시도의 답은 지금의 길에 쓰지 않는다. 옛 화면은 번호를 보내지 않는다.
      if (lane && lane.attempt === message.attempt) try { this.peers?.transport.answer(lane.link, message.sdp ?? ""); } catch { this.peers?.transport.drop(lane.link); }
      return;
    }
    if (type === "direct_stop") { this.stopDirect(client, DIRECT_ENDS[message.why ?? ""] ?? "화면이 닫았습니다."); return; }
    // 원래 연결로 먼저 보낸 입력이 모두 처리된 뒤에 옮겨야 글자의 순서가 바뀌지 않는다.
    if (type !== "direct_start" || client.directWaiting?.readyState !== WebSocket.OPEN) return;
    client.direct = client.directWaiting;
    client.directWaiting = undefined;
    client.directSince = Date.now();
    this.forgetPace(client);
    client.direct.send(JSON.stringify({ type: "direct_ready" }));
  }

  // 화면과 직접 이을 접속 정보를 만들어 보내고, 이어지면 통로를 하나 연다.
  private async startPeer(client: ClientState): Promise<void> {
    if (!this.peers?.settings.enabled || !client.relayed || !this.mayPeer(client)) return;
    const { transport, stun } = this.peers;
    this.stopDirect(client, "새로 잇습니다.");
    const link = client.peer = crypto.randomUUID();
    const timer = setTimeout(() => transport.drop(link, "직접 연결할 길을 찾지 못했습니다."), PEER_OPEN_MS);
    timer.unref();
    const current = (): boolean => client.peer === link && this.clients.has(client);
    try {
      const sdp = await transport.start(link, {
        opened: (via) => {
          clearTimeout(timer);
          if (!current()) return transport.drop(link);
          transport.openStream(link).then((stream) => {
            const direct = new PeerScreen(stream);
            direct.on("close", () => transport.drop(link));
            if (!current()) { direct.terminate(); return; }
            log.info("화면과 직접 연결했습니다", { via });
            this.attachDirect(client, direct);
            direct.send(JSON.stringify({ type: "direct_open" }));
          }, () => transport.drop(link));
        },
        closed: (reason) => {
          clearTimeout(timer);
          if (client.peer !== link) return;
          this.stopDirect(client, reason);
          if (client.socket.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify({ type: "direct_gone" }));
        },
        stream: (stream) => stream.destroy(),
      }, stun, undefined, PEER_WINDOW_BYTES);
      if (current()) client.socket.send(JSON.stringify({ type: "direct_sdp", payload: { sdp, stun } }));
      else transport.drop(link);
    } catch (error) { clearTimeout(timer); log.info("화면과 직접 연결하지 못했습니다", { reason: error instanceof Error ? error.message : String(error) }); }
  }

  // 이미 직접 이은 화면에 장면만 나르는 길을 하나 더 연다. 열리지 않거나 끊기면 남은 길로 보낸다.
  private async startLane(client: ClientState, name: unknown, attempt: unknown): Promise<void> {
    const lanes = client.lanes ??= new Map();
    if (!this.peers?.settings.enabled || !client.peer || !client.direct || typeof name !== "string" || !/^\d$/.test(name)) return;
    // 화면이 새로 청한 것은 앞의 길이 끊긴 것을 먼저 안 것이다. 여기에 남은 앞의 길을 놓고 새로 연다. 옛 화면은 시도 번호가 없다.
    const before = lanes.get(name); if (before && (attempt === undefined || before.attempt === attempt)) return;
    if (before) { lanes.delete(name); if (before.screen) this.leaveLane(client, before.screen); this.peers.transport.drop(before.link); }
    if (lanes.size >= MAX_LANES) return;
    const { transport, stun } = this.peers; const lane: Lane = { link: crypto.randomUUID(), ...(typeof attempt === "number" ? { attempt } : {}) }; const { link } = lane; lanes.set(name, lane);
    const current = (): boolean => client.lanes?.get(name) === lane && this.clients.has(client);
    const timer = setTimeout(() => transport.drop(link), PEER_OPEN_MS); timer.unref();
    const gone = (): void => {
      clearTimeout(timer); if (client.lanes?.get(name) !== lane) return;
      client.lanes.delete(name); if (lane.screen) this.leaveLane(client, lane.screen);
    };
    try {
      const sdp = await transport.start(link, {
        opened: () => {
          clearTimeout(timer); if (!current()) return transport.drop(link);
          transport.openStream(link).then((stream) => {
            const screen = new PeerScreen(stream); screen.on("close", () => transport.drop(link));
            if (!current()) { screen.terminate(); return; }
            screen.send(JSON.stringify({ type: "direct_open" })); lane.screen = screen;
          }, () => transport.drop(link));
        },
        closed: gone, stream: (stream) => stream.destroy(),
      }, stun, undefined, PEER_WINDOW_BYTES);
      if (current()) client.socket.send(JSON.stringify({ type: "direct_lane_sdp", payload: { lane: name, attempt: lane.attempt, sdp, stun } })); else transport.drop(link);
    } catch { gone(); }
  }

  // 옮길 연결을 받아 둔다. 화면이 옮기겠다고 할 때까지는 원래 연결을 쓴다.
  private attachDirect(client: ClientState, direct: ScreenSocket & { on(event: "message", listener: (raw: RawData) => void): unknown; on(event: "close", listener: () => void): unknown }): void {
    client.directWaiting?.terminate();
    client.directWaiting = direct;
    direct.on("message", (raw) => { if (client.direct === direct) client.receive!(raw, true); });
    direct.on("close", () => {
      if (client.directWaiting === direct) client.directWaiting = undefined;
      if (client.direct === direct) { client.direct = undefined; this.dropFinger(client); this.forgetPace(client); }
    });
  }

  // 직접 연결을 모두 닫고 원래 연결로 돌아간다.
  private stopDirect(client: ClientState, reason: string): void {
    const { peer, direct, directWaiting, directSince, lanes } = client;
    client.lanes = undefined; for (const { link } of lanes?.values() ?? []) this.peers?.transport.drop(link);
    client.peer = client.direct = client.directWaiting = client.directSince = undefined;
    if (peer) log.info(directSince ? "화면이 원래 연결을 씁니다" : "화면과 직접 연결하지 못했습니다", { reason, seconds: directSince && Math.round((Date.now() - directSince) / 1000) });
    direct?.terminate(); directWaiting?.terminate();
    if (direct) { this.dropFinger(client); this.forgetPace(client); }
    if (peer) this.peers?.transport.drop(peer);
  }

  // 회선이 바뀌어 다시 붙은 화면이면 앞의 연결을 바로 닫는다. 두면 하트비트가 알아챌 때까지 1분쯤 옛 화면에도 장면을 보낸다(#378).
  private replaceScreen(client: ClientState, id: unknown): void {
    if (typeof id !== "string" || !/^[\w-]{16,64}$/.test(id)) return;
    client.screenId = id;
    for (const other of [...this.clients]) {
      if (other === client || other.screenId !== id || other.sessionId !== client.sessionId || other.serviceTokenId !== client.serviceTokenId) continue;
      this.clients.delete(other); other.socket.terminate();
    }
  }

  // 길이 바뀌면 앞의 길에서 잰 속도와 답을 버린다. 번호는 이어서 센다. 앞의 길에 남은 장면이 늦게 닿아도 화면이 새 장면을 옛것으로 보지 않는다.
  private forgetPace(client: ClientState): void { clearTimeout(client.frames?.retry); client.frames = client.frames && newFrames(client.frames.next); }

  // 같은 컴퓨터의 앱이 표를 들고 직접 붙는다. 쿠키를 쓰지 않으므로 다른 사이트가 대신 붙을 수 없다.
  private acceptDirect(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const ticket = new URL(request.url!, "http://localhost").searchParams.get("ticket") ?? "";
    const local = !isTunnelSocket(request.socket) && /^(?:::ffff:)?127\.|^::1$/.test(request.socket.remoteAddress ?? "") && request.headers["x-forwarded-for"] === undefined;
    const client = local ? [...this.clients].find((item) => item.ticket && item.ticket.expiresAt > Date.now() && timingSafeEqualString(item.ticket.value, ticket)) : undefined;
    if (!client || !this.isUsable(client, true)) { socket.destroy(); return; }
    client.ticket = undefined;
    this.server.handleUpgrade(request, socket, head, (direct) => {
      if (!this.clients.has(client)) { direct.terminate(); return; }
      direct.on("error", () => direct.terminate());
      this.attachDirect(client, direct);
    });
  }

  // 브라우저 보기·조작 요청을 나눠 처리한다. 보고 있는 화면의 조작만 받는다.
  private handleBrowserMessage(client: ClientState, chatId: number, message: Record<string, unknown>): void {
    if (message.type === "browser_view") {
      if (client.browserChatId !== chatId) this.releaseBrowser(client);
      client.browserChatId = chatId; client.binary = (message as { binary?: unknown }).binary === true;
      this.resetFrames(client);
      this.browserHandlers?.view(chatId, { width: Number(message.width), height: Number(message.height), scale: Number(message.scale), touch: message.touch === "phone" || message.touch === "tablet" ? message.touch : null });
    }
    if (client.browserChatId !== chatId) return;
    if (message.type === "browser_leave") this.releaseBrowser(client);
    if (message.type === "browser_ack" && client.frames) {
      // 옛 화면은 번호 없이 답한다. 그때는 가장 먼저 보낸 것으로 본다.
      const { frames } = client; const seen = frames.sent.find((frame) => typeof message.id !== "number" || frame.id === message.id);
      if (seen) {
        // 뒤의 장면보다 늦게 온 답은 그 길만 막힌 것이라 회선의 속도로 보지 않는다.
        if (seen.id > (frames.acked ?? 0)) { this.paceFrames(frames, seen); frames.acked = seen.id; }
        frames.sent = frames.sent.filter((frame) => frame !== seen && (frame.lane !== seen.lane || frame.id > seen.id));
      }
      this.resumeFrames(client);
    }
    this.handleMirrorMessage(client, chatId, message);
    if (message.type === "browser_input") {
      const input = parseBrowserInput(message.input);
      // 한 화면의 손가락은 하나다. 새로 대면 앞의 것은 끝난 것이다.
      if (input?.kind === "touch") { if (input.type === "start") { this.dropFinger(client); client.finger = input.id; } else if (input.type !== "move" && client.finger === input.id) client.finger = undefined; }
      if (input) this.browserHandlers?.input(chatId, input);
    }
  }

  // 채팅 옆 터미널의 보기·입력 요청을 나눠 처리한다. 보고 있는 터미널의 입력만 받는다.
  private handleShellMessage(client: ClientState, shellId: string, message: { type?: string; data?: string; lines?: number; rows?: number; cols?: number }): void {
    if (message.type === "shell_view") {
      if (client.shellId !== shellId) this.releaseShell(client);
      client.shellId = shellId;
      this.shellHandlers?.view(shellId, client, message.cols, message.rows);
      return;
    }
    if (client.shellId !== shellId) return;
    if (message.type === "shell_leave") this.releaseShell(client);
    if (message.type === "shell_input" && typeof message.data === "string") this.shellHandlers?.input(shellId, client, message.data);
    if (message.type === "shell_scroll" && Number.isFinite(message.lines)) this.shellHandlers?.scroll(shellId, client, message.lines!);
    if (message.type === "shell_resize") this.shellHandlers?.resize(shellId, client, message.cols, message.rows);
  }

  // 이 화면이 보던 터미널을 놓는다.
  private releaseShell(client: ClientState): void {
    const { shellId } = client;
    client.shellId = null;
    if (shellId) this.shellHandlers?.unview(shellId, client);
  }

  // 화면이 나가거나 길이 끊기면 뗐다는 말이 오지 않을 수 있으므로 대고 있던 손가락을 거둔다.
  private dropFinger(client: ClientState): void {
    const { finger: id, browserChatId } = client; client.finger = undefined;
    if (id && browserChatId) this.browserHandlers?.input(browserChatId, { kind: "touch", type: "cancel", id, page: "", x: 0, y: 0, t: 0 });
  }

  // 이 화면이 보던 브라우저를 놓는다. 다른 화면도 보고 있지 않을 때만 알린다.
  private releaseBrowser(client: ClientState): void {
    this.dropFinger(client);
    const chatId = client.browserChatId;
    client.browserChatId = null;
    const mirrored = client.mirror; client.mirror = undefined; client.wants = undefined;
    this.resetFrames(client);
    if (chatId && mirrored && ![...this.clients].some((other) => other.browserChatId === chatId && other.mirror)) this.browserHandlers?.mirror(chatId, false);
    if (!chatId) return;
    if ([...this.clients].some((other) => other !== client && other.browserChatId === chatId)) this.browserHandlers?.reframe(chatId, false); else this.browserHandlers?.unview(chatId);
  }

  // 이 채팅의 터미널을 보는 화면 가운데 마지막으로 쓴 화면. 터미널은 이 화면의 줄 수를 따른다(#358).
  private latestTerminalViewer(chatId: number): ClientState | undefined {
    let latest: ClientState | undefined;
    for (const client of this.clients) {
      if (client.terminalChatId === chatId && client.terminalRows && (!latest || (client.terminalUsedAt ?? 0) > (latest.terminalUsedAt ?? 0))) latest = client;
    }
    return latest;
  }

  // 사람이 이 화면을 마지막으로 쓴 때를 적는다. 화면은 쓴 지 얼마나 됐는지(idleMs)를 보내므로, 저절로 다시 연결되거나
  // 크기를 다시 잰 것만으로 다른 기기가 쓰는 크기를 뺏지 않고, 서버를 다시 켠 뒤에도 순서가 되살아난다.
  private markTerminalUse(client: ClientState, idleMs?: number): void {
    const idle = Number.isFinite(idleMs) ? Math.max(0, idleMs!) : 0;
    const now = Date.now();
    // 같은 순간에 두 화면을 썼으면 나중에 도착한 쪽을 뒤로 친다.
    const usedAt = idle ? now - idle : this.terminalUsedAt = Math.max(now, this.terminalUsedAt + 1);
    client.terminalUsedAt = Math.max(client.terminalUsedAt ?? 0, usedAt);
  }

  // 입력하거나 스크롤한 화면의 줄 수로 맞춘다. 이미 그 크기면 아무것도 하지 않는다.
  private useTerminal(client: ClientState, chatId: number): void {
    if (client.terminalChatId !== chatId || !client.terminalRows) return;
    const before = this.latestTerminalViewer(chatId)?.terminalRows;
    this.markTerminalUse(client);
    if (before !== client.terminalRows) this.fitTerminal(chatId, client.terminalRows);
  }

  // 방금 끝난 터미널은 크기를 바꾸지 못한다. 그래도 입력 전달과 연결 정리는 이어 간다.
  private fitTerminal(chatId: number, rows: number): void {
    try { this.resizeHandler?.(chatId, rows); } catch { /* 다음에 붙을 때 이 줄 수를 쓴다 */ }
  }

  // 이 화면이 보던 터미널을 놓는다. 남은 화면이 있으면 그 줄 수로 되돌리고, 없으면 알린다.
  private releaseTerminal(client: ClientState): void {
    const { terminalChatId: chatId, terminalRows, terminalUsedAt = 0 } = client;
    client.terminalChatId = null;
    client.terminalRows = client.terminalUsedAt = undefined;
    if (chatId === null) return;
    if (![...this.clients].some((other) => other !== client && other.terminalChatId === chatId)) { this.releaseHandler?.(chatId); return; }
    const next = this.latestTerminalViewer(chatId);
    if (next && terminalUsedAt >= (next.terminalUsedAt ?? 0) && next.terminalRows !== terminalRows) this.fitTerminal(chatId, next.terminalRows!);
  }

  private acceptProxy(socket: WebSocket, session: AuthenticatedSocketSession, nodeId: string): void {
    const client: ClientState = { socket, user: session.user, terminalChatId: null, authProvider: null, lastSeenAt: Date.now(), sessionExpiresAt: session.expiresAt, temporary: false, sessionId: session.sessionId, mobileTrustedDeviceId: session.mobileTrustedDeviceId, networkAccessAllowed: session.networkAccessAllowed, lastAuthValidatedAt: Date.now(), lastActivityPersistedAt: Date.now(), proxyNodeId: nodeId };
    this.clients.add(client);
    // 처리기가 없으면 잘못된 프레임 하나가 처리되지 않은 예외가 된다(#176).
    socket.on("error", () => socket.terminate());
    socket.on("close", () => this.clients.delete(client));
    socket.on("pong", () => { client.lastSeenAt = Date.now(); });
    // 세션 확인과 전달을 한곳에서 한다. 따로 두면 방금 끊긴 세션의 입력이 상대 컴퓨터로 나갔다.
    void this.federation!.relaySocket(nodeId, socket, (data) => { client.lastSeenAt = Date.now(); return this.isUsable(client, true) && !this.needsReauthentication(client, data); }).catch(() => socket.terminate());
  }

  // CLI 로그인 화면은 여는 요청과 똑같이 최근 본인 확인을 요구한다. 오래됐으면 화면에 확인 창을 띄우게 한다.
  // 다른 컴퓨터가 중계한 연결은 접속자를 아는 그 컴퓨터가 먼저 검사한다.
  private needsReauthentication(client: ClientState, message: unknown): boolean {
    if (client.serviceTokenId) return false;
    let parsed = message as { type?: string; provider?: string } | null;
    if (Buffer.isBuffer(message)) try { parsed = JSON.parse(message.toString()); } catch { return false; }
    if (parsed?.type !== "auth_terminal_input" || isRecentlyReauthenticated(this.database, client.sessionId, this.reauthMinutes)) return false;
    client.socket.send(JSON.stringify({ type: "auth_terminal_reauth", payload: { provider: parsed.provider } }));
    return true;
  }

  // 만료된 세션은 새 메시지를 처리하거나 이벤트를 보내기 전에 즉시 연결에서 제거한다.
  private isUsable(client: ClientState, forceAuthorization = false): boolean {
    const now = Date.now();
    if (client.socket.readyState === WebSocket.OPEN && now < client.sessionExpiresAt) {
      if (!forceAuthorization && now - client.lastAuthValidatedAt < AUTH_REVALIDATE_INTERVAL_MS) return true;
      if (client.serviceTokenId) {
        const row = this.database.prepare(`SELECT 1 FROM federation_agent_tokens t JOIN users u ON u.id = t.created_by
          WHERE t.id = ? AND t.access = 'full' AND t.revoked_at IS NULL AND u.role = 'admin' AND u.temporary_expires_at IS NULL`).get(client.serviceTokenId);
        if (row) { client.lastAuthValidatedAt = now; return true; }
      } else {
      const row = this.database.prepare(`SELECT u.id, u.role, u.access_scope, u.temporary_expires_at, s.expires_at,
        s.mobile_trusted_device_id, s.network_access_allowed, d.active AS mobile_device_active FROM web_sessions s JOIN users u ON u.id = s.user_id
        LEFT JOIN mobile_trusted_devices d ON d.id = s.mobile_trusted_device_id AND d.user_id = s.user_id
        WHERE s.id = ? AND s.expires_at > datetime('now') AND COALESCE(s.last_seen_at, s.created_at) > datetime('now', ?)
          AND (u.temporary_expires_at IS NULL OR u.temporary_expires_at > datetime('now'))`).get(client.sessionId, `-${this.idleMinutes} minutes`) as Record<string, unknown> | undefined;
      const valid = !!row && row.id === client.user.id && row.role === client.user.role && row.access_scope === client.user.access_scope
        && row.mobile_trusted_device_id === client.mobileTrustedDeviceId && row.network_access_allowed === client.networkAccessAllowed
        && (row.mobile_trusted_device_id === null || row.mobile_device_active === 1);
      if (valid) { client.lastAuthValidatedAt = now; return true; }
      }
    }
    this.clients.delete(client);
    if (client.socket.readyState === WebSocket.OPEN) client.socket.terminate();
    return false;
  }
}
