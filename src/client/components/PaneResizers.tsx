import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import "./pane-resizers.css";

const LIST_MIN = 240;
const CHAT_MIN = 360;
// 채팅이 이보다 좁으면 머리줄의 제목과 단추가 한 줄에 들어가지 않는다.
const CHAT_NARROW = 640;
// 채팅 옆 칸마다 끌어서 줄일 수 있는 폭(min)과, 폭을 정하지 않았을 때 격자가 지키는 폭(natural).
const SIDES = { browser: { min: 360, natural: 420 }, shell: { min: 320, natural: 420 }, files: { min: 320, natural: 400 }, detail: { min: 240, natural: 290 } };
export type SidePane = keyof typeof SIDES;
type Pane = "list" | SidePane;
interface Range { now: number; min: number; max: number }

const STEP = 16;
// 이만큼 움직이기 전에는 누른 것으로 본다.
const SLACK = 3;
const DOUBLE_TAP_MS = 400;
const MOVING = "data-panes-moving";
// 칸의 폭을 바꾸다가 놓았을 때 창에 보내는 신호.
export const PANES_SETTLED = "wam:panes-settled";
// 칸의 폭을 바꾸는 중인지. 그동안 크기를 서버에 알리지 않으려는 화면이 본다.
export const panesMoving = (): boolean => document.documentElement.hasAttribute(MOVING);

const storageKey = (pane: Pane): string => `web_agent_manager_pane_${pane}`;
const clamp = (value: number, min: number, max: number): number => Math.round(Math.max(min, Math.min(max, value)));

// 이 기기에 저장한 폭을 읽는다. 바꾼 적이 없거나 잘못된 값이면 비운다.
function savedWidths(): Partial<Record<Pane, number>> {
  const saved: Partial<Record<Pane, number>> = {};
  for (const pane of ["list", ...Object.keys(SIDES)] as Pane[]) { const width = Number(localStorage.getItem(storageKey(pane))); if (width > 0) saved[pane] = width; }
  return saved;
}

// 채팅 목록 | 채팅 | 옆 칸의 경계선. 끌거나 화살표 키로 폭을 바꾸고, 두 번 누르면 처음 폭으로 돌아간다(#392).
export function PaneResizers({ side }: { side: SidePane | null }): React.ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const widths = useRef<Partial<Record<Pane, number>> | null>(null);
  widths.current ??= savedWidths();
  const [ranges, setRanges] = useState<{ list: Range | null; side: Range | null }>({ list: null, side: null });
  const drag = useRef<{ pane: Pane; pointer: number; x: number; from: number } | null>(null);
  // 바꾸는 중인 칸. 놓으면 저장한다.
  const [moving, setMoving] = useState<Pane | null>(null);
  const changed = useRef<Pane | null>(null);
  const tap = useRef<{ pane: Pane; at: number } | null>(null);

  // 정한 폭을 지금 창에 들어가는 만큼만 적용한다. 정한 값은 남겨 창이 넓어지면 돌아온다. 자리가 모자라면 옆 칸부터 줄인다.
  const place = (): void => {
    const layout = root.current?.parentElement, list = layout?.querySelector<HTMLElement>(":scope > .chat-list");
    if (!layout?.clientWidth || !list) return;
    const apply = (name: string, width?: number): void => {
      const value = width === undefined ? "" : `${width}px`;
      if (layout.style.getPropertyValue(name) !== value) layout.style.setProperty(name, value);
    };
    const wanted = widths.current!, room = layout.clientWidth - CHAT_MIN, limit = side && SIDES[side], sideWanted = side ? wanted[side] : undefined;
    const shown = list.offsetWidth > 0;
    const listMax = Math.max(LIST_MIN, room - (limit ? sideWanted === undefined ? limit.natural : limit.min : 0));
    const listWidth = wanted.list === undefined ? undefined : clamp(wanted.list, LIST_MIN, listMax);
    apply("--pane-list", listWidth);
    const listNow = shown ? listWidth ?? list.offsetWidth : 0;
    const sideMax = limit ? Math.max(limit.min, room - listNow) : 0;
    const sideWidth = limit && sideWanted !== undefined ? clamp(sideWanted, limit.min, sideMax) : undefined;
    apply("--pane-side", sideWidth);
    const next = {
      list: shown ? { now: listNow, min: LIST_MIN, max: listMax } : null,
      side: limit ? { now: sideWidth ?? Math.round(parseFloat(window.getComputedStyle(layout).gridTemplateColumns.split(" ").at(-1)!)), min: limit.min, max: sideMax } : null,
    };
    layout.toggleAttribute("data-chat-narrow", layout.clientWidth - listNow - (next.side?.now ?? 0) < CHAT_NARROW);
    setRanges((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
  };
  const latest = useRef(place);
  latest.current = place;

  // 바꾸기를 마치고 저장한다. 미뤄 둔 화면들이 이때 크기를 맞춘다.
  const release = (): void => {
    const pane = changed.current;
    drag.current = null;
    if (!pane) return;
    changed.current = null;
    setMoving(null);
    document.documentElement.removeAttribute(MOVING);
    window.dispatchEvent(new Event(PANES_SETTLED));
    // 저장할 자리가 없어도 이 화면에서는 바꾼 폭을 쓴다.
    try { for (const each of new Set<Pane>([pane, "list"])) if (widths.current![each]) localStorage.setItem(storageKey(each), String(widths.current![each])); } catch { /* 다음에 열면 앞의 폭이다. */ }
  };
  // 칸 하나의 폭을 바꾼다. 저장은 놓을 때 한다.
  const resize = (pane: Pane, range: Range, width: number): void => {
    // 목록이 정한 폭보다 좁게 보이던 중이면 보이는 폭으로 고정한다. 그러지 않으면 옆 칸을 움직일 때 목록이 따라 넓어진다.
    if (pane !== "list" && widths.current!.list && ranges.list) widths.current!.list = ranges.list.now;
    widths.current![pane] = clamp(width, range.min, range.max);
    changed.current = pane;
    setMoving(pane);
    document.documentElement.setAttribute(MOVING, "");
    place();
  };
  // 정한 폭을 지워 처음 폭으로 되돌린다.
  const reset = (pane: Pane): void => {
    delete widths.current![pane];
    localStorage.removeItem(storageKey(pane));
    place();
  };

  // 옆 칸이 바뀌거나 사라지면 끌던 것을 끝낸다.
  useLayoutEffect(() => { latest.current(); return release; }, [side]);
  useEffect(() => {
    const layout = root.current!.parentElement!;
    // 창의 폭이 바뀌거나 채팅 목록을 접고 펼 때 다시 맞춘다.
    const observer = new ResizeObserver(() => latest.current());
    observer.observe(layout); observer.observe(layout.querySelector(":scope > .chat-list")!);
    return () => { observer.disconnect(); layout.style.removeProperty("--pane-list"); layout.style.removeProperty("--pane-side"); layout.removeAttribute("data-chat-narrow"); };
  }, []);

  // 경계선 하나. direction은 오른쪽으로 끌 때 칸이 넓어지면 1, 좁아지면 -1이다.
  const seam = (pane: Pane, range: Range | null, direction: 1 | -1, label: string): React.ReactElement => <div ref={direction === 1 ? root : undefined} hidden={!range}
    className={`pane-resizer ${direction === 1 ? "list" : "side"}${moving === pane ? " moving" : ""}`} role="separator" tabIndex={0} aria-orientation="vertical" aria-label={label}
    aria-valuenow={range?.now} aria-valuemin={range?.min} aria-valuemax={range?.max} title={t("끌어서 폭 조절 · 두 번 누르면 처음 크기")}
    onPointerDown={(event) => {
      if (event.button !== 0 || drag.current || !range) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pane, pointer: event.pointerId, x: event.clientX, from: range.now };
    }}
    onPointerMove={(event) => {
      const held = drag.current;
      if (!held || !range || held.pointer !== event.pointerId) return;
      const by = event.clientX - held.x;
      if (changed.current || Math.abs(by) >= SLACK) resize(pane, range, held.from + by * direction);
    }}
    onLostPointerCapture={(event) => {
      if (drag.current?.pointer !== event.pointerId) return;
      const again = tap.current?.pane === pane && event.timeStamp - tap.current.at < DOUBLE_TAP_MS;
      tap.current = changed.current || again ? null : { pane, at: event.timeStamp };
      if (again && !changed.current) reset(pane);
      release();
    }}
    onKeyDown={(event) => {
      if (!range || drag.current || event.altKey || event.ctrlKey || event.metaKey) return;
      const keys: Record<string, number> = { ArrowLeft: range.now - STEP * direction, ArrowRight: range.now + STEP * direction, Home: range.min, End: range.max };
      if (!(event.key in keys)) return;
      event.preventDefault();
      resize(pane, range, keys[event.key]);
    }}
    onKeyUp={() => { if (!drag.current) release(); }} onBlur={() => { if (!drag.current) release(); }} />;
  return <>
    {seam("list", ranges.list, 1, t("채팅 목록 폭 조절"))}
    {side && seam(side, ranges.side, -1, t("채팅 옆 칸 폭 조절"))}
  </>;
}
