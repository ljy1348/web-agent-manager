import { useEffect, useState } from "react";

// 앱에서 메인을 보는데 채팅이 이 컴퓨터에 있으면, 터미널과 브라우저는 메인을 거치지 않고 이 컴퓨터의 WAM에 바로 붙는다(#331).
// 메인 쪽 연결로 일회용 표를 받아 붙고, 안 되면 원래 연결을 그대로 쓴다.
const SETUP_TIMEOUT_MS = 5_000;

interface Shortcut { socket: WebSocket | null; held: string[] | null; listeners: Set<() => void> }
const shortcuts = new WeakMap<WebSocket, Shortcut>();

// 앱이 다른 컴퓨터의 채팅을 메인을 거쳐 보고 있을 때만 시도한다. 일반 브라우저는 이 컴퓨터로 붙을 때 따로 허락을 묻는다.
function eligible(socket: WebSocket): boolean {
  return "webAgentManagerDesktop" in window && new URL(socket.url).searchParams.has("node");
}

function start(main: WebSocket): Shortcut {
  const shortcut: Shortcut = { socket: null, held: null, listeners: new Set() };
  let direct: WebSocket | null = null;
  let over = false;
  const release = (target: WebSocket): void => { const { held } = shortcut; shortcut.held = null; if (target.readyState === WebSocket.OPEN) for (const text of held ?? []) target.send(text); };
  const stop = (): void => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    main.removeEventListener("message", offered);
    main.removeEventListener("close", stop);
    direct?.close();
    release(main);
    if (shortcut.socket) { shortcut.socket = null; for (const listener of shortcut.listeners) listener(); }
  };
  const timer = window.setTimeout(stop, SETUP_TIMEOUT_MS);
  const offered = (event: MessageEvent): void => {
    if (typeof event.data !== "string" || !event.data.startsWith('{"type":"direct_offer"')) return;
    main.removeEventListener("message", offered);
    const { payload } = JSON.parse(event.data) as { payload: { port: number; ticket: string } };
    direct = new WebSocket(`ws://127.0.0.1:${Number(payload.port)}/ws/direct?ticket=${encodeURIComponent(payload.ticket)}`);
    direct.addEventListener("close", stop);
    // 여기부터 옮겨질 때까지의 입력은 모아 두었다가 새 길로 보낸다. 먼저 보낸 입력을 앞지르지 않게 한다.
    direct.addEventListener("open", () => { shortcut.held = []; main.send(JSON.stringify({ type: "direct_start" })); });
    direct.addEventListener("message", (ready) => {
      if (shortcut.socket || ready.data !== '{"type":"direct_ready"}') return;
      clearTimeout(timer);
      shortcut.socket = direct;
      release(direct!);
      for (const listener of shortcut.listeners) listener();
    });
  };
  main.addEventListener("message", offered);
  main.addEventListener("close", stop);
  main.send(JSON.stringify({ type: "direct_request" }));
  return shortcut;
}

// 터미널과 브라우저가 쓸 연결. 지름길이 열리거나 끊기면 바뀐다.
export function useScreenSocket(main: WebSocket | null): WebSocket | null {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!main || !eligible(main)) return;
    const listener = (): void => refresh((value) => value + 1);
    const watch = (): void => {
      const shortcut = shortcuts.get(main) ?? start(main);
      shortcuts.set(main, shortcut);
      shortcut.listeners.add(listener);
      if (shortcut.socket) listener();
    };
    if (main.readyState === WebSocket.OPEN) watch(); else main.addEventListener("open", watch, { once: true });
    return () => { main.removeEventListener("open", watch); shortcuts.get(main)?.listeners.delete(listener); };
  }, [main]);
  return main && (shortcuts.get(main)?.socket ?? main);
}

// 입력을 보낸다. 길을 옮기는 중이면 잠깐 모아 둔다.
export function sendScreenInput(main: WebSocket | null, text: string): void {
  const shortcut = main ? shortcuts.get(main) : undefined;
  if (shortcut?.held) { shortcut.held.push(text); return; }
  const target = shortcut?.socket ?? main;
  if (target?.readyState === WebSocket.OPEN) target.send(text);
}
