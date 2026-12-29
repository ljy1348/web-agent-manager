import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";

const IDLE_STREAMS = 3;
const HANDSHAKE_TIMEOUT_MS = 15_000;

interface DirectStreamsOptions {
  // 새 통로를 하나 연다. 반드시 성공하거나 실패해야 한다.
  open(): Promise<Duplex>;
  // 통로를 암호화한다. 암호화가 끝나면 ready 이벤트가 온다.
  secure(socket: Duplex): TLSSocket;
  ready: "secure" | "secureConnect";
  max: number;
  // 기다리는 요청이 없을 때 새 통로를 먼저 쓸 곳이 있으면 가져가고 true를 준다.
  offer?(secure: TLSSocket): boolean;
}

// 직접 연결 하나로 여는 암호화된 통로들. 여는 왕복을 줄이려고 몇 개를 미리 열어 두고 하나씩 꺼내 준다.
// 메인이 PC로 가는 쪽(#167)과 앱이 메인으로 가는 쪽(#334)이 함께 쓴다.
export class DirectStreams {
  private readonly idle: TLSSocket[] = [];
  private readonly sockets = new Set<Duplex>();
  private readonly queue: Array<(secure?: TLSSocket) => void> = [];
  private opening = 0;
  private closed = false;

  constructor(private readonly options: DirectStreamsOptions) { this.fill(); }

  // 통로를 하나 꺼낸다. 없으면 새로 열리기를 기다리고, 시간 안에 열리지 않으면 undefined를 준다.
  take(waitMs: number): Promise<TLSSocket | undefined> {
    for (let secure = this.idle.shift(); secure; secure = this.idle.shift()) if (!secure.destroyed) { this.fill(); return Promise.resolve(secure); }
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const done = (secure?: TLSSocket): void => { clearTimeout(timer); const index = this.queue.indexOf(done); if (index >= 0) this.queue.splice(index, 1); resolve(secure); };
      const timer = setTimeout(done, waitMs);
      this.queue.push(done);
      this.fill();
    });
  }

  close(): void {
    this.closed = true;
    for (const waiting of [...this.queue]) waiting();
    for (const socket of [...this.sockets]) socket.destroy();
  }

  private fill(): void {
    while (!this.closed && this.idle.length + this.opening < IDLE_STREAMS + this.queue.length && this.sockets.size + this.opening < this.options.max) {
      this.opening += 1;
      // 열지 못했을 때 곧바로 다시 열지는 않는다. 다음 요청이 올 때 다시 연다.
      void this.prepare().catch(() => undefined).then((secure) => { this.opening -= 1; if (secure) this.hand(secure); });
    }
  }

  private hand(secure: TLSSocket): void {
    if (this.closed || secure.destroyed) { secure.destroy(); return; }
    const next = this.queue[0];
    if (next) next(secure); else if (!this.options.offer?.(secure)) this.idle.push(secure);
  }

  // 통로를 열고 암호화가 끝날 때까지 기다린다.
  private async prepare(): Promise<TLSSocket> {
    const socket = await this.options.open();
    if (this.closed) { socket.destroy(); throw new Error("직접 연결이 끝났습니다."); }
    const secure = this.options.secure(socket);
    this.sockets.add(socket);
    const drop = (): void => {
      if (!this.sockets.delete(socket)) return;
      const index = this.idle.indexOf(secure);
      if (index >= 0) this.idle.splice(index, 1);
      secure.destroy(); socket.destroy();
      if (this.queue.length) this.fill();
    };
    secure.on("error", drop); secure.on("close", drop); socket.on("close", drop);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(drop, HANDSHAKE_TIMEOUT_MS);
      secure.once(this.options.ready, () => { clearTimeout(timer); resolve(); });
      for (const target of [secure, socket]) target.once("close", () => { clearTimeout(timer); reject(new Error("통로를 암호화하지 못했습니다.")); });
    });
    return secure;
  }
}
