import type { BrowserScroll } from "../../../shared/browser";

// 원격 브라우저를 굴릴 때 새 장면을 기다리지 않고 지금 그림을 먼저 민다(#369).
// 휠마다 번호를 붙여 보내고, 서버는 그것을 처리한 뒤 실제로 굴러간 위치를 알려 준다.
// 가야 할 곳(goal)은 마지막으로 들은 위치에 아직 답이 오지 않은 휠을 더한 것이고, 지금 장면의 위치와의 차이만큼 민다.

// 이보다 가까우면 도착한 것이다. 크롬은 위치를 소수로 주고 장면에서는 조금 어긋난다.
const ARRIVED = 1.5;
// 그림 밖은 아직 모르는 부분이라 빈칸으로 보인다. 화면의 이 비율까지만 먼저 민다.
const MAX_AHEAD = 0.25;
// 답이 이만큼 오지 않으면 잃은 것으로 본다(연결이 바뀜).
const LOST_MS = 3_000;
// 다 굴러갔는데 장면이 오지 않는 채로 이만큼 지나면 그 장면이 지금 화면이다.
const QUIET_MS = 1_000;

export class ScrollFollow {
  private page: string | undefined;
  // 지금 장면의 위치와 높이
  private y = 0; private height = 0;
  private settled = 0; private settledAt = 0; private max = Infinity;
  private waiting: Array<{ id: number; dy: number; at: number }> = []; private unsent = 0;
  // 페이지가 실제로 굴러가는 것을 들은 뒤에만 먼저 민다. 안쪽 칸만 굴러가거나 굴리기를 막은 페이지일 수 있다.
  private trusted = false;
  // 같은 채팅을 보는 다른 화면의 번호와 겹치지 않게 한다.
  private lastId = Math.floor(Math.random() * 1e12);

  // 굴렸다. flush가 모아서 보낸다.
  add(dy: number): void { this.unsent += dy; }

  // 모인 것을 보낸다. 휠에 붙일 번호를 준다.
  flush(now: number): number { this.waiting.push({ id: this.lastId += 1, dy: this.unsent, at: now }); this.unsent = 0; return this.lastId; }

  // 답을 기다리는 휠의 수
  get pending(): number { return this.waiting.length; }

  // 새 장면이 왔다. 다른 문서로 바뀌었으면 앞의 것을 모두 버리고 true를 준다. 옛 버전의 서버는 위치를 주지 않으므로 그때는 밀지 않는다.
  frame(frame: { height: number; scrollY?: number; page?: string }): boolean {
    const before = this.y; const changed = frame.page !== this.page; this.page = frame.page;
    this.y = frame.scrollY ?? 0; this.height = frame.height;
    if (changed || frame.scrollY === undefined) { this.forget(); this.max = Infinity; return changed; }
    // 다 굴러간 뒤 페이지가 스스로 옮겨 가야 할 곳에서 멀어지면 그것을 따른다.
    const left = Math.abs(this.y - this.settled);
    if (this.idle() && (left < ARRIVED || this.y !== before && left > Math.abs(before - this.settled))) this.settled = this.y;
    return false;
  }

  // 휠 하나를 처리한 뒤의 위치를 들었다. 다른 화면이 굴린 것이면 버린다.
  settle({ id, page, from, y, max }: BrowserScroll, now: number): void {
    const at = this.waiting.findIndex((item) => item.id === id);
    if (at < 0 || page !== this.page) return;
    this.max = max;
    const wanted = this.walk(from, this.waiting.splice(0, at + 1));
    if (Math.abs(y - from) >= ARRIVED) this.trusted = true; else if (Math.abs(wanted - from) >= ARRIVED) this.trusted = false;
    this.settled = y; this.settledAt = now;
  }

  // 지금 그림을 위로 밀 양(원격 페이지의 픽셀)
  shift(now: number): number {
    if (this.waiting.length && now - this.waiting[0].at > LOST_MS) this.forget();
    if (this.idle() && now - this.settledAt > QUIET_MS) this.settled = this.y;
    const ahead = this.goal() - this.y; const limit = this.height * MAX_AHEAD;
    if (!this.trusted || this.idle() && Math.abs(ahead) < ARRIVED) return 0;
    return Math.max(-limit, Math.min(limit, ahead));
  }

  // 그쪽으로 더 굴러갈 곳이 없는지
  ended(dy: number): boolean { return dy !== 0 && this.trusted && (dy > 0 ? this.goal() >= this.max - ARRIVED : this.goal() <= 0); }

  private idle(): boolean { return !this.waiting.length && !this.unsent; }
  private goal(): number { return this.walk(this.settled, [...this.waiting, { dy: this.unsent }]); }
  // 페이지의 처음과 끝을 넘기지 않고 차례로 굴린다.
  private walk(from: number, moves: Array<{ dy: number }>): number { return moves.reduce((y, { dy }) => Math.max(0, Math.min(this.max, y + dy)), from); }
  private forget(): void { this.waiting = []; this.settled = this.y; this.trusted = false; }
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
