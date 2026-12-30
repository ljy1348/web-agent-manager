import { describe, expect, it } from "vitest";
import { HoleShot, type Region } from "../src/client/features/browser/hole-shot";

const all: Region = { x: 0, y: 0, width: 300, height: 200 };
// 0.25초마다 살피며 ms 동안 몇 번 찍는지 센다. 찍는 데 0.2초가 걸린다.
function run(hole: HoleShot, from: number, ms: number, same: boolean, seen = all): number {
  let count = 0; for (let now = from; now < from + ms; now += 250) if (hole.due(now, seen, 300, 200)) { hole.asked(seen, 300, 200); hole.took(now + 200, seen, same); count += 1; }
  return count;
}

describe("구멍을 다시 찍는 때 (#376)", () => {
  it("처음과 조금 뒤에 한 장씩 찍고, 저절로 바뀌는 광고도 10초에 한 장을 넘지 않는다", () => {
    expect(run(new HoleShot(), 0, 30_000, false)).toBeLessThanOrEqual(4);
    // 바뀌지 않으면 점점 뜸해진다.
    expect(run(new HoleShot(), 0, 300_000, true)).toBeLessThanOrEqual(9);
  });

  it("더 많이 보이거나 크기가 바뀌면 찍고, 그대로거나 덜 보이면 찍지 않는다", () => {
    const hole = new HoleShot(); const half = { ...all, height: 80 }; expect(hole.due(0, half, 300, 200)).toBe(true); hole.asked(half, 300, 200); expect(hole.due(10, all, 300, 200)).toBe(false); hole.took(100, half, false);
    expect(hole.due(200, { ...all, height: 40 }, 300, 200)).toBe(false); expect(hole.due(200, half, 300, 200)).toBe(false); expect(hole.due(200, half, 300, 260)).toBe(true); expect(hole.due(200, all, 300, 200)).toBe(true);
    // 원격이 덜 보여 준 만큼만 찍혀도 같은 자리를 거듭 청하지 않는다.
    hole.asked(all, 300, 200); hole.took(300, { ...all, height: 150 }, false); expect(hole.due(400, all, 300, 200)).toBe(false);
  });

  it("만지면 바로 두 장을 찍고, 찍는 사이에 만져도 놓치지 않는다. 찍지 못하면 쉬었다 다시 한다", () => {
    const hole = new HoleShot(); run(hole, 0, 5_000, false); hole.stir(5_000, true); expect(run(hole, 5_000, 4_000, false)).toBe(2);
    const busy = new HoleShot(); busy.asked(all, 300, 200); busy.stir(100, true); busy.took(200, all, false); expect(busy.due(400, all, 300, 200)).toBe(false); expect(busy.due(500, all, 300, 200)).toBe(true);
    const lost = new HoleShot(); lost.asked(all, 300, 200); lost.took(100, null, false); expect([lost.empty, lost.due(1_000, all, 300, 200), lost.due(2_100, all, 300, 200)]).toEqual([true, false, true]);
  });
});
