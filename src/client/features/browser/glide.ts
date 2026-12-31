// 손가락을 받지 못하는 옛 버전의 컴퓨터에 휠로 보낼 때, 튕긴 뒤 미끄러지는 것을 대신한다.
// TODO: 1.0.0-preview.75까지의 컴퓨터를 지원하지 않게 되면 이 파일과 화면에서 휠로 끄는 길을 지운다.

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

  // 손가락을 댔다. 움직임이 한 번에 묶여 와도 속도를 알 수 있게 처음 시각을 적어 둔다.
  press(now: number): void { this.stop(); this.moves = [{ at: now, dx: 0, dy: 0 }]; }

  // 화면이 처리한 때가 아니라 손가락이 움직인 때(event.timeStamp)를 받는다. 화면이 바쁘면 여러 움직임이 하나로 묶여 늦게 온다.
  move(dx: number, dy: number, now: number): void { this.moves.push({ at: now, dx, dy }); while (this.moves.length > 2 && now - this.moves[1].at > SPEED_MS) this.moves.shift(); }

  // 뗐다. 미끄러질 만큼 빨랐으면 true를 준다. 더 많이 움직인 방향으로만 미끄러진다.
  release(now: number): boolean {
    const all = this.moves; this.moves = []; let recent = all.filter((move) => now - move.at <= SPEED_MS);
    // 묶여 와서 하나뿐이면 바로 앞의 것부터 잰다. 멈췄다가 뗀 것이면 하나도 없다.
    if (recent.length === 1) recent = all.slice(-2);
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
