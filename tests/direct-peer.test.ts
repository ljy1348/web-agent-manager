import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { linkSocket, sendScreen, watchLink, widenLink } from "../src/client/lib/direct-socket";
import type { AppConfig } from "../src/server/core/config";
import { createWebSession } from "../src/server/core/auth";
import { openDatabase } from "../src/server/core/database";
import { PeerScreen } from "../src/server/services/direct-screen";
import { DirectTransport } from "../src/server/services/direct-transport";
import { RealtimeHub } from "../src/server/services/realtime";

describe("휴대폰·일반 브라우저와 서버의 직접 연결 (#367)", () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => { for (const step of cleanup.splice(0).reverse()) step(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  // 실제 서버와 실제 WebRTC로 화면 하나를 연다. forwarded면 중계 서비스를 거친 것처럼 붙는다.
  async function open({ forwarded = true, enabled = true } = {}) {
    vi.stubGlobal("window", globalThis); vi.stubGlobal("RTCPeerConnection", RTCPeerConnection); vi.stubGlobal("WebSocket", NodeWebSocket);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-peer-")); cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const database = openDatabase({ dataDir: root } as AppConfig); cleanup.push(() => database.close());
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
    const server = http.createServer(); cleanup.push(() => server.close());
    const hub = new RealtimeHub(server, database); cleanup.push(() => hub.close());
    const transport = new DirectTransport(process.cwd()); cleanup.push(() => transport.close());
    const settings = { enabled }; hub.enablePeers(transport, settings as never, []);
    const seen = vi.fn(); const input = vi.fn(); hub.setBrowserHandlers({ view: () => undefined, unview: () => undefined, frameSeen: seen, input, mirror: () => undefined, mirrorSeen: () => undefined, shot: () => undefined, reframe: () => undefined });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { token } = createWebSession(database, { sessionTtlHours: 1 } as unknown as AppConfig, 1)!;
    const socket = new NodeWebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { headers: { Cookie: `web_agent_manager_session=${token}`, ...(forwarded ? { "x-forwarded-for": "203.0.113.5" } : {}) } });
    cleanup.push(() => socket.terminate());
    const main = socket as unknown as WebSocket; const said: string[] = [];
    socket.on("message", (raw) => { said.push(JSON.parse(raw.toString()).type); });
    const changed = vi.fn(); cleanup.push(watchLink(main, changed));
    await new Promise((resolve) => socket.once("open", resolve));
    const type = (text: string): void => sendScreen(main, { type: "browser_input", chatId: 1, input: { kind: "text", text } });
    return { cookie: `web_agent_manager_session=${token}`, hub, settings, main, said, changed, seen, input, type, client: () => [...(hub as any).clients][0], typed: () => input.mock.calls.map((call) => call.flat().find((value: any) => value?.kind === "text")?.text).join("") };
  }

  it("보조 길을 열어 장면을 사진 그대로 나눠 보내고, 한 길이 끊겨도 이어지며, 본 연결이 끊기면 함께 닫는다 (#369)", async () => {
    const view = await open(); await vi.waitFor(() => expect(linkSocket(view.main)).not.toBe(view.main), { timeout: 15_000 });
    sendScreen(view.main, { type: "browser_view", chatId: 1, width: 800, height: 600, scale: 1, binary: true }); widenLink(view.main); widenLink(view.main);
    const client = view.client(); const open_ = (): number => [...client.lanes?.values() ?? []].filter((lane: any) => lane.screen).length; await vi.waitFor(() => expect(open_()).toBe(3), { timeout: 15_000 });
    const got: any[] = []; linkSocket(view.main).addEventListener("frame", (event) => got.push((event as MessageEvent).data)); const picture = Buffer.alloc(90_000, 7); picture[0] = 255;
    // 답을 미뤄 두면 네 길에 한 장씩 나뉜다.
    client.frames = { next: 1, sent: [], latest: null, window: 4, base: Infinity, basedAt: 0 }; for (let count = 0; count < 4; count += 1) view.hub.browserFrame(new Set([1]), { data: picture.toString("base64"), width: 8, height: 6, page: "p" });
    expect(new Set(client.frames.sent.map((frame: any) => frame.lane)).size).toBe(4); await vi.waitFor(() => expect(got).toHaveLength(4), { timeout: 5_000 }); expect(got.map((frame) => frame.id).sort()).toEqual([1, 2, 3, 4]); expect(got[0]).toMatchObject({ chatId: 1, width: 8, page: "p" }); expect(Buffer.from(got[0].data).equals(picture)).toBe(true); expect(view.said).not.toContain("browser_frame");
    // 뒤의 장면이 먼저 도착하면 앞의 것은 그 길만 막힌 것이라, 다른 길로 계속 보낸다.
    sendScreen(view.main, { type: "browser_ack", chatId: 1, id: 4 }); await vi.waitFor(() => expect(client.frames.acked).toBe(4)); expect(client.frames.sent.map((frame: any) => frame.id)).toEqual([1, 2, 3]); const stuck = client.frames.sent.map((frame: any) => frame.lane);
    view.hub.browserFrame(new Set([1]), { data: picture.toString("base64"), width: 8, height: 6 }); expect(stuck).not.toContain(client.frames.sent.at(-1).lane); for (const id of [1, 2, 3, 5]) sendScreen(view.main, { type: "browser_ack", chatId: 1, id }); await vi.waitFor(() => expect(client.frames.sent).toEqual([]));
    // 멎은 화면의 마지막 장면이 한 길에서 막혀도, 다른 길로 새 장면을 한 장 보낸다. 그것도 늦으면 회선이 막힌 것이라 멈춘다.
    const send = (): boolean => view.hub.browserFrame(new Set([1]), { data: picture.toString("base64"), width: 8, height: 6 }); const slow = Date.now() - 1_000; const pipes = [...client.lanes.values()].map((lane: any) => lane.screen);
    client.frames = { next: 21, sent: [{ id: 20, at: slow, still: true, lane: pipes[0] }], latest: null, window: 4, base: 40, basedAt: Date.now() }; send(); expect(client.frames.sent.map((frame: any) => frame.id)).toEqual([20, 21]); expect(client.frames.sent[1].lane).not.toBe(pipes[0]); send(); expect(client.frames.next).toBe(22); client.frames.sent[1].at = slow; send(); expect(client.frames.next).toBe(22);
    // 새 장면이 도착했으면 앞의 것이 끝내 오지 않아도 보내는 수를 줄이지 않는다.
    sendScreen(view.main, { type: "browser_ack", chatId: 1, id: 21 }); await vi.waitFor(() => expect(client.frames.acked).toBe(21)); client.frames.window = 4; client.frames.sent = [{ id: 20, at: Date.now() - 6_000, still: false, lane: pipes[0] }]; send(); expect(client.frames.window).toBe(4); expect(client.frames.sent.map((frame: any) => frame.id)).not.toContain(20); await vi.waitFor(() => expect(got.at(-1)?.id).toBeGreaterThanOrEqual(22)); clearTimeout(client.frames.retry); client.frames = undefined; got.length = 5;
    // 한 길이 끊기면 남은 길로 보내고 잠시 뒤 다시 연다.
    [...client.lanes.values()][0].screen.terminate(); await vi.waitFor(() => expect(open_()).toBe(2)); view.hub.browserFrame(new Set([1]), { data: picture.toString("base64"), width: 8, height: 6 }); await vi.waitFor(() => expect(got).toHaveLength(6)); await vi.waitFor(() => expect(open_()).toBe(3), { timeout: 15_000 });
    // 선명한 사진은 앞의 장면을 베껴 만들어도 새 그림으로 간다.
    const count = got.length; const plain = { data: picture.toString("base64"), width: 8, height: 6 }; view.hub.browserFrame(new Set([1]), plain); const sharp = Buffer.alloc(120_000, 9); view.hub.browserFrame(new Set([1]), { ...plain, data: sharp.toString("base64"), still: true });
    client.frames.sent = []; client.frames.acked = client.frames.next - 1; (view.hub as any).resumeFrames(client); await vi.waitFor(() => expect(got.slice(count).some((frame) => frame.still && Buffer.from(frame.data).equals(sharp))).toBe(true));
    // 글이 많이 쌓인 길은 피한다.
    client.frames = { next: 50, sent: [], latest: null, window: 4, base: Infinity, basedAt: 0 }; const { direct } = client; const [lane] = [...client.lanes.values()]; Object.defineProperty(direct, "bufferedAmount", { configurable: true, value: 2 * 1024 * 1024 }); expect(view.hub.browserFrame(new Set([1]), plain)).toBe(true); expect(client.frames.sent.at(-1).lane).not.toBe(direct);
    // 마지막 장면을 보낸 길이 받기 전에 끊기면, 페이지가 멎어 있어도 남은 길로 다시 보낸다. 받은 뒤에 끊긴 것은 다시 보내지 않는다.
    delete direct.bufferedAmount; client.frames = { next: 60, sent: [{ id: 60, at: Date.now(), still: false, lane: direct }], latest: null, window: 4, base: Infinity, basedAt: 0 }; client.frames.next = 61; view.hub.browserFrame(new Set([1]), plain); expect(client.frames.last.lane).toBe(lane.screen); const id = client.frames.last.id; lane.screen.terminate(); await vi.waitFor(() => expect(client.frames.last.id).toBeGreaterThan(id));
    await vi.waitFor(() => expect(got.some((frame) => frame.id === client.frames.last.id)).toBe(true)); const [other] = [...client.lanes.values()]; client.frames.last.lane = other.screen; client.frames.acked = client.frames.last.id; const { next } = client.frames; other.screen.terminate(); await vi.waitFor(() => expect(open_()).toBeLessThan(2)); await new Promise((resolve) => setTimeout(resolve, 200)); expect(client.frames.next).toBe(next);
    // 권한이 끝난 뒤에 길이 끊기면 갖고 있던 장면을 남은 길로 보내지 않는다. 앞 시도의 늦은 답은 지금의 길에 쓰지 않는다.
    await vi.waitFor(() => expect(open_()).toBe(3), { timeout: 15_000 }); const answered = vi.spyOn((view.hub as any).peers.transport, "answer"); const heard = vi.fn(); view.client().socket.on("message", heard); view.main.send(JSON.stringify({ type: "direct_lane_answer", lane: "0", attempt: 999, sdp: "" })); await vi.waitFor(() => expect(heard).toHaveBeenCalled()); await new Promise((resolve) => setTimeout(resolve, 50)); expect(answered).not.toHaveBeenCalled(); answered.mockRestore();
    const usable = vi.spyOn(view.hub as any, "isUsable").mockReturnValue(false); const before = client.frames.next; client.frames.last = { id: before, lane: [...client.lanes.values()][0].screen, frame: plain }; [...client.lanes.values()][0].screen.terminate(); await vi.waitFor(() => expect(open_()).toBeLessThan(3)); expect(client.frames.next).toBe(before); usable.mockRestore();
    // 브라우저를 그만 보면 보조 길만 닫고, 다시 보면 연다.
    await vi.waitFor(() => expect(open_()).toBe(3), { timeout: 15_000 }); widenLink(view.main, false); await vi.waitFor(() => expect(client.lanes.size).toBe(0), { timeout: 10_000 }); expect(linkSocket(view.main)).not.toBe(view.main); widenLink(view.main); await vi.waitFor(() => expect(open_()).toBe(3), { timeout: 15_000 });
    // 화면이 길이 끊긴 것을 먼저 알고 다시 청하면, 남아 있는 앞의 길을 놓고 바로 새로 연다. 같은 청이 두 번 온 것은 그대로 둔다.
    const kept = client.lanes.get("0"); const ask = (attempt: number): void => view.main.send(JSON.stringify({ type: "direct_lane", lane: "0", attempt })); ask(kept.attempt); await new Promise((resolve) => setTimeout(resolve, 200)); expect(client.lanes.get("0")).toBe(kept);
    ask(999); await vi.waitFor(() => expect(client.lanes.get("0")?.attempt).toBe(999)); expect(client.lanes.size).toBe(3);
    // 화면은 앞의 길이 닫힌 것을 보고 제 번호로 다시 청해, 장면을 받을 수 있는 길로 돌아온다.
    await vi.waitFor(() => { expect(client.lanes.get("0")?.attempt).not.toBe(999); expect(open_()).toBe(3); }, { timeout: 15_000 }); const seen = got.length; client.frames = { next: 900, sent: [], latest: null, window: 4, base: Infinity, basedAt: 0 }; for (let turn = 0; turn < 3; turn += 1) view.hub.browserFrame(new Set([1]), plain); await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(seen + 3));
    client.direct.terminate(); await vi.waitFor(() => expect(client.lanes).toBeUndefined(), { timeout: 5_000 });
  }, 60_000);

  it("장면과 입력을 직접 연결로 옮기고, 끊기면 원래 연결로 돌아갔다가 다시 잇는다", async () => {
    const view = await open();
    sendScreen(view.main, { type: "browser_view", chatId: 1, width: 800, height: 600, scale: 1 });
    for (const text of "abc") view.type(text);
    await vi.waitFor(() => expect(linkSocket(view.main)).not.toBe(view.main), { timeout: 15_000 });
    const direct = linkSocket(view.main); const frames: any[] = [];
    direct.addEventListener("message", (event) => { const message = JSON.parse(event.data); if (message.type === "browser_frame") frames.push(message.payload); });
    for (const text of "def") view.type(text);
    await vi.waitFor(() => expect(view.typed()).toBe("abcdef"));
    // 여러 조각으로 나뉘는 큰 장면도 온전히 오고, 봤다는 답도 같은 길로 간다.
    const data = "가".repeat(400_000);
    sendScreen(view.main, { type: "browser_view", chatId: 1, width: 800, height: 600, scale: 1 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    view.hub.browserFrame(new Set([1]), { data, width: 1, height: 1 });
    await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 5_000 });
    expect(frames[0].data === data).toBe(true);
    expect(view.said).not.toContain("browser_frame");
    view.seen.mockClear(); sendScreen(view.main, { type: "browser_ack", chatId: 1, id: frames[0].id });
    await vi.waitFor(() => expect(view.seen).toHaveBeenCalledTimes(1));
    // 서버 쪽에서 끊겨도 화면이 원래 연결로 돌아가고, 그 뒤의 입력은 빠지지 않는다.
    const calls = view.changed.mock.calls.length;
    // 손가락을 댄 채 끊기면 뗐다는 말이 오지 않으므로 서버가 거둔다. 떼고 난 것은 다시 거두지 않는다.
    const touch = (id: string, type: string): void => sendScreen(view.main, { type: "browser_input", chatId: 1, input: { kind: "touch", type, id, page: "p", x: 1, y: 1, t: 0 } }); const fingers = (): string[] => view.input.mock.calls.map((call) => call.flat().find((value: any) => value?.kind === "touch")).filter(Boolean).map((value: any) => `${value.id} ${value.type}`);
    for (const [id, type] of [["a", "start"], ["a", "end"], ["b", "start"]]) touch(id, type); await vi.waitFor(() => expect(fingers()).toHaveLength(3));
    view.client().direct.terminate();
    await vi.waitFor(() => expect(linkSocket(view.main)).toBe(view.main), { timeout: 5_000 });
    expect(fingers()).toEqual(["a start", "a end", "b start", "b cancel"]);
    expect(view.changed.mock.calls.length).toBe(calls + 1);
    for (const text of "ghi") view.type(text);
    await vi.waitFor(() => expect(view.typed()).toBe("abcdefghi"));
    await vi.waitFor(() => expect(linkSocket(view.main)).not.toBe(view.main), { timeout: 20_000 });
    view.type("j");
    await vi.waitFor(() => expect(view.typed()).toBe("abcdefghij"));
    // 설정을 끄면 이어 둔 것도 닫고, 다시 찾지 않는다.
    view.settings.enabled = false;
    await vi.waitFor(() => expect(linkSocket(view.main)).toBe(view.main), { timeout: 5_000 });
    view.type("k"); await vi.waitFor(() => expect(view.typed()).toBe("abcdefghijk"));
  }, 60_000);

  it("원래 연결이 끊기면 직접 연결도 함께 끊긴다", async () => {
    const view = await open();
    await vi.waitFor(() => expect(linkSocket(view.main)).not.toBe(view.main), { timeout: 15_000 });
    const last = linkSocket(view.main); const kept = view.client().direct;
    view.main.close();
    await vi.waitFor(() => expect([last.readyState, kept.readyState]).toEqual([3, 3]), { timeout: 5_000 });
  }, 60_000);

  it("중계를 거치지 않은 화면이거나 설정을 꺼 두었으면 시도하지 않는다", async () => {
    for (const options of [{ forwarded: false }, { enabled: false }]) {
      const view = await open(options);
      view.main.send(JSON.stringify({ type: "direct_peer" })); sendScreen(view.main, { type: "browser_view", chatId: 1, width: 800, height: 600, scale: 1 }); view.type("a");
      await vi.waitFor(() => expect(view.typed()).toBe("a"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(view.said.filter((type) => type.startsWith("direct_"))).toEqual([]);
      expect(view.client().peer).toBeUndefined();
    }
  });

  it("보는 화면이 없으면 잠시 뒤 직접 연결을 닫고, 다시 열면 새로 찾는다", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis); vi.stubGlobal("RTCPeerConnection", function () { /* 있는지만 본다. */ });
    const sent: string[] = [];
    const main = Object.assign(new EventTarget(), { readyState: 1, url: "wss://wam.example/ws", send: (text: string) => sent.push(JSON.parse(text).type) }) as unknown as WebSocket;
    const leave = watchLink(main, () => undefined); leave();
    vi.advanceTimersByTime(10_000); const again = watchLink(main, () => undefined);
    vi.advanceTimersByTime(60_000); expect(sent).toEqual(["direct_request"]);
    again(); vi.advanceTimersByTime(31_000); watchLink(main, () => undefined)();
    expect(sent).toEqual(["direct_request", "direct_request"]);
  });

  it("글이 어디에서 나뉘어 와도 하나씩 온전히 읽고, 너무 큰 글은 끊는다", async () => {
    const out = new PassThrough(); const sent: Buffer[] = []; out.on("data", (chunk) => sent.push(chunk));
    const writer = new PeerScreen(out); writer.send("하나"); writer.send("둘"); writer.send("x".repeat(500));
    await new Promise((resolve) => setImmediate(resolve));
    const bytes = Buffer.concat(sent);
    for (const step of [1, 3, 7, bytes.length]) {
      const stream = new PassThrough(); const got: string[] = []; new PeerScreen(stream).on("message", (raw) => got.push(raw.toString()));
      for (let at = 0; at < bytes.length; at += step) stream.write(bytes.subarray(at, at + step));
      await new Promise((resolve) => setImmediate(resolve));
      expect(got).toEqual(["하나", "둘", "x".repeat(500)]);
    }
    const huge = new PassThrough(); const screen = new PeerScreen(huge); huge.write(Buffer.from([0xff, 0, 0, 0]));
    await vi.waitFor(() => expect(screen.readyState).toBe(3));
    // 받는 쪽이 따라오지 못하면 서버에 끝없이 쌓지 않고 끊는다.
    const stuck = new PeerScreen(new Duplex({ read: () => undefined, write: () => undefined })); for (let turn = 0; turn < 20; turn += 1) stuck.send("x".repeat(1024 * 1024));
    expect(stuck.readyState).toBe(3);
  });

  // 연결마다 원하는 때에 열고 닫는 가짜 WebRTC로 다시 찾는 간격과 넘어가는 순서를 본다.
  function fake(desktop?: number) {
    vi.useFakeTimers(); const sent: string[] = []; const sockets: EventTarget[] = []; const peers: any[] = [];
    vi.stubGlobal("window", Object.assign(Object.create(globalThis), desktop ? { webAgentManagerDesktop: { serverPort: async () => desktop } } : {}));
    vi.stubGlobal("WebSocket", Object.assign(function () { const socket = Object.assign(new EventTarget(), { close: () => undefined }); sockets.push(socket); return socket; }, { OPEN: 1 }));
    vi.stubGlobal("RTCPeerConnection", class extends EventTarget {
      connectionState = "new"; iceGatheringState = "complete"; localDescription = { sdp: "v=0" }; ondatachannel?: (event: any) => void; onconnectionstatechange?: () => void;
      constructor() { super(); peers.push(this); }
      async setRemoteDescription(): Promise<void> { /* 가짜 */ } async createAnswer(): Promise<object> { return {}; } async setLocalDescription(): Promise<void> { /* 가짜 */ } close(): void { /* 가짜 */ }
    });
    const main = Object.assign(new EventTarget(), { readyState: 1, url: "wss://wam.example/ws?node=pc", send: (text: string) => sent.push(JSON.parse(text).type) }) as unknown as WebSocket;
    const say = async (type: string, payload: object = {}): Promise<void> => { main.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type, payload }) })); await vi.advanceTimersByTimeAsync(5); };
    // 서버가 보낸 글처럼 길이를 붙여 통로에 넣는다.
    const frame = (type: string): ArrayBuffer => { const body = Buffer.from(JSON.stringify({ type })); const head = Buffer.alloc(4); head.writeUInt32BE(body.length); return new Uint8Array(Buffer.concat([head, body])).buffer; };
    const connect = async (): Promise<void> => {
      await say("direct_offer", { port: 0, ticket: "", peer: true }); await say("direct_sdp", { sdp: "v=0", stun: [] });
      const channel: any = { label: "wam", readyState: "open", send: () => undefined }; peers.at(-1).ondatachannel({ channel });
      channel.onmessage({ data: frame("direct_open") }); channel.onmessage({ data: frame("direct_ready") });
    };
    const lose = (): void => { const peer = peers.at(-1); peer.connectionState = "disconnected"; peer.onconnectionstatechange(); };
    return { main, sent, sockets, say, connect, lose, asked: () => sent.filter((type) => type === "direct_request").length };
  }

  it("끊기면 거의 바로 다시 찾고, 금방 또 끊기는 회선에서만 간격을 늘린다 (#378)", async () => {
    const line = fake(); watchLink(line.main, () => undefined);
    let asked = 1;
    for (const wait of [500, 1_000, 2_000]) {
      await line.connect(); expect(linkSocket(line.main)).not.toBe(line.main);
      line.lose(); expect(linkSocket(line.main)).toBe(line.main);
      await vi.advanceTimersByTimeAsync(wait - 100); expect(line.asked()).toBe(asked);
      await vi.advanceTimersByTimeAsync(200); expect(line.asked()).toBe(asked += 1);
    }
    await line.connect(); await vi.advanceTimersByTimeAsync(21_000); line.lose();
    await vi.advanceTimersByTimeAsync(600); expect(line.asked()).toBe(asked + 1);
  });

  it("한 번도 이어지지 못해도 보는 동안에는 다시 찾고, 보지 않으면 그만둔다 (#378)", async () => {
    const line = fake(); const leave = watchLink(line.main, () => undefined);
    await line.say("direct_offer", { port: 0, ticket: "", peer: true });
    await vi.advanceTimersByTimeAsync(20_100); expect(line.asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_100); expect(line.asked()).toBe(2);
    leave(); await vi.advanceTimersByTimeAsync(300_000); expect(line.asked()).toBe(2);
  });

  it("다시 붙은 같은 화면은 앞의 연결을 바로 정리하고, 다른 화면은 그대로 둔다 (#378)", async () => {
    const view = await open(); const { hub } = view; const url = view.main.url;
    const join = async (id: string): Promise<NodeWebSocket> => { const socket = new NodeWebSocket(url, { headers: { Cookie: view.cookie } }); cleanup.push(() => socket.terminate()); await new Promise((resolve) => socket.once("open", resolve)); socket.send(JSON.stringify({ type: "screen_id", id })); return socket; };
    const same = "0f0e0d0c-same-screen"; const old = await join(same); const other = await join("0f0e0d0c-other-screen");
    await vi.waitFor(() => expect([...(hub as any).clients].filter((client: any) => client.screenId)).toHaveLength(2));
    const closed = new Promise((resolve) => old.once("close", resolve)); await join(same); await closed;
    expect(other.readyState).toBe(1); expect((hub as any).clients.size).toBe(3);
  });

  it("다른 컴퓨터의 WAM이 이 앱과 같은 포트를 써서 바로 붙지 못하면 WebRTC로 넘어간다", async () => {
    const line = fake(4317); watchLink(line.main, () => undefined);
    await line.say("direct_offer", { port: 4317, ticket: "표", peer: true });
    expect([line.sockets.length, line.sent]).toEqual([1, ["direct_request"]]);
    line.sockets[0].dispatchEvent(new Event("close"));
    expect(line.sent).toEqual(["direct_request", "direct_peer"]);
  });
});
