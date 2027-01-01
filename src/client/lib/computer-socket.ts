import { useEffect, useState } from "react";
import { watchNetwork } from "./network-change";
import { createWebSocketConnectionManager } from "./websocket-connection-manager";

const CONNECT_TIMEOUT_MS = 15_000;
const RETRY_MS = 3_000;
const PROBE_WAIT_MS = 3_000;
// 서버는 25초마다 묻는다. 이만큼 조용하면 닫혔다는 소식 없이 죽은 연결로 본다.
const SILENCE_MS = 70_000;

// 메인의 실시간 연결은 상대가 꺼져 있어도 먼저 열렸다가 닫힌다. 그 컴퓨터가 답한 뒤에야 이어진 것으로 보고, 그 전에는 null을 돌려준다.
// attempt가 바뀌면 기다리지 않고 처음부터 다시 잇는다. 연결을 어느 컴퓨터의 것인지와 함께 두어, 컴퓨터를 바꾸는 순간에도 앞 컴퓨터의 연결을 돌려주지 않는다.
// 지금 보는 컴퓨터가 아닌 연결된 컴퓨터의 실시간 연결을 메인을 거쳐 연다(#396). 그 컴퓨터의 채팅을 볼 때와 같은 주소라, 터미널과 브라우저의 직접 연결도 그대로 찾는다.
export function useComputerSocket(nodeId: string | null, attempt = 0): WebSocket | null {
  const [open, setOpen] = useState<{ nodeId: string; socket: WebSocket } | null>(null);
  useEffect(() => {
    if (!nodeId) return;
    let heard = Date.now();
    const manager = createWebSocketConnectionManager({
      createSocket: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?node=${encodeURIComponent(nodeId)}`),
      connectTimeoutMs: CONNECT_TIMEOUT_MS, reconnectDelayMs: RETRY_MS,
      probe: { ask: (current) => (current as WebSocket).send('{"type":"ping"}'), waitMs: PROBE_WAIT_MS },
      onOpen: (current) => { heard = Date.now(); (current as WebSocket).send('{"type":"ping"}'); },
      onSocketCleared: (current) => setOpen((shown) => shown?.socket === current ? null : shown),
      onUnexpectedClose: (again) => again(),
      onMessage: (current, event) => { heard = Date.now(); setOpen((shown) => shown?.socket === current ? shown : { nodeId, socket: current as WebSocket }); if (typeof event.data === "string" && event.data.startsWith('{"type":"ping"')) (current as WebSocket).send('{"type":"pong"}'); },
    });
    manager.connect();
    const forget = watchNetwork((switched) => manager.recover(switched ? "network-switched" : "online"));
    // 화면이 보인다는 소식이 오지 않는 안드로이드 앱의 복귀까지 메인 화면이 한 길로 알려 준다.
    const returned = (): void => manager.recover("returned");
    const moved = (): void => manager.replace();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible" && Date.now() - heard > SILENCE_MS) { heard = Date.now(); manager.replace(); } }, 10_000);
    window.addEventListener("web-agent-manager:returned", returned); window.addEventListener("web-agent-manager:route-changed", moved);
    return () => { window.clearInterval(timer); forget(); window.removeEventListener("web-agent-manager:returned", returned); window.removeEventListener("web-agent-manager:route-changed", moved); manager.dispose(); setOpen(null); };
  }, [nodeId, attempt]);
  return open && open.nodeId === nodeId ? open.socket : null;
}
