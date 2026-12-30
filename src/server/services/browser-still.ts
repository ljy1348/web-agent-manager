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
// 화면이 바뀌지 않았는데 다시 찍거나 찍지 못할 때, 간격을 두 배씩 이만큼까지 늘린다.
const RETRY_MAX_MS = 30_000;

// 페이지를 찍은 구간. 찍는 중이면 to는 Infinity다. scale은 찍는 동안 화면을 몇 배로 그리는지다.
export interface Shot { from: number; to: number; scale: number }

export interface StillFramesOptions {
  // 지금 화면을 선명하게 찍는다.
  capture: () => Promise<string>;
  send: (frame: BrowserFrame) => void;
  // 사용자가 마지막으로 만진 때. 마우스를 올려놓기만 한 것도 센다.
  touchedAt: () => number;
  // 회선이 밀려 새 장면을 받지 않고 있으면 화면이 멎은 것이 아니다.
  blocked: () => boolean;
  // 이 페이지를 마지막으로 찍은 구간. 에이전트가 찍은 것도 센다.
  shot: () => Shot;
  // 장면이 아직 하나도 오지 않았을 때 견줄 크기
  size: { width: number; height: number };
}

// 움직이는 동안에는 작은 장면을 그대로 보내게 하고, 멎으면 선명한 한 장을 찍어 보낸다(#364).
// page는 페이지의 지금 장면이고, covers는 보이고 있는 선명한 그림과 같은 화면인 장면들이다.
// 선명한 그림이 보이는데 page가 covers에 없으면 아직 보이지 않은 변화이며, 그때는 늘 찍을 타이머와 그대로 보일 타이머가 걸려 있다.
export class StillFrames {
  private page: BrowserFrame | null = null; private pageAt = 0; private movingFrom = 0;
  // 작은 장면을 바로 보일 만큼 화면이 바뀐 때
  private changedAt = 0;
  private picture = ""; private sharp = false; private covers = new Set<string>();
  // 찍는 동안 크게 그린 장면. 처음 보는 것이면 그 사이 화면이 바뀌었을 수 있어 다시 찍는다.
  // 같은 화면도 찍을 때마다 글자 가장자리가 조금 다를 수 있어, 그림이 아니라 새 장면이 왔는지로 횟수를 센다.
  private enlarged = new Set<string>(); private recheck = false; private checks = 0;
  private timer?: ReturnType<typeof setTimeout>; private holdTimer?: ReturnType<typeof setTimeout>;
  private capturing = false; private capturedAt = 0; private failures = 0; private stopped = false;

  constructor(private readonly options: StillFramesOptions) {}

  // 새 장면을 어떻게 할지 정한다. show는 바로 보내고, wait는 보내지 않고 두고, drop은 찍느라 크게 그린 것이라 화면의 크기로도 치지 않는다.
  accept(frame: BrowserFrame): "show" | "wait" | "drop" {
    const now = Date.now(); const { page } = this; const shot = this.options.shot(); const shooting = isShooting(shot);
    // 화면은 장면의 크기로 누른 자리를 계산하므로, 크게 그린 장면은 언제 만졌든 보내지 않는다.
    if (isDrawnForShot(frame, page ?? this.options.size, shot)) {
      if (page && !this.enlarged.has(frame.data)) { this.enlarged.add(frame.data); if (this.capturing) this.recheck = true; else if (!this.timer) this.check(); }
      return "drop";
    }
    if (page && frame.data === page.data && frame.width === page.width) return "wait";
    if (now - this.pageAt > STILL_MS * 2) this.movingFrom = now;
    const small = page !== null && page.width === frame.width && Math.abs(page.data.length - frame.data.length) <= page.data.length * SMALL_CHANGE;
    this.page = frame; this.pageAt = now; this.failures = 0;
    // 보이는 그림과 같은 화면으로 돌아왔다. 미루던 것도 지나간 화면이다.
    if (this.sharp && this.covers.has(frame.data)) { this.settle(); return "wait"; }
    if (!shooting) { this.enlarged.clear(); this.checks = 0; }
    this.schedule();
    // 저절로 조금 바뀐 것은 선명한 장면으로만 바꾼다. 흐린 장면을 끼우면 커서가 깜박일 때마다 화면이 깜박인다. 계속 움직이면 바로 보인다.
    const touched = this.options.touchedAt();
    const quiet = small && ((shooting && touched < shot.from) || (now - touched >= ACTIVE_MS && now - this.movingFrom <= ECHO_MS));
    if (!quiet) this.changedAt = now;
    if (quiet && this.sharp) { this.hold(); return "wait"; }
    this.sharp = false; this.settleHold();
    return "show";
  }

  stop(): void { this.stopped = true; this.settle(); }

  private settle(): void { clearTimeout(this.timer); this.timer = undefined; this.settleHold(); }

  private settleHold(): void { clearTimeout(this.holdTimer); this.holdTimer = undefined; }

  // 제때 찍지 못하면 미룬 장면을 그대로 보인다.
  private hold(): void {
    this.holdTimer ??= setTimeout(() => { this.holdTimer = undefined; this.sharp = false; if (this.page) this.options.send(this.page); }, HOLD_MS);
  }

  private wait(ms: number): void { clearTimeout(this.timer); if (!this.stopped) this.timer = setTimeout(() => { this.timer = undefined; void this.shoot(); }, ms); }

  private check(): void { this.wait(backoff(this.checks)); this.checks += 1; }

  private schedule(): void {
    const now = Date.now(); const touched = this.options.touchedAt();
    this.wait(Math.max(STILL_MS, (now - touched < ACTIVE_MS ? touched + STILL_MS : this.capturedAt + QUIET_GAP_MS) - now));
  }

  private async shoot(): Promise<void> {
    const frame = this.page;
    if (!frame || this.stopped) return;
    if (this.capturing || Date.now() - this.options.touchedAt() < STILL_MS || this.options.blocked()) { this.wait(STILL_MS); return; }
    this.capturing = true; this.recheck = false; const from = Date.now();
    const data = await this.options.capture().catch(() => null);
    this.capturing = false; this.capturedAt = Date.now();
    if (this.stopped) return;
    // 대화상자가 떠 있거나 페이지가 바쁘면 찍지 못한다. 점점 드물게 다시 한다.
    if (!data) { this.wait(backoff(this.failures)); this.failures += 1; return; }
    this.failures = 0;
    // 찍는 사이 크게 바뀐 장면을 이미 보였으면 이 그림은 그 앞의 것일 수 있다.
    if (this.changedAt >= from) { this.schedule(); return; }
    const fresh = data !== this.picture; const still = this.page!.data === frame.data;
    if (fresh) this.covers.clear();
    if (still) this.covers.add(frame.data);
    if (fresh || !this.sharp) { this.picture = data; this.sharp = true; this.options.send({ ...frame, data, still: true }); }
    this.settleHold();
    if (!this.covers.has(this.page!.data)) { this.hold(); this.schedule(); } else if (this.recheck) this.check();
  }
}

function backoff(times: number): number { return Math.min(RETRY_MAX_MS, QUIET_GAP_MS * 2 ** times); }

function isShooting(shot: Shot): boolean { return Date.now() - shot.to < ECHO_MS; }

// 찍느라 크롬이 잠깐 다른 배율로 그린 장면인지. page는 원래 크기다.
export function isDrawnForShot(frame: { width: number }, page: { width: number }, shot: Shot): boolean {
  return isShooting(shot) && Math.abs(shot.scale - 1) > 0.01 && Math.abs(frame.width - page.width * shot.scale) <= 2;
}
