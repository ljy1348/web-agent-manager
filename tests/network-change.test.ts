import { afterEach, describe, expect, it, vi } from "vitest";
import { watchNetwork } from "../src/client/lib/network-change";

describe("회선이 바뀐 것을 알아채기 (#378)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("와이파이와 이동통신을 오갈 때만 바뀐 것으로 알리고, 속도 추정이나 잠깐 끊긴 것은 알리지 않는다", () => {
    const link = Object.assign(new EventTarget(), { type: "wifi" }); vi.stubGlobal("navigator", { connection: link }); vi.stubGlobal("window", new EventTarget());
    const seen: boolean[] = []; const stop = watchNetwork((switched) => seen.push(switched));
    const become = (type: string): void => { link.type = type; link.dispatchEvent(new Event("change")); };
    become("wifi"); become("none"); become("wifi"); expect(seen).toEqual([]);
    become("none"); become("cellular"); become("cellular"); expect(seen).toEqual([true]);
    window.dispatchEvent(new Event("online")); expect(seen).toEqual([true, false]);
    stop(); become("wifi"); window.dispatchEvent(new Event("online")); expect(seen).toEqual([true, false]);
  });

  it("회선의 종류를 모르는 브라우저에서는 다시 온라인이 된 때만 알린다", () => {
    vi.stubGlobal("navigator", {}); vi.stubGlobal("window", new EventTarget());
    const seen: boolean[] = []; watchNetwork((switched) => seen.push(switched)); window.dispatchEvent(new Event("online")); expect(seen).toEqual([false]);
  });
});
