import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebSocketConnectionManager, type ManagedWebSocket } from "../src/client/lib/websocket-connection-manager";

class FakeSocket implements ManagedWebSocket {
  readyState: WebSocket["readyState"] = 0;
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onclose: ((event: CloseEvent) => unknown) | null = null;
  close = vi.fn(() => { this.readyState = 3; });

  open(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  message(data = "message"): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  networkClose(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }
}

function setup(options?: { autoAuthorize?: boolean; ask?: (socket: ManagedWebSocket) => void }) {
  vi.useFakeTimers();
  const sockets: FakeSocket[] = [];
  const opened: ManagedWebSocket[] = [];
  const messages: Array<{ socket: ManagedWebSocket; data: string }> = [];
  const cleared: ManagedWebSocket[] = [];
  const reconnectAuthorizations: Array<() => void> = [];
  const manager = createWebSocketConnectionManager({
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    connectTimeoutMs: 15_000,
    reconnectDelayMs: 2_000,
    ...(options?.ask ? { probe: { ask: options.ask, waitMs: 3_000 } } : {}),
    onOpen: (socket) => opened.push(socket),
    onMessage: (socket, event) => messages.push({ socket, data: event.data }),
    onSocketCleared: (socket) => cleared.push(socket),
    onUnexpectedClose: (scheduleReconnect) => {
      reconnectAuthorizations.push(scheduleReconnect);
      if (options?.autoAuthorize) scheduleReconnect();
    },
  });
  return { manager, sockets, opened, messages, cleared, reconnectAuthorizations };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("WebSocket 연결 상태기계", () => {
  it("CONNECTING에서 OPEN으로 전이한 현재 generation만 공개한다", () => {
    const ctx = setup();
    ctx.manager.connect();
    expect(ctx.sockets).toHaveLength(1);
    expect(ctx.manager.getSocket()).toBe(ctx.sockets[0]);
    ctx.sockets[0].open();
    ctx.sockets[0].message("current");
    expect(ctx.opened).toEqual([ctx.sockets[0]]);
    expect(ctx.messages).toEqual([{ socket: ctx.sockets[0], data: "current" }]);
    ctx.manager.dispose();
  });

  it.each([
    ["CONNECTING", 0],
    ["OPEN", 1],
    ["CLOSING", 2],
    ["CLOSED-event-missing", 3],
  ])("복귀 교체는 %s readyState도 신뢰하지 않고 새 generation을 만든다", (_label, readyState) => {
    const ctx = setup();
    ctx.manager.connect();
    const previous = ctx.sockets[0];
    previous.readyState = readyState as WebSocket["readyState"];
    ctx.manager.replace();
    expect(previous.close).toHaveBeenCalledTimes(1);
    expect(ctx.sockets).toHaveLength(2);
    expect(ctx.manager.getSocket()).toBe(ctx.sockets[1]);
    expect(ctx.cleared).toEqual([previous]);
    ctx.manager.dispose();
  });

  it("CONNECTING 제한시간이 지나면 close 이벤트 없이도 즉시 다시 연결한다", () => {
    const ctx = setup();
    ctx.manager.connect();
    const stuck = ctx.sockets[0];
    vi.advanceTimersByTime(14_999);
    expect(ctx.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(stuck.close).toHaveBeenCalledTimes(1);
    expect(ctx.cleared).toEqual([stuck]);
    expect(ctx.sockets).toHaveLength(2);
    expect(ctx.manager.getSocket()).toBe(ctx.sockets[1]);
    ctx.manager.dispose();
  });

  it("현재 소켓의 예기치 않은 close만 인증 확인 뒤 한 번 재연결한다", () => {
    const ctx = setup();
    ctx.manager.connect();
    const first = ctx.sockets[0];
    first.open();
    first.networkClose();
    expect(ctx.reconnectAuthorizations).toHaveLength(1);
    expect(ctx.manager.getSocket()).toBeNull();
    ctx.reconnectAuthorizations[0]();
    ctx.reconnectAuthorizations[0]();
    vi.advanceTimersByTime(1_999);
    expect(ctx.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(ctx.sockets).toHaveLength(2);
    ctx.manager.dispose();
  });

  it("인증 확인이 늦게 끝나도 그 사이 생긴 새 generation을 덮지 않는다", () => {
    const ctx = setup();
    ctx.manager.connect();
    ctx.sockets[0].networkClose();
    const delayedReconnect = ctx.reconnectAuthorizations[0];
    ctx.manager.replace();
    const replacement = ctx.sockets[1];
    delayedReconnect();
    vi.advanceTimersByTime(2_000);
    expect(ctx.sockets).toHaveLength(2);
    expect(ctx.manager.getSocket()).toBe(replacement);
    ctx.manager.dispose();
  });

  it("옛 generation의 늦은 open·message·close는 새 연결을 건드리지 않는다", () => {
    const ctx = setup();
    ctx.manager.connect();
    const old = ctx.sockets[0];
    ctx.manager.replace();
    const current = ctx.sockets[1];
    current.open();
    old.open();
    old.message("stale");
    old.networkClose();
    expect(ctx.opened).toEqual([current]);
    expect(ctx.messages).toEqual([]);
    expect(ctx.reconnectAuthorizations).toEqual([]);
    expect(ctx.manager.getSocket()).toBe(current);
    ctx.manager.dispose();
  });

  it("옛 소켓의 intentional close가 새 소켓의 장애를 삼키지 않는다", () => {
    const ctx = setup();
    ctx.manager.connect();
    const old = ctx.sockets[0];
    old.open();
    ctx.manager.replace();
    const current = ctx.sockets[1];
    current.open();
    current.networkClose();
    expect(ctx.reconnectAuthorizations).toHaveLength(1);
    ctx.reconnectAuthorizations[0]();
    vi.advanceTimersByTime(2_000);
    expect(ctx.sockets).toHaveLength(3);
    const newest = ctx.sockets[2];
    old.networkClose();
    expect(ctx.reconnectAuthorizations).toHaveLength(1);
    expect(ctx.manager.getSocket()).toBe(newest);
    ctx.manager.dispose();
  });

  describe("회선이나 화면이 돌아왔을 때의 복구 (#378)", () => {
    // 이은 지 오래된 열린 연결을 만든다.
    function settled(ask = vi.fn()) {
      const ctx = setup({ ask }); ctx.manager.connect(); ctx.sockets[0].open(); vi.advanceTimersByTime(60_000);
      return { ...ctx, ask };
    }

    it("열린 연결이 살아 있는지 모르면 물어보고, 답이 없을 때만 바꾼다", () => {
      const { manager, sockets, ask } = settled();
      manager.recover("online"); manager.recover("online"); expect(ask).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2_999); sockets[0].message("pong"); vi.advanceTimersByTime(10_000); expect(sockets).toHaveLength(1);
      manager.recover("online"); vi.advanceTimersByTime(2_999); expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1); expect(sockets).toHaveLength(2); expect(sockets[0].close).toHaveBeenCalledTimes(1);
      manager.dispose();
    });

    it("화면으로 돌아오면 바로 바꾸고, 잇달아 온 신호로 새 연결을 다시 바꾸지 않는다", () => {
      const { manager, sockets, ask } = settled();
      manager.recover("returned"); expect(sockets).toHaveLength(2);
      manager.recover("online"); manager.recover("returned"); expect(sockets).toHaveLength(2); expect(ask).not.toHaveBeenCalled();
      sockets[1].open(); manager.recover("returned"); expect(sockets).toHaveLength(2); expect(ask).toHaveBeenCalledTimes(1);
      sockets[1].message(); vi.advanceTimersByTime(10_000); expect(sockets).toHaveLength(2);
      // 방금 이은 것이라도 회선이 바뀌었으면 옛 회선의 연결이다.
      manager.recover("network-switched"); sockets[2].open(); manager.recover("network-switched"); expect(sockets).toHaveLength(4);
      manager.dispose();
    });

    it("묻는 동안 회선까지 바뀌면 기다리지 않고 바꾸고, 앞의 물음은 새 연결을 건드리지 않는다", () => {
      const { manager, sockets } = settled();
      manager.recover("online"); vi.advanceTimersByTime(1_000); manager.recover("network-switched"); expect(sockets).toHaveLength(2);
      sockets[1].open(); vi.advanceTimersByTime(10_000); expect(sockets).toHaveLength(2);
      manager.dispose();
    });

    it("다시 잇기를 기다리는 중이거나 오래 잇지 못한 것은 바로 새로 잇는다", () => {
      const { manager, sockets } = settled();
      sockets[0].networkClose(); manager.recover("online"); expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(5_000); manager.recover("online"); expect(sockets).toHaveLength(3);
      manager.dispose(); manager.recover("returned"); expect(sockets).toHaveLength(3);
    });

    it("잇기 시작하자마자 회선이 바뀌면 옛 회선의 답을 기다리지 않고 새로 잇는다", () => {
      const { manager, sockets } = settled();
      manager.recover("returned"); vi.advanceTimersByTime(500); manager.recover("network-switched"); expect(sockets).toHaveLength(3);
      sockets[2].open(); vi.advanceTimersByTime(20_000); expect(sockets).toHaveLength(3); manager.dispose();
    });

    it("물어보는 것부터 실패하면 바로 바꾼다", () => {
      const { manager, sockets } = settled(vi.fn(() => { throw new Error("닫힘"); }));
      manager.recover("online"); expect(sockets).toHaveLength(2); manager.dispose();
    });
  });

  it("dispose는 연결·재연결 timer와 늦은 이벤트를 모두 무효화한다", () => {
    const ctx = setup({ autoAuthorize: true });
    ctx.manager.connect();
    const socket = ctx.sockets[0];
    socket.networkClose();
    ctx.manager.dispose();
    socket.open();
    socket.message("late");
    vi.advanceTimersByTime(30_000);
    expect(ctx.sockets).toHaveLength(1);
    expect(ctx.opened).toEqual([]);
    expect(ctx.messages).toEqual([]);
    expect(ctx.manager.getSocket()).toBeNull();
  });
});
