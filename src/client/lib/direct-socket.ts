import { useEffect, useMemo, useState } from "react";

// 앱에서 메인을 보는데 채팅이 이 컴퓨터에 있으면, 터미널과 브라우저는 메인을 거치지 않고 이 컴퓨터의 WAM에 바로 붙는다(#331).
// 메인 쪽 연결로 일회용 표를 받아 붙고, 안 되면 원래 연결을 그대로 쓴다.
// 화면의 요청(보기, 떠나기, 입력, 장면 확인)은 모두 sendScreen 하나로 보내야 옮기는 동안에도 순서가 지켜진다.
const SETUP_TIMEOUT_MS = 5_000;

interface Shortcut { socket: WebSocket | null; held: string[] | null; listeners: Set<() => void> }
const shortcuts = new WeakMap<WebSocket, Shortcut>();

// 앱이 다른 컴퓨터의 채팅을 메인을 거쳐 보고 있을 때만 시도한다. 일반 브라우저는 이 컴퓨터로 붙을 때 따로 허락을 묻는다.
function eligible(socket: WebSocket): boolean {
  return "webAgentManagerDesktop" in window && new URL(socket.url).searchParams.has("node");
}

// 표를 줄 곳이 이 앱이 켠 WAM인지 확인한다. 다른 컴퓨터의 포트를 다른 프로그램이 쓰고 있을 수 있다.
async function isOwnServer(port: number): Promise<boolean> {
  const app = (window as unknown as { webAgentManagerDesktop?: { serverPort?: () => Promise<number> } }).webAgentManagerDesktop;
  return port > 0 && await app?.serverPort?.().catch(() => 0) === port;
}

function start(main: WebSocket): Shortcut {
  const shortcut: Shortcut = { socket: null, held: null, listeners: new Set() };
  let direct: WebSocket | null = null;
  let over = false;
  // 옮긴 뒤 모아 둔 요청을 보내고, 화면이 새 길에서 다시 그리게 한다.
  const move = (target: WebSocket | null): void => {
    const { held } = shortcut;
    if (!held && !target && !shortcut.socket) return;
    shortcut.held = null;
    shortcut.socket = target;
    for (const text of held ?? []) sendText(main, text);
    for (const listener of shortcut.listeners) listener();
  };
  const stop = (): void => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    main.removeEventListener("message", offered);
    main.removeEventListener("close", stop);
    direct?.close();
    move(null);
  };
  const timer = window.setTimeout(stop, SETUP_TIMEOUT_MS);
  const offered = async (event: MessageEvent): Promise<void> => {
    if (typeof event.data !== "string" || !event.data.startsWith('{"type":"direct_offer"')) return;
    main.removeEventListener("message", offered);
    const { payload } = JSON.parse(event.data) as { payload: { port: number; ticket: string } };
    const port = Number(payload.port);
    if (!await isOwnServer(port)) { stop(); return; }
    if (over) return;
    direct = new WebSocket(`ws://127.0.0.1:${port}/ws/direct?ticket=${encodeURIComponent(payload.ticket)}`);
    direct.addEventListener("close", stop);
    // 여기부터 옮겨질 때까지의 입력은 모아 두었다가 새 길로 보낸다. 먼저 보낸 입력을 앞지르지 않게 한다.
    direct.addEventListener("open", () => { shortcut.held = []; main.send(JSON.stringify({ type: "direct_start" })); });
    direct.addEventListener("message", (ready) => {
      if (shortcut.socket || ready.data !== '{"type":"direct_ready"}') return;
      clearTimeout(timer);
      move(direct);
    });
  };
  main.addEventListener("message", offered);
  main.addEventListener("close", stop);
  main.send(JSON.stringify({ type: "direct_request" }));
  return shortcut;
}

// 길이 바뀔 때마다 알려 준다. 처음 부를 때 지름길을 찾기 시작한다.
export function watchLink(main: WebSocket, listener: () => void): () => void {
  if (!eligible(main)) return () => undefined;
  const watch = (): void => {
    const shortcut = shortcuts.get(main) ?? start(main);
    shortcuts.set(main, shortcut);
    shortcut.listeners.add(listener);
    if (shortcut.socket) listener();
  };
  if (main.readyState === WebSocket.OPEN) watch(); else main.addEventListener("open", watch, { once: true });
  return () => { main.removeEventListener("open", watch); shortcuts.get(main)?.listeners.delete(listener); };
}

// 장면을 받을 연결
export function linkSocket(main: WebSocket): WebSocket { return shortcuts.get(main)?.socket ?? main; }

// 터미널과 브라우저가 장면을 받을 연결. 지름길이 열리거나 끊길 때마다 새 값이 되므로, 화면은 이 값이 바뀌면 다시 보기를 요청한다.
export function useScreenLink(main: WebSocket | null): { socket: WebSocket } | null {
  const [turn, refresh] = useState(0);
  useEffect(() => main ? watchLink(main, () => refresh((value) => value + 1)) : undefined, [main]);
  return useMemo(() => main && { socket: linkSocket(main) }, [main, turn]);
}

function sendText(main: WebSocket, text: string): void {
  const shortcut = shortcuts.get(main);
  if (shortcut?.held) { shortcut.held.push(text); return; }
  const target = linkSocket(main);
  if (target.readyState === WebSocket.OPEN) target.send(text);
}

// 화면의 요청을 보낸다. 길을 옮기는 중이면 모아 두었다가 순서대로 보낸다.
export function sendScreen(main: WebSocket | null, message: object): void {
  if (main) sendText(main, JSON.stringify(message));
}
