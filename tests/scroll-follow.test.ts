import { describe, expect, it } from "vitest";
import { fixedBands } from "../src/client/features/browser/frame-canvas";
import { Glide, ScrollFollow } from "../src/client/features/browser/scroll-follow";

// 원격 브라우저가 손가락을 바로 따라오고 미끄러지는지 확인한다(#369).
describe("새 장면을 기다리지 않고 먼저 밀기", () => {
  const frame = (scrollY: number, scrollMax = 5_000) => ({ height: 800, scrollY, scrollMax });
  // 페이지가 굴러가는 것을 한 번 본 상태로 만든다.
  function ready(at = 1_000, max = 5_000): ScrollFollow { const follow = new ScrollFollow(); follow.frame(frame(at - 1, max), 0); follow.frame(frame(at, max), 0); return follow; }

  it("보낸 만큼 바로 밀고, 장면이 따라온 만큼 되돌린다", () => {
    const follow = ready(); follow.sent(60, 10); follow.sent(40, 20);
    expect(follow.shift(20)).toBe(100);
    follow.frame(frame(1_060), 100); expect(follow.shift(100)).toBe(40);
    follow.frame(frame(1_100), 140); expect(follow.shift(140)).toBe(0);
    // 방향을 바꿔도 그림이 튀지 않는다.
    follow.sent(50, 200); follow.sent(-80, 210); expect(follow.shift(210)).toBe(-30);
  });

  it("페이지의 처음과 끝을 넘지 않고, 빈칸이 화면의 4분의 1을 넘지 않는다", () => {
    const top = ready(20); top.sent(-300, 10); expect(top.shift(10)).toBe(-20); expect(top.ended(-1)).toBe(true); expect(top.ended(1)).toBe(false);
    const end = ready(4_970); end.sent(300, 10); expect(end.shift(10)).toBe(30); expect(end.ended(1)).toBe(true);
    const far = ready(); far.sent(900, 10); expect(far.shift(10)).toBe(200);
  });

  it("굴러가지 않는 자리와 위치를 주지 않는 옛 서버에서는 밀지 않는다", () => {
    const fresh = new ScrollFollow(); fresh.frame(frame(0), 0); fresh.sent(100, 10); expect(fresh.shift(10)).toBe(0);
    const stuck = ready(); stuck.sent(100, 10); expect(stuck.shift(300)).toBe(100); expect(stuck.shift(500)).toBe(0);
    stuck.sent(100, 600); expect(stuck.shift(600)).toBe(0);
    const old = ready(); old.frame({ height: 800 }, 5); old.sent(100, 10); expect(old.shift(10)).toBe(0);
    // 페이지가 스스로 옮긴 것은 밀어 둔 것으로 갚지 않는다.
    const jump = ready(); jump.sent(50, 10); jump.frame(frame(3_000), 20); expect(jump.shift(20)).toBe(0);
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
