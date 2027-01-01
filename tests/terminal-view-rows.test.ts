import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { AppDatabase } from "../src/server/core/database";
import { RealtimeHub } from "../src/server/services/realtime";

const CHAT = 5;
const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

type Screen = { socket: WebSocket; outputs: Array<{ data: string; rows?: number }>; send(message: object): Promise<void> };

// 터미널 하나를 여러 화면이 함께 보는 상황. applied에는 터미널의 줄 수가 실제로 바뀐 것만 남는다.
async function serve() {
  const row = { id: 1, session_id: 1, username: "admin", role: "admin", access_scope: "standard", expires_at: "2999-01-01 00:00:00", temporary_expires_at: null, mobile_trusted_device_id: null, mobile_device_active: null, network_access_allowed: 1 };
  const server = http.createServer();
  const hub = new RealtimeHub(server, { prepare: () => ({ get: () => row, run: () => undefined }) } as unknown as AppDatabase);
  const applied: number[] = [];
  const released = vi.fn();
  const fit = (chatId: number, rows?: number): void => {
    if (rows !== undefined && rows !== applied.at(-1)) applied.push(rows);
    hub.terminal(chatId, "screen", applied.at(-1));
  };
  hub.setTerminalHandlers(vi.fn(), (chatId, _user, rows) => fit(chatId, rows), vi.fn(), fit, released);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanup.push(() => { hub.close(); return new Promise((resolve) => server.close(resolve)); });
  const { port } = server.address() as AddressInfo;
  const open = async (rows?: number, idleMs?: number): Promise<Screen> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "web_agent_manager_session=test", origin: `http://127.0.0.1:${port}` } });
    await once(socket, "open");
    const outputs: Screen["outputs"] = []; let pongs = 0;
    socket.on("message", (raw) => { const { type, payload } = JSON.parse(String(raw)); if (type === "terminal_output") outputs.push(payload); if (type === "pong") pongs += 1; });
    // 앞서 보낸 것이 모두 처리된 뒤에 돌아온다.
    const send = async (message: object): Promise<void> => {
      const before = pongs;
      socket.send(JSON.stringify({ chatId: CHAT, ...message })); socket.send(JSON.stringify({ type: "ping" }));
      await vi.waitFor(() => expect(pongs).toBe(before + 1));
    };
    await send({ type: "subscribe_terminal", rows, idleMs });
    return { socket, outputs, send };
  };
  return { hub, applied, released, open };
}

describe("여러 화면이 함께 보는 채팅 터미널의 줄 수(#358)", () => {
  it("휴대폰이 들어오면 휴대폰에 맞추고, 나가면 PC의 줄 수로 돌아온다", async () => {
    const { applied, released, open } = await serve();
    const pc = await open(70);
    const phone = await open(36);
    expect(applied).toEqual([70, 36]);
    expect(pc.outputs.at(-1)).toEqual({ chatId: CHAT, data: "screen", rows: 36 });
    await phone.send({ type: "unsubscribe_terminal" });
    expect(applied).toEqual([70, 36, 70]);
    expect(released).not.toHaveBeenCalled();
    await pc.send({ type: "unsubscribe_terminal" });
    expect(applied).toEqual([70, 36, 70]);
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("연결이 끊겨도 남은 화면 가운데 가장 최근에 쓴 것의 줄 수로 돌아온다", async () => {
    const { applied, open } = await serve();
    await open(50); await open(70);
    const phone = await open(36);
    phone.socket.terminate();
    await vi.waitFor(() => expect(applied).toEqual([50, 70, 36, 70]));
  });

  it("끝난 터미널의 크기를 바꾸지 못해도 연결 정리가 오류를 내지 않는다", async () => {
    const { hub, open } = await serve();
    const pc = await open(70); const phone = await open(36);
    const resize = vi.fn(() => { throw new Error("no such session"); });
    hub.setTerminalHandlers(vi.fn(), vi.fn(), undefined, resize);
    phone.socket.terminate();
    await vi.waitFor(() => expect(resize).toHaveBeenCalledWith(CHAT, 70));
    await pc.send({ type: "terminal_scroll", lines: 1 });
  });

  it("누르기·입력·스크롤로 실제로 쓴 쪽에만 맞추고, 이미 그 크기면 다시 바꾸지 않는다", async () => {
    const { applied, open } = await serve();
    const pc = await open(70); const phone = await open(36);
    await pc.send({ type: "terminal_resize", rows: 70, idleMs: 0 });
    expect(applied).toEqual([70, 36, 70]);
    await phone.send({ type: "terminal_scroll", lines: 3 });
    expect(applied).toEqual([70, 36, 70, 36]);
    for (const data of ["l", "s", "\r"]) await pc.send({ type: "terminal_input", data });
    expect(applied).toEqual([70, 36, 70, 36, 70]);
    // 화살표도 사람이 친 것이다.
    await phone.send({ type: "terminal_input", data: "\u001b[A" });
    expect(applied.at(-1)).toBe(36);
  });

  it("켜 두기만 한 화면의 자동 답·다시 연결·크기 재기는 다른 기기의 크기를 뺏지 않는다", async () => {
    const { applied, open } = await serve();
    const pc = await open(70, 60_000); const phone = await open(36);
    const changes = applied.length;
    for (const data of ["\u001b[?1;2c", "\u001b[>0;276;0c", "\u001b[12;5R", "\u001b[O", "\u001b[I", "\u001b]11;rgb:0b0b/1111/1010\u001b\\", "\u001b[?2026;2$y"]) await pc.send({ type: "terminal_input", data });
    // 상자 크기를 다시 쟀다. 지금 크기를 다시 그려 주고, 원하는 줄 수만 적어 둔다.
    await pc.send({ type: "terminal_resize", rows: 64, idleMs: 60_000 });
    expect(pc.outputs.at(-1)!.rows).toBe(36);
    pc.socket.terminate();
    const again = await open(64, 61_000);
    expect(again.outputs.at(-1)!.rows).toBe(36);
    expect(applied.length).toBe(changes);
    await phone.send({ type: "unsubscribe_terminal" });
    expect(applied.slice(changes)).toEqual([64]);
  });

  it("보는 화면이 하나뿐이면 오래 쓰지 않았어도 바로 맞춘다", async () => {
    const { applied, open } = await serve();
    const pc = await open(70, 600_000);
    await pc.send({ type: "terminal_resize", rows: 58, idleMs: 600_000 });
    expect(applied).toEqual([70, 58]);
  });

  it("서버를 다시 켜 모두 다시 연결되면 순서와 상관없이 마지막으로 쓴 화면에 맞춘다", async () => {
    for (const phoneFirst of [true, false]) {
      const { applied, open } = await serve();
      if (phoneFirst) await open(36, 90_000);
      await open(70, 2_000);
      if (!phoneFirst) await open(36, 90_000);
      expect(applied.at(-1)).toBe(70);
    }
  });

  it("쓴 때를 보내지 않는 옛 화면은 지금처럼 마지막에 보낸 줄 수로 맞춘다", async () => {
    const { applied, open } = await serve();
    const old = await open(70); await open(36);
    await old.send({ type: "terminal_resize", rows: 70 });
    expect(applied).toEqual([70, 36, 70]);
  });
});
