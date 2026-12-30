import type { BrowserFrame } from "./realtime";

// 화면이 이만큼 그대로면 멎은 것으로 본다.
const STILL_MS = 150;
// 사용자가 만지지 않았는데 깜박이는 커서처럼 저절로 바뀌는 화면은 이 간격으로만 다시 찍는다.
const QUIET_GAP_MS = 1_000;
// 사용자가 만진 뒤 이 시간 안에 온 장면은 조작의 결과로 보고 바로 보인다.
const ACTIVE_MS = 1_000;
// 찍은 뒤 이 시간까지는 크롬이 찍느라 그린 장면이 섞여 온다.
const ECHO_MS = 400;
// 선명한 장면을 기다리느라 작은 장면을 미루는 가장 긴 시간. 찍지 못해도 이때는 보인다.
const HOLD_MS = 1_500;
// 그림의 양이 이보다 적게 달라졌으면 커서처럼 작은 변화로 본다. 잘못 보아도 HOLD_MS 안에는 보인다.
const SMALL_CHANGE = 0.02;
// 버린 장면을 확인하려고 다시 찍거나 찍지 못해 다시 할 때, 간격을 두 배씩 이만큼까지 늘린다.
const CHECK_MAX_MS = 30_000;

export interface StillFramesOptions {
  // 지금 화면을 선명하게 찍는다.
  capture: () => Promise<string>;
  send: (frame: BrowserFrame) => void;
  // 사용자가 마지막으로 만진 때. 마우스를 올려놓기만 한 것도 센다.
  touchedAt: () => number;
  // 회선이 밀려 새 장면을 받지 않고 있으면 화면이 멎은 것이 아니다.
  blocked: () => boolean;
}

// 움직이는 동안에는 작은 장면을 그대로 보내게 하고, 멎으면 선명한 한 장을 찍어 보낸다(#364).
// 지킬 것은 둘이다. 보이지 않은 장면이 있으면(버린 것도) 다시 찍을 타이머가 남아 있고, 미룬 장면은 HOLD_MS 안에 보인다.
// 그래서 어떤 장면을 잘못 버려도 화면이 옛 그림으로 굳지 않는다.
export class StillFrames {
  private timer?: ReturnType<typeof setTimeout>; private holdTimer?: ReturnType<typeof setTimeout>;
  private last: BrowserFrame | null = null; private lastAt = 0; private movingFrom = 0; private shownAt = 0;
  private capturing = false; private captureFrom = 0; private capturedAt = 0; private failures = 0; private same = 0; private dropped = false; private stopped = false;
  // 마지막에 찍은 그림과, 지금도 그것이 보이고 있는지
  private picture = ""; private sharp = false;
  // 찍어서 그 그림과 같다고 확인한 작은 장면. suspects는 찍느라 생긴 것인지 다음에 찍어 보고 정한다.
  private known = new Set<string>(); private suspects = new Set<string>();

  constructor(private readonly options: StillFramesOptions) {}

  // 새 장면을 어떻게 할지 정한다. show는 바로 보내고, wait는 미루고, drop은 찍느라 생긴 장면이라 버린다.
  accept(frame: BrowserFrame): "show" | "wait" | "drop" {
    const { last } = this;
    // 방금과 똑같은 장면은 새 소식이 아니다. 크롬은 찍는 동안 같은 장면을 다시 주기도 한다. 앞의 것이 이미 보였거나 곧 찍힌다.
    if (last && frame.data === last.data && frame.width === last.width) return "drop";
    const now = Date.now(); const touched = this.options.touchedAt();
    const echo = (this.capturing || now - this.capturedAt < ECHO_MS) && touched < this.captureFrom;
    if (echo && last && (enlarged(frame, last) || (this.sharp && this.known.has(frame.data)))) { this.dropped = true; if (!this.capturing) this.recheck(); return "drop"; }
    if (echo) this.suspects.add(frame.data);
    if (now - this.lastAt > STILL_MS * 2) this.movingFrom = now;
    const small = last !== null && last.width === frame.width && Math.abs(last.data.length - frame.data.length) <= last.data.length * SMALL_CHANGE;
    this.last = frame; this.lastAt = now; this.failures = 0;
    this.schedule();
    // 저절로 조금 바뀐 것은 선명한 장면으로만 바꾼다. 흐린 장면을 끼우면 커서가 깜박일 때마다 화면이 깜박인다. 계속 움직이면 바로 보인다.
    if (this.sharp && small && (echo || (now - touched >= ACTIVE_MS && now - this.movingFrom <= ECHO_MS))) {
      if (!this.holdTimer) this.hold();
      return "wait";
    }
    this.shown();
    return "show";
  }

  stop(): void { this.stopped = true; clearTimeout(this.timer); clearTimeout(this.holdTimer); }

  // 작은 장면이 보이게 됐다.
  private shown(): void { this.sharp = false; this.shownAt = Date.now(); this.release(); }

  // 마지막 장면이 온 때부터 HOLD_MS가 지나면 그대로 보인다.
  private hold(): void { this.holdTimer = setTimeout(() => this.reveal(), Math.max(0, this.lastAt + HOLD_MS - Date.now())); }

  private release(): void { clearTimeout(this.holdTimer); this.holdTimer = undefined; }

  // 제때 찍지 못했으면 미룬 장면을 그대로 보인다.
  private reveal(): void { if (this.stopped || !this.last) return; this.shown(); this.options.send(this.last); }

  private wait(ms: number): void { clearTimeout(this.timer); if (!this.stopped) this.timer = setTimeout(() => { this.timer = undefined; void this.shoot(); }, ms); }

  // 버린 장면이 있으면 나중에 한 번 더 찍어 확인한다. 이미 찍기로 했으면 그것으로 된다.
  private recheck(): void { if (this.dropped && !this.timer) this.wait(backoff(this.same)); }

  private schedule(): void {
    const now = Date.now(); const touched = this.options.touchedAt();
    this.wait(Math.max(STILL_MS, (now - touched < ACTIVE_MS ? touched + STILL_MS : this.capturedAt + QUIET_GAP_MS) - now));
  }

  private async shoot(): Promise<void> {
    const frame = this.last;
    if (!frame || this.stopped) return;
    if (this.capturing || Date.now() - this.options.touchedAt() < STILL_MS || this.options.blocked()) { this.wait(STILL_MS); return; }
    const suspects = this.suspects; this.suspects = new Set(); this.dropped = false;
    this.capturing = true; this.captureFrom = Date.now();
    const data = await this.options.capture().catch(() => null);
    this.capturing = false; this.capturedAt = Date.now();
    if (this.stopped) return;
    // 대화상자가 떠 있거나 페이지가 바쁘면 찍지 못한다. 점점 드물게 다시 한다.
    if (!data) { this.wait(backoff(this.failures)); this.failures += 1; return; }
    this.failures = 0;
    // 찍는 사이 더 새로운 작은 장면이 보였으면 그 앞의 그림일 수 있다.
    if (this.shownAt >= this.captureFrom) { this.schedule(); return; }
    // 그림이 그대로면 그 사이에 온 장면들은 화면이 바뀐 것이 아니라 찍느라 생긴 것이다.
    this.same = data === this.picture ? this.same + 1 : 0;
    this.known = data === this.picture ? new Set([...this.known, ...suspects, frame.data]) : new Set([frame.data]);
    if (data !== this.picture || !this.sharp) { this.picture = data; this.sharp = true; this.options.send({ ...frame, data, still: true }); }
    this.release();
    // 찍는 사이 온 것이 있으면 그것만 새로 미룬다.
    if (this.last === frame) this.recheck(); else { this.hold(); this.schedule(); }
  }
}

function backoff(times: number): number { return Math.min(CHECK_MAX_MS, QUIET_GAP_MS * 2 ** times); }

// 찍을 때 크롬이 잠깐 크게 그린 장면인지. 모양은 그대로고 크기만 커진다.
function enlarged(frame: BrowserFrame, last: BrowserFrame): boolean {
  return frame.width > last.width && Math.abs(frame.width / frame.height - last.width / last.height) < 0.02;
}
