import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StillFrames } from "../src/server/services/browser-still";
import type { BrowserFrame } from "../src/server/services/realtime";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// 크롬을 흉내 낸다. 화면이 바뀌면 조금 뒤 장면을 주고, 찍는 동안에는 장면이 멈추며, 다시 켜면 지금 화면을 준다.
function browser(first = "가") {
  const state = { page: first, takes: 60, late: 15, touchedAt: 0, blocked: false, fails: false, echoMs: 60, shots: 0, paused: false, shown: "", sharp: false, echo: "", log: [] as string[] };
  // 실제 그림처럼 크기가 비슷하게 채운다. 이름이 *로 시작하면 크게 바뀐 화면이다.
  const frame = () => ({ data: `${state.page}#${"-".repeat(state.page.startsWith("*") ? 4_000 : 2_000)}`, width: 400, height: 700 });
  const show = (data: string, sharp: boolean): void => { state.shown = data.split("#")[0]!; state.sharp = sharp; state.log.push(`${sharp ? "선명" : "작은"}${state.shown}`); };
  const draw = (): void => { const now = frame(); if (still.accept(now)) show(now.data, false); };
  const still = new StillFrames({
    touchedAt: () => state.touchedAt, blocked: () => state.blocked, send: (sent) => show(sent.data, Boolean(sent.still)),
    capture: async () => {
      state.shots += 1; state.paused = true; await sleep(state.takes / 2); const data = state.page; await sleep(state.takes / 2); state.paused = false;
      if (state.fails) { setTimeout(draw, 5); throw new Error("찍지 못함"); }
      await sleep(state.late);
      // 무거운 페이지는 찍느라 그린 화면을 줄인 장면을 먼저 줄 수 있다.
      if (state.echo) { const real = state.page; state.page = state.echo; draw(); state.page = real; setTimeout(() => { if (!state.paused) draw(); }, state.echoMs); } else draw();
      return data;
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

  it("새로고침해 그림이 같아도 문서가 바뀌었으면 알린다 (#369)", async () => {
    const sent: BrowserFrame[] = []; const picture = { data: "가".repeat(2_000), width: 400, height: 700 }; let next: BrowserFrame | null = null;
    const still = new StillFrames({ touchedAt: () => 0, blocked: () => false, send: (frame) => { sent.push(frame); }, capture: async () => { if (next) still.accept(next); return "선명"; } });
    expect(still.accept({ ...picture, page: "1" })).toBe(true); expect(still.accept({ ...picture, page: "1" })).toBe(false); expect(still.accept({ ...picture, page: "2" })).toBe(true);
    // 선명한 그림이 보이는 동안에도, 찍는 사이에 바뀌었어도 마찬가지다.
    await vi.advanceTimersByTimeAsync(3_000); expect(sent.at(-1)).toMatchObject({ page: "2", still: true }); expect(still.accept({ ...picture, page: "3" })).toBe(true);
    next = { ...picture, page: "4" }; await vi.advanceTimersByTimeAsync(3_000); expect(sent.at(-1)!.page).toBe("4"); still.stop();
  });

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

  it("처음부터 커서가 깜박이고 찍는 데 오래 걸려도 끝없이 찍지 않고, 선명해진 뒤 흐려지지 않는다", async () => {
    for (const takes of [60, 200, 400, 700]) for (let phase = 0; phase < 500; phase += 50) {
      const { state, still, change } = browser(); state.takes = takes; const label = `${takes}ms, ${phase}ms부터`;
      await vi.advanceTimersByTimeAsync(phase);
      for (let turn = 1; turn <= 12; turn += 1) { change(turn % 2 ? "나" : "가"); await vi.advanceTimersByTimeAsync(500); }
      const { shots, log: { length } } = state; expect(state.sharp, label).toBe(true); expect(shots, label).toBeLessThanOrEqual(4);
      for (let turn = 13; turn <= 121; turn += 1) { change(turn % 2 ? "나" : "가"); await vi.advanceTimersByTimeAsync(500); }
      expect([state.shots, state.log.length], label).toEqual([shots, length]);
      // 멎으면 지금 화면의 그림이 남는다.
      await vi.advanceTimersByTimeAsync(4_000); expect([state.shown, state.sharp], label).toEqual(["나", true]); still.stop();
    }
  });

  it("다시 켠 첫 장면이 지금 화면과 조금 달라도 멎은 화면을 끝없이 찍지 않고, 크게 다르면 점점 드물게 찍는다", async () => {
    for (const touch of [true, false]) {
      const { state, change } = browser(); state.echo = "가'"; await vi.advanceTimersByTimeAsync(1_000); change("나", touch); state.echo = "나'"; await vi.advanceTimersByTimeAsync(6_000);
      expect([state.shown, state.sharp]).toEqual(["나", true]); const { shots, log: { length } } = state; await vi.advanceTimersByTimeAsync(600_000); expect([state.shots, state.log.length]).toEqual([shots, length]);
    }
    // 본래 장면이 바로 뒤에 오면 크게 다른 장면이 먼저 와도 찍은 것을 쓴다.
    const quick = browser(); quick.state.echo = "*두 배"; await vi.advanceTimersByTimeAsync(1_000); expect([quick.state.shown, quick.state.sharp, quick.state.shots]).toEqual(["가", true, 1]); await vi.advanceTimersByTimeAsync(60_000); expect(quick.state.shots).toBe(1);
    const { state } = browser(); state.echo = "*두 배"; state.echoMs = 300; await vi.advanceTimersByTimeAsync(60_000); expect(state.shots).toBeLessThanOrEqual(12); expect(state.shown).toBe("가");
  });

  it("숨겨 둔 작은 변화는 마우스를 계속 움직이거나 확인창이 떠 있어도 곧 보인다", async () => {
    for (const act of [(state: { touchedAt: number }) => { state.touchedAt = Date.now(); }, (state: { blocked: boolean }) => { state.blocked = true; }]) {
      const { state, change } = browser(); await vi.advanceTimersByTimeAsync(3_000); expect(state.sharp).toBe(true); change("나"); await vi.advanceTimersByTimeAsync(300);
      for (let turn = 0; turn < 20; turn += 1) { act(state); await vi.advanceTimersByTimeAsync(50); }
      expect(state.shown).toBe("나");
    }
  });

  it("저절로 크게 바뀌는 화면은 1초에 한 번보다 자주 찍지 않는다", async () => {
    const { state, change } = browser(); state.takes = 400;
    for (let turn = 1; turn <= 100; turn += 1) { change(turn % 2 ? "*나" : "가"); await vi.advanceTimersByTimeAsync(300); }
    expect(state.shots).toBeLessThanOrEqual(31);
  });

  // 찍는 중, 찍은 직후, 누르는 중을 가리지 않고 아무 때나 바꿔 본다. 씨앗이 같으면 순서도 같다.
  // 찍는 사이 저절로 바뀌었다 되돌아온 것은 알 수 없으므로, 한 번 찍는 동안 두 번째로 바뀌는 것은 사용자가 만진 것으로 한다.
  it("어떤 순서로 바뀌어도 옛 화면이 오래 남지 않고, 멎으면 지금 화면의 선명한 그림으로 끝난다", async () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      let value = seed; const random = (max: number): number => { value = value * 48_271 % 2_147_483_647; return value % max; };
      const { state, still, change } = browser(); state.takes = [40, 120, 400, 700][random(4)]!; state.late = 5 + random(60);
      // 조금 바뀐 것은 깜박임인지 본 뒤 다시 찍으므로, 찍는 시간의 두 배만큼 늦을 수 있다.
      const limit = 1_500 + 2 * (state.takes + state.late); let wrongFrom = 0; let changedShot = -1;
      const watch = async (ms: number): Promise<void> => {
        for (const until = Date.now() + ms; Date.now() < until;) {
          await vi.advanceTimersByTimeAsync(10);
          wrongFrom = state.shown === state.page ? 0 : wrongFrom || Date.now(); expect(wrongFrom && Date.now() - wrongFrom, `씨앗 ${seed}: ${state.log.join(" ")}`).toBeLessThanOrEqual(limit);
        }
      };
      for (let turn = 0; turn < 25; turn += 1) {
        const again = state.paused && changedShot === state.shots; if (state.paused) changedShot = state.shots;
        change(["가", "나", "*다"][random(3)]!, random(2) === 0 || again); await watch(20 + random([100, 600, 1_500][random(3)]!));
      }
      await watch(5_000); expect([state.shown, state.sharp], `씨앗 ${seed}: ${state.log.join(" ")}`).toEqual([state.page, true]);
      const { shots } = state; await vi.advanceTimersByTimeAsync(120_000); expect(state.shots).toBe(shots); still.stop();
    }
  }, 60_000);
});
