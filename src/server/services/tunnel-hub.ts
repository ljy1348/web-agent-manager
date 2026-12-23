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

interface Waiter { resolve(socket: tls.TLSSocket): void; reject(error: Error): void; timer: NodeJS.Timeout }
interface NodeState { idle: tls.TLSSocket[]; waiters: Waiter[]; open: Set<WebSocket>; lastSeenAt: number; agent: Agent }

function offline(): Error {
  return Object.assign(new Error("그 컴퓨터가 메인에 연결돼 있지 않습니다. 전원과 인터넷, WAM 실행 상태를 확인해주세요."), { statusCode: 502 });
}

// 메인 쪽 통로. PC가 미리 걸어 둔 연결을 모아 두었다가 요청마다 하나씩 꺼내 쓴다(#167).
export class TunnelHub {
  private readonly server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: TUNNEL_MAX_PAYLOAD });
  private readonly nodes = new Map<string, NodeState>();
  private readonly heartbeat: NodeJS.Timeout;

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
        state.lastSeenAt = Date.now();
        const waiter = state.waiters.shift();
        if (!waiter) { state.idle.push(secure); return; }
        clearTimeout(waiter.timer);
        waiter.resolve(secure);
      });
    });
  }

  // 요청에 쓸 연결을 하나 꺼낸다. 잠깐 모자라면 PC가 새로 걸어 올 때까지 기다린다.
  take(nodeId: string): Promise<tls.TLSSocket> {
    const state = this.state(nodeId);
    for (let socket = state.idle.shift(); socket; socket = state.idle.shift()) if (!socket.destroyed) return Promise.resolve(socket);
    // 한동안 연결이 없던 컴퓨터는 기다리지 않고 바로 알린다.
    if (!state.open.size && Date.now() - state.lastSeenAt > this.waitMs) return Promise.reject(offline());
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

  private state(nodeId: string): NodeState {
    let state = this.nodes.get(nodeId);
    if (!state) {
      state = {
        idle: [], waiters: [], open: new Set(), lastSeenAt: 0,
        agent: new Agent({
          connections: MAX_REQUEST_CONNECTIONS, headersTimeout: 0, bodyTimeout: 0,
          connect: (_options, callback) => { this.take(nodeId).then((socket) => callback(null, socket), (error: Error) => callback(error, null)); },
        }),
      };
      this.nodes.set(nodeId, state);
    }
    return state;
  }
}
