import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRefreshThrottle } from "../src/client/lib/refresh-throttle";
import { startSlowBlink } from "../src/client/lib/slow-blink";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); });

describe("갱신 신호 묶기 (#248)", () => {
  it("첫 신호는 바로 처리하고, 이어지는 신호는 간격마다 한 번만 처리하며 마지막 신호를 빠뜨리지 않는다", () => {
    const run = vi.fn();
    const refresh = createRefreshThrottle(run, 250, 3_000);
    refresh.schedule(); vi.advanceTimersByTime(250);
    expect(run).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 20; index += 1) { refresh.schedule(); vi.advanceTimersByTime(100); }
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    refresh.schedule(); vi.advanceTimersByTime(250);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("화면을 닫으면 남은 갱신을 버린다", () => {
    const run = vi.fn(); const refresh = createRefreshThrottle(run, 250, 3_000);
    refresh.schedule(); refresh.dispose(); vi.advanceTimersByTime(10_000);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("작업 중 표시 (#248)", () => {
  it("화면이 보일 때만 1초에 한두 번 바꾼다", () => {
    const page = { visibilityState: "visible", documentElement: { dataset: {} as Record<string, string> } };
    vi.stubGlobal("document", page);
    const stop = startSlowBlink(); const seen: string[] = [];
    for (let index = 0; index < 4; index += 1) { vi.advanceTimersByTime(700); seen.push(page.documentElement.dataset.blink); }
    expect(seen).toEqual(["1", "2", "0", "1"]);
    page.visibilityState = "hidden"; vi.advanceTimersByTime(7_000);
    expect(page.documentElement.dataset.blink).toBe("1");
    stop();
  });
});

describe("진단 기록 전송 (#248)", () => {
  // 브라우저 대신 전송 내용을 모으는 가짜 화면에서 기록기를 켠다.
  async function start(debugHeader: string) {
    const sent: Array<Array<{ level: string; message: string }>> = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => { sent.push(JSON.parse(init.body).entries); return { headers: new Headers({ "x-log-debug": debugHeader }) }; });
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
    vi.stubGlobal("window", { setTimeout, clearTimeout, addEventListener: () => undefined });
    vi.stubGlobal("document", { addEventListener: () => undefined, visibilityState: "visible" });
    vi.stubGlobal("fetch", fetchMock);
    vi.doMock("../src/client/api", () => ({ getCsrfToken: () => "token" }));
    const { initClientLogging } = await import("../src/client/lib/logger");
    initClientLogging();
    return sent;
  }

  it("평소 기록은 2분 동안 모아 보내고, 오류가 나면 5초 안에 함께 보낸다", async () => {
    const sent = await start("1");
    console.info("평소"); await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    console.error("오류"); await vi.advanceTimersByTimeAsync(5_000);
    expect(sent.map((entries) => entries.map((entry) => entry.message))).toEqual([["평소", "오류"]]);
    console.info("다음"); await vi.advanceTimersByTimeAsync(119_000);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveLength(2);
  });

  it("서버가 디버그 기록을 버리면 더 보내지 않는다", async () => {
    const sent = await start("0");
    console.debug("첫 디버그"); await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    console.debug("버릴 것"); await vi.advanceTimersByTimeAsync(240_000);
    expect(sent).toHaveLength(1);
    console.info("남길 것"); await vi.advanceTimersByTimeAsync(120_000);
    expect(sent[1].map((entry) => entry.message)).toEqual(["남길 것"]);
  });
});
