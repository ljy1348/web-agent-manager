import { describe, expect, it, vi } from "vitest";
import { CdpPage } from "../src/server/services/browser-cdp";
import { Screencast } from "../src/server/services/browser-cast";

describe("장면 켜고 끄기 (#369)", () => {
  // refuse는 앞으로 거절할 켜기의 수, hold가 있으면 켜기의 답을 미룬다.
  function setup() {
    const sent: string[] = []; const asked: string[] = []; const state = { refuse: 0, hold: null as Promise<void> | null, deaf: false }; const big = { size: "크게" }; const small = { size: "작게" }; let wanted: object | null = big;
    const cast = new Screencast({ send: (async (method: string, params?: { size?: string }) => {
      asked.push(params?.size ?? "끔"); if (method === "Page.stopScreencast") { if (state.deaf) await new Promise(() => undefined); sent.push("끔"); return {}; }
      if (state.hold) await state.hold; if (state.refuse > 0) { state.refuse -= 1; throw new Error("새 문서로 바뀌는 중"); }
      sent.push(params!.size!); return {};
    }) as never }, () => wanted, () => undefined);
    return { sent, asked, state, cast, want: (next: "big" | "small" | null) => { wanted = next === null ? null : next === "big" ? big : small; return cast.sync(); } };
  }

  it("크기를 바꾸다 거절당해도 켜진 것으로 여기지 않고 다시 켠다", async () => {
    vi.useFakeTimers();
    try {
      const { sent, state, cast, want } = setup(); await want("big"); state.refuse = 2; const changing = want("small"); await vi.advanceTimersByTimeAsync(1_000); await changing; expect(sent).toEqual(["크게", "끔", "작게"]); expect(cast.receiving).toBe(true);
      // 끝내 켜지 못하면 알리고, 다음에 부를 때 다시 한다.
      state.refuse = 99; const failing = want("big"); failing.catch(() => undefined); await vi.advanceTimersByTimeAsync(4_000); await expect(failing).rejects.toThrow("바뀌는 중"); expect(cast.receiving).toBe(false); state.refuse = 0; await cast.sync(); expect(sent.at(-1)).toBe("크게");
      // 부르는 곳이 없어도 스스로 다시 하고, 거절당하는 중에 멈추라고 하면 실패로 알리지 않는다.
      state.refuse = 12; const alone = want("small"); alone.catch(() => undefined); await vi.advanceTimersByTimeAsync(7_000); expect(sent.at(-1)).toBe("작게");
      state.refuse = 99; const start = want("big"); await vi.advanceTimersByTimeAsync(1_700); const pausing = want(null); await vi.advanceTimersByTimeAsync(1_000); await Promise.all([start, pausing]); expect(cast.receiving).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("바꾸는 중에 또 바꾸면 마지막 것만 남기고, 켜는 중에 그만두면 켜 두지 않는다", async () => {
    const { sent, asked, state, cast, want } = setup(); await want("big"); void want("small"); void want(null); await want("big"); expect(sent.filter((item) => item !== "끔").length).toBeLessThan(4); expect(sent.at(-1)).toBe("크게");
    // 같은 것을 여러 번 부탁해도 일은 하나만 돌고, 되풀이해 거절당해도 밀린 일이 쌓이지 않는다.
    const count = sent.length; await Promise.all(Array.from({ length: 20 }, () => want("big"))); expect(sent).toHaveLength(count);
    // 크롬이 답하지 않아도 그만두면 곧바로 끝난다. 새 탭이 앞 탭을 기다리지 않게 한다.
    const stuck = setup(); stuck.state.hold = new Promise(() => undefined); const hung = stuck.want("big"); stuck.cast.stop(); await hung; expect(stuck.asked).toEqual(["크게", "끔"]);
    // 끄라는 명령에 답하지 않을 때도 그렇다. 두 번 그만둬도 한 번만 끈다.
    const deaf = setup(); await deaf.want("big"); deaf.state.deaf = true; const turning = deaf.want("small"); await vi.waitFor(() => expect(deaf.asked).toEqual(["크게", "끔"])); deaf.cast.stop(); deaf.cast.stop(); await turning; expect(deaf.asked).toEqual(["크게", "끔", "끔"]); expect(deaf.cast.receiving).toBe(false);
    let go!: () => void; state.hold = new Promise((resolve) => { go = resolve; }); const starting = want("small"); await vi.waitFor(() => expect(asked.at(-1)).toBe("작게")); cast.stop(); go(); await starting; expect(cast.receiving).toBe(false); expect(asked.at(-1)).toBe("끔"); await want("big"); expect(cast.receiving).toBe(false); expect(asked.at(-1)).toBe("끔");
  });
});

describe("여는 중 표시의 제한 시간 (#369)", () => {
  // 탭 없이 이동의 시작과 도착만 흉내 낸다.
  function page() {
    const told: boolean[] = []; const { opening, tellOpening } = CdpPage.prototype as any;
    return { told, it: { moving: null as { at: number } | null, domLoaded: true, openingAt: 0, toldOpening: false, opening, tellOpening, emit: (_: string, next: boolean) => told.push(next) } };
  }

  it("첫 응답이 늦은 이동은 다시 켜지 않고, 새 이동은 그때부터 센다", () => {
    vi.useFakeTimers();
    try {
      const slow = page(); slow.it.moving = { at: Date.now() }; slow.it.tellOpening(); vi.advanceTimersByTime(16_000); expect(slow.told).toEqual([true, false]);
      slow.it.moving = null; slow.it.domLoaded = false; slow.it.tellOpening(); expect(slow.told).toEqual([true, false]);
      const next = page(); next.it.moving = { at: Date.now() }; next.it.tellOpening(); vi.advanceTimersByTime(14_000); next.it.moving = { at: Date.now() }; next.it.tellOpening(); vi.advanceTimersByTime(10_000); expect(next.told).toEqual([true]); vi.advanceTimersByTime(6_000); expect(next.told).toEqual([true, false]);
    } finally { vi.useRealTimers(); }
  });
});
