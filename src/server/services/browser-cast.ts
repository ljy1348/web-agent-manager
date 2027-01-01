import type { CdpSession } from "./browser-cdp";

// 새 문서로 바뀌는 순간에는 크롬이 켜기를 거절한다. 이만큼 쉬었다가 다시 한다.
const RETRY_MS = 200;
const RETRIES = 10;
// 그래도 켜지 못하면 이만큼 쉬었다가 처음부터 다시 한다. 멎은 페이지에서는 다시 켤 계기가 따로 없다.
const REST_MS = 3_000;

// 크롬의 장면 보내기를 wanted가 바라는 설정으로 맞춘다. null이면 끈다.
// 켜기, 끄기, 크기 바꾸기가 겹쳐도 여기서만 차례로 하고, 거절당하면 켜졌다고 여기지 않고 다시 한다.
export class Screencast {
  private on: object | null = null;
  // 맞추는 일은 하나만 돈다. 도는 동안 바뀐 것은 그 일이 이어서 맞춘다.
  private work: Promise<void> | null = null;
  private rest: NodeJS.Timeout | undefined;
  private ended = false;
  // 맞추는 일이 지금 기다리는 것을 그만 기다리게 한다.
  private leave: (() => void) | null = null;

  constructor(private readonly cdp: Pick<CdpSession, "send">, private readonly wanted: () => object | null, private readonly halted: () => void) {}

  // 지금 오는 장면을 받아도 되는지
  get receiving(): boolean { return this.on !== null; }

  // 바라는 설정이 바뀌었을 때 부른다. 끝까지 켜지 못하면 실패로 알린다.
  sync(): Promise<void> {
    if (this.work) return this.work;
    if (this.ended || this.on === this.wanted()) return Promise.resolve();
    clearTimeout(this.rest); return this.work = this.settle();
  }

  // 다시 켜지 않는다. 크롬의 답은 기다리지 않는다. 명령은 보낸 차례로 처리되므로, 같은 연결에서 이어 켜도 앞의 장면이 섞이지 않는다.
  stop(): void { if (this.ended) return; this.ended = true; clearTimeout(this.rest); void this.halt(); this.leave?.(); }

  // 끝나거나 그만둘 때까지 기다린다.
  private until(task: Promise<unknown>): Promise<void> {
    return new Promise<void>((resolve, reject) => { this.leave = resolve; task.then(() => resolve(), reject); }).finally(() => { this.leave = null; });
  }

  private async settle(): Promise<void> {
    let tries = 0;
    // 마지막으로 견준 뒤 곧바로 work를 비워야, 그 틈에 바뀐 것을 놓치지 않는다.
    try {
      while (!this.ended && this.on !== this.wanted()) {
        if (this.on) { await this.until(this.halt()); continue; }
        const next = this.wanted()!; this.on = next;
        try { await this.until(this.cdp.send("Page.startScreencast", { ...next })); } catch (error) {
          this.on = null; tries += 1; if (tries >= RETRIES && this.wanted() === next) throw error;
          if (!this.ended) await this.until(new Promise((resolve) => setTimeout(resolve, RETRY_MS)));
        }
      }
    } catch (error) {
      if (!this.ended) this.rest = setTimeout(() => void this.sync().catch(() => undefined), REST_MS).unref();
      throw error;
    } finally { this.work = null; }
  }

  private async halt(): Promise<void> { this.on = null; this.halted(); await this.cdp.send("Page.stopScreencast").catch(() => undefined); }
}
