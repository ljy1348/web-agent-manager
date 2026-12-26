import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type tls from "node:tls";
import { Agent } from "undici";
import { WebSocket, WebSocketServer } from "ws";
import { secureMainSide, tunnelByteStream, TUNNEL_MAX_PAYLOAD } from "./tunnel-crypto";

const HANDSHAKE_TIMEOUT_MS = 15_000;
const HEARTBEAT_MS = 25_000;
const MAX_IDLE_PER_NODE = 8;
const MAX_OPEN_PER_NODE = 64;
const MAX_REQUEST_CONNECTIONS = 16;
// 직접 연결은 통로를 바로 열 수 있지만, 여는 왕복을 줄이려고 몇 개는 미리 열어 둔다.
const DIRECT_IDLE = 3;
// 준비된 직접 통로가 없을 때 새로 열리기를 기다리는 시간. 넘으면 메인 주소를 거친다.
const DIRECT_WAIT_MS = 2_000;

interface Waiter { resolve(socket: tls.TLSSocket): void; reject(error: Error): void; timer: NodeJS.Timeout }
// 직접 연결이 있을 때만 채운다. waiting은 열고 있는 통로 수다.
interface DirectState { psk: Buffer; open(): void; idle: tls.TLSSocket[]; sockets: Set<Duplex>; waiting: number; queue: Array<(socket?: tls.TLSSocket) => void> }
interface NodeState { direct?: DirectState; idle: tls.TLSSocket[]; waiters: Waiter[]; open: Set<WebSocket>; lastSeenAt: number; ready: boolean; agent: Agent }

function offline(): Error {
  return Object.assign(new Error("그 컴퓨터가 메인에 연결돼 있지 않습니다. 전원과 인터넷, WAM 실행 상태를 확인해주세요."), { statusCode: 502 });
}

// 메인 쪽 통로. PC가 미리 걸어 둔 연결을 모아 두었다가 요청마다 하나씩 꺼내 쓴다(#167).
export class TunnelHub {
  private readonly server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: TUNNEL_MAX_PAYLOAD });
  private readonly nodes = new Map<string, NodeState>();
  private readonly heartbeat: NodeJS.Timeout;
  // 끊겨 있던 컴퓨터가 연결됐을 때와 연결을 해제했을 때 직접 연결 쪽에 알린다.
  onReady?: (nodeId: string) => void;
  onGone?: (nodeId: string) => void;

  constructor(private readonly waitMs = 10_000, heartbeatMs = HEARTBEAT_MS) {
    this.heartbeat = setInterval(() => this.sweep(), heartbeatMs);
    this.heartbeat.unref();
  }

  // 접속 토큰 확인이 끝난 PC의 연결을 받는다. 암호화까지 끝나야 요청에 쓴다.
  accept(nodeId: string, psk: Buffer, request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.server.handleUpgrade(request, socket, head, (webSocket) => {
      const state = this.state(nodeId);
      webSocket.on("error", () => webSocket.terminate());
      if (state.idle.length >= MAX_IDLE_PER_NODE || state.open.size >= MAX_OPEN_PER_NODE) return webSocket.close(1013, "연결이 너무 많습니다.");
      state.open.add(webSocket);
      Object.assign(webSocket, { alive: true });
      webSocket.on("pong", () => { state.lastSeenAt = Date.now(); Object.assign(webSocket, { alive: true }); });
      const stream = tunnelByteStream(webSocket);
      const secure = secureMainSide(stream, nodeId, psk);
      const timer = setTimeout(() => webSocket.terminate(), HANDSHAKE_TIMEOUT_MS);
      const drop = (): void => {
        clearTimeout(timer);
        state.open.delete(webSocket);
        if (!state.open.size) state.ready = false;
        const index = state.idle.indexOf(secure);
        if (index >= 0) state.idle.splice(index, 1);
        secure.destroy();
        webSocket.terminate();
      };
      stream.on("error", drop);
      secure.on("error", drop);
      secure.on("close", drop);
      webSocket.on("close", drop);
      secure.once("secure", () => {
        clearTimeout(timer);
        const returned = !state.ready;
        state.ready = true;
        state.lastSeenAt = Date.now();
        this.hand(state, secure, state.idle);
        if (returned) this.onReady?.(nodeId);
      });
    });
  }

  // 기다리는 요청이 있으면 바로 주고, 없으면 모아 둔다.
  private hand(state: NodeState, secure: tls.TLSSocket, idle: tls.TLSSocket[]): void {
    const waiter = state.waiters.shift();
    if (!waiter) { idle.push(secure); return; }
    clearTimeout(waiter.timer);
    waiter.resolve(secure);
  }

  // 직접 연결이 열렸다. 이제부터 새 요청은 이쪽으로 보낸다.
  setDirect(nodeId: string, psk: Buffer, open: () => void): void {
    const state = this.nodes.get(nodeId);
    if (!state) return;
    this.clearDirect(nodeId);
    state.direct = { psk, open, idle: [], sockets: new Set(), waiting: 0, queue: [] };
    // 요청이 계속되면 전에 열어 둔 통로를 재사용해 옮겨 가지 않는다. 하던 요청은 마치게 두고 새 요청부터 새 연결을 쓴다.
    // 지금 막 출발하는 요청이 닫힌 연결을 쥐지 않게 잠시 뒤에 닫는다.
    const previous = state.agent;
    state.agent = this.createAgent(nodeId);
    setTimeout(() => { void previous.close().catch(() => undefined); }, 10_000).unref();
    this.fillDirect(state.direct);
  }

  // 직접 연결이 끊겼다. 이 연결을 쓰던 요청은 실패하고, 새 요청은 메인 주소를 거친다.
  clearDirect(nodeId: string): void {
    const state = this.nodes.get(nodeId); const direct = state?.direct;
    if (!direct) return;
    state.direct = undefined;
    for (const waiting of direct.queue.splice(0)) waiting();
    for (const socket of direct.sockets) socket.destroy();
  }

  // 직접 연결로 열린 통로를 받는다. 기존 통로와 같은 방식으로 암호화한다.
  acceptDirect(nodeId: string, psk: Buffer, socket: Duplex): void {
    const state = this.nodes.get(nodeId); const direct = state?.direct;
    if (!direct || direct.sockets.size >= MAX_OPEN_PER_NODE) { socket.destroy(); return; }
    direct.sockets.add(socket);
    const secure = secureMainSide(socket, nodeId, psk);
    let ready = false;
    const drop = (): void => {
      clearTimeout(timer);
      if (!direct.sockets.delete(socket)) return;
      if (!ready) direct.waiting = Math.max(0, direct.waiting - 1);
      const index = direct.idle.indexOf(secure);
      if (index >= 0) direct.idle.splice(index, 1);
      secure.destroy(); socket.destroy();
    };
    const timer = setTimeout(drop, HANDSHAKE_TIMEOUT_MS);
    secure.on("error", drop); secure.on("close", drop); socket.on("close", drop);
    secure.once("secure", () => {
      clearTimeout(timer);
      ready = true;
      direct.waiting = Math.max(0, direct.waiting - 1);
      const next = direct.queue.shift();
      if (next) next(secure); else this.hand(state, secure, direct.idle);
    });
  }

  private fillDirect(direct: DirectState): void {
    while (direct.idle.length + direct.waiting < DIRECT_IDLE + direct.queue.length && direct.sockets.size + direct.waiting < MAX_OPEN_PER_NODE) { direct.waiting += 1; direct.open(); }
  }

  connectedNodes(): string[] { return [...this.nodes.keys()].filter((nodeId) => this.isConnected(nodeId)); }

  // 직접 통로를 하나 꺼낸다. 모자라면 잠깐 기다린다. 바로 메인 주소를 쓰면 요청이 몰릴 때 큰 파일이 그쪽으로 흘러간다(#167).
  private takeDirect(direct: DirectState): Promise<tls.TLSSocket | undefined> {
    for (let socket = direct.idle.shift(); socket; socket = direct.idle.shift()) if (!socket.destroyed) { this.fillDirect(direct); return Promise.resolve(socket); }
    return new Promise((resolve) => {
      const done = (socket?: tls.TLSSocket): void => { clearTimeout(timer); resolve(socket); };
      const timer = setTimeout(() => { const index = direct.queue.indexOf(done); if (index >= 0) direct.queue.splice(index, 1); resolve(undefined); }, DIRECT_WAIT_MS);
      direct.queue.push(done);
      this.fillDirect(direct);
    });
  }

  // 요청에 쓸 연결을 하나 꺼낸다. 잠깐 모자라면 PC가 새로 걸어 올 때까지 기다린다.
  async take(nodeId: string): Promise<tls.TLSSocket> {
    const state = this.state(nodeId); const { direct } = state;
    const opened = direct && await this.takeDirect(direct);
    if (opened) return opened;
    for (let socket = state.idle.shift(); socket; socket = state.idle.shift()) if (!socket.destroyed) return Promise.resolve(socket);
    // 한동안 연결이 없던 컴퓨터는 기다리지 않고 바로 알린다.
    if (!state.open.size && !direct && Date.now() - state.lastSeenAt > this.waitMs) return Promise.reject(offline());
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, timer: setTimeout(() => {
        state.waiters.splice(state.waiters.indexOf(waiter), 1);
        reject(offline());
      }, this.waitMs) };
      state.waiters.push(waiter);
    });
  }

  // fetch가 이 컴퓨터로 가는 통로를 쓰게 하는 연결 관리자. 제한 시간은 요청하는 쪽이 정한다.
  agent(nodeId: string): Agent {
    return this.state(nodeId).agent;
  }

  isConnected(nodeId: string): boolean {
    return Boolean(this.nodes.get(nodeId)?.open.size);
  }

  // 연결을 해제한 컴퓨터의 통로를 모두 끊는다.
  disconnect(nodeId: string): void {
    const state = this.nodes.get(nodeId);
    if (!state) return;
    this.onGone?.(nodeId);
    this.clearDirect(nodeId);
    this.nodes.delete(nodeId);
    for (const waiter of state.waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(offline()); }
    for (const webSocket of state.open) webSocket.terminate();
    void state.agent.destroy().catch(() => undefined);
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const nodeId of [...this.nodes.keys()]) this.disconnect(nodeId);
  }

  // 응답 없는 연결을 끊어, 절전하거나 인터넷이 바뀐 컴퓨터의 죽은 연결을 요청에 쓰지 않게 한다.
  private sweep(): void {
    for (const state of this.nodes.values()) for (const webSocket of state.open) {
      if (!(webSocket as WebSocket & { alive?: boolean }).alive) { webSocket.terminate(); continue; }
      Object.assign(webSocket, { alive: false });
      if (webSocket.readyState === WebSocket.OPEN) webSocket.ping();
    }
  }

  private createAgent(nodeId: string): Agent {
    return new Agent({
      connections: MAX_REQUEST_CONNECTIONS, headersTimeout: 0, bodyTimeout: 0,
      connect: (_options, callback) => { this.take(nodeId).then((socket) => callback(null, socket), (error: Error) => callback(error, null)); },
    });
  }

  private state(nodeId: string): NodeState {
    let state = this.nodes.get(nodeId);
    if (!state) {
      state = {
        idle: [], waiters: [], open: new Set(), lastSeenAt: 0, ready: false,
        agent: this.createAgent(nodeId),
      };
      this.nodes.set(nodeId, state);
    }
    return state;
  }
}
