import crypto from "node:crypto";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { readProductEnv } from "../core/config";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import type { DirectTransport } from "./direct-transport";
import type { TunnelHub } from "./tunnel-hub";

const log = createLogger("direct");
// 자기 공유기 바깥 주소를 알아낼 때만 묻는 공개 서버. 채팅이나 파일 내용은 보내지 않는다.
const DEFAULT_STUN = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"];
const OPEN_TIMEOUT_MS = 25_000;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 30 * 60_000;
// 이전 버전이거나 상대가 꺼 두었으면 자주 물어도 소용없다.
const REFUSED_RETRY_MS = 6 * 60 * 60_000;

// 주소를 물을 서버 목록. 환경변수로 바꾸거나 비워서 같은 내부망에서만 직접 연결하게 할 수 있다.
export function stunServers(value = readProductEnv("STUN_URLS")): string[] {
  if (value === undefined) return DEFAULT_STUN;
  return value.split(",").map((item) => item.trim()).filter((item) => {
    const match = /^stun:(?:\[([0-9a-f:]+)\]|([\w.-]+)):(\d{1,5})$/i.exec(item);
    return Boolean(match) && (!match![1] || isIP(match![1]) === 6) && Number(match![3]) <= 65_535;
  }).slice(0, 4);
}

// 이 컴퓨터에서 직접 연결을 쓸지. 기본은 켜짐이다.
export class DirectLinkSettings {
  constructor(private readonly database: AppDatabase) {}
  get enabled(): boolean {
    return (this.database.prepare("SELECT direct FROM federation_settings WHERE id = 1").get() as { direct: number } | undefined)?.direct !== 0;
  }
  set enabled(value: boolean) {
    this.database.prepare("INSERT INTO federation_settings(id, direct) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET direct = excluded.direct, updated_at = CURRENT_TIMESTAMP").run(value ? 1 : 0);
  }
}

type Exchange = (nodeId: string, sdp: string) => Promise<{ status: number; sdp?: string }>;
interface Attempt { link: string; open: boolean; timer?: NodeJS.Timeout }
interface NodeDirect { failures: number; retry?: NodeJS.Timeout; attempt?: Attempt; reason?: string }

// 메인 쪽. 링크로 연결된 컴퓨터마다 직접 연결을 시도하고, 되면 통로를 그쪽으로 옮긴다. 안 되면 지금 방식을 그대로 쓴다(#167).
export class DirectLinks {
  private readonly nodes = new Map<string, NodeDirect>();
  private closed = false;

  constructor(private readonly transport: DirectTransport, private readonly hub: TunnelHub, private readonly settings: DirectLinkSettings,
    private readonly key: (nodeId: string) => Buffer | undefined, private readonly exchange: Exchange, private readonly stun: string[] = stunServers(),
    private readonly visit?: (nodeId: string, psk: Buffer, socket: Duplex) => void) {
    // 컴퓨터가 새로 연결되면 망이 바뀌었을 수 있으니 지난 실패와 상관없이 다시 시도한다.
    hub.onReady = (nodeId) => { const state = this.state(nodeId); if (state.attempt) return; state.failures = 0; this.schedule(nodeId, 1_000); };
    hub.onGone = (nodeId) => this.forget(nodeId);
  }

  isOpen(nodeId: string): boolean { return Boolean(this.nodes.get(nodeId)?.attempt?.open); }

  // 설정을 끄면 직접 연결을 모두 닫고, 켜면 다시 시도한다.
  applySettings(): void {
    for (const nodeId of [...this.nodes.keys()]) this.forget(nodeId);
    if (this.settings.enabled) for (const nodeId of this.hub.connectedNodes()) this.schedule(nodeId, 0);
  }

  close(): void {
    this.closed = true;
    for (const nodeId of [...this.nodes.keys()]) this.forget(nodeId);
  }

  private state(nodeId: string): NodeDirect {
    let state = this.nodes.get(nodeId);
    if (!state) this.nodes.set(nodeId, state = { failures: 0 });
    return state;
  }

  private forget(nodeId: string): void {
    const state = this.nodes.get(nodeId);
    if (!state) return;
    this.nodes.delete(nodeId);
    clearTimeout(state.retry); clearTimeout(state.attempt?.timer);
    this.hub.clearDirect(nodeId);
    if (state.attempt) this.transport.drop(state.attempt.link);
  }

  private schedule(nodeId: string, delay: number): void {
    if (this.closed) return;
    const state = this.state(nodeId);
    clearTimeout(state.retry);
    state.retry = setTimeout(() => { void this.attempt(nodeId); }, delay);
    state.retry.unref();
  }

  private async attempt(nodeId: string): Promise<void> {
    const state = this.state(nodeId); const psk = this.key(nodeId);
    if (this.closed || state.attempt || !this.settings.enabled || !psk || !this.hub.isConnected(nodeId)) return;
    const link = crypto.randomUUID(); const attempt: Attempt = { link, open: false };
    state.attempt = attempt;
    let refused = false;
    const closed = (reason: string): void => {
      clearTimeout(attempt.timer);
      if (this.nodes.get(nodeId)?.attempt !== attempt) return;
      state.attempt = undefined;
      this.hub.clearDirect(nodeId);
      if (attempt.open) { log.info("직접 연결이 끊겨 메인 주소를 거칩니다", { node: nodeId, reason }); return this.schedule(nodeId, 5_000); }
      // 직접 연결이 안 되는 망은 흔하므로 같은 이유는 한 번만 기록한다.
      if (state.reason !== reason) log.info("직접 연결하지 못해 메인 주소를 거칩니다", { node: nodeId, reason });
      state.reason = reason; state.failures += 1;
      this.schedule(nodeId, refused ? REFUSED_RETRY_MS : Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(state.failures - 1, 6)));
    };
    try {
      const offer = await this.transport.start(link, {
        opened: (via) => {
          clearTimeout(attempt.timer);
          if (this.nodes.get(nodeId)?.attempt !== attempt) return this.transport.drop(link);
          attempt.open = true; state.failures = 0; state.reason = undefined;
          log.info("컴퓨터와 직접 연결했습니다", { node: nodeId, via });
          this.hub.setDirect(nodeId, psk, () => this.transport.openStream(link));
        },
        closed,
        stream: (socket, up) => { if (!up) this.hub.acceptDirect(nodeId, psk, socket); else if (this.visit) this.visit(nodeId, psk, socket); else socket.destroy(); },
      }, this.stun);
      const reply = await this.exchange(nodeId, offer);
      if (reply.status !== 200 || !reply.sdp) { refused = true; throw new Error(reply.status === 409 ? "상대 컴퓨터에서 직접 연결을 꺼 두었습니다." : "상대 컴퓨터의 WAM이 직접 연결을 지원하지 않습니다."); }
      if (state.attempt !== attempt) return;
      this.transport.answer(link, reply.sdp);
      attempt.timer = setTimeout(() => this.transport.drop(link, "직접 연결할 길을 찾지 못했습니다."), OPEN_TIMEOUT_MS);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // 시작하다 실패했으면 closed가 이미 불렸다. 그 뒤의 실패만 여기서 정리한다.
      if (state.attempt === attempt) { this.transport.drop(link, reason); closed(reason); }
    }
  }
}
