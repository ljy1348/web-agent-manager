import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createWebSession } from "../src/server/core/auth";
import { RealtimeHub } from "../src/server/services/realtime";
import { isDirect, linkSocket, sendScreen, watchLink } from "../src/client/lib/direct-socket";

// 화면이 쓰는 WebSocket 흉내. 보낸 글과 붙은 주소를 남긴다.
class FakeSocket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
  static made: FakeSocket[] = [];
  readyState = 0; sent: string[] = [];
  constructor(readonly url: string) { super(); FakeSocket.made.push(this); }
  send(text: string): void { this.sent.push(text); }
  open(): void { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  close(): void { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event("close")); }
  say(message: object): void { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
}
const types = (socket: FakeSocket): string[] => socket.sent.map((text) => { const { type, data } = JSON.parse(text); return data ? `${type}:${data}` : type; });

describe("이 컴퓨터로 바로 붙는 화면 (#331)", () => {
  afterEach(() => { vi.unstubAllGlobals(); FakeSocket.made = []; });
  // 메인을 거친 연결을 열고 지름길 제안을 받은 데까지 진행한다.
  async function offered(serverPort: number) {
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", { webAgentManagerDesktop: { serverPort: async () => serverPort }, setTimeout });
    const main = new FakeSocket("wss://wam.example/ws?node=mac"); const changed = vi.fn();
    const socket = main as unknown as WebSocket;
    const stop = watchLink(socket, changed);
    main.open();
    expect(types(main)).toEqual(["direct_request"]);
    main.say({ type: "direct_offer", payload: { port: 4100, ticket: "표" } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { main, socket, changed, stop, direct: FakeSocket.made[1] };
  }

  it("옮기는 동안 터미널을 바꿔도 보기와 입력이 보낸 순서대로 새 길에 간다", async () => {
    const { main, socket, changed, direct } = await offered(4100);
    sendScreen(socket, { type: "shell_view" });
    direct.open();
    sendScreen(socket, { type: "shell_leave" }); sendScreen(socket, { type: "shell_view" }); sendScreen(socket, { type: "shell_input", data: "ls" });
    expect(types(main)).toEqual(["direct_request", "shell_view", "direct_start"]);
    direct.say({ type: "direct_ready" });
    expect(types(direct)).toEqual(["shell_leave", "shell_view", "shell_input:ls"]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect([linkSocket(socket), isDirect(socket)]).toEqual([direct, true]);
    // 지름길이 끊기면 원래 길로 돌아가고 화면이 다시 보기를 요청하게 한다.
    direct.close();
    expect(changed).toHaveBeenCalledTimes(2);
    sendScreen(socket, { type: "shell_input", data: "b" });
    expect(types(main).at(-1)).toBe("shell_input:b");
  });

  it("이 컴퓨터의 WAM을 바로 연 것만 처음부터 직접 연결로 본다 (#367)", () => {
    const direct = (url: string): boolean => isDirect({ url } as WebSocket);
    expect(["ws://127.0.0.1:4100/ws", "ws://localhost:4100/ws", "ws://[::1]:4100/ws"].map(direct)).toEqual([true, true, true]);
    expect(["wss://wam.example/ws", "wss://wam.example/ws?node=mac", "ws://127.0.0.1:4100/ws?node=mac"].map(direct)).toEqual([false, false, false]);
  });

  it("옮기다 실패하면 모아 둔 요청을 원래 길로 보내고 화면을 다시 그린다", async () => {
    const { main, socket, changed, direct } = await offered(4100);
    direct.open();
    sendScreen(socket, { type: "shell_input", data: "a" });
    direct.close();
    expect(types(main)).toEqual(["direct_request", "direct_start", "shell_input:a"]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("앱이 켠 WAM의 포트가 아니면 표를 보내지 않는다", async () => {
    for (const port of [4101, 0]) {
      const { main, direct } = await offered(port);
      expect(direct).toBeUndefined();
      expect(types(main)).toEqual(["direct_request"]);
      FakeSocket.made = [];
    }
  });
});

describe("여러 화면이 함께 보는 브라우저 (#333)", () => {
  // 회선을 흉내 낸다. 장면은 앞의 것이 다 나간 뒤에 나가고, 답은 왕복 시간 뒤에 온다.
  function line(frames: any, frameMs: number, tripMs: number, seconds: number, shake = 0): { late: number; count: number } {
    const pace = (RealtimeHub.prototype as any).paceFrames; const flying: Array<{ at: number; back: number }> = []; let free = Date.now(); const waits: number[] = []; const end = Date.now() + seconds * 1_000;
    let seed = 1; const random = (): number => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647; let extra = 0; let until = 0; let last = 0;
    while (Date.now() < end) {
      vi.setSystemTime(Date.now() + 10);
      if (Date.now() > until) { extra = random() * shake; until = Date.now() + 40 + random() * 120; }
      while (flying.length && flying[0].back <= Date.now()) { const { at } = flying.shift()!; waits.push(Date.now() - at); pace.call(null, frames, { at, still: false }); }
      if (flying.length < Math.floor(frames.window)) { free = Math.max(free, Date.now()) + frameMs; last = Math.max(last, free + tripMs + extra); flying.push({ at: Date.now(), back: last }); }
    }
    const half = waits.slice(-Math.ceil(waits.length / 2)); return { late: half.reduce((sum, value) => sum + value, 0) / half.length, count: waits.length };
  }

  it("느린 회선에서는 밀리지 않을 만큼만, 왕복이 긴 회선에서는 여러 장을 이어 보낸다 (#366)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fresh = () => ({ next: 1, sent: [], latest: null, window: 2, base: Infinity, basedAt: 0 });
      // 왕복만 긴 회선: 한 장씩 보낼 때(초당 4장)보다 훨씬 자주 보낸다.
      expect(line(fresh(), 10, 250, 60).count).toBeGreaterThan(60 * 10);
      // 장면 하나에 오래 걸리는 회선: 1분이 지나 기준을 여러 번 다시 재도 두 장 넘게 줄 서지 않는다.
      for (const frameMs of [150, 300, 700]) expect(line(fresh(), frameMs, 60, 60).late).toBeLessThan((frameMs + 60) * 2);
      // 이동통신처럼 답이 흔들려도 줄이지 않는다. 한 번 늦을 때마다 줄이면 초당 10장쯤으로 떨어진다.
      const shaky = line(fresh(), 20, 120, 60, 120); expect(shaky.count).toBeGreaterThan(60 * 17); expect(shaky.late).toBeLessThan(260);
      // 빠르다가 느려져도 따라간다.
      const frames = fresh(); line(frames, 10, 250, 20); expect(line(frames, 300, 60, 60).late).toBeLessThan(720);
      // 쉬는 사이 느려졌으면 예전 장수로 돌아가지 않는다. 돌아가면 몇 초 동안 1초 넘게 밀린다.
      const rested = fresh(); line(rested, 10, 100, 20); expect(rested.window).toBe(8); vi.setSystemTime(Date.now() + 20_000); expect(line(rested, 300, 60, 8).late).toBeLessThan(720);
    } finally { vi.useRealTimers(); }
  });

  it("화면마다 따로 세어, 느린 화면은 가장 새 장면만 받고 빠른 화면은 기다리지 않는다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-frames-"));
    const database = openDatabase({ dataDir: root } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
    const server = http.createServer(); const hub = new RealtimeHub(server, database);
    const seen = vi.fn(); const viewed = vi.fn(); hub.setBrowserHandlers({ view: viewed, unview: () => undefined, frameSeen: seen, input: () => undefined, mirror: () => undefined, mirrorSeen: () => undefined, shot: () => undefined, reframe: () => undefined });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { token } = createWebSession(database, { sessionTtlHours: 1 } as unknown as AppConfig, 1)!;
    const view = async (chatId: number) => {
      const socket = new NodeWebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { headers: { Cookie: `web_agent_manager_session=${token}` } });
      const frames: Array<{ id: number; data: string }> = [];
      socket.on("message", (raw) => { const message = JSON.parse(raw.toString()); if (message.type === "browser_frame") frames.push(message.payload); });
      await new Promise((resolve) => socket.once("open", resolve));
      const say = (message: object): void => socket.send(JSON.stringify({ chatId, ...message }));
      say({ type: "browser_view", width: 800, height: 600, scale: 1 });
      return { socket, frames, say, data: () => frames.map((frame) => frame.data).join("") };
    };
    const fast = await view(1); const slow = await view(2);
    const show = (data: string): boolean => hub.browserFrame(new Set([1, 2]), { data, width: 1, height: 1 });
    try {
      await vi.waitFor(() => expect(viewed).toHaveBeenCalledTimes(2));
      // 답이 빨라 이어 보낼 장수가 다 늘어난 상태에서 시작한다.
      for (const client of (hub as any).clients) client.frames = { next: 1, sent: [], latest: null, window: 5, base: Infinity, basedAt: 0 };
      for (const data of "bcde") expect(show(data)).toBe(true);
      expect(show("f")).toBe(false);
      await vi.waitFor(() => expect(fast.data()).toBe("bcdef"));
      // 빠른 화면의 답은 느린 화면의 몫을 줄이지 않는다.
      fast.say({ type: "browser_ack", id: fast.frames.at(-1)!.id });
      await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
      expect(show("g")).toBe(true); expect(show("h")).toBe(true);
      await vi.waitFor(() => expect(fast.data()).toBe("bcdefgh"));
      expect(slow.data()).toBe("bcdef");
      // 느린 화면이 하나를 보면 밀린 것 가운데 가장 새 장면만 간다.
      slow.say({ type: "browser_ack", id: slow.frames[0].id });
      await vi.waitFor(() => expect(slow.data()).toBe("bcdefh"));
      // 답이 너무 늦으면 회선이 밀린 것이다. 더 보태지 않고, 나머지가 간 뒤에 가장 새 장면을 보낸다.
      const late = [...(hub as any).clients].find((client: any) => client.browserChatId === 2);
      expect(late.frames.sent).toHaveLength(5); late.frames.sent[0].at -= 6_000;
      show("x"); await new Promise((resolve) => setTimeout(resolve, 150));
      expect([late.frames.sent.length, slow.data()]).toEqual([4, "bcdefh"]);
      slow.say({ type: "browser_ack", id: slow.frames.at(-1)!.id });
      await vi.waitFor(() => expect(slow.data()).toBe("bcdefhx"));
      show("y"); slow.say({ type: "browser_ack", id: slow.frames.at(-1)!.id });
      await vi.waitFor(() => expect(slow.data()).toBe("bcdefhxy"));
      // 보내지 못한 채 쌓였으면 받을 수 있다고 하지 않고, 비면 화면이 더 바뀌지 않아도 마지막 장면을 보낸다.
      fast.socket.terminate(); slow.say({ type: "browser_ack", id: slow.frames.at(-1)!.id });
      await vi.waitFor(() => expect([...(hub as any).clients]).toHaveLength(1));
      const [client] = (hub as any).clients; let full = true;
      Object.defineProperty(client.socket, "bufferedAmount", { configurable: true, get: () => full ? 2 * 1024 * 1024 : 0 });
      seen.mockClear();
      for (const data of "ijk") expect(show(data)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect([slow.data(), seen.mock.calls.length]).toEqual(["bcdefhxy", 0]);
      full = false;
      await vi.waitFor(() => expect(slow.data()).toBe("bcdefhxyk"));
      expect(seen).toHaveBeenCalledTimes(1);
    } finally { fast.socket.terminate(); slow.socket.terminate(); hub.close(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });
});
