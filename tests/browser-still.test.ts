import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StillFrames } from "../src/server/services/browser-still";

// 크롬 없이 장면이 오는 순서와 시간만 바꿔 본다.
describe("멎은 화면을 선명하게 보내기 (#364)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => vi.useRealTimers());
  const small = (data: string, width = 400) => ({ data, width, height: 700 });
  function start(picture: () => string | null, during?: () => void) {
    const sent: string[] = []; const state = { touchedAt: 0, shots: 0 };
    const still = new StillFrames(async () => { state.shots += 1; during?.(); await new Promise((resolve) => setTimeout(resolve, 60)); const data = picture(); if (data === null) throw new Error("대화상자"); return data; }, (frame) => sent.push(frame.data), () => state.touchedAt);
    return { still, sent, state };
  }

  it("만지는 동안에는 찍지 않고, 손을 떼면 한 장만 보낸다", async () => {
    let page = 0; const { still, sent, state } = start(() => `선명${page}`);
    for (page = 1; page <= 20; page += 1) { state.touchedAt = Date.now(); expect(still.accept(small(`작은${page}`))).toBe("show"); await vi.advanceTimersByTimeAsync(40); }
    expect(state.shots).toBe(0); page = 20; await vi.advanceTimersByTimeAsync(5_000);
    expect([state.shots, sent]).toEqual([1, ["선명20"]]);
  });

  it("찍느라 생긴 장면은 화면이 바뀐 것으로 보지 않는다", async () => {
    let echo: string[] = ["커진"]; const { still, sent, state } = start(() => "선명", () => { still.accept(small("커진", 800)); });
    state.touchedAt = Date.now(); expect(still.accept(small("작은"))).toBe("show");
    // 돌아온 뒤 조금 다른 그림 두 장을 주는 크롬도 있다. 흐린 장면으로 덮지 않고, 두 번째부터는 모두 버린다.
    echo = ["되돌림1", "되돌림2"]; const uses: string[] = [];
    for (let turn = 0; turn < 4; turn += 1) { const shots = state.shots; while (state.shots === shots && Date.now() < 1_020_000) await vi.advanceTimersByTimeAsync(20); await vi.advanceTimersByTimeAsync(80); if (state.shots > shots) for (const data of echo) uses.push(still.accept(small(data))); }
    expect(uses).toEqual(["wait", "wait", "drop", "drop"]); expect([state.shots, sent]).toEqual([2, ["선명"]]);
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
});
