// 원격 브라우저를 굴릴 때 새 장면을 기다리지 않고 지금 그림을 먼저 민다(#369).
// 보낸 만큼에서 장면에 이미 나타난 만큼을 뺀 것이 ahead이고, 장면이 오면 그만큼 줄어든다.

// 굴렸는데 이만큼 지나도 장면이 움직이지 않으면 페이지가 굴러가지 않는 것이다(안쪽 칸, 끝, 굴리기를 막은 페이지).
const STUCK_MS = 400;
// 그림 밖은 아직 모르는 부분이라 빈칸으로 보인다. 화면의 이 비율까지만 먼저 민다.
const MAX_AHEAD = 0.25;

export class ScrollFollow {
  private y = 0;
  private max = Infinity;
  private height = 0;
  private ahead = 0;
  // 페이지가 실제로 굴러가는 것을 장면에서 본 뒤에만 먼저 민다.
  private trusted = false;
  private waitingSince = 0;

  // 굴리기를 보냈다.
  sent(dy: number, now: number): void {
    if (!dy) return;
    if (!this.ahead) this.waitingSince = now;
    this.ahead += dy;
    this.clamp();
  }

  // 새 장면이 왔다. 옛 버전의 서버는 위치를 주지 않으므로 그때는 밀지 않는다.
  frame(frame: { height: number; scrollY?: number; scrollMax?: number }, now: number): void {
    if (frame.scrollY === undefined) { this.trusted = false; this.ahead = 0; return; }
    const moved = frame.scrollY - this.y;
    this.y = frame.scrollY; this.height = frame.height; this.max = frame.scrollMax === undefined ? Infinity : Math.max(frame.scrollMax, frame.scrollY);
    if (!moved) return;
    this.trusted = true; this.waitingSince = now;
    const left = this.ahead - moved;
    // 보낸 것보다 더 움직였으면 페이지가 스스로 옮긴 것이다.
    this.ahead = Math.sign(left) === Math.sign(this.ahead) ? left : 0;
    this.clamp();
  }

  // 지금 그림을 위로 밀 양(원격 페이지의 픽셀)
  shift(now: number): number {
    if (this.ahead && now - this.waitingSince > STUCK_MS) { this.ahead = 0; this.trusted = false; }
    if (!this.trusted) return 0;
    const limit = this.height * MAX_AHEAD;
    return Math.max(-limit, Math.min(limit, this.ahead));
  }

  // 그쪽으로 더 굴러갈 곳이 없는지
  ended(dy: number): boolean { return this.trusted && (dy > 0 ? this.y + this.ahead >= this.max : this.y + this.ahead <= 0); }

  // 페이지의 처음과 끝을 넘겨 밀지 않는다.
  private clamp(): void { this.ahead = Math.max(-this.y, Math.min(this.max - this.y, this.ahead)); }
}

// 튕긴 뒤 속도가 1/e로 줄어드는 시간. 휴대폰 브라우저와 비슷하게 맞췄다.
const GLIDE_MS = 325;
const GLIDE_START = 0.2;
const GLIDE_STOP = 0.03;
const GLIDE_MAX = 5;
// 떼기 직전의 이만큼만 보고 속도를 정한다. 멈췄다가 떼면 미끄러지지 않는다.
const SPEED_MS = 90;

// 손가락의 움직임에서 튕긴 속도를 재고, 뗀 뒤 프레임마다 더 굴릴 양을 준다.
export class Glide {
  private moves: Array<{ at: number; dx: number; dy: number }> = [];
  private vx = 0; private vy = 0; private at = 0;

  move(dx: number, dy: number, now: number): void { this.moves.push({ at: now, dx, dy }); while (this.moves.length && now - this.moves[0].at > SPEED_MS) this.moves.shift(); }

  // 뗐다. 미끄러질 만큼 빨랐으면 true를 준다. 더 많이 움직인 방향으로만 미끄러진다.
  release(now: number): boolean {
    const recent = this.moves.filter((move) => now - move.at <= SPEED_MS); this.moves = [];
    if (recent.length < 2) return false;
    // 첫 움직임은 그 앞의 시간 동안 움직인 것이라 거리에서 뺀다.
    const span = Math.max(10, recent.at(-1)!.at - recent[0].at); const sum = (key: "dx" | "dy"): number => recent.slice(1).reduce((total, move) => total + move[key], 0) / span;
    const [vx, vy] = [sum("dx"), sum("dy")]; const cap = (value: number): number => Math.max(-GLIDE_MAX, Math.min(GLIDE_MAX, value));
    this.vx = Math.abs(vx) > Math.abs(vy) ? cap(vx) : 0; this.vy = Math.abs(vx) > Math.abs(vy) ? 0 : cap(vy); this.at = now;
    if (Math.hypot(this.vx, this.vy) >= GLIDE_START) return true;
    this.stop(); return false;
  }

  // 앞 프레임 뒤로 굴릴 양. 다 멈췄으면 null을 준다.
  step(now: number): { dx: number; dy: number } | null {
    if (!this.vx && !this.vy) return null;
    const passed = Math.min(100, now - this.at); this.at = now;
    const travel = GLIDE_MS * (1 - Math.exp(-passed / GLIDE_MS)); const move = { dx: this.vx * travel, dy: this.vy * travel };
    const slow = Math.exp(-passed / GLIDE_MS); this.vx *= slow; this.vy *= slow;
    if (Math.hypot(this.vx, this.vy) < GLIDE_STOP) this.stop();
    return move;
  }

  stop(): void { this.vx = this.vy = 0; this.moves = []; }
}
