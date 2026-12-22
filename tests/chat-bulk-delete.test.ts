import { afterEach, describe, expect, it, vi } from "vitest";
import { requestChatDeletion } from "../src/client/lib/chat-bulk-delete";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("채팅 삭제 요청(#280)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("선택한 채팅 번호를 한 번에 보낸다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(202, { deletedIds: [3, 1] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(requestChatDeletion([3, 1], true)).resolves.toEqual([3, 1]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ chatIds: [3, 1], backup: true });
  });

  it("예전 버전 컴퓨터에는 한 건씩 보내고 일부가 실패해도 나머지를 계속한다", async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => init.method === "POST" ? reply(404, {})
      : url.includes("/chats/2") ? reply(400, { error: "커밋하지 않은 변경" }) : reply(200, { deleted: true }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(requestChatDeletion([1, 2, 3], false)).resolves.toEqual([1, 3]);
    expect(fetchMock.mock.calls.slice(1).every(([url]) => String(url).endsWith("?backup=0"))).toBe(true);
  });

  it("404가 아닌 실패는 한 건씩 다시 보내지 않고 그대로 알린다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(400, { error: "잘못된 요청" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(requestChatDeletion([1], true)).rejects.toThrow("잘못된 요청");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
