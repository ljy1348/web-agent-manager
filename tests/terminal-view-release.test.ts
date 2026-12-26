import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { AppDatabase } from "../src/server/core/database";
import { RealtimeHub } from "../src/server/services/realtime";

// 같은 채팅을 보는 화면이 하나라도 남아 있으면 스크롤 상태를 건드리지 않아야 한다.
it("마지막으로 보던 화면이 떠나거나 끊길 때만 터미널을 놓았다고 알린다(#172)", async () => {
  const row = { id: 1, session_id: 1, username: "admin", role: "admin", access_scope: "standard", expires_at: "2999-01-01 00:00:00", temporary_expires_at: null, mobile_trusted_device_id: null, mobile_device_active: null, network_access_allowed: 1 };
  const server = http.createServer();
  const hub = new RealtimeHub(server, { prepare: () => ({ get: () => row, run: () => undefined }) } as unknown as AppDatabase);
  const subscribed = vi.fn(); const released = vi.fn();
  hub.setTerminalHandlers(vi.fn(), subscribed, undefined, undefined, released);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const open = async (chatId: number): Promise<WebSocket> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: "web_agent_manager_session=test", origin: `http://127.0.0.1:${port}` } });
    await once(socket, "open");
    const calls = subscribed.mock.calls.length;
    socket.send(JSON.stringify({ type: "subscribe_terminal", chatId }));
    await vi.waitFor(() => expect(subscribed.mock.calls.length).toBe(calls + 1));
    return socket;
  };
  const first = await open(5); const second = await open(5);
  first.send(JSON.stringify({ type: "unsubscribe_terminal", chatId: 5 }));
  first.send(JSON.stringify({ type: "ping" })); await once(first, "message");
  expect(released).not.toHaveBeenCalled();
  second.close();
  await vi.waitFor(() => expect(released.mock.calls).toEqual([[5]]));
  // 다른 채팅으로 옮겨도 앞서 보던 터미널을 놓는다.
  first.send(JSON.stringify({ type: "subscribe_terminal", chatId: 6 }));
  first.send(JSON.stringify({ type: "subscribe_terminal", chatId: 7 }));
  await vi.waitFor(() => expect(released.mock.calls).toEqual([[5], [6]]));
  first.close();
  await vi.waitFor(() => expect(released.mock.calls).toEqual([[5], [6], [7]]));
  await new Promise((resolve) => server.close(resolve));
});
