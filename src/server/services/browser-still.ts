import type { BrowserFrame } from "./realtime";

// 화면이 이만큼 그대로면 멎은 것으로 본다.
const STILL_MS = 150;
// 사용자가 만지지 않았는데 깜박이는 커서처럼 저절로 바뀌는 화면은 이 간격으로만 다시 찍는다.
const QUIET_GAP_MS = 1_000;
// 사용자가 조작한 뒤 이 시간 안에 온 장면은 조작의 결과로 보고 바로 보인다.
const ACTIVE_MS = 1_000;
// 찍는 동안과 찍은 뒤 이 시간까지는 크롬이 찍느라 그린 장면이 섞여 온다.
const ECHO_MS = 400;

// 움직이는 동안에는 작은 장면을 그대로 보내게 하고, 멎으면 선명한 한 장을 찍어 보낸다(#364).
export class StillFrames {
  private timer?: ReturnType<typeof setTimeout>;
  private last: BrowserFrame | null = null;
  private startedAt = 0; private lastAt = 0;
  private capturing = false; private captureFrom = 0; private capturedAt = 0;
  // 마지막에 보낸 선명한 장면과, 지금도 그것이 보이고 있는지
  private sent = ""; private sharp = false;
  private readonly echoes = new Set<string>();
  private stopped = false;

  constructor(private readonly capture: () => Promise<string>, private readonly send: (frame: BrowserFrame) => void, private readonly touchedAt: () => number) {}

  // 새 장면을 어떻게 할지 정한다. show는 바로 보내고, wait는 보내지 않고 멎기를 기다리며, drop은 찍느라 생긴 장면이라 버린다.
  accept(frame: BrowserFrame): "show" | "wait" | "drop" {
    const now = Date.now(); const echoing = this.capturing || now - this.capturedAt < ECHO_MS;
    if (echoing && this.last) {
      // 찍을 때는 크롬이 잠깐 크게 그리고, 돌아온 뒤에도 같은 그림을 다시 준다.
      if (frame.width !== this.last.width || frame.data === this.last.data || this.echoes.has(frame.data)) return "drop";
      this.echoes.add(frame.data);
    } else if (!echoing) this.echoes.clear();
    if (now - this.lastAt > STILL_MS * 2) this.startedAt = now;
    this.last = frame; this.lastAt = now;
    this.schedule();
    // 저절로 한 번 바뀐 것은 선명한 장면으로만 바꾼다. 흐린 장면을 끼우면 화면이 깜박인다. 계속 움직이면 바로 보인다.
    const touched = this.touchedAt(); const own = echoing && touched < this.captureFrom;
    if (this.sent && (own || (now - touched >= ACTIVE_MS && now - this.startedAt <= ECHO_MS))) return "wait";
    this.sharp = false;
    return "show";
  }

  stop(): void { this.stopped = true; clearTimeout(this.timer); }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const now = Date.now(); const touched = this.touchedAt();
    const quietUntil = now - touched < ACTIVE_MS ? touched + STILL_MS : this.capturedAt + QUIET_GAP_MS;
    this.timer = setTimeout(() => void this.shoot(), Math.max(STILL_MS, this.lastAt + STILL_MS - now, quietUntil - now));
    this.timer.unref?.();
  }

  private async shoot(): Promise<void> {
    const frame = this.last;
    if (!frame || this.capturing || this.stopped) return;
    if (Date.now() - this.touchedAt() < STILL_MS) { this.schedule(); return; }
    this.capturing = true; this.captureFrom = Date.now();
    // 대화상자가 떠 있거나 페이지가 멈췄으면 찍지 못한다. 다음 변화 때 다시 한다.
    const data = await this.capture().catch(() => null);
    this.capturing = false; this.capturedAt = Date.now();
    if (this.stopped) return;
    // 찍는 사이 바뀌었으면 옛 그림이다. 그 변화가 다시 찍게 한다.
    if (this.last !== frame) { this.schedule(); return; }
    if (data !== null && data === this.sent && this.sharp) return;
    // 찍지 못했으면 보내지 않고 둔 작은 장면이라도 보인다.
    this.sent = data ?? ""; this.sharp = data !== null; this.send(data ? { ...frame, data } : frame);
  }
}
