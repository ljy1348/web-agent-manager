import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Ellipsis, Globe, Hand, Plus, RotateCw, X } from "lucide-react";
import type { BrowserInput, BrowserPick, BrowserState } from "../../../shared/browser";
import type { MirrorPiece } from "../../../shared/browser-mirror";
import type { BrowserPlace } from "../../../shared/browser-seat";
import { apiOn, resolveApiUrl } from "../../api";
import { ActionMenu } from "../../components/ActionMenu";
import { LinkState } from "../../components/LinkState";
import { sendScreen, useScreenLink, widenLink } from "../../lib/direct-socket";
import { FrameCanvas } from "./frame-canvas";
import { canMirror, PageView, type FrameWant } from "./page-view";
import { Glide } from "./glide";
import { useFreshCard } from "../../lib/fresh-card";
import { language, serverLabel, t } from "../../lib/i18n";
import { BrowserAppCard, BrowserAppStatus, needsBrowserApp, useBrowserApp } from "./BrowserAppCard";
import { BrowserImportDialog } from "./BrowserImportDialog";
import { BrowserComputerName, BrowserComputerSelect, BrowserLost, type BrowserView } from "./browser-place";
import { BrowserPickForm, BrowserProblemList, BrowserSizeSelect, BrowserTools, type AskInChat } from "./BrowserTools";
import "./browser-panel.css";

type Send = (message: Record<string, unknown>) => void;
// 원격에 대고 있는 손가락. id는 댈 때마다 새로 붙이고, page는 보고 누른 장면의 문서다. view는 댈 때 그림이 놓여 있던 자리다. timer는 다음 움직임을 묶어 보내려고 기다리는 것이다.
interface Shown { rect: DOMRect; width: number; height: number }
interface Finger { id: string; page: string; view: Shown; x: number; y: number; at: number; timer: number }
type Shot = Frame & { chatId: number; id?: number };
interface Frame { data: string | Uint8Array; width: number; height: number; scrollY?: number; page?: string }

// 채팅의 브라우저 상태를 받아 온다. 같은 프로젝트의 다른 채팅에서 바뀐 것도 함께 반영한다(#288).
export function useChatBrowser(place: BrowserPlace | null, socket: WebSocket | null, enabled: boolean): { state: BrowserState | null; setState: (state: BrowserState) => void } {
  const { nodeId = null, chatId, projectId } = place ?? {};
  // 프로젝트의 번호는 컴퓨터마다 따로라 같은 번호가 있을 수 있다. 어느 컴퓨터의 것인지 함께 적는다(#396).
  const key = `${nodeId ?? ""} ${projectId}`;
  const [held, setHeld] = useState<{ key: string; state: BrowserState } | null>(null);
  // 늦게 온 답이 그 사이 옮겨 간 다른 프로젝트나 컴퓨터의 화면을 덮지 않게 한다.
  const shown = useRef(key);
  shown.current = key;
  const setState = (next: BrowserState): void => { if (next?.projectId === projectId && shown.current === key) setHeld({ key, state: next }); };
  // 연결만 바뀌면 비우지 않는다. 비우면 화면을 새로 만들어 쓰던 칸을 잃는다.
  useEffect(() => setHeld(null), [chatId, key, enabled]);
  useEffect(() => {
    if (!enabled || !chatId || !projectId) return;
    let active = true;
    let received = false;
    const show = setState;
    // 브라우저 기능이 없는 옛 버전의 컴퓨터에서는 단추만 보이고, 열 때 이유를 알린다.
    void apiOn(nodeId, `/chats/${chatId}/browser`).then((data) => { if (active && !received && data?.browser) show(data.browser); }).catch(() => undefined);
    const receive = (event: MessageEvent): void => {
      if (typeof event.data !== "string" || !event.data.startsWith('{"type":"browser_state"')) return;
      const { payload } = JSON.parse(event.data) as { payload: BrowserState };
      if (payload.projectId === projectId) { received = true; show(payload); }
    };
    socket?.addEventListener("message", receive);
    return () => { active = false; socket?.removeEventListener("message", receive); };
  }, [chatId, key, socket, enabled]);
  return { state: held?.key === key ? held.state : null, setState };
}

function message(error: unknown): string { return error instanceof Error ? error.message : t("요청을 처리하지 못했습니다."); }

// 에이전트가 기다리는 승인과 페이지의 확인창. 패널을 닫아 두어도 채팅 위에 보인다(#289).
export function BrowserRequests({ place, state, onState }: { place: BrowserPlace; state: BrowserState | null; onState: (state: BrowserState) => void }): React.ReactElement | null {
  const { nodeId, chatId } = place;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  const approval = state?.approval ?? null;
  const dialog = state?.dialog ?? null;
  const fresh = useFreshCard(approval?.id);
  useEffect(() => { setError(""); setAnswer(""); }, [approval?.id, dialog?.id, dialog?.message]);
  if (!approval && !dialog) return null;
  const send = async (node: string | null, path: string, body: Record<string, unknown>): Promise<void> => {
    setBusy(true); setError("");
    try { onState((await apiOn(node, path, { method: "POST", body: JSON.stringify(body) })).browser); } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  const post = (path: string, body: Record<string, unknown>, target = chatId): Promise<void> => send(nodeId, `/chats/${target}/browser/${path}`, body);
  // 이 채팅이 빌린 자리의 카드면 물은 채팅은 메인에 있다. 이어서 할 수 있는지 메인이 먼저 봐야, 못 하면 까닭을 바로 보인다(#449). 다른 자리의 카드는 어느 WAM의 채팅인지 모르므로 그 컴퓨터에 바로 답한다.
  const decide = (card: NonNullable<BrowserState["approval"]>, allow: boolean): void => {
    const body = { id: card.id, allow, ...(allow && card.keep ? { keep: true } : {}) };
    void (nodeId && card.chatId === chatId && card.sourceChatId ? send(null, `/chats/${card.sourceChatId}/browser-computer/approval`, { ...body, computer: nodeId }) : post("approval", body, card.chatId));
  };
  return <div className="browser-requests" role="alert">
    {dialog && <div key={dialog.id} className="browser-request"><p><b>{t("페이지의 확인창")}</b><span>{dialog.message}</span></p>
      {dialog.type === "prompt" && <input aria-label={t("답")} value={answer} onChange={(event) => setAnswer(event.target.value)} />}
      <div>{dialog.type !== "alert" && <button type="button" disabled={busy} onClick={() => void post("dialog", { id: dialog.id, accept: false })}>{t("취소")}</button>}<button type="button" className="primary" disabled={busy} onClick={() => void post("dialog", { id: dialog.id, accept: true, text: answer })}>{t("확인")}</button></div>
    </div>}
    {approval && <div key={approval.id} className="browser-request"><p><b>{approval.kind === "site" ? t("AI가 이 사이트를 쓰려고 합니다") : t("AI가 결제하려고 합니다")}</b>{place.name && <small>{t("{name}에서 켠 브라우저", { name: place.name })}</small>}{approval.chatId !== chatId && <em>{t("다른 채팅의 요청: {chat}", { chat: `#${approval.sourceChatId ?? approval.chatId} ${approval.chatTitle ?? ""}`.trim() })}</em>}<span>{serverLabel(approval.summary, approval.summaryText)}</span><small>{approval.kind === "site" ? approval.keep ? t("허용하면 이 채팅은 {site}을(를) 묻지 않고 읽고 조작합니다. 브라우저를 다시 켜도 계속되며, 채팅 설정에서 거둘 수 있습니다.", { site: approval.site }) : state?.attached ? t("허용하면 연결을 끊을 때까지 {site}을(를) 읽고 조작합니다.", { site: approval.site }) : t("허용하면 브라우저를 끌 때까지 {site}을(를) 읽고 조작합니다.", { site: approval.site }) : approval.lasting ? t("허용하면 브라우저를 끌 때까지 {site}에 카드 정보를 넣습니다.", { site: approval.site }) : t("{site}에서 이번 한 번만 허용합니다.", { site: approval.site })}</small></p>
      <div><button type="button" disabled={busy || fresh} onClick={() => decide(approval, false)}>{t("거절")}</button><button type="button" className="primary" disabled={busy || fresh} onClick={() => decide(approval, true)}>{t("허용")}</button></div>
    </div>}
    {error && <p className="browser-error">{error}</p>}
  </div>;
}

const SPECIAL_KEYS = new Set(["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

// 휠과 손가락의 움직임을 전하는 가장 짧은 간격. 반 프레임이다.
const MOVE_GAP_MS = 8;
const AGENT_LINGER_MS = 2_500;
// 손가락으로 쓰는 화면인지. 이때는 페이지의 입력칸을 눌러도 자판이 뜨지 않아 따로 쓰는 칸이 필요하다.
const touchScreen = (): boolean => window.matchMedia("(pointer: coarse)").matches;
// 보고 있는 기기의 종류. 채팅 옆 칸은 태블릿에서도 좁으므로 칸이 아니라 화면으로 정한다(#370).
// 접는 휴대폰은 펼치면 화면이 넓어지므로, 한 번이라도 휴대폰으로 보았으면 계속 휴대폰으로 본다.
let phoneSeen = false;
const touchKind = (): "phone" | "tablet" | null => !touchScreen() ? null : (phoneSeen ||= Math.min(window.screen.width, window.screen.height) < 600) ? "phone" : "tablet";

// 주소는 사이트 이름부터 보이게 줄인다. 안전하지 않은 http는 그대로 드러낸다(#364).
const shortAddress = (url: string): string => url.replace(/^https:\/\/(www\.)?/, "").replace(/^([^/?#]+)\/$/, "$1");


// 원격 브라우저의 장면을 그리고 누르기·스크롤·글자를 보낸다. onPick이 있으면 누른 자리를 페이지에 보내지 않고 고른 자리로 알린다(#292).
// 이 기기에서 페이지를 직접 그려 볼지(#376). 메뉴에서 켠 기기에서만 쓴다.
// TODO: 세 번째 리뷰의 필수 지적(입력의 순서, 끊긴 동안 쓴 글, 다시 받은 그림)을 고치면 처음부터 켜고 메뉴의 "(시험 중)"을 뺀다.
const FAST_KEY = "wam-browser-fast";
const readFast = (): boolean => { try { return window.localStorage.getItem(FAST_KEY) === "1"; } catch { return false; } };
const saveFast = (on: boolean): void => { try { if (on) window.localStorage.setItem(FAST_KEY, "1"); else window.localStorage.removeItem(FAST_KEY); } catch { /* 저장하지 못해도 이번 화면에서는 바뀐다. */ } };

// blank는 아직 아무것도 열지 않았을 때 흰 화면 대신 보일 안내다. direct면 원격 페이지를 이 기기에서 직접 그린다(#376). 고를 때와 고른 자리를 보일 때는 자리가 정확한 장면을 쓴다.
function BrowserScreen({ nodeId, chatId, socket: main, typing, onTyping, renewing, opening, agent, direct, fingers, blank, onPick, marked }: { nodeId: string | null; chatId: number; socket: WebSocket | null; typing: boolean; onTyping: (open: boolean) => void; renewing: boolean; opening: boolean; agent: boolean; direct: boolean; fingers: boolean; blank?: React.ReactNode; onPick?: (at: { x: number; y: number }) => void; marked?: BrowserPick["rect"] }): React.ReactElement {
  // AI의 조작은 짧게 여러 번 이어진다. 그때마다 깜박이지 않게 끝난 뒤에도 잠깐 남겨 둔다.
  const [byAgent, setByAgent] = useState(agent);
  useEffect(() => { if (agent) { setByAgent(true); return; } const timer = window.setTimeout(() => setByAgent(false), AGENT_LINGER_MS); return () => window.clearTimeout(timer); }, [agent]);
  const link = useScreenLink(main);
  const box = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const touchKeys = useRef<HTMLInputElement>(null);
  const image = useRef<HTMLCanvasElement>(null);
  const canvas = useRef<FrameCanvas | null>(null);
  const glide = useRef(new Glide());
  const gliding = useRef(0);
  const frameRef = useRef<Frame | null>(null);
  const early = useRef<Frame | null>(null);
  // from은 댄 때, finger는 원격에 댄 손가락의 지금 자리다.
  const touch = useRef<{ x: number; y: number; moved: boolean; stopped: boolean; from: number; finger?: Finger } | null>(null);
  const lastDown = useRef({ at: 0, x: 0, y: 0, count: 0 });
  const wheel = useRef<{ x: number; y: number; dx: number; dy: number; timer: number; page?: string }>({ x: 0, y: 0, dx: 0, dy: 0, timer: 0 });
  const movedAt = useRef(0);
  // 장면마다 다시 그리지 않게 크기만 상태로 둔다. 그림은 캔버스에 바로 그린다.
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
  const pages = useRef<HTMLDivElement>(null);
  const view = useRef<PageView | null>(null);
  const [ready, setReady] = useState(false);
  const [want, setWant] = useState<FrameWant>("all");
  const mirrored = direct && ready && !onPick && !marked;
  // 편집기나 안쪽 틀에 글을 쓰려고 저절로 연 입력칸인지
  const opened = useRef(false);
  const [typed, setTyped] = useState("");
  const [hidden, setHidden] = useState(false);
  const coarse = touchScreen();
  const send: Send = (value) => sendScreen(main, { ...value, chatId });
  const input = (value: BrowserInput): void => { send({ type: "browser_input", input: value }); view.current?.typedInside(); };
  const key = (name: string, modifiers: string[] = []): void => input({ kind: "key", key: name, modifiers });

  // 화면 하나를 연결이 바뀌어도 이어서 쓴다. 직접 연결이 붙거나 끊길 때마다 새로 만들면 쓰던 칸의 초점과 글을 잃는다.
  const latest = useRef({ main, onTyping }); latest.current = { main, onTyping };
  const told = useRef<{ width: number; height: number } | null>(null);
  useEffect(() => {
    if (!direct || !pages.current) return;
    const outside = (): HTMLElement | null => touchScreen() ? touchKeys.current : keyboard.current;
    const page = view.current = new PageView({
      host: pages.current, title: t("브라우저 화면"), assetUrl: (name) => new URL(resolveApiUrl(`/chats/${chatId}/browser/asset/${name}`, nodeId), window.location.href).href,
      send: (value) => sendScreen(latest.current.main, { ...value, chatId }), onShow: setReady, onWant: setWant, onSize: (next) => setFrame((current) => current?.width === next.width && current.height === next.height ? current : next),
      outside, onRich: (rich) => {
        if (rich) { const at = outside(); if (at) at.focus({ preventScroll: true }); else { opened.current = true; latest.current.onTyping(true); } }
        else if (opened.current) { opened.current = false; latest.current.onTyping(false); }
      },
    });
    return () => { page.close(); view.current = null; setReady(false); setWant("all"); };
  }, [chatId, direct]);

  const newest = useRef<{ link: unknown; chatId: number; id: number }>({ link: null, chatId, id: 0 });
  useEffect(() => {
    const element = box.current;
    if (!element || !link) return;
    const { socket } = link;
    let timer = 0;
    let size = "";
    const page = view.current;
    const tell = (): void => {
      const width = Math.round(element.clientWidth); const height = Math.round(element.clientHeight); const kind = touchKind(); const next = `${width}x${height} ${kind}`;
      page?.fit();
      // 자판이 올라와 줄어든 것이면 이 기기의 틀만 줄인다. 원격 페이지의 배치까지 바꾸면 쓰던 칸이 움직인다.
      if (width < 50 || height < 50 || size === next || size && page?.writing) return;
      const first = !size; size = next;
      // 자판을 올린 채 연결만 바뀌었으면 앞서 알린 크기를 그대로 알린다.
      if (!first || !page?.writing || !told.current) told.current = { width, height };
      send({ type: "browser_view", ...told.current, scale: window.devicePixelRatio, touch: kind, binary: true }); widenLink(main);
      if (first) { if (page) page.restart(); else send({ type: "browser_mirror", on: false }); }
    };
    const receive = (event: MessageEvent): void => {
      if (typeof event.data !== "string") return;
      if (event.data.startsWith('{"type":"browser_mirror"')) {
        const { payload } = JSON.parse(event.data) as { payload: MirrorPiece & { chatId: number } };
        if (payload.chatId === chatId) page?.receive(payload);
        return;
      }
      if (event.data.startsWith('{"type":"browser_frame"')) draw((JSON.parse(event.data) as { payload: Shot }).payload);
    };
    // 장면은 여러 길로 와서 차례가 바뀔 수 있다. 이미 보인 것보다 옛것은 그리지 않는다. 번호는 연결이 바뀔 때만 처음부터 다시 센다.
    if (newest.current.link !== link || newest.current.chatId !== chatId) newest.current = { link, chatId, id: 0 };
    const draw = (payload: Shot): void => {
      if (payload.chatId !== chatId) return;
      send({ type: "browser_ack", id: payload.id }); if (payload.id !== undefined && payload.id < newest.current.id) return; newest.current.id = payload.id ?? 0;
      setFrame((current) => current?.width === payload.width && current.height === payload.height ? current : { width: payload.width, height: payload.height });
      frameRef.current ??= payload;
      void show(payload);
    };
    const observer = new ResizeObserver(() => { window.clearTimeout(timer); page?.fit(); timer = window.setTimeout(tell, 200); });
    const picture = (event: Event): void => draw((event as MessageEvent<Shot>).data);
    socket.addEventListener("message", receive); socket.addEventListener("frame", picture);
    observer.observe(element);
    tell();
    return () => { widenLink(main, false); window.clearTimeout(timer); observer.disconnect(); socket.removeEventListener("message", receive); socket.removeEventListener("frame", picture); };
  }, [chatId, link, direct]);
  // 직접 그리는 동안에는 옮겨 그릴 수 없는 곳이 보일 때만 장면을 받는다. 옛 서버는 이 요청을 모르고 계속 보낸다.
  const wanted = mirrored ? want : "all";
  useEffect(() => send({ type: "browser_frames", want: wanted }), [chatId, link, wanted]);
  // 장면을 받지 않던 동안의 그림은 지금 화면이 아니다. 새 장면이 올 때까지 지우고, 그 위를 눌러도 보내지 않는다.
  const was = useRef(wanted);
  useLayoutEffect(() => { if (was.current === "none" && wanted === "all") { frameRef.current = null; early.current = null; canvas.current?.clear(); } was.current = wanted; }, [wanted]);
  useLayoutEffect(() => view.current?.fit(), [mirrored, frame]);
  useEffect(() => () => send({ type: "browser_leave" }), [chatId, main]);

  // 요소를 고르기 시작하면 대고 있던 손가락은 페이지를 누르는 것이 아니다.
  useEffect(() => { if (onPick) drop("cancel"); }, [Boolean(onPick)]);
  useEffect(() => () => { cancelAnimationFrame(gliding.current); canvas.current?.close(); canvas.current = null; }, []);

  useEffect(() => { const first = early.current; if (first && image.current) { early.current = null; void show(first); } });

  // 받은 장면을 그린다. 원격의 화면을 그대로 보이고, 아직 모르는 부분을 지어내지 않는다.
  async function show(next: Frame): Promise<void> {
    // 첫 장면은 캔버스가 놓인 뒤에 그린다. 멈춰 있는 페이지는 다음 장면이 오지 않으므로 버리지 않는다.
    if (!image.current) { early.current = next; return; }
    const target = canvas.current ??= new FrameCanvas(image.current);
    if (!await target.show(next.data).catch(() => false) || canvas.current !== target) return;
    // 새 문서가 보이면 앞 문서에 대고 있던 손가락과 미끄러지던 것은 끝난 것이다.
    if (frameRef.current?.page !== next.page) { glide.current.stop(); drop("cancel"); }
    frameRef.current = next;
    if (target.picture) view.current?.frame(target.picture, next);
  }

  // 튕긴 뒤 멈출 때까지 프레임마다 굴린다.
  function slide(): void {
    const move = glide.current.step(performance.now()); const { x, y } = wheel.current;
    if (move) { push(x, y, move.dx, move.dy); gliding.current = requestAnimationFrame(slide); }
  }

  // React가 다루지 않는 신호를 직접 등록한다. 휠은 기본 스크롤을 막아야 한다.
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : 1;
      scroll(event.clientX, event.clientY, event.deltaX * unit, event.deltaY * unit);
    };
    // pointermove는 다음 프레임까지 기다렸다가 온다. 손가락은 기다리지 않는 신호로 받는다. 이 신호가 없는 브라우저는 pointermove로 받는다.
    const onRaw = (event: Event): void => { if (fingers && !onPick && (event as PointerEvent).pointerType === "touch") swipe(event as PointerEvent); };
    element.addEventListener("wheel", onWheel, { passive: false }); element.addEventListener("pointerrawupdate", onRaw);
    return () => { element.removeEventListener("wheel", onWheel); element.removeEventListener("pointerrawupdate", onRaw); };
  });

  // 화면의 위치를 원격 페이지의 좌표로 바꾼다. 누른 채 밖으로 나갔으면(outside) 가장자리로 본다.
  function point(clientX: number, clientY: number, outside = false): { x: number; y: number } | null {
    const view = shown(); return view && place(view, clientX, clientY, outside);
  }
  // 지금 그림이 놓인 자리와 원격 화면의 크기
  function shown(): Shown | null {
    const rect = image.current?.getBoundingClientRect(); const current = frameRef.current;
    return rect?.width && current ? { rect, width: current.width, height: current.height } : null;
  }
  function place({ rect, width, height }: Shown, clientX: number, clientY: number, outside: boolean): { x: number; y: number } | null {
    const x = (clientX - rect.left) * width / rect.width; const y = (clientY - rect.top) * height / rect.height;
    if (outside) return { x: Math.min(width - 1, Math.max(0, x)), y: Math.min(height - 1, Math.max(0, y)) };
    return x < 0 || y < 0 || x > width || y > height ? null : { x, y };
  }
  function scroll(clientX: number, clientY: number, dx: number, dy: number): void {
    const at = point(clientX, clientY);
    if (at) push(at.x, at.y, dx, dy);
  }
  // 원격 페이지의 좌표로 굴린다.
  function push(x: number, y: number, dx: number, dy: number): void {
    const pending = wheel.current;
    // 그사이 다른 문서가 보이면 앞에 모은 것은 버린다.
    const page = frameRef.current?.page; if (pending.page !== page) Object.assign(pending, { page, dx: 0, dy: 0 });
    Object.assign(pending, { x, y }); pending.dx += dx; pending.dy += dy;
    // 처음 것은 바로 보내고, 이어지는 것만 묶어 보낸다(#366).
    if (!pending.timer) flushScroll();
  }
  // 모인 만큼 보내고, 더 모이면 조금 뒤에 이어 보낸다.
  function flushScroll(): void {
    const pending = wheel.current; pending.timer = 0;
    if (!pending.dx && !pending.dy) return;
    input({ kind: "wheel", page: pending.page, x: pending.x, y: pending.y, dx: pending.dx, dy: pending.dy }); pending.dx = 0; pending.dy = 0;
    pending.timer = window.setTimeout(flushScroll, MOVE_GAP_MS);
  }
  // 손가락의 지금 자리를 전한다. 그림 밖으로 나갔으면 가장자리로 본다. 대고 있는 동안 화면의 크기나 자리가 바뀌어도 움직인 것이 되지 않게, 댈 때의 자리로 잰다.
  function finger(type: "start" | "move" | "end" | "cancel"): void {
    const now = touch.current; const held = now?.finger; if (!held) return;
    const at = type === "cancel" ? null : place(held.view, held.x, held.y, true);
    input({ kind: "touch", type: at ? type : "cancel", id: held.id, page: held.page, x: at?.x ?? 0, y: at?.y ?? 0, t: Math.max(0, held.at - now.from) });
  }
  // 처음 움직임은 바로, 이어지는 것은 묶어서 전한다.
  function drag(event: PointerEvent, held: Finger): void {
    const spot = { x: event.clientX, y: event.clientY, at: event.timeStamp }; Object.assign(held, spot); if (held.timer) return;
    finger("move"); held.timer = window.setTimeout(() => { held.timer = 0; if (touch.current?.finger === held && held.at !== spot.at) finger("move"); }, MOVE_GAP_MS);
  }
  // 대고 있던 손가락을 거둔다.
  function drop(type: "end" | "cancel"): void { window.clearTimeout(touch.current?.finger?.timer); finger(type); touch.current = null; }
  // 손가락이 움직였다. 같은 움직임이 두 가지 신호로 온다.
  function swipe(event: PointerEvent): void {
    const start = touch.current; if (!start || !event.isPrimary) return;
    if (start.finger) { if (start.finger.at !== event.timeStamp) drag(event, start.finger); return; }
    if (!start.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) return;
    // 화면에 줄여 보일 때도 손가락이 움직인 만큼 그림이 움직이게 한다.
    const zoom = (frameRef.current?.width ?? 1) / (image.current?.getBoundingClientRect().width || 1); const dx = (start.x - event.clientX) * zoom; const dy = (start.y - event.clientY) * zoom;
    scroll(event.clientX, event.clientY, dx, dy); glide.current.move(dx, dy, event.timeStamp);
    Object.assign(start, { x: event.clientX, y: event.clientY, moved: true, stopped: false });
  }
  function press(type: "down" | "up", clientX: number, clientY: number, button: "left" | "right" | "middle" = "left"): void {
    const at = point(clientX, clientY, type === "up"); const last = lastDown.current;
    if (!at) return;
    if (type === "down") {
      const again = Date.now() - last.at < 400 && Math.hypot(at.x - last.x, at.y - last.y) < 6;
      lastDown.current = { at: Date.now(), ...at, count: again ? last.count + 1 : 1 };
    }
    input({ kind: "mouse", type, page: frameRef.current?.page, ...at, button, clicks: lastDown.current.count || 1 });
  }
  const buttonOf = (event: React.PointerEvent): "left" | "right" | "middle" => event.button === 2 ? "right" : event.button === 1 ? "middle" : "left";
  function flush(element: HTMLTextAreaElement): void { if (element.value) input({ kind: "text", text: element.value }); element.value = ""; }
  function submitTyped(): void { if (renewing) return; if (typed) input({ kind: "text", text: typed }); setTyped(""); }

  return <>
    <div className={`browser-screen${onPick ? " picking" : ""}${mirrored ? " direct" : ""}`} ref={box}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (onPick) { event.preventDefault(); return; }
        if (event.pointerType === "touch") {
          // 두 손가락을 대면 끌거나 누른 것이 아니다. 모두 떼고 다시 댈 때까지 아무것도 하지 않는다.
          if (!event.isPrimary) { drop("cancel"); return; }
          const spot = { x: event.clientX, y: event.clientY };
          // 그림 옆의 빈 곳을 누른 것은 페이지를 누른 것이 아니다.
          const view = shown(); if (fingers && !(view && place(view, spot.x, spot.y, false))) { touch.current = null; return; }
          // 미끄러지는 중에 누르면 서기만 하고 페이지를 누르지 않는다.
          const stopped = glide.current.step(performance.now()) !== null; glide.current.press(event.timeStamp);
          touch.current = { ...spot, moved: false, stopped, from: event.timeStamp, ...(fingers && view ? { finger: { ...spot, view, id: Math.random().toString(36).slice(2), page: frameRef.current?.page ?? "", at: event.timeStamp, timer: 0 } } : {}) }; finger("start"); return;
        }
        event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
        keyboard.current?.focus({ preventScroll: true }); press("down", event.clientX, event.clientY, buttonOf(event));
      }}
      onPointerMove={(event) => {
        if (onPick) return;
        if (event.pointerType === "touch") { swipe(event.nativeEvent); return; }
        if (Date.now() - movedAt.current < 50) return;
        movedAt.current = Date.now();
        const held = event.buttons & 1 ? "left" : event.buttons & 2 ? "right" : event.buttons & 4 ? "middle" : undefined;
        const at = point(event.clientX, event.clientY, Boolean(held));
        if (at) input({ kind: "mouse", type: "move", page: frameRef.current?.page, ...at, button: "left", clicks: 1, ...(held ? { held } : {}) });
      }}
      onPointerUp={(event) => {
        // 누를 때 고르면 떼는 동작이 페이지로 간다.
        if (onPick) { const at = point(event.clientX, event.clientY); if (at) onPick(at); return; }
        if (event.pointerType !== "touch") { press("up", event.clientX, event.clientY, buttonOf(event)); return; }
        const start = touch.current;
        // 튕기거나 다음 장으로 넘기거나 누르는 것은 원격 페이지가 스스로 한다.
        if (start?.finger) { Object.assign(start.finger, { x: event.clientX, y: event.clientY, at: event.timeStamp }); drop("end"); return; }
        touch.current = null;
        if (start?.moved) { if (glide.current.release(event.timeStamp)) slide(); return; }
        if (start && !start.stopped) { press("down", event.clientX, event.clientY); press("up", event.clientX, event.clientY); }
      }}
      onPointerCancel={() => { drop("cancel"); glide.current.stop(); }}>
      <div className={`browser-frame${renewing ? " renewing" : ""}`} aria-busy={renewing || undefined} hidden={!frame || Boolean(blank)} style={frame ? { width: `min(${frame.width}px, 100cqw${mirrored ? "" : `, ${100 * frame.width / frame.height}cqh`})` } : undefined}>
        <canvas ref={image} role="img" aria-label={t("브라우저 화면")} aria-hidden={mirrored || undefined} style={frame ? { aspectRatio: `${frame.width} / ${frame.height}` } : undefined} />
        <div className="browser-pages" ref={pages} inert={!mirrored} />
        {frame && marked && <span className="browser-mark" style={{ left: `${100 * marked.x / frame.width}%`, top: `${100 * marked.y / frame.height}%`, width: `${100 * marked.width / frame.width}%`, height: `${100 * marked.height / frame.height}%` }} />}
      </div>
      {byAgent && <p className="browser-agent" role="status">{t("AI가 브라우저를 쓰고 있습니다.")}</p>}
      {opening && <div className="browser-progress" role="progressbar" aria-label={t("여는 중…")} />}
      {blank}{!blank && !frame && <p className="browser-loading">{t("화면을 불러오는 중…")}</p>}
      {/* 한글 조합이 끝난 글자만 보내려고 보이지 않는 입력칸으로 받는다. */}
      {!coarse && <textarea ref={keyboard} className="browser-keyboard" aria-label={t("브라우저에 입력")} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onInput={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) flush(event.currentTarget); }}
        onCompositionEnd={(event) => flush(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          const command = event.ctrlKey || event.metaKey;
          const modifiers = [...(command ? ["ControlOrMeta"] : []), ...(event.shiftKey ? ["Shift"] : []), ...(event.altKey ? ["Alt"] : [])];
          if (SPECIAL_KEYS.has(event.key)) { event.preventDefault(); event.stopPropagation(); key(event.key, modifiers); }
          // 붙여넣기는 이 컴퓨터의 글을 써야 하므로 입력칸이 받게 둔다.
          else if (command && /^[azxy]$/i.test(event.key)) { event.preventDefault(); key(event.key.toLowerCase(), modifiers); }
        }} />}
    </div>
    {coarse && typing && <form className="browser-touch-keys" onSubmit={(event) => { event.preventDefault(); submitTyped(); }}>
      <input ref={touchKeys} type={hidden ? "password" : "text"} value={typed} autoFocus onChange={(event) => setTyped(event.target.value)} aria-label={t("브라우저에 입력")} placeholder={t("입력칸을 누른 뒤 여기에 쓰세요")} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      <button type="button" aria-pressed={hidden} onClick={() => setHidden(!hidden)}>{t("가리기")}</button>
      <button type="submit" className="primary" disabled={!typed || renewing}>{t("입력")}</button>
      <div><button type="button" onClick={() => key("Backspace")}>{t("지우기")}</button><button type="button" onClick={() => key("Tab")}>Tab</button><button type="button" onClick={() => key("Enter")}>Enter</button></div>
    </form>}
  </>;
}

// 채팅 옆에 두는 브라우저. 사용자가 로그인하면 에이전트가 같은 화면에서 이어서 일한다(#288).
interface PanelProps { view: BrowserView; projectName: string; state: BrowserState | null; onState: (state: BrowserState) => void; onClose: () => void; onAsk: AskInChat; floating: boolean }
export function BrowserPanel(props: PanelProps): React.ReactElement {
  const { view, floating, onClose } = props; const { place } = view;
  // 컴퓨터를 바꾸면 주소, 고른 자리, 오류를 모두 새로 만든다.
  if (place) return <OpenPanel key={`${place.nodeId} ${place.chatId}`} {...props} place={place} />;
  return <aside className={`browser-panel${floating ? " floating" : ""}`} role={floating ? "dialog" : undefined} aria-modal={floating || undefined} aria-label={t("브라우저")}>
    <div className="browser-bar browser-bar-waiting"><b>{t("브라우저")}</b><button type="button" className="icon-button" aria-label={t("브라우저 닫기")} title={t("브라우저 닫기")} onClick={onClose}><X size={19} aria-hidden="true" /></button></div>
    <div className="browser-empty"><Globe size={28} aria-hidden="true" />
      {view.error ? <p className="browser-place-error" role="alert">{view.error}</p> : <b>{t("컴퓨터에 연결하는 중…")}</b>}
      {view.error && !view.elsewhere && <button type="button" disabled={view.saving} onClick={view.retry}>{t("다시 시도")}</button>}
      <BrowserComputerSelect view={view} />
    </div>
  </aside>;
}

function OpenPanel({ view, place, projectName, state, onState, onClose, onAsk, floating }: PanelProps & { place: BrowserPlace }): React.ReactElement {
  const { nodeId, chatId, projectId, name: computer } = place; const { socket } = view;
  const api = (path: string, options?: RequestInit): Promise<any> => apiOn(nodeId, path, options);
  const [address, setAddress] = useState(state?.url ?? "");
  const [editing, setEditing] = useState(false);
  const [typing, setTyping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [marked, setMarked] = useState("");
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<BrowserPick | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const [waiting, setWaiting] = useState("");
  const [importing, setImporting] = useState(false);
  const [fast, setFast] = useState(readFast);
  const [bookmarks, setBookmarks] = useState<Array<{ title: string; url: string }>>([]);
  const running = Boolean(state?.running);
  const { app, known, change } = useBrowserApp(nodeId, chatId);
  // 전용 브라우저를 받을지 고르기 전에 연 주소. 다 받으면 연다(#355).
  const [pending, setPending] = useState<string | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [switched, setSwitched] = useState(false);
  const choosing = !running && !skipped && needsBrowserApp(app);
  useEffect(() => { if (!editing && pending === null) setAddress(state?.url ?? ""); }, [state?.url, editing, pending]);
  const run = async (path: string, body?: Record<string, unknown>, method = "POST"): Promise<void> => {
    setBusy(true); setError("");
    try {
      // 휴대폰에서 열어도 사이트에는 PC로 알리고 폭만 이 화면에 맞춘다. PC의 브라우저가 휴대폰이라고 알리면 막는 사이트가 있다(#370).
      const payload = path === "open" ? { ...body, language } : body;
      const result = await api(`/chats/${chatId}/browser/${path}`, { method, body: payload && JSON.stringify(payload) });
      if (result?.browser) onState(result.browser);
    } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  // 상태를 모른 채 열면 묻지 않고 설치된 크롬으로 열리므로, 답이 올 때까지 잠시 기다린다.
  const open = async (): Promise<void> => {
    setBusy(true);
    const ask = !running && !skipped && needsBrowserApp(await known());
    setBusy(false);
    if (ask) { setPending(address); setAddress(address); } else await run("open", { url: address });
  };
  // 켜졌다는 소식은 실시간 연결로 온다. 늦게 온 답이 그사이 연 화면을 덮지 않게 답은 쓰지 않는다.
  // 칸을 펼치면 주소를 넣는 동안 브라우저를 켜고 직접 연결도 찾아 둔다. 고를 것이 있거나 켤 자리가 없거나 옛 버전의 컴퓨터면 주소를 넣을 때 켠다.
  useEffect(() => {
    let live = true;
    void known().then(async (found) => { if (live && found && !running && !needsBrowserApp(found)) await api(`/chats/${chatId}/browser/warm`, { method: "POST", body: JSON.stringify({ language }) }); }).catch(() => undefined);
    return () => { live = false; };
  }, [chatId]);
  const changeApp = (body: { download?: true; useInstalled?: boolean }): Promise<void> => change(body).catch((caught: unknown) => setError(message(caught)));
  const useOther = (): void => { setSkipped(true); if (pending !== null) void run("open", { url: pending }); setPending(null); };
  // 다른 방법으로 켜졌으면 앞서 입력한 주소는 버린다. 남겨 두면 주소창이 실제 페이지를 따라가지 않는다.
  useEffect(() => { if (running) setPending(null); }, [running]);
  useEffect(() => { if (pending !== null && app?.version && !app.job) { setPending(null); if (!running) void run("open", { url: pending }); } }, [pending, app?.version, app?.job]);
  // 가져온 북마크는 주소를 입력할 때 제안한다. 옛 버전의 컴퓨터에는 없다(#290).
  useEffect(() => { if (!importing) void api(`/projects/${projectId}/browser-import`).then((data) => setBookmarks(Array.isArray(data?.bookmarks) ? data.bookmarks : [])).catch(() => undefined); }, [projectId, importing]);
  // 화면이 바뀌면 고른 자리도 더는 맞지 않는다.
  useEffect(() => { setPicking(false); setPicked(null); }, [state?.url, state?.device, running]);
  const pickAt = (at: { x: number; y: number }): void => {
    setPicking(false); setError("");
    void api(`/chats/${chatId}/browser/pick`, { method: "POST", body: JSON.stringify(at) }).then((data) => setPicked(data.pick)).catch((caught: unknown) => setError(message(caught)));
  };
  const ask: AskInChat = (text, image) => { setPicked(null); setShowProblems(false); onAsk(text, image); };
  const addressInput = useRef<HTMLInputElement>(null);
  // 누르면 전체 주소로 바뀌므로, 바뀐 뒤에 모두 골라야 바로 새로 쓸 수 있다.
  useLayoutEffect(() => { if (editing) addressInput.current?.select(); }, [editing]);
  const command = (name: string, tab?: number): Promise<void> => run("command", { command: name, tab });
  // 쓰던 브라우저에 연결한다. 그 브라우저에서 사용자가 허용할 때까지 기다린다(#291).
  const attach = (channel: "chrome" | "msedge"): void => { setWaiting(channel === "chrome" ? "Chrome" : "Edge"); void run("attach", { channel }).finally(() => setWaiting("")); };
  const direct = canMirror() && fast;
  const attached = state?.attached ? { chrome: "Chrome", msedge: "Edge" }[state.attached] : "";
  // 표시한 결과는 그 사이트를 보는 동안만 알린다.
  const mark = (): void => { const { site, signedIn } = state!; void command(signedIn ? "unmarkSignedIn" : "markSignedIn").then(() => setMarked(site)); };
  // 팝업은 주소 없이 내용만 있을 수 있으므로, 탭이 하나뿐일 때만 비었다고 본다.
  const unused = running && !state!.url && state!.tabs.length < 2;
  const empty = <div className="browser-empty"><Globe size={28} aria-hidden="true" />
    <b>{busy ? t("브라우저를 켜는 중…") : t("주소를 입력해 브라우저를 여세요")}</b>
    <p>{computer ? t("여기서 로그인하면 AI가 이어서 작업합니다. localhost는 {name}을(를) 뜻하고, 로그인도 그 컴퓨터에만 남습니다.", { name: computer }) : t("여기서 로그인하면 AI가 이어서 작업합니다. 만든 화면은 localhost 주소로 볼 수 있습니다.")}</p>
    {!running && !view.elsewhere && <BrowserComputerSelect view={view} />}
  </div>;
  return <aside className={`browser-panel${floating ? " floating" : ""}`} role={floating ? "dialog" : undefined} aria-modal={floating || undefined} aria-label={t("브라우저")}>
    <div className="browser-bar">
      <button type="button" className="icon-button" aria-label={t("뒤로")} title={t("뒤로")} disabled={!running} onClick={() => void command("back")}><ArrowLeft size={18} aria-hidden="true" /></button>
      <form onSubmit={(event) => { event.preventDefault(); (document.activeElement as HTMLElement | null)?.blur(); void open(); }}>
        <input ref={addressInput} aria-label={t("주소")} list={bookmarks.length ? `browser-bookmarks-${chatId}` : undefined} value={editing || pending !== null || address !== state?.url ? address : shortAddress(address)} placeholder={t("주소나 검색어")} enterKeyHint="go" autoCapitalize="off" autoCorrect="off" spellCheck={false} onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} onChange={(event) => setAddress(event.target.value)} />
        {bookmarks.length > 0 && <datalist id={`browser-bookmarks-${chatId}`}>{bookmarks.map((item, index) => <option key={index} value={item.url}>{item.title}</option>)}</datalist>}
        {running && <button type="button" className="icon-button" aria-label={t("새로고침")} title={t("새로고침")} onClick={() => void command("reload")}><RotateCw size={15} aria-hidden="true" /></button>}
      </form>
      {running && <button type="button" className="icon-button" aria-label={t("직접 조작")} title={state!.paused ? t("AI가 다시 쓸 수 있게 하기") : t("AI의 조작을 멈추고 직접 쓰기")} aria-pressed={state!.paused} onClick={() => void command(state!.paused ? "resume" : "pause")}><Hand size={17} aria-hidden="true" /></button>}
      <ActionMenu label={t("브라우저 메뉴")} trigger={<><Ellipsis size={18} aria-hidden="true" />{running && <LinkState socket={socket} />}</>}>
        {running && <LinkState socket={socket} />}
        <BrowserComputerSelect view={view} />
        {running && state!.device && <BrowserSizeSelect mine={touchKind()} byAgent={Boolean(state!.deviceByAgent)} device={state!.device} onDevice={(device) => void run("command", { command: "device", device })} />}
        {running && canMirror() && <button type="button" onClick={() => { saveFast(!direct); setFast(!direct); }}>{direct ? t("원래 화면으로 보기") : t("빠른 화면으로 보기 (시험 중)")}</button>}
        {running && !attached && state!.site && <button type="button" onClick={mark}>{state!.signedIn ? t("로그인한 사이트 표시 지우기") : t("로그인한 사이트로 표시")}</button>}
        <button type="button" onClick={() => setImporting(true)}>{t("쓰던 브라우저에서 가져오기")}</button>
        {!attached && <><button type="button" disabled={busy} onClick={() => attach("chrome")}>{t("쓰던 {name}에 연결", { name: "Chrome" })}</button><button type="button" disabled={busy} onClick={() => attach("msedge")}>{t("쓰던 {name}에 연결", { name: "Edge" })}</button></>}
        {app?.supported && app.hasInstalled && <button type="button" onClick={() => void changeApp({ useInstalled: !app.useInstalled }).then(() => setSwitched(true))}>{app.useInstalled ? t("전용 브라우저로 열기") : t("설치된 크롬으로 열기")}</button>}
        <button type="button" disabled={!running} onClick={() => void run("close")}>{attached ? t("{name} 연결 끊기", { name: attached }) : t("브라우저 끄기")}</button>
        {!attached && <button type="button" className="danger" onClick={() => { if (window.confirm(t("이 프로젝트 브라우저의 로그인과 방문 기록을 모두 지울까요?"))) void run("data", undefined, "DELETE"); }}>{t("로그인과 기록 지우기")}</button>}
      </ActionMenu>
      <button type="button" className="icon-button" aria-label={t("브라우저 닫기")} title={t("브라우저 닫기")} onClick={onClose}><X size={19} aria-hidden="true" /></button>
    </div>
    {importing && <BrowserImportDialog nodeId={nodeId} projectId={projectId} projectName={projectName} onClose={() => setImporting(false)} />}
    {running && <div className="browser-row"><BrowserComputerName name={computer} /><div className="browser-tabs">{state!.tabs.map((tab) => <span key={tab.index} className={tab.active ? "active" : undefined}>
      <button type="button" aria-pressed={tab.active} onClick={() => void command("selectTab", tab.index)}>{serverLabel(tab.label)}</button>
      {state!.tabs.length > 1 && <button type="button" aria-label={t("{name} 탭 닫기", { name: serverLabel(tab.label) })} onClick={() => void command("closeTab", tab.index)}><X size={13} aria-hidden="true" /></button>}
    </span>)}<button type="button" className="browser-new-tab" aria-label={t("새 탭")} title={t("새 탭")} disabled={busy} onClick={() => void command("newTab").then(() => addressInput.current?.focus())}><Plus size={16} aria-hidden="true" /></button></div>
      {/* 옛 버전의 컴퓨터는 요소 고르기를 모르고 크기도 알리지 않는다. */}
      <BrowserTools problems={state!.problems ?? 0} showProblems={showProblems} onProblems={() => setShowProblems(!showProblems)} picking={picking} onPick={state!.device ? () => { setPicked(null); setPicking(!picking); } : undefined} typing={typing} onType={touchScreen() ? () => setTyping(!typing) : undefined} />
    </div>}
    {view.error && <p className="browser-error" role="alert">{view.error}</p>}
    {(error || state?.notice) && <p className="browser-error" role="status">{error || serverLabel(state?.notice)}</p>}
    {app && <BrowserAppStatus app={app} running={running} choosing={choosing} switched={switched} onDownload={() => void changeApp({ download: true })} />}
    {running && state!.paused && <p className="browser-status" role="status">{t("직접 조작 중입니다. AI는 이 브라우저를 쓰지 않습니다.")}</p>}
    {running && !error && marked !== "" && marked === state!.site && <p className="browser-status" role="status">{state!.signedIn ? t("이제 AI가 {site}을(를) 읽기 전에 묻습니다.", { site: marked }) : t("{site}의 로그인 표시를 지웠습니다.", { site: marked })}</p>}
    {waiting && <p className="browser-status" role="status">{computer ? t("{computer}의 {name}에 허용을 묻는 창이 떴으면 허용해 주세요.", { computer, name: waiting }) : t("이 채팅이 도는 컴퓨터의 {name}에 허용을 묻는 창이 떴으면 허용해 주세요.", { name: waiting })}</p>}
    {attached && <p className="browser-status" role="status">{t("쓰던 {name}에 연결했습니다. AI는 여기서 연 탭만 보고, 사이트마다 먼저 묻습니다.", { name: attached })}</p>}
    {picking && <p className="browser-status" role="status">{t("고칠 곳을 누르세요. 페이지는 눌리지 않습니다.")}</p>}
    {running && showProblems && Boolean(state!.problems) && <BrowserProblemList nodeId={nodeId} chatId={chatId} url={state!.url} count={state!.problems!} onAsk={ask} />}
    {floating && <BrowserRequests place={place} state={state} onState={onState} />}
    <div className="browser-body">
      {running ? <><BrowserScreen nodeId={nodeId} chatId={chatId} socket={socket} typing={typing} onTyping={setTyping} direct={direct} fingers={Boolean(state!.touch)} blank={unused ? empty : undefined} renewing={Boolean(state!.renewing)} opening={Boolean(state!.opening)} agent={!state!.paused && state!.agentChatId !== null} onPick={picking ? pickAt : undefined} marked={picked?.rect} />{picked && <BrowserPickForm pick={picked} onAsk={ask} onCancel={() => setPicked(null)} />}</> : choosing ? <BrowserAppCard app={app!} onDownload={() => { setPending(pending ?? address); void changeApp({ download: true }); }} onSkip={useOther} /> : empty}
      <BrowserLost view={view} name={computer} />
    </div>
  </aside>;
}
