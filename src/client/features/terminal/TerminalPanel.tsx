import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import type { Json } from "../../types";
import { copyText } from "../../lib/clipboard";
import { sendScreen, useScreenLink } from "../../lib/direct-socket";
import { PANES_SETTLED, panesMoving } from "../../components/PaneResizers";
import { FollowNote } from "./FollowNote";
import { SHELL_MAX_COLS, SHELL_MAX_ROWS, SHELL_MIN_COLS, SHELL_MIN_ROWS } from "../../../shared/shells";
import { t } from "../../lib/i18n";

// 가로 폭을 바꾸면 기존 tmux 스크롤백의 줄바꿈이 깨질 수 있어 256열로 고정한다. 세로 행 수는
// 줄바꿈에 영향을 주지 않으므로 데스크톱 패널 높이로 계산해 서버 tmux와 함께 동기화한다.
const TERMINAL_COLS = 256;
const TERMINAL_DEFAULT_ROWS = 36;
const TERMINAL_MIN_ROWS = 12;
const TERMINAL_MAX_ROWS = 120;
const TERMINAL_FONT_SIZE = 13;
// 256열이 패널보다 조금 넓을 때만 차례로 줄여 본다(#358).
const TERMINAL_FONT_SIZES = [TERMINAL_FONT_SIZE, 12.75, 12.5, 12.25, 12, 11.75, 11.5, 11.25, 11];
// 크기를 청한 뒤 답이 오기 전에 또 청하지 않는 시간.
const TERMINAL_CLAIM_MS = 1_000;
// 다른 기기보다 이만큼 줄이 더 들어갈 때 빈 곳에 안내를 띄운다.
const TERMINAL_NOTE_ROWS = 3;
// 한 번의 관성 스크롤이 서버 tmux 명령 수십 번이 되지 않도록 짧게 모아서 보낸다.
const TERMINAL_SCROLL_FLUSH_MS = 60;

const primaryShortcuts = () => [
  { label: "Esc", title: "Escape", data: "\u001b" },
  { label: "Tab", title: "Tab", data: "\t" },
  { label: "↑", title: t("위쪽 방향키"), data: "\u001b[A" },
  { label: "↓", title: t("아래쪽 방향키"), data: "\u001b[B" },
  { label: "Enter", title: "Enter", data: "\r" },
] as const;

const moreShortcuts = () => [
  { label: "^C", title: t("Ctrl+C · 현재 작업 중단"), data: "\u0003" },
  { label: "^D", title: t("Ctrl+D · 입력 종료"), data: "\u0004" },
  { label: "⇧Tab", title: "Shift+Tab", data: "\u001b[Z" },
  { label: "←", title: t("왼쪽 방향키"), data: "\u001b[D" },
  { label: "→", title: t("오른쪽 방향키"), data: "\u001b[C" },
  { label: "PgUp", title: t("Page Up · TUI 기록 위로"), data: "\u001b[5~" },
  { label: "PgDn", title: t("Page Down · TUI 기록 아래로"), data: "\u001b[6~" },
] as const;

// Ctrl/Alt 잠금 뒤 모바일 키보드에서 누른 한 글자를 터미널 제어 시퀀스로 바꾼다.
function modifiedKey(key: string, control: boolean, alt: boolean): string | null {
  let result = key;
  if (control) {
    if (key === "Backspace") result = "\b";
    else if (key === "Enter") result = "\r";
    else if (key === " ") result = "\u0000";
    else if (key === "?") result = "\u007f";
    else if (key.length === 1) {
      const code = key.toUpperCase().charCodeAt(0);
      if (code < 64 || code > 95) return null;
      result = String.fromCharCode(code - 64);
    } else return null;
  } else if (key.length !== 1) return null;
  return alt ? `\u001b${result}` : result;
}

// 채팅 옆 터미널(#313)은 TUI가 아니라 일반 셸이라, 가로도 패널 폭에 맞추고 휴대폰에서도 보이는 만큼만 쓴다.
function shellGrid(instance: Terminal, hostElement: HTMLElement): { cols: number; rows: number } {
  const rendered = hostElement.querySelector<HTMLElement>(".xterm-screen")?.getBoundingClientRect();
  const style = window.getComputedStyle(hostElement);
  const width = hostElement.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 2;
  const height = hostElement.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2;
  if (!rendered?.width || !rendered.height || width <= 0 || height <= 0) return { cols: instance.cols, rows: instance.rows };
  const fit = (space: number, cell: number, min: number, max: number): number => Math.max(min, Math.min(max, Math.floor(space / cell)));
  return { cols: fit(width, rendered.width / instance.cols, SHELL_MIN_COLS, SHELL_MAX_COLS), rows: fit(height, rendered.height / instance.rows, SHELL_MIN_ROWS, SHELL_MAX_ROWS) };
}

// 256열이 모두 들어가는 가장 큰 글자 크기. 11px로도 넘치면 13px에 가로 스크롤을 쓴다. xterm과 같은 방법으로 글자 폭을 잰다.
// xterm은 자간을 32글자의 정수 폭으로 정해, 크기에 따라 줄 끝이 몇 px 밀려 잘린다. 1px 넘게 밀리는 크기는 건너뛴다.
function fontSizeForWidth(instance: Terminal, width: number): { size: number; fits: boolean } {
  const context = document.createElement("canvas").getContext("2d");
  const size = context ? TERMINAL_FONT_SIZES.find((candidate) => {
    context.font = `${candidate}px ${instance.options.fontFamily}`;
    const cell = context.measureText("W").width;
    return Math.round(cell * TERMINAL_COLS) <= width && (cell - Math.round(cell * 32) / 32) * TERMINAL_COLS <= 1;
  }) : undefined;
  return { size: size ?? TERMINAL_FONT_SIZE, fits: size !== undefined };
}

// 채팅 터미널의 글자 크기를 패널 폭에 맞추고, 이 화면이 원하는 줄 수를 구한다. 잴 수 없으면 앞서 원하던 값을 쓴다.
// 다른 화면의 크기를 따라 그리면 세로 스크롤 막대가 생기므로, 막대에 따라 달라지지 않는 바깥 크기로 재어 값이 오락가락하지 않게 한다.
function chatGrid(instance: Terminal, hostElement: HTMLElement, wanted: number): { cols: number; rows: number } {
  // 모바일은 세로 공간이 키보드에 따라 자주 변하므로 기존 36행 + 스와이프 방식을 유지한다.
  if (window.matchMedia("(max-width: 700px)").matches) {
    instance.options.fontSize = TERMINAL_FONT_SIZE;
    return { cols: TERMINAL_COLS, rows: TERMINAL_DEFAULT_ROWS };
  }
  const style = window.getComputedStyle(hostElement);
  const width = hostElement.offsetWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  if (width <= 0) return { cols: TERMINAL_COLS, rows: wanted };
  const { size, fits } = fontSizeForWidth(instance, width);
  instance.options.fontSize = size;
  const rendered = hostElement.querySelector<HTMLElement>(".xterm-rows")?.getBoundingClientRect().height ?? 0;
  const available = (fits ? hostElement.offsetHeight : hostElement.clientHeight) - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2;
  if (rendered <= 0 || available <= 0) return { cols: TERMINAL_COLS, rows: wanted };
  return { cols: TERMINAL_COLS, rows: Math.max(TERMINAL_MIN_ROWS, Math.min(TERMINAL_MAX_ROWS, Math.floor(available / (rendered / instance.rows)))) };
}

type TerminalSubscribeSocket = Pick<WebSocket, "readyState" | "addEventListener" | "removeEventListener">;

// 소켓이 열려 있으면 즉시, 연결 중이면 open에서 터미널을 재구독한다.
export function subscribeTerminalWhenReady(options: {
  socket: TerminalSubscribeSocket;
  send: (message: Record<string, unknown>) => void;
  // 화면을 달라는 요청. 보내기 직전의 크기를 담는다.
  request: () => Record<string, unknown>;
  onReady?: () => void;
  // 아직 크기를 정할 수 없으면 정해졌을 때 retry를 부르게 하고, 그만 기다리는 함수를 돌려준다.
  wait?: (retry: () => void) => (() => void) | null;
}): () => void {
  let stop: (() => void) | null = null;
  const send = (): void => {
    if (options.socket.readyState !== WebSocket.OPEN) return;
    stop = options.wait?.(send) ?? null;
    if (stop) return;
    options.onReady?.();
    options.send(options.request());
  };
  if (options.socket.readyState === WebSocket.OPEN) {
    send();
    return () => stop?.();
  }
  if (options.socket.readyState === WebSocket.CONNECTING) {
    options.socket.addEventListener("open", send);
    return () => { stop?.(); options.socket.removeEventListener("open", send); };
  }
  return () => undefined;
}

// 선택 채팅의 원본 PTY 출력을 xterm에 표시하고 키 입력과 크기를 동기화한다. shell을 주면 채팅 옆 터미널(#313)을 보여준다.
export function TerminalPanel({ chat, socket: main, shell }: { chat: Json | null; socket: WebSocket | null; shell?: { id: string; direct: boolean } }): React.ReactElement {
  const link = useScreenLink(main);
  const target = shell?.id ?? chat?.id;
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  // 이 화면이 원하는 줄 수. 다른 기기를 쓰는 동안 xterm의 실제 줄 수는 다를 수 있다(#358).
  const terminalRows = useRef(TERMINAL_DEFAULT_ROWS);
  // 사람이 이 화면을 마지막으로 쓴 때. 서버는 마지막으로 쓴 화면의 줄 수에 맞춘다.
  const usedAt = useRef(0);
  // 구독한 뒤 아직 화면을 받지 못해 다른 기기의 크기인지 모르는 상태
  const awaiting = useRef(false);
  const useScreen = useRef<() => void>(() => undefined);
  const followView = useRef<() => void>(() => undefined);
  // 화면이 다 들어가지 않을 때 입력창이 있는 아래쪽에 붙어 있는지. 사람이 위로 올려 보는 동안만 뗀다(#373).
  const atBottom = useRef(true);
  // 다른 기기의 작은 크기를 따라 그려 아래가 빌 때 안내를 띄울 위치
  const [noteTop, setNoteTop] = useState<number | null>(null);
  const mainRef = useRef(main);
  const chatRef = useRef(chat);
  const controlRef = useRef(false);
  const altRef = useRef(false);
  const [controlActive, setControlActive] = useState(false);
  const [altActive, setAltActive] = useState(false);
  mainRef.current = main;
  chatRef.current = chat;
  const shellRef = useRef(shell);
  shellRef.current = shell;
  controlRef.current = controlActive;
  altRef.current = altActive;

  // 보고 있는 터미널에 요청을 보낸다. 채팅 터미널과 채팅 옆 터미널은 이름만 다르고 내용이 같다.
  function sendFrame(name: "input" | "scroll" | "resize", values: Record<string, unknown>): void {
    if (shellRef.current) sendScreen(mainRef.current, { type: `shell_${name}`, shellId: shellRef.current.id, ...values });
    else if (chatRef.current) sendScreen(mainRef.current, { type: `terminal_${name}`, chatId: chatRef.current.id, ...values });
  }
  // 현재 터미널의 PTY 입력 채널로 원시 터미널 바이트를 보낸다.
  function sendTerminalInput(data: string): void { sendFrame("input", { data }); }
  // 현재 터미널의 tmux 기록(copy-mode)을 lines만큼 옮기도록 요청한다. 양수가 과거 방향이다.
  function sendTerminalScroll(lines: number): void { sendFrame("scroll", { lines }); }
  // 브라우저 xterm과 서버 터미널이 같은 크기를 사용하도록 리사이즈를 요청한다.
  function sendTerminalResize(cols: number, rows: number): void { sendFrame("resize", shellRef.current ? { cols, rows } : { rows, idleMs: Date.now() - usedAt.current }); }

  // 모바일 보조 키를 전송하고 일회성 modifier 상태를 정리한다.
  function pressShortcut(data: string): void {
    atBottom.current = true;
    sendTerminalInput(data);
    setControlActive(false);
    setAltActive(false);
  }

  useEffect(() => {
    const hostElement = host.current;
    if (!hostElement) return;
    // 채팅이 바뀔 때만 xterm을 다시 만든다. 소켓 교체는 파괴 없이 재구독한다.
    // 스크롤백을 클라이언트에 쌓지 않는다(서버 TerminalScreen도 같은 `scrollback: 0` 계약이다).
    // 여기 쌓이는 건 tmux가 pane을 다시 그리며 흘려보낸 잔해라 진짜 CLI 기록이 아닌데, 그게 남아 있으면
    // 휠이 그 잔해 안에서만 맴돌아 실제 tmux 기록까지 닿지 못하고 타이핑해도 맨 아래로 돌아오지 않았다
    // (실제 서버·tmux·Chrome으로 재현). 기록은 tmux copy-mode 하나만 정본으로 쓴다.
    // tmux가 없는 컴퓨터의 채팅 옆 터미널은 서버에 넘겨 볼 기록이 없어 화면 쪽에 쌓는다.
    const instance = new Terminal({ cols: shellRef.current ? 80 : TERMINAL_COLS, rows: TERMINAL_DEFAULT_ROWS, scrollback: shellRef.current?.direct ? 5_000 : 0, cursorBlink: true, fontSize: TERMINAL_FONT_SIZE, lineHeight: 1, theme: { background: "#0b1110", foreground: "#d8e5de" } });
    instance.open(hostElement);
    instance.focus();
    terminal.current = instance;
    // 다른 기기의 줄 수를 따라 그리는 중인지
    const following = (): boolean => !shellRef.current && instance.rows !== terminalRows.current;
    // 상자 크기가 바뀌면 실제 행 수를 패널 높이에 맞춘다.
    let resizeFrame = 0;
    const syncRows = (): void => {
      const { cols, rows } = shellRef.current ? shellGrid(instance, hostElement) : chatGrid(instance, hostElement, terminalRows.current);
      followView.current();
      // 채팅 터미널은 이 화면이 원하는 줄 수가 바뀐 때만 알린다. 따라 그린 크기와 견주면 기기끼리 크기를 계속 뺏는다.
      if (rows === (shellRef.current ? instance.rows : terminalRows.current) && cols === instance.cols) return;
      if (!following()) instance.resize(cols, rows);
      terminalRows.current = rows;
      sendTerminalResize(cols, rows);
    };
    // 사람이 이 화면을 썼음을 적고, 다른 기기의 크기였으면 이 화면의 줄 수를 청한다. 크기는 서버의 출력이 올 때 바뀐다.
    let claimedAt = 0;
    const use = (): void => {
      if (document.hidden || shellRef.current) return;
      const now = usedAt.current = Date.now();
      if (!following() && !awaiting.current || now - claimedAt < TERMINAL_CLAIM_MS) return;
      claimedAt = now;
      awaiting.current = false;
      sendTerminalResize(TERMINAL_COLS, terminalRows.current);
    };
    useScreen.current = use;
    usedAt.current = document.hidden ? 0 : Date.now();
    // 작은 크기를 따라 그리면 빈 곳에 안내를 띄우고, 화면이 다 들어가지 않으면 입력창이 있는 마지막 줄이 보이게 한다.
    let followFrame = 0;
    let bottom = 0;
    atBottom.current = true;
    // 키보드가 닫혀 칸이 커지면 브라우저가 위치를 새 끝으로 줄인다. 그것은 사람이 올린 것이 아니다.
    const noteScroll = (): void => { atBottom.current = hostElement.scrollTop >= Math.min(bottom, hostElement.scrollHeight - hostElement.clientHeight) - 4; };
    if (!shellRef.current) hostElement.addEventListener("scroll", noteScroll, { passive: true });
    followView.current = () => {
      cancelAnimationFrame(followFrame);
      followFrame = requestAnimationFrame(() => {
        if (shellRef.current) { setNoteTop(null); return; }
        const height = hostElement.querySelector<HTMLElement>(".xterm-rows")?.getBoundingClientRect().height ?? 0;
        const { paddingTop, paddingBottom } = window.getComputedStyle(hostElement);
        setNoteTop(following() && terminalRows.current - instance.rows >= TERMINAL_NOTE_ROWS ? height + parseFloat(paddingTop) : null);
        if (instance.rows < terminalRows.current || !atBottom.current) return;
        const buffer = instance.buffer.active;
        let last = instance.rows;
        while (last > 1 && !buffer.getLine(buffer.viewportY + last - 1)?.translateToString(true).trim()) last -= 1;
        hostElement.scrollTop = parseFloat(paddingTop) + parseFloat(paddingBottom) + last * height / instance.rows - hostElement.clientHeight;
        bottom = hostElement.scrollTop;
      });
    };
    // 칸의 폭을 끄는 동안에는 크기를 알리지 않고, 놓으면 한 번만 맞춘다(#392).
    const scheduleResize = (): void => {
      if (panesMoving()) return;
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(syncRows);
    };
    terminalRows.current = instance.rows;
    scheduleResize();
    const sizeObserver = new ResizeObserver(scheduleResize);
    sizeObserver.observe(hostElement);
    window.addEventListener(PANES_SETTLED, scheduleResize);
    // 이 화면으로 돌아오거나 누르고 치고 굴리는 것만 쓴 것으로 센다. 휴대폰의 키 단추도 함께 본다.
    const consoleElement = hostElement.closest<HTMLElement>(".terminal-console")!;
    const uses = ["pointerdown", "keydown", "wheel"] as const;
    for (const name of uses) consoleElement.addEventListener(name, use, { capture: true, passive: true });
    window.addEventListener("focus", use);
    document.addEventListener("visibilitychange", use);
    // Ctrl+C는 원래 SIGINT로 보내야 하지만, 텍스트를 선택해둔 상태에서는(원본 터미널 로그를 복사하고
    // 싶은 경우가 많음) 그 선택을 복사하는 쪽이 자연스럽다. 선택이 있을 때만 가로채 복사하고 xterm의
    // 기본 처리(SIGINT 전송)를 막는다 — 선택이 없으면 평소대로 인터럽트로 동작한다.
    instance.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown" && event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c" && instance.hasSelection()) {
        copyText(instance.getSelection());
        return false;
      }
      return true;
    });
    // 서버가 tmux 명령을 실행해야 하는 요청이라, 휠 한 번에 한 건씩 보내지 않고 잠깐 모아서 보낸다.
    let pendingScrollLines = 0;
    let scrollTimer: number | undefined;
    let lastScrollAt = 0;
    const flushScroll = (): void => {
      scrollTimer = undefined;
      lastScrollAt = performance.now();
      const lines = Math.trunc(pendingScrollLines);
      pendingScrollLines -= lines;
      if (lines) sendTerminalScroll(lines);
    };
    const requestHistoryScroll = (lines: number): void => {
      pendingScrollLines += lines;
      if (scrollTimer === undefined) scrollTimer = window.setTimeout(flushScroll, Math.max(0, TERMINAL_SCROLL_FLUSH_MS - (performance.now() - lastScrollAt)));
    };
    // 휠 한 번이 화면 몇 줄만큼의 움직임인지 구한다.
    const wheelRows = (event: WheelEvent): number => {
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * instance.rows;
      return event.deltaY / Math.max(1, (hostElement.querySelector<HTMLElement>(".xterm-rows")?.getBoundingClientRect().height ?? 0) / instance.rows);
    };
    // 마우스를 쓰는 CLI에는 일반 터미널처럼 한 줄 움직일 때마다 신호를 하나씩 보낸다. xterm은 트랙패드의 작은
    // 움직임을 30%로 줄이고 큰 움직임도 신호 하나로 보내, 화면이 손가락보다 늦고 조금만 움직였다(#286).
    let pendingWheelRows = 0;
    let wheelReports: string | null = null;
    const forwardWheel = (event: WheelEvent): void => {
      const rows = wheelRows(event);
      if (rows * pendingWheelRows < 0) pendingWheelRows = 0;
      pendingWheelRows += rows;
      const count = Math.trunc(pendingWheelRows);
      pendingWheelRows -= count;
      if (!count) return;
      wheelReports = "";
      const { clientX, clientY, altKey } = event;
      for (let index = Math.min(Math.abs(count), instance.rows); index > 0; index -= 1) {
        event.target?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX, clientY, altKey, deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: Math.sign(count) }));
      }
      const reports = wheelReports;
      wheelReports = null;
      if (reports) sendTerminalInput(reports);
    };
    // 진짜 이전 내역은 tmux 기록에 있다. xterm 스크롤백은 0이지만 모바일의 잘린 고정 화면처럼 내부
    // viewport가 움직일 수 있는 경우를 먼저 처리하고, 끝에 닿으면 tmux 기록으로 이어간다. 그대로 두면
    // xterm이 휠을 위·아래 방향키로 바꿔 CLI에 보내거나, 휠이 바깥으로 새어 페이지가 밀렸다.
    instance.attachCustomWheelEventHandler((event) => {
      // TUI가 mouse mode를 켠 동안에는 휠이 그 TUI의 입력이다 — 우리가 가로채면 안 된다.
      if (instance.modes.mouseTrackingMode !== "none") {
        if (wheelReports !== null || event.shiftKey || event.ctrlKey) return true;
        forwardWheel(event);
        event.preventDefault();
        event.stopPropagation();
        return false;
      }
      const buffer = instance.buffer.active;
      const scrollbackEnd = event.deltaY < 0 ? buffer.viewportY <= 0 : buffer.viewportY >= buffer.baseY;
      if (buffer.type === "normal" && buffer.baseY > 0 && !scrollbackEnd) return true;
      // 모바일처럼 고정 행이 상자보다 큰 경우에는 먼저 상자를 굴려 잘린 행을 보여준다.
      const overflow = hostElement.scrollHeight - hostElement.clientHeight;
      if (overflow > 0 && (event.deltaY < 0 ? hostElement.scrollTop > 0 : hostElement.scrollTop < overflow)) return true;
      requestHistoryScroll(-wheelRows(event));
      event.preventDefault();
      event.stopPropagation();
      return false;
    });
    instance.onData((data) => {
      if (wheelReports !== null) {
        wheelReports += data;
        return;
      }
      const modified = controlRef.current || altRef.current ? modifiedKey(data, controlRef.current, altRef.current) : null;
      atBottom.current = true;
      sendTerminalInput(modified ?? data);
      if (modified !== null) {
        setControlActive(false);
        setAltActive(false);
      }
    });
    // 모바일의 세로 스와이프를 xterm wheel로 바꿔 일반 스크롤백과 TUI mouse mode 양쪽에 전달한다.
    // 가로 스와이프는 256열 고정 화면을 좌우로 이동시키고, 모든 터치 이동은 바깥 문서로 전파하지 않는다.
    let disposed = false;
    let gesture: { id: number; x: number; y: number; axis: "x" | "y" | null; remainder: number } | null = null;
    const pointerDown = (event: PointerEvent): void => {
      // 줄 수가 바뀌면 누른 자리의 내용도 바뀐다. 첫 누름은 CLI에 보내지 않아 엉뚱한 것을 고르지 않게 한다.
      if (following()) {
        event.preventDefault();
        if (event.pointerType !== "touch") instance.focus();
      }
      if (event.pointerType !== "touch") return;
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, axis: null, remainder: 0 };
      try { hostElement.setPointerCapture?.(event.pointerId); } catch { /* 합성 이벤트 등 capture 불가 환경은 좌표 추적만 사용 */ }
    };
    const pointerMove = (event: PointerEvent): void => {
      if (disposed || !gesture || gesture.id !== event.pointerId) return;
      const deltaX = gesture.x - event.clientX;
      const deltaY = gesture.y - event.clientY;
      if (!gesture.axis && Math.max(Math.abs(deltaX), Math.abs(deltaY)) >= 6) gesture.axis = Math.abs(deltaY) >= Math.abs(deltaX) ? "y" : "x";
      if (!gesture.axis) return;
      event.preventDefault();
      event.stopPropagation();
      if (gesture.axis === "y") {
        if (instance.modes.mouseTrackingMode !== "none") {
          // TUI가 mouse mode를 켠 경우 xterm이 wheel을 실제 mouse protocol PTY 입력으로 바꾼다.
          hostElement.querySelector<HTMLElement>(".xterm")?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY, deltaMode: WheelEvent.DOM_DELTA_PIXEL, deltaY }));
        } else {
          gesture.remainder += deltaY;
          const rows = Math.trunc(gesture.remainder / Math.max(12, instance.options.fontSize ?? 13));
          if (rows) {
            const before = instance.buffer.active.viewportY;
            instance.scrollLines(rows);
            gesture.remainder -= rows * Math.max(12, instance.options.fontSize ?? TERMINAL_FONT_SIZE);
            if (instance.buffer.active.viewportY === before) {
              // 스크롤백이 없는 고정 화면에서는 먼저 잘린 행을 볼 수 있도록 호스트 자체를 이동하고,
              // 더 이동할 곳이 없으면 휠과 마찬가지로 tmux 기록(copy-mode)을 옮긴다.
              const overflow = hostElement.scrollHeight - hostElement.clientHeight;
              const movable = deltaY < 0 ? hostElement.scrollTop > 0 : hostElement.scrollTop < overflow;
              if (overflow > 0 && movable) hostElement.scrollTop += deltaY;
              else requestHistoryScroll(-rows);
            }
          }
        }
      } else hostElement.scrollLeft += deltaX;
      gesture.x = event.clientX;
      gesture.y = event.clientY;
    };
    const pointerEnd = (event: PointerEvent): void => { if (gesture?.id === event.pointerId) gesture = null; };
    hostElement.addEventListener("pointerdown", pointerDown, true);
    hostElement.addEventListener("pointermove", pointerMove, { capture: true, passive: false });
    hostElement.addEventListener("pointerup", pointerEnd, true);
    hostElement.addEventListener("pointercancel", pointerEnd, true);
    return () => {
      disposed = true;
      hostElement.removeEventListener("scroll", noteScroll);
      gesture = null;
      cancelAnimationFrame(resizeFrame);
      cancelAnimationFrame(followFrame);
      sizeObserver.disconnect();
      window.removeEventListener(PANES_SETTLED, scheduleResize);
      for (const name of uses) consoleElement.removeEventListener(name, use, true);
      window.removeEventListener("focus", use);
      document.removeEventListener("visibilitychange", use);
      setNoteTop(null);
      if (scrollTimer !== undefined) clearTimeout(scrollTimer);
      hostElement.removeEventListener("pointerdown", pointerDown, true);
      hostElement.removeEventListener("pointermove", pointerMove, true);
      hostElement.removeEventListener("pointerup", pointerEnd, true);
      hostElement.removeEventListener("pointercancel", pointerEnd, true);
      instance.dispose();
      terminal.current = null;
    };
  }, [target]);

  useEffect(() => {
    if (!link) return;
    const { socket } = link;
    const receive = (event: MessageEvent): void => {
      const message = JSON.parse(event.data);
      if (shell ? message.type !== "shell_output" || message.payload.shellId !== shell.id : message.type !== "terminal_output" || message.payload.chatId !== chat?.id) return;
      const instance = terminal.current;
      if (!instance) return;
      // 옛 버전 컴퓨터는 채팅 터미널의 크기를 보내지 않는다.
      const { cols = instance.cols, rows = instance.rows, data } = message.payload;
      // 같은 터미널을 다른 화면에서 다른 크기로 열면 그 크기를 따라야 줄이 어긋나지 않는다.
      if (cols !== instance.cols || rows !== instance.rows) instance.resize(cols, rows);
      awaiting.current = false;
      instance.write(data, () => followView.current());
    };
    socket.addEventListener("message", receive);
    return () => socket.removeEventListener("message", receive);
  }, [link, target]);

  useEffect(() => {
    if (!chat || !link) return;
    // 복귀 직후 놓친 크기 변경을 구독 크기에 반영한다.
    const request = (): Record<string, unknown> => {
      const instance = terminal.current;
      const hostElement = host.current;
      if (instance && hostElement) {
        const { cols, rows } = shell ? shellGrid(instance, hostElement) : chatGrid(instance, hostElement, terminalRows.current);
        if (rows !== instance.rows || cols !== instance.cols) instance.resize(cols, rows);
        terminalRows.current = rows;
      }
      if (shell) return { type: "shell_view", shellId: shell.id, cols: instance?.cols, rows: terminalRows.current };
      awaiting.current = true;
      return { type: "subscribe_terminal", chatId, rows: terminalRows.current, idleMs: Date.now() - usedAt.current };
    };
    const chatId = chat.id;
    // 칸의 폭을 끄는 중에 다시 연결되면 놓은 뒤에 구독한다. 지나가는 크기를 서버에 알리지 않는다(#392).
    const wait = (retry: () => void): (() => void) | null => {
      if (!panesMoving()) return null;
      window.addEventListener(PANES_SETTLED, retry, { once: true });
      return () => window.removeEventListener(PANES_SETTLED, retry);
    };
    return subscribeTerminalWhenReady({ socket: link.socket, send: (message) => sendScreen(main, message), request, wait, onReady: () => { if (shell) terminal.current?.reset(); else terminal.current?.clear(); } });
  }, [target, link]);

  // 화면을 떠났음을 알려 위로 스크롤해 둔 상태가 서버에 남지 않게 한다(#172). 길만 바뀐 것은 떠난 것이 아니다.
  useEffect(() => {
    if (!chat) return;
    return () => sendScreen(main, shell ? { type: "shell_leave", shellId: shell.id } : { type: "unsubscribe_terminal", chatId: chat.id });
  }, [target, main]);

  return <div className="terminal-console">
    <div className="terminal-stage"><div className="terminal-host" ref={host}>{!chat && <span>{t("채팅을 선택하세요.")}</span>}</div>
      {noteTop !== null && <FollowNote top={noteTop} onUse={() => { useScreen.current(); terminal.current?.focus(); }} />}
    </div>
    <div className="terminal-mobile-toolbar" role="toolbar" aria-label={t("모바일 터미널 키")}>
      <button type="button" className="keyboard-key" onClick={() => terminal.current?.focus()} title={t("화면 키보드 열기")}>⌨ {t("키보드")}</button>
      <button type="button" aria-pressed={controlActive} onClick={() => { setControlActive((active) => !active); terminal.current?.focus(); }} title={t("다음 키에 Ctrl 적용")}>Ctrl</button>
      {primaryShortcuts().map((item) => <button type="button" key={item.label} title={item.title} onClick={() => pressShortcut(item.data)}>{item.label}</button>)}
      <button type="button" aria-pressed={altActive} onClick={() => { setAltActive((active) => !active); terminal.current?.focus(); }} title={t("다음 키에 Alt 적용")}>Alt</button>
      {moreShortcuts().map((item) => <button type="button" key={item.label} title={item.title} onClick={() => pressShortcut(item.data)}>{item.label}</button>)}
    </div>
    {!shell && <span className="terminal-touch-hint">{t("상하 스와이프: 기록 · 좌우 스와이프: 화면 이동 · 키 바도 좌우로 더 보기")}</span>}
  </div>;
}
