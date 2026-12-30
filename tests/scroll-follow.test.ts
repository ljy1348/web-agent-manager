import { describe, expect, it } from "vitest";
import { fixedBands } from "../src/client/features/browser/frame-canvas";
import { Glide, ScrollFollow } from "../src/client/features/browser/scroll-follow";

// 원격 브라우저가 손가락을 바로 따라오고 미끄러지는지 확인한다(#369).
describe("새 장면을 기다리지 않고 먼저 밀기", () => {
  const frame = (scrollY: number, page = "a") => ({ height: 800, scrollY, page });
  const send = (follow: ScrollFollow, dy: number, now: number): number => { follow.add(dy); return follow.flush(now); };
  const settle = (follow: ScrollFollow, id: number, from: number, y: number, now: number, max = 5_000): void => { follow.settle({ ids: [id], page: "a", moved: true, at: { from, y, max } }, now); };
  // 페이지가 굴러가는 것을 한 번 들은 상태로 만든다.
  function ready(at = 1_000, max = 5_000): ScrollFollow { const follow = new ScrollFollow(); follow.frame(frame(at - 10)); settle(follow, send(follow, 10, 0), at - 10, at, 0, max); follow.frame(frame(at)); expect(follow.shift(0)).toBe(0); return follow; }

  it("보낸 만큼 바로 밀고, 장면이 따라온 만큼 되돌린다", () => {
    const follow = ready(); const first = send(follow, 60, 10); follow.add(40); expect(follow.shift(20)).toBe(100);
    const second = follow.flush(30); settle(follow, first, 1_000, 1_060, 60); expect(follow.shift(60)).toBe(100);
    follow.frame(frame(1_060)); expect(follow.shift(100)).toBe(40);
    settle(follow, second, 1_060, 1_100, 110); expect(follow.shift(110)).toBe(40); follow.frame(frame(1_100)); expect(follow.shift(140)).toBe(0);
    // 방향을 바꿔도 그림이 튀지 않는다.
    follow.add(50); follow.add(-80); expect(follow.shift(210)).toBe(-30);
  });

  it("소수로 굴러가 조금 어긋나도 다음 손짓을 바로 따라간다", () => {
    const follow = ready();
    for (let turn = 0, y = 1_000; turn < 20; turn += 1) {
      const now = turn * 2_000; const from = y; const id = send(follow, 33.7, now); expect(follow.shift(now), `${turn}번째`).toBeCloseTo(33.7, 0);
      y = Math.round((y + 33.7) * 4) / 4; settle(follow, id, from, y, now + 50); follow.frame(frame(Math.round(y * 2) / 2)); expect(follow.shift(now + 60)).toBe(0);
    }
  });

  it("답이 늦어도 되돌아가지 않고, 굴러가지 않는 곳이라고 들으면 바로 되돌린다", () => {
    const late = ready(); const id = send(late, 100, 10); expect(late.shift(2_500)).toBe(100); settle(late, id, 1_000, 1_100, 2_500); expect(late.shift(2_510)).toBe(100);
    const stuck = ready(); settle(stuck, send(stuck, 100, 10), 1_000, 1_000, 60); expect(stuck.shift(60)).toBe(0);
    // 그 뒤에는 다시 굴러가는 것을 들을 때까지 밀지 않는다.
    const next = send(stuck, 100, 70); expect(stuck.shift(80)).toBe(0); settle(stuck, next, 1_000, 1_100, 100); send(stuck, 20, 110); expect(stuck.shift(110)).toBe(120);
    // 연결이 바뀌어 답을 영영 받지 못하면 버린다.
    const lost = ready(); send(lost, 100, 10); expect(lost.shift(4_000)).toBe(0);
  });

  it("합쳐서 처리한 휠의 답은 내 번호까지 모두 끝난 것으로 보고, 아직 모른다는 답에는 그림을 그대로 둔다", () => {
    // 다른 화면의 번호가 섞여 있고, 마지막 번호가 남의 것이어도 내 것을 찾는다.
    const both = ready(); const first = send(both, 60, 10); const second = send(both, 40, 20); const theirs = second + 5e12;
    expect(both.settle({ ids: [first, second, theirs], page: "a", moved: true, at: { from: 1_000, y: 1_100, max: 5_000 } }, 60)).toBe(second); expect([both.pending, both.shift(60)]).toEqual([0, 100]);
    expect(both.settle({ ids: [theirs], page: "a", moved: false }, 70)).toBeNull(); expect(both.shift(70)).toBe(100);
    // 페이지가 바빠 아직 모르면 되돌리지 않고, 다음 손짓도 따라간다. 확인창이 떠 처리하지 못했으면 그 자리로 되돌린다.
    const busy = ready(); busy.settle({ ids: [send(busy, 100, 10)], page: "a", moved: null }, 20); expect(busy.shift(30)).toBe(100); send(busy, 50, 40); expect(busy.shift(50)).toBe(150);
    const refused = ready(); refused.settle({ ids: [send(refused, 100, 10)], page: "a", moved: false }, 20); expect(refused.shift(30)).toBe(0);
  });

  it("스스로 부드럽게 굴러가는 페이지에서는 먼저 밀지 않는다", () => {
    const smooth = ready(); settle(smooth, send(smooth, 100, 10), 1_000, 1_020, 40); expect(smooth.shift(40)).toBe(0); smooth.add(100); expect(smooth.shift(50)).toBe(0);
  });

  it("페이지의 처음과 끝을 넘지 않고, 빈칸이 화면의 4분의 1을 넘지 않는다", () => {
    const top = ready(20); top.add(-300); expect(top.shift(10)).toBe(-20); expect(top.ended(-1)).toBe(true); expect(top.ended(1)).toBe(false);
    // 맨 위에서 가로로만 굴리는 것은 끝이 아니다.
    expect(top.ended(0)).toBe(false);
    const end = ready(4_970); end.add(300); expect(end.shift(10)).toBe(30); expect(end.ended(1)).toBe(true);
    const far = ready(); far.add(900); expect(far.shift(10)).toBe(200);
  });

  it("처음 보는 페이지, 다른 문서, 위치를 주지 않는 옛 서버에서는 밀지 않는다", () => {
    const fresh = new ScrollFollow(); fresh.frame(frame(700)); fresh.add(100); expect(fresh.shift(10)).toBe(0);
    const moved = ready(); send(moved, 100, 10); expect(moved.frame(frame(300, "b"))).toBe(true); expect(moved.shift(20)).toBe(0); moved.add(50); expect(moved.shift(30)).toBe(0);
    const old = ready(); old.frame({ height: 800 }); old.add(100); expect(old.shift(10)).toBe(0);
    // 다른 화면이 굴린 것과 앞 문서의 답은 버린다.
    const other = ready(); const id = send(other, 100, 10); settle(other, id + 5e12, 1_000, 3_000, 20); expect(other.settle({ ids: [id], page: "z", moved: true, at: { from: 0, y: 0, max: 0 } }, 20)).toBeNull(); expect(other.shift(20)).toBe(100);
  });

  it("다 굴러간 뒤 페이지가 스스로 옮기면 그것을 따른다", () => {
    const jump = ready(); jump.frame(frame(3_000)); expect(jump.shift(20)).toBe(0); jump.add(50); expect(jump.shift(30)).toBe(50);
    const quiet = ready(); settle(quiet, send(quiet, 100, 10), 1_000, 1_100, 20); expect(quiet.shift(500)).toBe(100); expect(quiet.shift(1_100)).toBe(0);
    // 그런 곳에서는 굴릴 때마다 밀렸다 되돌아오지 않게, 장면이 답을 따라오는 것을 볼 때까지 밀지 않는다.
    settle(quiet, send(quiet, 100, 1_200), 1_100, 1_200, 1_210); expect(quiet.shift(1_220)).toBe(0); quiet.frame(frame(1_200)); quiet.add(50); expect(quiet.shift(1_300)).toBe(50);
  });
});

describe("튕기면 미끄러지기", () => {
  const swipe = (glide: Glide, speed: number, until = 100): void => { for (let at = 0; at <= until; at += 10) glide.move(0, speed * 10, at); };
  it("튕긴 속도로 시작해 서서히 멈춘다", () => {
    const glide = new Glide(); swipe(glide, 2); expect(glide.release(105)).toBe(true);
    const steps: number[] = []; for (let at = 121; at < 5_000; at += 16) { const move = glide.step(at); if (!move) break; expect(move.dx).toBe(0); steps.push(move.dy); }
    expect(steps[0]).toBeGreaterThan(20); for (let at = 2; at < steps.length; at += 1) expect(steps[at]).toBeLessThan(steps[at - 1]);
    // 속도 2px/ms에 325ms를 곱한 만큼 간다.
    const total = steps.reduce((sum, step) => sum + step, 0); expect(total).toBeGreaterThan(600); expect(total).toBeLessThan(655);
    expect(glide.step(9_000)).toBeNull();
  });
  it("화면이 바빠 움직임이 하나로 묶여 와도 튕긴 것을 알아본다", () => {
    const once = new Glide(); once.press(0); once.move(0, 160, 80); expect(once.release(85)).toBe(true); expect(once.step(101)!.dy).toBeGreaterThan(20);
    // 끌던 중에 120ms 동안 막혔다가 하나로 묶여 왔다.
    const late = new Glide(); late.press(0); late.move(0, 20, 10); late.move(0, 20, 20); late.move(0, 200, 140); expect(late.release(145)).toBe(true);
    // 오래 대고 있다가 조금 움직인 것과, 움직인 뒤 멈춘 것은 튕긴 것이 아니다.
    const held = new Glide(); held.press(0); held.move(0, 40, 900); expect(held.release(905)).toBe(false); const rest = new Glide(); rest.press(0); rest.move(0, 160, 80); expect(rest.release(300)).toBe(false);
  });
  it("멈췄다가 떼거나 천천히 움직였으면 미끄러지지 않고, 누르면 바로 선다", () => {
    const held = new Glide(); swipe(held, 2); expect(held.release(300)).toBe(false);
    const slow = new Glide(); swipe(slow, 0.1); expect(slow.release(105)).toBe(false);
    const pressed = new Glide(); swipe(pressed, 2); pressed.release(105); pressed.stop(); expect(pressed.step(130)).toBeNull();
  });
});

it("굴러가도 그대로인 위아래 줄만 고정된 것으로 본다", () => {
  // 100줄 가운데 위 12줄과 아래 5줄은 고정이고, 나머지는 줄마다 색이 다르다.
  const rows = (y: number, noise: number): Uint8ClampedArray => Uint8ClampedArray.from({ length: 100 * 32 * 4 }, (_, at) => { const row = Math.floor(at / 128); const fixed = row < 12 || row >= 95; return (fixed ? 40 + row : ((row + y) * 37) % 200) + (at % 2 ? noise : 0); });
  expect(fixedBands({ rows: rows(0, 0), count: 100, y: 0 }, { rows: rows(20, 4), count: 100, y: 20 })).toEqual({ top: 0.12, bottom: 0.05 });
  // 색이 한 가지인 페이지는 굴러가도 그대로다. 고정된 줄로 보지 않는다.
  const flat = new Uint8ClampedArray(100 * 32 * 4).fill(255);
  expect(fixedBands({ rows: flat, count: 100, y: 0 }, { rows: flat, count: 100, y: 20 })).toEqual({ top: 0, bottom: 0 });
  // 한 색으로 된 머리글은 조금 굴려도 고정으로 보고, 바로 밑의 빈 부분은 빼낸다. 머리글 아래 5줄은 흰 빈칸이고 그 밑에 내용이 있다.
  const plain = (y: number): Uint8ClampedArray => Uint8ClampedArray.from({ length: 100 * 32 * 4 }, (_, at) => { const row = Math.floor(at / 128); return row < 15 ? 20 : row + y < 40 ? 255 : ((row + y) * 37) % 200; });
  for (const [from, to] of [[0, 5], [5, 0], [0, 12], [12, 0]]) expect(fixedBands({ rows: plain(from), count: 100, y: from }, { rows: plain(to), count: 100, y: to }), `${from}->${to}`).toEqual({ top: 0.15, bottom: 0 });
  // 아래가 넓은 한 색이고 위만 고정된 페이지. 위로 굴릴 때도 같다.
  const mixed = (): Uint8ClampedArray => Uint8ClampedArray.from(flat, (value, at) => Math.floor(at / 128) < 10 ? 20 : value);
  expect(fixedBands({ rows: mixed(), count: 100, y: 0 }, { rows: mixed(), count: 100, y: 20 }).bottom).toBe(0);
  expect(fixedBands({ rows: rows(20, 0), count: 100, y: 20 }, { rows: rows(0, 0), count: 100, y: 0 })).toEqual({ top: 0.12, bottom: 0.05 });
});
