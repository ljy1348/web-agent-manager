import type { BrowserFrame } from "./realtime";

// 화면이 이만큼 그대로면 멎은 것으로 본다.
const STILL_MS = 150;
// 사용자가 만진 뒤 이 시간 안에 온 장면은 조작의 결과로 보고 바로 보인다.
const ACTIVE_MS = 1_000;
// 선명한 그림이 보일 때 저절로 조금 바뀐 장면은 이만큼 이어질 때만 다시 찍는다. 커서는 그 전에 되돌아온다.
const BLINK_MS = 700;
// 그림의 양이 이보다 적게 달라졌으면 커서처럼 작은 변화로 본다. 잘못 보아도 BLINK_MS 뒤에는 찍거나 그대로 보인다.
const SMALL_CHANGE = 0.02;
// 화면이 바뀌지 않는데도 찍기에 거듭 실패하면 간격을 두 배씩 이만큼까지 늘린다.
const RETRY_MAX_MS = 30_000;

export interface StillFramesOptions {
  // 장면 받기를 멈추고 선명하게 찍은 뒤, 다시 켜서 첫 장면이 온 다음에 끝난다. 그 장면도 accept로 준다.
  capture: () => Promise<string>;
  send: (frame: BrowserFrame) => void;
  // 사용자가 마지막으로 만진 때. 마우스를 올려놓기만 한 것도 센다.
  touchedAt: () => number;
  // 회선이 밀려 새 장면을 받지 않거나 확인창이 떠 있으면 찍지 않는다.
  blocked: () => boolean;
}

// 움직이는 동안에는 작은 장면을 그대로 보내게 하고, 멎으면 선명한 한 장을 찍어 보낸다(#364).
// page는 페이지의 지금 장면이고, shown은 화면에 보이는 것이 나타내는 장면이다. 둘이 다르면 늘 찍을 타이머가 걸려 있고,
// 찍기 앞뒤의 장면이 같을 때만 선명한 그림을 보내며 다르면 지금 장면을 그대로 보낸다.
export class StillFrames {
  private page: BrowserFrame | null = null; private shown = ""; private sharp = false;
  private timer?: ReturnType<typeof setTimeout>; private shooting = false; private misses = 0; private stopped = false;

  constructor(private readonly options: StillFramesOptions) {}

  // 새 장면을 받아 지금 바로 보여야 하면 true를 준다.
  accept(frame: BrowserFrame): boolean {
    const before = this.page; this.page = frame;
    // 찍는 동안 온 것은 다 찍은 뒤 함께 본다.
    if (this.shooting) return false;
    if (frame.data === this.shown) { if (this.sharp) this.clear(); return false; }
    // 흐린 장면을 끼우면 커서가 깜박일 때마다 화면이 깜박인다.
    const small = before !== null && before.width === frame.width && Math.abs(before.data.length - frame.data.length) <= before.data.length * SMALL_CHANGE;
    if (this.sharp && small && Date.now() - this.options.touchedAt() >= ACTIVE_MS) { if (!this.timer) this.wait(BLINK_MS); return false; }
    this.shown = frame.data; this.sharp = false; this.misses = 0;
    this.wait(STILL_MS);
    return true;
  }

  stop(): void { this.stopped = true; this.clear(); }

  private clear(): void { clearTimeout(this.timer); this.timer = undefined; }

  private wait(ms: number): void { this.clear(); if (!this.stopped) this.timer = setTimeout(() => { this.timer = undefined; void this.shoot(); }, ms); }

  private async shoot(): Promise<void> {
    const before = this.page;
    if (!before || this.stopped) return;
    const idle = Date.now() - this.options.touchedAt();
    if (this.options.blocked() || idle < STILL_MS) { this.wait(Math.max(20, STILL_MS - idle)); return; }
    this.shooting = true; const from = Date.now();
    const data = await this.options.capture().catch(() => null);
    this.shooting = false;
    if (this.stopped) return;
    const page = this.page!; const touched = this.options.touchedAt() >= from;
    // 찍는 사이 만졌으면 앞뒤가 같아도 잠깐 바뀐 화면이 찍혔을 수 있다. 저절로 바뀌었다 0.1초 안에 돌아온 것은 가려내지 못한다.
    if (data !== null && !touched && page.data === before.data && page.width === before.width) {
      this.shown = page.data; this.sharp = true; this.misses = 0; this.options.send({ ...page, data, still: true });
      return;
    }
    // 찍는 사이 바뀌었거나 찍지 못했다. 지금 장면을 보이고, 바뀌지 않는데도 되풀이되면 점점 드물게 다시 찍는다.
    if (page.data !== this.shown) { this.shown = page.data; this.sharp = false; this.options.send(page); }
    if (this.sharp) return;
    if (touched) { this.wait(STILL_MS); return; }
    this.wait(this.misses ? Math.min(RETRY_MAX_MS, 500 * 2 ** this.misses) : STILL_MS); this.misses += 1;
  }
}
