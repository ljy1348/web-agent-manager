import { afterEach, describe, expect, it, vi } from "vitest";
import { copyAndReport, copyText } from "../src/client/lib/clipboard";

// 브라우저의 복사 기능을 흉내 낸다. modern이 없으면 비보안 접속이다.
function stubBrowser(modern: "ok" | "denied" | null, legacy: boolean): void {
  vi.stubGlobal("navigator", modern ? { clipboard: { writeText: async () => { if (modern === "denied") throw new Error("거부"); } } } : {});
  vi.stubGlobal("document", { createElement: () => ({ style: {}, select: () => undefined }), body: { appendChild: () => undefined, removeChild: () => undefined }, execCommand: () => legacy });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("글 복사", () => {
  it("한쪽이라도 되면 성공이고 둘 다 안 되면 실패다", async () => {
    const results: boolean[] = [];
    for (const [modern, legacy] of [["ok", false], ["denied", true], [null, true], ["denied", false], [null, false]] as const) { stubBrowser(modern, legacy); results.push(await copyText("글")); }
    expect(results).toEqual([true, true, true, false, false]);
  });

  it("실패하면 복사했다고 하지 않는다", async () => {
    const said: string[] = [];
    stubBrowser("denied", false);
    await copyAndReport("글", "복사했습니다.", (message) => said.push(message));
    stubBrowser("ok", false);
    await copyAndReport("글", "복사했습니다.", (message) => said.push(message));
    expect(said).toEqual(["복사하지 못했습니다.", "복사했습니다."]);
  });
});
