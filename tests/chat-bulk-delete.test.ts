import { afterEach, describe, expect, it, vi } from "vitest";
import { setActiveFederationNode } from "../src/client/api";
import { requestChatDeletion } from "../src/client/lib/chat-bulk-delete";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("채팅 삭제 요청(#112)", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); setActiveFederationNode(null); });

  it("선택한 채팅 번호를 한 번에 보낸다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(202, { deletedIds: [3, 1] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(requestChatDeletion([3, 1], true)).resolves.toEqual([3, 1]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ chatIds: [3, 1], backup: true, requestId: expect.any(String) });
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

  // 끊길 때까지 답하지 않는 연결을 흉내 낸다.
  const silent = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));

  it("답이 없으면 기다리는 중이라고 알리고, 처음 누른 컴퓨터로 다시 보낸다(#307)", async () => {
    vi.useFakeTimers();
    setActiveFederationNode("mac");
    // 첫 요청은 도착했지만 답을 잃었다. 두 번째에는 이미 삭제 중이라 번호가 비어 돌아온다.
    const fetchMock = vi.fn((_url: string, init: RequestInit) => fetchMock.mock.calls.length === 1 ? silent(init) : Promise.resolve(reply(202, { deletedIds: [] })));
    vi.stubGlobal("fetch", fetchMock);
    const onSlow = vi.fn();
    const result = requestChatDeletion([26], true, onSlow);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(onSlow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onSlow).toHaveBeenCalledTimes(1);
    setActiveFederationNode(null);
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(result).resolves.toEqual([26]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("/api/federation/nodes/mac/api/chats/delete"));
    // 두 번 다 같은 요청임을 서버가 알 수 있어야 한다(#308).
    const ids = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).requestId);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
  });

  it("예전 버전 컴퓨터가 한 건에 답하지 않아도 알리고 나머지를 지운다(#308)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => init.method === "POST" ? Promise.resolve(reply(404, {})) : url.includes("/chats/1") ? silent(init) : Promise.resolve(reply(200, { deleted: true }))));
    const onSlow = vi.fn();
    const result = requestChatDeletion([1, 2], true, onSlow);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(onSlow).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toEqual([2]);
  });

  it("끝내 답이 없으면 세 번에서 멈추고 확인하지 못했다고 알린다(#307)", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init: RequestInit) => silent(init));
    vi.stubGlobal("fetch", fetchMock);
    const result = expect(requestChatDeletion([1], true)).rejects.toThrow("삭제됐는지 확인하지 못했습니다");
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
