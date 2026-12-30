import { afterEach, describe, expect, it, vi } from "vitest";
import { lookupChat } from "../src/client/lib/chat-lookup";

describe("채팅 하나를 물어본 결과 나누기 (#377)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status: number, body: unknown): void => { vi.stubGlobal("fetch", vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }))); };

  it("서버가 없다고 답한 때만 지워진 것으로 보고, 그 밖의 오류는 받지 못한 것으로 본다", async () => {
    answer(200, { chat: { id: 7 } }); expect(await lookupChat(7)).toEqual({ state: "found", chat: { id: 7 } });
    answer(400, { error: "채팅을 찾을 수 없습니다." }); expect(await lookupChat(7)).toMatchObject({ state: "gone" });
    for (const [status, body] of [[503, { error: "연결할 수 없습니다." }], [502, "<html>"], [404, { error: "연결을 찾을 수 없습니다." }], [400, { error: "다른 오류" }], [200, {}]] as const) {
      answer(status, body); expect(await lookupChat(7), String(status)).toEqual({ state: "failed" });
    }
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); })); expect(await lookupChat(7)).toEqual({ state: "failed" });
  });
});
