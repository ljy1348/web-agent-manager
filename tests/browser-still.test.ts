import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StillFrames } from "../src/server/services/browser-still";

// 크롬 없이 장면이 오는 순서와 시간만 바꿔 본다.
describe("멎은 화면을 선명하게 보내기 (#364)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => vi.useRealTimers());
  // 실제 그림처럼 크기가 비슷하게 채운다. 뒤의 채운 글자는 볼 때 뗀다.
  const small = (data: string, width = 400, height = 700) => ({ data: `${data}#${"-".repeat(2_000)}`, width, height }); const name = (data: string): string => data.split("#")[0];
  function start(picture: () => string | null, during?: () => void) {
    const sent: string[] = [];
    const state = { touchedAt: 0, shots: 0, takes: 60, blocked: false, shown: "", width: 400 }; const shot = { from: 0, to: 0, scale: 2 };
    const inner = new StillFrames({ touchedAt: () => state.touchedAt, blocked: () => state.blocked, shot: () => shot, size: { width: 400, height: 700 }, send: (frame) => { sent.push(name(frame.data)); state.shown = name(frame.data); state.width = frame.width; },
      capture: async () => { state.shots += 1; Object.assign(shot, { from: Date.now(), to: Infinity }); during?.(); const data = picture(); await new Promise((resolve) => setTimeout(resolve, state.takes)); shot.to = Date.now(); if (data === null) throw new Error("대화상자"); return data; } });
    const still = { accept: (frame: ReturnType<typeof small>) => { const use = inner.accept(frame); if (use === "show") { state.shown = name(frame.data); state.width = frame.width; } return use; }, stop: () => inner.stop() };
    return { still, sent, state };
  }

  it("만지는 동안에는 찍지 않고, 손을 떼면 한 장만 보낸다", async () => {
    let page = 0; const { still, sent, state } = start(() => `선명${page}`);
    for (page = 1; page <= 20; page += 1) { state.touchedAt = Date.now(); expect(still.accept(small(`작은${page}`))).toBe("show"); await vi.advanceTimersByTimeAsync(40); }
    expect(state.shots).toBe(0); page = 20; await vi.advanceTimersByTimeAsync(5_000);
    expect([state.shots, sent]).toEqual([1, ["선명20"]]);
  });

  it("찍느라 생긴 장면은 화면이 바뀐 것으로 보지 않는다", async () => {
    let echo: string[] = []; let now = "작은"; const { still, sent, state } = start(() => "선명", () => { expect([small(now), small("커진", 800, 1_400), small(now)].map((frame) => still.accept(frame))).toEqual(["wait", "drop", "wait"]); });
    state.touchedAt = Date.now(); expect(still.accept(small("작은"))).toBe("show");
    // 돌아온 뒤 조금 다른 그림 두 장을 주는 크롬도 있다. 흐린 장면으로 덮지 않고, 한 번 더 찍어 같은 화면인 것을 알면 그만 찍는다.
    echo = ["되돌림1", "되돌림2"]; const uses: string[] = [];
    for (let turn = 0; turn < 4; turn += 1) { const shots = state.shots; while (state.shots === shots && Date.now() < 1_020_000) await vi.advanceTimersByTimeAsync(20); await vi.advanceTimersByTimeAsync(80); if (state.shots > shots) for (const data of echo) { uses.push(still.accept(small(data))); now = data; } }
    expect(uses).toEqual(["wait", "wait", "wait", "wait"]); expect([state.shots, sent]).toEqual([2, ["선명"]]);
    await vi.advanceTimersByTimeAsync(300_000); expect([state.shots, sent]).toEqual([2, ["선명"]]);
  });

  it("작은 장면이 선명한 장면을 덮었으면 그림이 같아도 다시 보낸다", async () => {
    const { still, sent, state } = start(() => "선명"); still.accept(small("작은")); await vi.advanceTimersByTimeAsync(3_000);
    state.touchedAt = Date.now(); expect(still.accept(small("눌림"))).toBe("show"); expect(still.accept(small("작은"))).toBe("show");
    await vi.advanceTimersByTimeAsync(3_000); expect(sent).toEqual(["선명", "선명"]);
  });

  it("깜박이는 커서는 드물게 찍고, 계속 움직이는 화면은 바로 보인다", async () => {
    let caret = 0; const { still, state } = start(() => `선명${caret}`); still.accept(small("처음")); await vi.advanceTimersByTimeAsync(3_000); const before = state.shots;
    for (caret = 1; caret <= 20; caret += 1) { expect(still.accept(small(`커서${caret % 2}-${caret}`))).toBe("wait"); await vi.advanceTimersByTimeAsync(500); }
    expect(state.shots - before).toBeLessThanOrEqual(10);
    const uses: string[] = []; for (let turn = 0; turn < 30; turn += 1) { uses.push(still.accept(small(`영상${turn}`))); await vi.advanceTimersByTimeAsync(40); }
    expect(uses.slice(0, 5)).toContain("wait"); expect(new Set(uses.slice(-10))).toEqual(new Set(["show"]));
  });

  it("찍지 못하면 보내지 않고 둔 작은 장면을 보이고, 멈춘 뒤에는 아무것도 하지 않는다", async () => {
    let picture: string | null = "선명"; const { still, sent, state } = start(() => picture); still.accept(small("처음")); await vi.advanceTimersByTimeAsync(3_000);
    picture = null; expect(still.accept(small("알림창"))).toBe("wait"); await vi.advanceTimersByTimeAsync(3_000); expect(sent).toEqual(["선명", "알림창"]);
    still.accept(small("또")); still.stop(); const { shots } = state; await vi.advanceTimersByTimeAsync(5_000); expect(state.shots).toBe(shots);
  });

  // 마지막에 보인 그림이 실제 화면과 같은지 본다. 흐린 것은 "작은", 선명한 것은 "선명"을 붙인다.
  for (const [title, takes, gap, touch] of [["누르며 오가도", 120, 450, true], ["저절로 오가도", 120, 450, false], ["찍는 데 오래 걸려도", 400, 500, false], ["찍는 데 아주 오래 걸려도", 5_000, 300, true]] as const) it(`같은 두 화면을 ${title} 옛 그림으로 굳지 않는다`, async () => {
    for (let turns = 2; turns <= 9; turns += 1) {
      let page = "가"; const { still, state } = start(() => `선명${page}`); state.takes = takes; still.accept(small("작은가")); await vi.advanceTimersByTimeAsync(12_000);
      for (let turn = 0; turn < turns; turn += 1) { page = page === "가" ? "나" : "가"; if (touch) state.touchedAt = Date.now(); await vi.advanceTimersByTimeAsync(30); still.accept(small(`작은${page}`)); await vi.advanceTimersByTimeAsync(gap - 30); }
      await vi.advanceTimersByTimeAsync(1_600); expect(state.shown.slice(-1)).toBe(page);
      await vi.advanceTimersByTimeAsync(60_000); expect(state.shown).toBe(`선명${page}`); still.stop();
    }
  });

  it("찍을 때마다 그림이 조금씩 달라도, 바뀌지 않은 화면은 점점 드물게 찍는다", async () => {
    let turn = 0; const { still, state } = start(() => `선명${turn += 1}`, () => { still.accept(small(`커진${turn}`, 800, 1_400)); }); state.touchedAt = Date.now(); still.accept(small("작은"));
    await vi.advanceTimersByTimeAsync(60_000); expect(state.shots).toBeLessThanOrEqual(7); expect(state.shown).toContain("선명");
  });

  it("찍는 동안 마우스를 움직여도 크게 그린 장면은 보내지 않는다", async () => {
    const { still, state } = start(() => "선명", () => { state.touchedAt = Date.now() + 10; setTimeout(() => { expect(still.accept(small("커진", 800, 1_400))).toBe("drop"); }, 20); setTimeout(() => { expect(still.accept(small("커진2", 800, 1_400))).toBe("drop"); }, 100); });
    state.touchedAt = Date.now(); still.accept(small("올림")); await vi.advanceTimersByTimeAsync(10_000); expect([state.width, state.shown]).toEqual([400, "선명"]); expect(state.shots).toBeLessThanOrEqual(8);
  });

  it("찍는 데 오래 걸려도 커서가 깜박이는 화면이 선명해지고, 지나간 화면을 다시 보이지 않는다", async () => {
    let caret = 0; const { still, sent, state } = start(() => `선명${caret % 2}`); state.takes = 450; state.touchedAt = Date.now(); still.accept(small("작은0")); await vi.advanceTimersByTimeAsync(100);
    const sharp: boolean[] = []; for (caret = 1; caret <= 24; caret += 1) { still.accept(small(`작은${caret % 2}`)); await vi.advanceTimersByTimeAsync(500); sharp.push(state.shown.startsWith("선명")); }
    expect(sharp.slice(4)).toEqual(sharp.slice(4).map(() => true)); expect(sent.length).toBeGreaterThan(0);
    // 잠깐 바뀌었다 돌아온 화면은 찍지 못해도 다시 나오지 않는다.
    caret = 0; still.accept(small("작은0")); await vi.advanceTimersByTimeAsync(10_000); expect(state.shown).toBe("선명0"); state.takes = 60_000; const { length } = sent;
    still.accept(small("작은1")); await vi.advanceTimersByTimeAsync(300); still.accept(small("작은0")); await vi.advanceTimersByTimeAsync(10_000); expect(sent).toHaveLength(length);
  });

  it("커서만 깜박여도 크게 바뀐 결과는 바로 보이고, 마우스를 올린 변화도 기다리지 않는다", async () => {
    const { still, state } = start(() => "선명"); still.accept(small("처음")); await vi.advanceTimersByTimeAsync(3_000);
    expect(still.accept(small("검색 결과가 길게 나온 화면".repeat(20)))).toBe("show");
    await vi.advanceTimersByTimeAsync(3_000); state.touchedAt = Date.now(); expect(still.accept(small("올림"))).toBe("show");
  });

  it("회선이 밀린 동안에는 찍지 않고, 한 번 찍지 못해도 다시 찍는다", async () => {
    let picture: string | null = "선명"; const { still, sent, state } = start(() => picture); state.blocked = true; still.accept(small("처음")); await vi.advanceTimersByTimeAsync(3_000); expect(state.shots).toBe(0);
    state.blocked = false; picture = null; await vi.advanceTimersByTimeAsync(500); expect([state.shots, sent]).toEqual([1, []]);
    picture = "선명"; await vi.advanceTimersByTimeAsync(3_000); expect(sent).toEqual(["선명"]);
  });
});
