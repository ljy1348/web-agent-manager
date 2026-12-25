import { afterEach, describe, expect, it, vi } from "vitest";
import { api, InterruptedResponseError } from "../src/client/api";

// 본문을 보내다 연결이 끊기는 응답. 휴대폰에서 앱을 뒤로 보냈을 때와 같다.
function interrupted(status = 200): Response {
  return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"messages":[')); controller.error(new TypeError("network error")); } }), { status });
}

describe("중간에 끊긴 응답(#242)", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const stub = (...responses: Response[]) => { const mock = vi.fn(async () => responses.shift()!); vi.stubGlobal("fetch", mock); return mock; };

  it("조회는 한 번 다시 받아 온전한 답을 준다", async () => {
    const mock = stub(interrupted(), new Response('{"messages":[]}'));
    await expect(api("/chats/1/messages")).resolves.toEqual({ messages: [] });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("또 끊기거나 잘린 글이면 빈 성공으로 넘기지 않고 네트워크 오류로 알린다", async () => {
    stub(interrupted(), new Response('{"messages":['));
    const error = await api("/chats/1/messages").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InterruptedResponseError);
    expect(error).toBeInstanceOf(TypeError);
  });

  it("바꾸는 요청은 두 번 하지 않고, 실패 응답은 상태를 그대로 알린다", async () => {
    const mock = stub(interrupted(), interrupted(500), new Response(null, { status: 200 }));
    await expect(api("/chats/1/stop", { method: "POST" })).rejects.toBeInstanceOf(InterruptedResponseError);
    expect(mock).toHaveBeenCalledTimes(1);
    await expect(api("/x")).rejects.toMatchObject({ status: 500 });
    await expect(api("/empty")).resolves.toEqual({});
  });
});
