import type { BrowserFrame } from "./realtime";

// 화면이 이만큼 그대로면 멎은 것으로 본다.
const STILL_MS = 150;
// 사용자가 만진 뒤 이 시간 안에 온 장면은 조작의 결과로 보고 바로 보인다.
const ACTIVE_MS = 1_000;
// 선명한 그림이 보일 때 저절로 조금 바뀐 장면은 이만큼 이어질 때만 다시 찍는다. 커서는 그 전에 되돌아온다.
const BLINK_MS = 700;
// 저절로 바뀌는 장면의 사이가 이보다 짧으면 커서가 아니라 움직이는 화면이다.
const MOVING_MS = 300;
// 저절로 바뀌는 화면은 앞서 찍은 뒤 이만큼 지나야 다시 찍는다. 찍은 것을 거듭 쓰지 못하면 두 배씩 RETRY_MAX_MS까지 늘린다.
const QUIET_GAP_MS = 1_000;
const RETRY_MAX_MS = 8_000;
// 그림의 양이 이보다 적게 달라졌으면 커서처럼 작은 변화로 본다. 잘못 보아도 BLINK_MS 뒤에 다시 찍는다.
const SMALL_CHANGE = 0.02;

// 찍은 직후의 첫 장면은 크게 찍은 그림을 줄인 것이라 양이 다를 수 있다. 본래 장면은 바로 뒤에 오므로 이만큼만 기다린다.
const SETTLE_MS = 100;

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
// page는 페이지의 지금 장면이고, shown은 화면에 보이는 것이 나타내는 장면이다. 둘이 다르면 늘 찍을 타이머가 걸려 있거나 찍는 중이다.
// sure는 그림이 shown과 같은 화면이라고 보아도 되는지다. 찍기 앞뒤의 장면이 다르면 모르므로, 화면이 잠잠해졌을 때 한 번만 더 찍는다.
export class StillFrames {
  private page: BrowserFrame | null = null; private shown: BrowserFrame | null = null; private sharp = false; private sure = false;
  private timer?: ReturnType<typeof setTimeout>; private shooting = false; private misses = 0; private stopped = false;
  private movedAt = 0; private shotAt = 0; private arrived?: () => void;

  constructor(private readonly options: StillFramesOptions) {}

  // 새 장면을 받아 지금 바로 보여야 하면 true를 준다.
  accept(frame: BrowserFrame): boolean {
    const before = this.page; this.page = frame;
    // 찍는 동안 온 것은 다 찍은 뒤 함께 본다.
    if (this.shooting) { this.arrived?.(); return false; }
    if (same(before, frame)) return false;
    const now = Date.now(); const idle = now - this.options.touchedAt() >= ACTIVE_MS; const moving = now - this.movedAt < MOVING_MS; this.movedAt = now;
    if (same(this.shown, frame)) { if (this.sure) this.clear(); else this.wait(BLINK_MS); return false; }
    const small = idle && before !== null && similar(before, frame);
    // 흐린 장면을 끼우면 커서가 깜박일 때마다 화면이 깜박인다. 보이는 화면에서 벗어난 때부터 센다.
    if (this.sharp && small && !moving) { if (!this.timer || same(this.shown, before)) this.wait(BLINK_MS); return false; }
    this.shown = frame; this.sharp = this.sure = false;
    if (!idle) this.misses = 0;
    this.wait(idle ? Math.max(STILL_MS, this.shotAt + this.gap() - now) : STILL_MS);
    return true;
  }

  stop(): void { this.stopped = true; this.clear(); }

  private gap(): number { return Math.min(RETRY_MAX_MS, QUIET_GAP_MS * 2 ** this.misses); }

  // 선명한 그림을 쓰지 못할 때 지금 장면을 그대로 보인다.
  private reveal(): void {
    if (same(this.shown, this.page)) return;
    this.shown = this.page; this.sharp = this.sure = false; this.options.send(this.page!);
  }

  private clear(): void { clearTimeout(this.timer); this.timer = undefined; }

  private wait(ms: number): void { this.clear(); if (!this.stopped) this.timer = setTimeout(() => { this.timer = undefined; void this.shoot(); }, ms); }

  // 다음 장면이 오거나 SETTLE_MS가 지날 때까지 기다린다.
  private async nextFrame(): Promise<void> {
    await new Promise<void>((resolve) => { const timer = setTimeout(resolve, SETTLE_MS); this.arrived = () => { clearTimeout(timer); resolve(); }; });
    this.arrived = undefined;
  }

  private async shoot(): Promise<void> {
    const before = this.page;
    if (!before || this.stopped) return;
    const from = Date.now(); const idle = from - this.options.touchedAt();
    // 미루는 동안 숨겨 둔 장면이 있으면 먼저 보인다.
    if (this.options.blocked() || idle < STILL_MS) { this.reveal(); this.wait(Math.max(20, STILL_MS - idle)); return; }
    this.shooting = true;
    const data = await this.options.capture().catch(() => null);
    if (data !== null && !similar(before, this.page!)) await this.nextFrame();
    this.shooting = false; this.shotAt = Date.now(); this.movedAt = 0;
    if (this.stopped) return;
    // 찍는 사이 만졌으면 앞뒤가 같아도 잠깐 바뀐 화면이 찍혔을 수 있다.
    const page = this.page!; const touched = this.options.touchedAt() >= from;
    if (data !== null && !touched && similar(before, page)) {
      const again = this.sharp && same(this.shown, before);
      this.shown = before; this.sharp = true; this.sure = again || same(page, before); this.misses = 0;
      this.options.send({ ...before, data, still: true });
      if (!same(page, before)) this.wait(BLINK_MS);
      return;
    }
    // 찍는 사이 크게 바뀌었거나 찍지 못했다. 지금 장면을 보인다.
    this.reveal();
    if (touched) { this.wait(STILL_MS); return; }
    this.wait(this.gap()); this.misses += 1;
  }
}

// 같은 문서의 같은 그림인지. 새로고침해 그림이 같아도 문서가 바뀐 것은 알려야, 그 뒤의 누르기가 옛 문서의 것으로 버려지지 않는다.
function same(a: BrowserFrame | null, b: BrowserFrame | null): boolean { return a?.data === b?.data && a?.page === b?.page; }

function similar(a: BrowserFrame, b: BrowserFrame): boolean {
  return a.page === b.page && a.width === b.width && a.height === b.height && Math.abs(a.data.length - b.data.length) <= a.data.length * SMALL_CHANGE;
}
