import type { CdpSession } from "./browser-cdp";

// 새 문서로 바뀌는 순간에는 크롬이 켜기를 거절한다. 이만큼 쉬었다가 다시 한다.
const RETRY_MS = 200;
const RETRIES = 10;

// 크롬의 장면 보내기를 wanted가 바라는 설정으로 맞춘다. null이면 끈다.
// 켜기, 끄기, 크기 바꾸기가 겹쳐도 여기서만 차례로 하고, 거절당하면 켜졌다고 여기지 않고 다시 한다.
export class Screencast {
  private on: object | null = null;
  private work: Promise<unknown> = Promise.resolve();
  private ended = false;

  constructor(private readonly cdp: Pick<CdpSession, "send">, private readonly wanted: () => object | null, private readonly halted: () => void) {}

  // 지금 오는 장면을 받아도 되는지
  get receiving(): boolean { return this.on !== null; }

  // 바라는 설정이 바뀌었을 때 부른다. 끝까지 켜지 못하면 실패로 알린다.
  sync(): Promise<void> {
    const run = this.work.then(() => this.settle()); this.work = run.catch(() => undefined);
    return run;
  }

  // 다시 켜지 않는다.
  stop(): Promise<void> { this.ended = true; return this.halt(); }

  private async settle(): Promise<void> {
    let tries = 0;
    while (!this.ended && this.on !== this.wanted()) {
      if (this.on) { await this.halt(); continue; }
      const next = this.wanted()!; this.on = next;
      try { await this.cdp.send("Page.startScreencast", { ...next }); } catch (error) {
        this.on = null; tries += 1; if (tries >= RETRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  private async halt(): Promise<void> { this.on = null; this.halted(); await this.cdp.send("Page.stopScreencast").catch(() => undefined); }
}
