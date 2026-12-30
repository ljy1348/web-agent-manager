import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";

// 놓은 뒤 이만큼은 그대로 둔다. 두 번 눌러 낱말을 고르는 사이에 글이 움직이지 않게 한다.
const RELEASE_MS = 400;

export interface TextHold {
  // 화면을 멈춰야 하는지. 고른 글이 보이지 않으면 선택은 남아 있어도 화면은 평소대로 움직인다.
  isFrozen: () => boolean;
  // 마지막으로 본 isFrozen의 답. 바뀌면 다시 그린다.
  frozen: boolean;
  // 제자리에 둘 줄의 후보. 방금 누른 줄이 먼저고, 그다음이 고른 글의 시작과 끝이다.
  heldRows: () => string[];
  // 보이는 줄에 골라 둔 줄을 더한다. 문서에서 빠지면 선택이 풀리고 복사한 글에서도 빠진다.
  withHeldRows: (range: Range, keys: string[]) => number[];
  // 줄이 지워져 선택이 사라졌을 수 있을 때 다시 본다. 알려 주지 않는 브라우저가 있다.
  check: () => void;
  // 글을 보내는 것처럼 다른 일을 시작했다. 고른 것을 풀고 바로 놓는다.
  release: () => void;
}

// 그 자리가 속한 줄의 번호. 줄 밖이면 null이다.
function rowKeyOf(node: Node | null): string | null {
  return (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey ?? null;
}

// 위쪽으로 골랐는지.
function isBackward(selection: Selection): boolean {
  const range = selection.getRangeAt(0);
  return range.startContainer !== selection.anchorNode || range.startOffset !== selection.anchorOffset;
}

// 사용자가 이 상자의 글을 누르고 있거나 골라 두었는지 본다. 그동안에는 화면을 저절로 옮기지 않는다(#374).
// owner는 상자에 보이는 대화다. 바뀌면 고른 것도 끝난 것으로 본다.
export function useTextHold(box: RefObject<HTMLElement | null>, owner: string): TextHold {
  const [frozen, setFrozen] = useState(false);
  // held가 잡고 있는지의 유일한 값이고 frozen은 멈춰야 하는지를 화면에 알리는 사본이다. touched는 마지막으로 누른 자리이고, 놓은 뒤에는 freshUntil까지만 쓴다.
  const state = useRef({ held: false, pressed: false, touched: null as Node | null, freshUntil: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined, reach: null as { inner: string; above: boolean; key: string } | null });
  const selected = (): Selection | null => {
    const selection = document.getSelection();
    return selection && !selection.isCollapsed && box.current?.contains(selection.anchorNode) ? selection : null;
  };
  const touched = (): Node | null => state.current.pressed || Date.now() < state.current.freshUntil ? state.current.touched : null;
  const isFrozen = (): boolean => {
    if (!state.current.held) return false;
    const range = selected()?.getRangeAt(0).getBoundingClientRect(); const view = box.current?.getBoundingClientRect();
    return touched() !== null || Boolean(range && view && range.bottom > view.top && range.top < view.bottom) || (!range && state.current.timer !== undefined);
  };
  const sync = (): void => setFrozen(isFrozen());
  const set = (held: boolean): void => {
    clearTimeout(state.current.timer); state.current.timer = undefined; state.current.held = held; if (!held) { state.current.pressed = false; state.current.freshUntil = 0; }
    sync();
  };
  const check = (): void => {
    if (state.current.pressed || selected()) { set(true); return; }
    // 답변이 자라는 동안 거듭 불려도 처음 놓은 때부터 센다.
    if (state.current.held) state.current.timer ??= setTimeout(() => set(false), RELEASE_MS);
    sync();
  };
  // 머리말이나 입력창까지 끌어 놓은 끝을 마지막으로 닿은 줄로 옮긴다. 밖에 두면 그 뒤에 새로 그린 줄까지 고른 것이 된다.
  const settleEnd = (): void => {
    const selection = selected(); if (!selection) return;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection; const kept = rowKeyOf(anchorNode) !== null;
    if (kept === (rowKeyOf(focusNode) !== null)) return;
    const range = selection.getRangeAt(0); const rows = [...box.current!.querySelectorAll("[data-row-key]")].filter((row) => range.intersectsNode(row));
    const above = isBackward(selection) === kept; const row = above ? rows[0] : rows.at(-1); if (!row) return;
    const offset = above ? 0 : row.childNodes.length;
    if (kept) selection.setBaseAndExtent(anchorNode!, anchorOffset, row, offset); else selection.setBaseAndExtent(row, offset, focusNode!, focusOffset);
  };
  useEffect(() => {
    const down = (event: PointerEvent): void => {
      if (event.pointerType !== "mouse" || event.button !== 0 || !box.current?.contains(event.target as Node)) return;
      state.current.pressed = true; state.current.touched = event.target as Node; check();
    };
    let later: ReturnType<typeof setTimeout> | undefined;
    const up = (): void => {
      if (!state.current.pressed) return;
      state.current.pressed = false; state.current.freshUntil = Date.now() + RELEASE_MS; settleEnd(); check();
      clearTimeout(later); later = setTimeout(sync, RELEASE_MS + 10);
    };
    // 고른 글이 화면을 벗어나거나 돌아오는 때다.
    const scrolled = (): void => { if (state.current.held) sync(); };
    // 입력창이 초점을 잃는 것도 blur라서, 창이 가려진 것만 놓은 것으로 본다.
    const blur = (event: Event): void => { if (event.target === window) up(); };
    document.addEventListener("selectionchange", check); document.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", up, true); window.addEventListener("blur", blur); document.addEventListener("scroll", scrolled, true);
    return () => {
      clearTimeout(state.current.timer); clearTimeout(later); document.removeEventListener("scroll", scrolled, true); document.removeEventListener("selectionchange", check); document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", up, true); window.removeEventListener("blur", blur);
    };
  }, []);
  const heldRows = (): string[] => {
    const selection = selected();
    return [touched(), selection?.anchorNode, selection?.focusNode].map((node) => rowKeyOf(node ?? null)).filter((key) => key !== null);
  };
  // 끝이 줄 밖이면(누르고 있거나 손가락으로 고를 때) 그쪽으로 가장 멀리 보였던 줄까지를 고른 것으로 본다.
  const reached = (inner: number, above: boolean, shown: number[], keys: string[]): number => {
    const last = state.current.reach; const edge = (above ? shown[0] : shown.at(-1)) ?? inner;
    const before = last && last.inner === keys[inner] && last.above === above ? keys.indexOf(last.key) : -1;
    const far = above ? Math.min(inner, edge, before < 0 ? edge : before) : Math.max(inner, edge, before);
    state.current.reach = { inner: keys[inner], above, key: keys[far] };
    return far;
  };
  const withHeldRows = (range: Range, keys: string[]): number[] => {
    const shown = defaultRangeExtractor(range); const selection = selected(); if (!selection) return shown;
    let [from, to] = [selection.anchorNode, selection.focusNode].map((node) => keys.indexOf(rowKeyOf(node) ?? ""));
    if (from < 0 && to < 0) return shown;
    if (from < 0) from = reached(to, !isBackward(selection), shown, keys); else if (to < 0) to = reached(from, isBackward(selection), shown, keys);
    const rows = new Set(shown); for (let index = Math.min(from, to); index <= Math.max(from, to); index += 1) rows.add(index);
    return [...rows].sort((a, b) => a - b);
  };
  const release = (): void => { if (!state.current.held) return; selected()?.removeAllRanges(); set(false); };
  // 새 대화의 자리를 맞추기 전에 놓는다.
  useLayoutEffect(() => release, [owner]);
  return { frozen, isFrozen, heldRows, withHeldRows, check, release };
}
