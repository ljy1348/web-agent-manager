import { useEffect, useMemo, useState } from "react";
import { canPeer, PeerSocket } from "./peer-socket";

// 터미널과 브라우저의 장면은 메인 주소를 거치지 않는 더 빠른 길이 있으면 그쪽으로 옮긴다. 안 되면 원래 연결을 그대로 쓴다.
// 앱에서 메인을 보는데 채팅이 이 컴퓨터에 있으면 일회용 표로 이 컴퓨터의 WAM에 바로 붙고(#331), 그 밖에는 WebRTC로 서버와 직접 잇는다(#367).
// 화면의 요청(보기, 떠나기, 입력, 장면 확인)은 모두 sendScreen 하나로 보내야 옮기는 동안에도 순서가 지켜진다.
const SETUP_TIMEOUT_MS = 5_000;
const PEER_TIMEOUT_MS = 20_000;
// 직접 연결이 끊기면 이만큼 쉬었다가 다시 찾는다. 와이파이와 이동통신을 오갈 때마다 끊기므로 처음에는 거의 바로 찾고,
// 금방 끊기는 회선에서만 두 배씩 늘린다. 보는 화면이 있을 때만 찾으므로 길게 쉬지 않는다(#378).
const PEER_RETRY_MS = 500;
const PEER_RETRY_MAX_MS = 60_000;
const PEER_STEADY_MS = 20_000;
// 이어 보지 못한 회선에서는 처음부터 이만큼 쉰다.
const PEER_BLOCKED_RETRY_MS = 15_000;
// 보는 화면이 없으면 이만큼 뒤에 닫는다. 휴대폰이 쓰지 않는 연결을 붙들고 있지 않게 한다.
const PEER_IDLE_MS = 30_000;
// 브라우저의 장면을 나눠 받을 보조 길의 수와, 끊긴 길을 다시 열기까지 쉬는 시간. 신호가 빠져 한 길이 막혀도 다음 장면은 다른 길로 온다(#369).
const LANES = 3;
const LANE_RETRY_MS = 5_000;
// 보조 길을 모르는 옛 서버면 이만큼 지나 다시 청한다.
const LANE_REST_MS = 5 * 60_000;

// 직접 연결을 끝낸 까닭. 서버의 기록에서 가릴 수 있게 함께 보낸다(#378).
export type DirectEnd = "idle" | "lost" | "timeout" | "failed" | "main" | "gone";

interface Shortcut { socket: WebSocket | null; held: string[] | null; listeners: Set<() => void>; stop(why?: DirectEnd): void; widen?(on: boolean): void; idle?: number; retryMs: number }
const shortcuts = new WeakMap<WebSocket, Shortcut>();

// 앱이 다른 컴퓨터의 채팅을 메인을 거쳐 보고 있거나 WebRTC를 쓸 수 있을 때만 시도한다.
function eligible(socket: WebSocket): boolean {
  return canPeer() || ("webAgentManagerDesktop" in window && new URL(socket.url).searchParams.has("node"));
}

// 표를 줄 곳이 이 앱이 켠 WAM인지 확인한다. 다른 컴퓨터의 포트를 다른 프로그램이 쓰고 있을 수 있다.
async function isOwnServer(port: number): Promise<boolean> {
  const app = (window as unknown as { webAgentManagerDesktop?: { serverPort?: () => Promise<number> } }).webAgentManagerDesktop;
  return port > 0 && await app?.serverPort?.().catch(() => 0) === port;
}

function start(main: WebSocket): Shortcut {
  const shortcut: Shortcut = { socket: null, held: null, listeners: new Set(), stop: () => undefined, retryMs: PEER_RETRY_MS };
  seek(main, shortcut);
  return shortcut;
}

// 더 빠른 길을 한 번 찾아 옮긴다.
function seek(main: WebSocket, shortcut: Shortcut): void {
  let direct: WebSocket | null = null;
  let peer: PeerSocket | null = null;
  let over = false;
  let movedAt = 0;
  // 보조 길을 여는 시도. 청할 때 만들고, 접속 정보가 오면 연결을 담는다. 앞 시도의 늦은 답이나 끊김은 지금의 시도와 달라 세지 않는다.
  interface Lane { id: number; socket: PeerSocket | null; timer: number }
  const lanes = new Map<string, Lane>();
  const endLane = (name: string, lane: Lane): void => {
    if (lanes.get(name) !== lane) return;
    window.clearTimeout(lane.timer); lanes.delete(name); lane.socket?.close();
  };
  const closeLanes = (): void => { const open = [...lanes.values()]; lanes.clear(); for (const { socket, timer: waiting } of open) { window.clearTimeout(waiting); socket?.close(); } };
  let wide = false; let narrowing = 0; let filling = 0; let attempts = 0; let answered = false; let restUntil = 0;
  // 모자란 보조 길을 청한다. 브라우저를 보는 동안 이따금 불러, 열리지 않았거나 끊긴 것을 여기에서만 다시 채운다.
  const fillLanes = (): void => {
    if (over || !peer || direct !== (peer as unknown as WebSocket) || shortcut.socket !== direct || Date.now() < restUntil || main.readyState !== WebSocket.OPEN) return;
    for (let index = 0; index < LANES; index += 1) {
      const name = String(index); if (lanes.has(name)) continue;
      const lane: Lane = { id: ++attempts, socket: null, timer: window.setTimeout(() => {
        // 한 번도 답이 없으면 보조 길을 모르는 옛 서버일 수 있어 한동안 청하지 않는다.
        if (!answered) restUntil = Date.now() + LANE_REST_MS;
        endLane(name, lane);
      }, PEER_TIMEOUT_MS) };
      lanes.set(name, lane); main.send(JSON.stringify({ type: "direct_lane", lane: name, attempt: lane.id }));
    }
  };
  const narrow = (): void => { wide = false; clearInterval(filling); closeLanes(); };
  // 브라우저를 보는 동안에만 보조 길을 둔다. 크기나 채팅을 바꾸며 잠깐 놓는 것에는 닫지 않는다.
  shortcut.widen = (on) => {
    window.clearTimeout(narrowing);
    if (!on) { narrowing = window.setTimeout(narrow, LANE_RETRY_MS); return; }
    if (!wide) { wide = true; filling = window.setInterval(fillLanes, LANE_RETRY_MS); } fillLanes();
  };
  // 서버가 준 접속 정보로 보조 길을 하나 연다. 여기로 온 장면은 본 연결로 온 것처럼 넘긴다.
  const openLane = async (name: string, attempt: number | undefined, sdp: string, stun: string[]): Promise<void> => {
    const lane = lanes.get(name); if (over || !lane || lane.socket || attempt !== undefined && attempt !== lane.id) return;
    answered = true; const socket = lane.socket = new PeerSocket(stun);
    socket.addEventListener("open", () => window.clearTimeout(lane.timer));
    socket.addEventListener("frame", (event) => { if (!over) peer?.dispatchEvent(new MessageEvent("frame", { data: (event as MessageEvent).data })); });
    socket.addEventListener("close", () => { endLane(name, lane); });
    try { const answer = await socket.answer(sdp); if (!over && lanes.get(name) === lane && main.readyState === WebSocket.OPEN) main.send(JSON.stringify({ type: "direct_lane_answer", lane: name, attempt: lane.id, sdp: answer })); } catch { socket.close(); }
  };
  let asked = false;
  // 옮긴 뒤 모아 둔 요청을 보내고, 화면이 새 길에서 다시 그리게 한다.
  const move = (target: WebSocket | null): void => {
    const { held } = shortcut;
    if (!held && !target && !shortcut.socket) return;
    shortcut.held = null;
    shortcut.socket = target;
    for (const text of held ?? []) sendText(main, text);
    for (const listener of shortcut.listeners) listener();
  };
  const stop = (why: DirectEnd = "lost"): void => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    main.removeEventListener("message", offered);
    main.removeEventListener("close", mainClosed);
    const used = Boolean(shortcut.socket);
    // 서버가 끊긴 것을 알기 전에도 원래 연결로 보낸 요청을 받게, 먼저 알린다.
    if (peer && main.readyState === WebSocket.OPEN) main.send(JSON.stringify({ type: "direct_stop", why }));
    direct?.close();
    peer?.close();
    clearTimeout(narrowing); narrow();
    shortcut.widen = undefined;
    move(null);
    if (!asked || why === "idle" || why === "main") return;
    if (used && Date.now() - movedAt >= PEER_STEADY_MS) shortcut.retryMs = PEER_RETRY_MS;
    // 이어지지 못했어도 회선이 바뀌면 될 수 있으므로 보는 동안에는 가끔 다시 찾는다.
    if (!used) shortcut.retryMs = Math.max(shortcut.retryMs, PEER_BLOCKED_RETRY_MS);
    window.setTimeout(() => { if (main.readyState === WebSocket.OPEN && shortcuts.get(main) === shortcut) seek(main, shortcut); }, shortcut.retryMs);
    shortcut.retryMs = Math.min(PEER_RETRY_MAX_MS, shortcut.retryMs * 2);
  };
  const mainClosed = (): void => stop("main");
  const timedOut = (): void => stop("timeout");
  shortcut.stop = stop;
  let timer = window.setTimeout(timedOut, SETUP_TIMEOUT_MS);
  // 새 길이 열리면 옮긴다. 여기부터 옮겨질 때까지의 입력은 모아 두었다가 새 길로 보낸다. 먼저 보낸 입력을 앞지르지 않게 한다.
  const use = (target: WebSocket, failed: () => void = () => stop("failed")): void => {
    direct = target;
    let opened = false;
    target.addEventListener("open", () => { opened = true; });
    target.addEventListener("close", () => { if (opened || over) stop(); else failed(); });
    target.addEventListener("open", () => { if (over) return; shortcut.held = []; main.send(JSON.stringify({ type: "direct_start" })); });
    target.addEventListener("message", (ready) => {
      if (over || shortcut.socket || ready.data !== '{"type":"direct_ready"}') return;
      clearTimeout(timer);
      movedAt = Date.now();
      move(target);
    });
  };
  const offered = async (event: MessageEvent): Promise<void> => {
    if (typeof event.data !== "string" || !event.data.startsWith('{"type":"direct_')) return;
    const { type, payload } = JSON.parse(event.data) as { type: string; payload: { port: number; ticket: string; peer?: boolean; lane: string; attempt?: number; sdp: string; stun: string[] } };
    if (type === "direct_lane_sdp") { void openLane(payload.lane, payload.attempt, payload.sdp, payload.stun); return; }
    if (type === "direct_gone") { if (peer) stop("gone"); return; }
    if (type === "direct_offer") {
      const port = Number(payload.port);
      const askPeer = (): void => {
        if (!payload.peer || !canPeer()) { stop("failed"); return; }
        asked = true;
        clearTimeout(timer);
        timer = window.setTimeout(timedOut, PEER_TIMEOUT_MS);
        main.send(JSON.stringify({ type: "direct_peer" }));
      };
      const own = await isOwnServer(port);
      if (over) return;
      // 다른 컴퓨터의 WAM도 같은 포트를 쓸 수 있다. 바로 붙지 못하면 WebRTC로 넘어간다.
      if (own) use(new WebSocket(`ws://127.0.0.1:${port}/ws/direct?ticket=${encodeURIComponent(payload.ticket)}`), askPeer); else askPeer();
    } else if (type === "direct_sdp" && !peer && !over) {
      try {
        peer = new PeerSocket(payload.stun);
        use(peer as unknown as WebSocket);
        const sdp = await peer.answer(payload.sdp);
        if (!over) main.send(JSON.stringify({ type: "direct_answer", sdp }));
      } catch { stop("failed"); }
    }
  };
  main.addEventListener("message", offered);
  main.addEventListener("close", mainClosed);
  main.send(JSON.stringify({ type: "direct_request" }));
}

// 길이 바뀔 때마다 알려 준다. 처음 부를 때 지름길을 찾기 시작한다.
export function watchLink(main: WebSocket, listener: () => void): () => void {
  if (!eligible(main)) return () => undefined;
  const watch = (): void => {
    const shortcut = shortcuts.get(main) ?? start(main);
    shortcuts.set(main, shortcut);
    clearTimeout(shortcut.idle);
    shortcut.listeners.add(listener);
    if (shortcut.socket) listener();
  };
  if (main.readyState === WebSocket.OPEN) watch(); else main.addEventListener("open", watch, { once: true });
  return () => {
    main.removeEventListener("open", watch);
    const shortcut = shortcuts.get(main);
    if (!shortcut?.listeners.delete(listener) || shortcut.listeners.size) return;
    shortcut.idle = window.setTimeout(() => { shortcuts.delete(main); shortcut.stop("idle"); }, PEER_IDLE_MS);
  };
}

// 장면을 받을 연결
export function linkSocket(main: WebSocket): WebSocket { return shortcuts.get(main)?.socket ?? main; }

// 장면이 메인 주소를 거치지 않고 서버와 바로 오가는지. 지름길로 옮겼거나, 이 컴퓨터의 WAM을 바로 열어 그 WAM의 채팅을 볼 때다(#367).
export function isDirect(main: WebSocket): boolean {
  const { hostname, searchParams } = new URL(main.url);
  return linkSocket(main) !== main || ["localhost", "127.0.0.1", "[::1]"].includes(hostname) && !searchParams.has("node");
}

// 터미널과 브라우저가 장면을 받을 연결. 지름길이 열리거나 끊길 때마다 새 값이 되므로, 화면은 이 값이 바뀌면 다시 보기를 요청한다.
export function useScreenLink(main: WebSocket | null): { socket: WebSocket; direct: boolean } | null {
  const [turn, refresh] = useState(0);
  useEffect(() => main ? watchLink(main, () => refresh((value) => value + 1)) : undefined, [main]);
  return useMemo(() => main && { socket: linkSocket(main), direct: isDirect(main) }, [main, turn]);
}

function sendText(main: WebSocket, text: string): void {
  const shortcut = shortcuts.get(main);
  if (shortcut?.held) { shortcut.held.push(text); return; }
  const target = linkSocket(main);
  if (target.readyState === WebSocket.OPEN) target.send(text);
}

// 브라우저를 보는 화면이 장면을 받을 보조 길을 열고, 그만 보면 닫는다. 서버와 직접 이었을 때만 열리고, 옛 서버는 이 요청을 모른다.
export function widenLink(main: WebSocket | null, on = true): void { if (main) shortcuts.get(main)?.widen?.(on); }

// 화면의 요청을 보낸다. 길을 옮기는 중이면 모아 두었다가 순서대로 보낸다.
export function sendScreen(main: WebSocket | null, message: object): void {
  if (main) sendText(main, JSON.stringify(message));
}
