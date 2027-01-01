import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";

const IDLE_STREAMS = 3;
const HANDSHAKE_TIMEOUT_MS = 15_000;
// 통로를 준비하지 못하면 이만큼 쉬었다가 다시 연다.
const RETRY_MS = 500;

interface DirectStreamsOptions {
  // 새 통로를 하나 연다. 반드시 성공하거나 실패해야 한다.
  open(): Promise<Duplex>;
  // 통로를 암호화한다. 암호화가 끝나면 ready 이벤트가 온다.
  secure(socket: Duplex): TLSSocket;
  ready: "secure" | "secureConnect";
  max: number;
  // 여기에서 기다리다 바깥으로 옮겨 간 요청. 먼저 기다렸으므로 새 통로를 먼저 준다. 가져가면 true를 준다.
  others?: { waiting(): number; offer(secure: TLSSocket): boolean };
}

// 직접 연결 하나로 여는 암호화된 통로들. 여는 왕복을 줄이려고 몇 개를 미리 열어 두고 하나씩 꺼내 준다.
// 메인이 PC로 가는 쪽(#167)과 앱이 메인으로 가는 쪽(#334)이 함께 쓴다.
export class DirectStreams {
  // 통로 하나는 열기 시작한 때부터 닫힐 때까지 streams에 한 번만 있다. 그 가운데 준비 중인 수가 preparing, 쉬는 것이 idle이다.
  private readonly streams = new Set<{ socket?: Duplex }>();
  private readonly idle: TLSSocket[] = [];
  private readonly queue: Array<(secure?: TLSSocket) => void> = [];
  private preparing = 0;
  private retry?: NodeJS.Timeout;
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
    clearTimeout(this.retry);
    for (const waiting of [...this.queue]) waiting();
    for (const { socket } of [...this.streams]) socket?.destroy();
  }

  // 기다리는 요청과 미리 열어 둘 몫만큼 연다. 준비하지 못한 뒤에는 잠시 쉬어, 계속 실패해도 쉬지 않고 다시 열지 않는다.
  private fill(): void {
    if (this.retry) return;
    while (!this.closed && this.idle.length + this.preparing < IDLE_STREAMS + this.waiting() && this.streams.size < this.options.max) {
      this.preparing += 1;
      void this.prepare().then((secure) => { this.preparing -= 1; this.hand(secure); }, () => {
        this.preparing -= 1;
        if (this.closed) return;
        this.retry ??= setTimeout(() => { this.retry = undefined; if (this.waiting()) this.fill(); }, RETRY_MS);
        this.retry.unref();
      });
    }
  }

  // 통로를 기다리는 요청의 수. 어디에 줄 섰든 함께 센다.
  private waiting(): number { return this.queue.length + (this.options.others?.waiting() ?? 0); }

  private hand(secure: TLSSocket): void {
    if (this.closed || secure.destroyed) { secure.destroy(); return; }
    if (this.options.others?.offer(secure)) return;
    const next = this.queue[0];
    if (next) next(secure); else this.idle.push(secure);
  }

  // 통로를 열고 암호화가 끝날 때까지 기다린다. 다 쓴 통로가 닫히면 그 자리를 기다리던 요청에 준다.
  private async prepare(): Promise<TLSSocket> {
    const stream: { socket?: Duplex } = {};
    this.streams.add(stream);
    let secure: TLSSocket | undefined; let ready = false;
    const drop = (): void => {
      if (!this.streams.delete(stream)) return;
      const index = secure ? this.idle.indexOf(secure) : -1;
      if (index >= 0) this.idle.splice(index, 1);
      secure?.destroy(); stream.socket?.destroy();
      if (ready && this.waiting()) this.fill();
    };
    try {
      const socket = stream.socket = await this.options.open();
      if (this.closed) throw new Error("직접 연결이 끝났습니다.");
      const opened = secure = this.options.secure(socket);
      opened.on("error", drop); opened.on("close", drop); socket.on("close", drop);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(drop, HANDSHAKE_TIMEOUT_MS);
        opened.once(this.options.ready, () => { clearTimeout(timer); resolve(); });
        for (const target of [opened, socket]) target.once("close", () => { clearTimeout(timer); reject(new Error("통로를 암호화하지 못했습니다.")); });
      });
      ready = true;
      return opened;
    } catch (error) { drop(); throw error; }
  }
}
