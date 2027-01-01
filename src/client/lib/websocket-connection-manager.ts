// 이 안에 다시 부른 복구는 앞의 복구와 같은 일로 본다. 회선이 바뀌면 신호가 여러 개 잇달아 온다.
const SAME_RECOVERY_MS = 3_000;

// 무엇을 알고 복구하는지. 회선이 다른 것으로 바뀜 / 화면으로 돌아오거나 오래 조용함 / 다시 온라인이 됨
export type RecoverySignal = "network-switched" | "returned" | "online";

export type ManagedWebSocket = Pick<WebSocket, "readyState" | "close"> & {
  onopen: ((event: Event) => unknown) | null;
  onmessage: ((event: MessageEvent) => unknown) | null;
  onclose: ((event: CloseEvent) => unknown) | null;
};

export type WebSocketConnectionManager = {
  connect: () => void;
  replace: () => void;
  recover: (signal: RecoverySignal) => void;
  dispose: () => void;
  getSocket: () => ManagedWebSocket | null;
};

// WebSocket 수명을 한 곳에서 관리한다. generation이 바뀌면 옛 소켓의 늦은 open/message/close는
// 전부 무시하고, 의도적 close도 socket별로 기억해 다른 연결의 장애를 삼키지 않는다.
export function createWebSocketConnectionManager(options: {
  createSocket: () => ManagedWebSocket;
  connectTimeoutMs: number;
  reconnectDelayMs: number;
  // 열린 연결이 살아 있는지 묻는 방법과 답을 기다리는 시간. 없으면 recover가 묻지 않고 바꾼다.
  probe?: { ask: (socket: ManagedWebSocket) => void; waitMs: number };
  onOpen: (socket: ManagedWebSocket) => void;
  onMessage: (socket: ManagedWebSocket, event: MessageEvent) => void;
  onSocketCleared: (socket: ManagedWebSocket) => void;
  onUnexpectedClose: (scheduleReconnect: () => void) => void;
}): WebSocketConnectionManager {
  let disposed = false;
  let generation = 0;
  let current: ManagedWebSocket | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let startedAt = 0;
  const intentionalClosures = new WeakSet<object>();

  function clearConnectTimer(): void {
    if (!connectTimer) return;
    clearTimeout(connectTimer);
    connectTimer = null;
  }

  function clearReconnectTimer(): void {
    if (!reconnectTimer) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function clearProbeTimer(): void {
    if (!probeTimer) return;
    clearTimeout(probeTimer);
    probeTimer = null;
  }

  // 열린 연결에 살아 있는지 묻고, 무엇이든 오기 전에 시간이 다 되면 새로 잇는다.
  function probeCurrent(socket: ManagedWebSocket): void {
    if (probeTimer) return;
    if (!options.probe) return startConnection();
    try { options.probe.ask(socket); } catch { return startConnection(); }
    probeTimer = setTimeout(startConnection, options.probe.waitMs);
  }

  function isCurrent(socket: ManagedWebSocket, socketGeneration: number): boolean {
    return !disposed && current === socket && generation === socketGeneration;
  }

  function retireCurrent(): void {
    const socket = current;
    if (!socket) return;
    current = null;
    intentionalClosures.add(socket);
    options.onSocketCleared(socket);
    try { socket.close(); } catch { /* 이미 폐기된 WebView 소켓은 close 자체가 실패할 수 있다. */ }
  }

  function scheduleReconnect(expectedGeneration: number): void {
    if (disposed || current || generation !== expectedGeneration || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (disposed || current || generation !== expectedGeneration) return;
      startConnection();
    }, options.reconnectDelayMs);
  }

  function startConnection(): void {
    if (disposed) return;
    clearConnectTimer();
    clearReconnectTimer();
    clearProbeTimer();
    retireCurrent();
    const socketGeneration = ++generation;
    startedAt = Date.now();
    let socket: ManagedWebSocket;
    try {
      socket = options.createSocket();
    } catch {
      options.onUnexpectedClose(() => scheduleReconnect(socketGeneration));
      return;
    }
    current = socket;
    socket.onopen = () => {
      if (!isCurrent(socket, socketGeneration)) {
        intentionalClosures.add(socket);
        try { socket.close(); } catch { /* 구세대 소켓 폐기 실패는 현재 연결과 무관하다. */ }
        return;
      }
      clearConnectTimer();
      options.onOpen(socket);
    };
    socket.onmessage = (event) => {
      if (!isCurrent(socket, socketGeneration)) return;
      clearProbeTimer();
      options.onMessage(socket, event);
    };
    socket.onclose = () => {
      const intentional = intentionalClosures.delete(socket);
      if (!isCurrent(socket, socketGeneration)) return;
      clearConnectTimer();
      clearProbeTimer();
      current = null;
      options.onSocketCleared(socket);
      if (intentional || disposed) return;
      options.onUnexpectedClose(() => scheduleReconnect(socketGeneration));
    };
    connectTimer = setTimeout(() => {
      if (!isCurrent(socket, socketGeneration) || socket.readyState !== WebSocket.CONNECTING) return;
      // visible 상태의 최초 연결도 CONNECTING에서 영구 정지할 수 있다. close 이벤트를 기다리지 않고
      // 이 generation을 폐기한 뒤 곧바로 새 연결을 만든다.
      intentionalClosures.add(socket);
      current = null;
      options.onSocketCleared(socket);
      try { socket.close(); } catch { /* 새 generation 생성은 계속 진행한다. */ }
      startConnection();
    }, options.connectTimeoutMs);
  }

  return {
    connect() {
      if (!current && !disposed) startConnection();
    },
    replace() {
      if (!disposed) startConnection();
    },
    // 회선이나 화면이 돌아왔을 때 부르는 한 길. 회선이 바뀌었으면 잇는 중이든 열렸든 옛 회선의 것이므로 바로 새로 잇는다.
    // 그 밖에는 방금 잇기 시작한 것은 두고, 끊겼거나 오래 잇지 못한 것은 새로 잇는다. 열린 연결은 화면으로 돌아왔고 방금 이은 것이 아니면 바꾸고, 아니면 답이 오는지 본다.
    // 브라우저가 알려 주는 OPEN은 믿지 않는다. 휴대폰은 죽은 연결도 한참 열려 있다고 한다(#54, #378).
    recover(signal) {
      if (disposed) return;
      const recent = signal !== "network-switched" && Date.now() - startedAt < SAME_RECOVERY_MS;
      if (current?.readyState === WebSocket.CONNECTING && recent) return;
      if (current?.readyState === WebSocket.OPEN && (recent || signal === "online")) return probeCurrent(current);
      startConnection();
    },
    getSocket: () => current,
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      clearConnectTimer();
      clearReconnectTimer();
      clearProbeTimer();
      retireCurrent();
    },
  };
}
