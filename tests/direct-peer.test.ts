import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { linkSocket, sendScreen, watchLink } from "../src/client/lib/direct-socket";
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
    const seen = vi.fn(); const input = vi.fn(); hub.setBrowserHandlers({ view: () => undefined, unview: () => undefined, frameSeen: seen, input });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { token } = createWebSession(database, { sessionTtlHours: 1 } as unknown as AppConfig, 1)!;
    const socket = new NodeWebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { headers: { Cookie: `web_agent_manager_session=${token}`, ...(forwarded ? { "x-forwarded-for": "203.0.113.5" } : {}) } });
    cleanup.push(() => socket.terminate());
    const main = socket as unknown as WebSocket; const said: string[] = [];
    socket.on("message", (raw) => { said.push(JSON.parse(raw.toString()).type); });
    const changed = vi.fn(); cleanup.push(watchLink(main, changed));
    await new Promise((resolve) => socket.once("open", resolve));
    const type = (text: string): void => sendScreen(main, { type: "browser_input", chatId: 1, input: { kind: "text", text } });
    return { hub, settings, main, said, changed, seen, input, type, client: () => [...(hub as any).clients][0], typed: () => input.mock.calls.map((call) => call.flat().find((value: any) => value?.kind === "text")?.text).join("") };
  }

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
    view.client().direct.terminate();
    await vi.waitFor(() => expect(linkSocket(view.main)).toBe(view.main), { timeout: 5_000 });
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
  });
});
