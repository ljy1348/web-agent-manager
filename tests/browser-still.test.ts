import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StillFrames } from "../src/server/services/browser-still";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// 크롬을 흉내 낸다. 화면이 바뀌면 조금 뒤 장면을 주고, 찍는 동안에는 장면이 멈추며, 다시 켜면 지금 화면을 준다.
function browser(first = "가") {
  const state = { page: first, takes: 60, late: 15, touchedAt: 0, blocked: false, fails: false, shots: 0, paused: false, shown: "", sharp: false, log: [] as string[] };
  // 실제 그림처럼 크기가 비슷하게 채운다. 이름이 *로 시작하면 크게 바뀐 화면이다.
  const frame = () => ({ data: `${state.page}#${"-".repeat(state.page.startsWith("*") ? 4_000 : 2_000)}`, width: 400, height: 700 });
  const show = (data: string, sharp: boolean): void => { state.shown = data.split("#")[0]!; state.sharp = sharp; state.log.push(`${sharp ? "선명" : "작은"}${state.shown}`); };
  const draw = (): void => { const now = frame(); if (still.accept(now)) show(now.data, false); };
  const still = new StillFrames({
    touchedAt: () => state.touchedAt, blocked: () => state.blocked, send: (sent) => show(sent.data, Boolean(sent.still)),
    capture: async () => {
      state.shots += 1; state.paused = true; await sleep(state.takes / 2); const data = state.page; await sleep(state.takes / 2); state.paused = false;
      if (state.fails) { setTimeout(draw, 5); throw new Error("찍지 못함"); }
      await sleep(state.late); draw(); return data;
    },
  });
  const change = (page: string, touch = false): void => {
    state.page = page; if (touch) state.touchedAt = Date.now();
    setTimeout(() => { if (!state.paused) draw(); }, state.late);
  };
  draw();
  return { state, still, change };
}

describe("멎은 화면을 선명하게 보내기 (#364)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => vi.useRealTimers());

  it("만지는 동안에는 찍지 않고 바로 보이며, 손을 떼면 한 장만 찍는다", async () => {
    const { state, change } = browser();
    for (let turn = 1; turn <= 20; turn += 1) { change(`화면${turn}`, true); await vi.advanceTimersByTimeAsync(40); expect(state.shown).toBe(`화면${turn}`); }
    expect(state.shots).toBe(0); await vi.advanceTimersByTimeAsync(400); expect([state.shots, state.shown, state.sharp]).toEqual([1, "화면20", true]);
    await vi.advanceTimersByTimeAsync(600_000); expect(state.shots).toBe(1);
  });

  it("선명한 화면에서 커서가 깜박이는 동안에는 찍지도 깜박이지도 않고, 바뀐 채로 있으면 다시 찍는다", async () => {
    const { state, change } = browser(); await vi.advanceTimersByTimeAsync(2_000); expect(state.sharp).toBe(true); const { shots, log } = state; const { length } = log;
    for (let turn = 1; turn <= 40; turn += 1) { change(turn % 2 ? "나" : "가"); await vi.advanceTimersByTimeAsync(500); }
    expect([state.shots, log.length]).toEqual([shots, length]);
    change("나"); await vi.advanceTimersByTimeAsync(900); expect([state.shown, state.sharp, log.length]).toEqual(["나", true, length + 1]);
  });

  it("크게 바뀐 결과와 만져서 바뀐 것은 기다리지 않고, 계속 움직이는 화면도 보인다", async () => {
    const { state, change } = browser(); await vi.advanceTimersByTimeAsync(2_000);
    change("*검색 결과"); await vi.advanceTimersByTimeAsync(20); expect(state.shown).toBe("*검색 결과"); await vi.advanceTimersByTimeAsync(2_000);
    change("*올림", true); await vi.advanceTimersByTimeAsync(20); expect(state.shown).toBe("*올림"); await vi.advanceTimersByTimeAsync(2_000);
    for (let turn = 1; turn <= 60; turn += 1) { change(`*영상${turn}`); await vi.advanceTimersByTimeAsync(40); }
    expect(state.shown).toBe("*영상60");
  });

  it("찍지 못하면 지금 장면을 그대로 보이고 점점 드물게 다시 하며, 회선이 밀렸으면 찍지 않는다", async () => {
    const { state, still, change } = browser(); await vi.advanceTimersByTimeAsync(2_000); state.fails = true; const { shots } = state;
    change("나"); await vi.advanceTimersByTimeAsync(1_000); expect([state.shown, state.sharp]).toEqual(["나", false]);
    await vi.advanceTimersByTimeAsync(60_000); expect(state.shots - shots).toBeLessThanOrEqual(10); state.fails = false; await vi.advanceTimersByTimeAsync(31_000); expect(state.sharp).toBe(true);
    state.blocked = true; change("*다", true); await vi.advanceTimersByTimeAsync(3_000); expect([state.shown, state.sharp]).toEqual(["*다", false]);
    state.blocked = false; await vi.advanceTimersByTimeAsync(500); expect(state.sharp).toBe(true);
    change("*라", true); await vi.advanceTimersByTimeAsync(20); still.stop(); const before = state.shots; await vi.advanceTimersByTimeAsync(5_000); expect(state.shots).toBe(before);
  });

  // 찍는 중, 찍은 직후, 누르는 중을 가리지 않고 아무 때나 바꿔 본다. 찍는 중에 바뀌는 것은 사용자가 만진 것으로 한다. 씨앗이 같으면 순서도 같다.
  it("어떤 순서로 바뀌어도 옛 화면이 1.5초 넘게 남지 않고, 멎으면 지금 화면의 선명한 그림으로 끝난다", async () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      let value = seed; const random = (max: number): number => { value = value * 48_271 % 2_147_483_647; return value % max; };
      const { state, still, change } = browser(); state.takes = [40, 120, 400, 700][random(4)]!; state.late = 5 + random(60);
      let wrongFrom = 0; const watch = async (ms: number): Promise<void> => {
        for (const until = Date.now() + ms; Date.now() < until;) {
          await vi.advanceTimersByTimeAsync(10);
          wrongFrom = state.shown === state.page ? 0 : wrongFrom || Date.now(); expect(wrongFrom && Date.now() - wrongFrom, `씨앗 ${seed}: ${state.log.join(" ")}`).toBeLessThanOrEqual(1_500);
        }
      };
      for (let turn = 0; turn < 25; turn += 1) { change(["가", "나", "*다"][random(3)]!, random(2) === 0 || state.paused); await watch(20 + random([100, 600, 1_500][random(3)]!)); }
      await watch(3_000); expect([state.shown, state.sharp], `씨앗 ${seed}: ${state.log.join(" ")}`).toEqual([state.page, true]);
      const { shots } = state; await vi.advanceTimersByTimeAsync(120_000); expect(state.shots).toBe(shots); still.stop();
    }
  }, 60_000);
});
