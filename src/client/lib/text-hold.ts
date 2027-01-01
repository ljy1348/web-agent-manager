import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { defaultRangeExtractor, type Range as ListRange } from "@tanstack/react-virtual";

// 두 번 눌러 낱말을 고르는 사이에는 글을 옮기지 않는다.
const DOUBLE_CLICK_MS = 400;

// 선택 방향과 관계없이 대화의 글과 겹치는 범위만 읽는다.
function selected(box: HTMLElement | null) {
  const selection = box?.ownerDocument.getSelection();
  if (!box || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(box)) return null;
  const rows = [...box.querySelectorAll<HTMLElement>("[data-row-key]")].filter((row) => range.intersectsNode(row));
  return rows.length ? { selection, range, rows } : null;
}

// 여백에서 끝났다면 선택에 실제로 든 첫 글자나 마지막 글자에 맞춘다. 줄 전체를 잡으면 새 문단까지 들어온다.
function boundary(range: Range, rows: HTMLElement[], start: boolean): [Node, number] {
  const node = start ? range.startContainer : range.endContainer;
  const offset = start ? range.startOffset : range.endOffset;
  if (node instanceof Text && rows.some((row) => row.contains(node))) return [node, offset];
  for (const row of start ? rows : [...rows].reverse()) {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, {
      acceptNode: (text) => range.intersectsNode(text) && text.textContent?.trim() && text.parentElement?.getClientRects().length
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    const text = start ? walker.firstChild() : walker.lastChild();
    if (text instanceof Text) return [text, start ? 0 : text.length];
  }
  return [node, offset];
}

// 브라우저가 쓰는 선택 방향을 유지해 휴대폰 손잡이와 Shift 선택도 같은 끝에서 이어지게 한다.
function settle({ selection, range, rows }: NonNullable<ReturnType<typeof selected>>): void {
  const first = boundary(range, rows, true);
  const last = boundary(range, rows, false);
  if (first[0] === range.startContainer && last[0] === range.endContainer) return;
  const forward = selection.anchorNode === range.startContainer && selection.anchorOffset === range.startOffset;
  if (forward) selection.setBaseAndExtent(...first, ...last);
  else selection.setBaseAndExtent(...last, ...first);
}

// 같은 문단에 글을 덧붙이면 React가 텍스트를 다시 써서 브라우저의 선택 위치가 0으로 돌아간다.
// 화면을 갱신하는 동안만 원래 글자 위치를 보관한다.
function preserveOffsets(box: HTMLElement | null): (() => void) | undefined {
  const selection = box?.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!(anchorNode instanceof Text && focusNode instanceof Text && box?.contains(anchorNode) && box.contains(focusNode))) return;
  const first = anchorNode.data.slice(0, anchorOffset);
  const last = focusNode.data.slice(0, focusOffset);
  return () => {
    if (anchorNode !== selection.anchorNode || focusNode !== selection.focusNode) return;
    if (selection.anchorOffset === anchorOffset && selection.focusOffset === focusOffset) return;
    if (anchorNode.data.startsWith(first) && focusNode.data.startsWith(last)) {
      selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    }
  };
}

// 브라우저의 선택 범위 하나로 문서에 남길 줄과 화면에서 제자리에 둘 줄을 정한다(#374).
export function useTextHold(box: RefObject<HTMLElement | null>, owner: string) {
  const [frozen, setFrozen] = useState(false);
  const lastVisible = useRef<{ row: HTMLElement; scrollTop: number } | null>(null);
  const pressed = useRef<HTMLElement | null>(null);
  const click = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const restore = preserveOffsets(box.current);
  useLayoutEffect(() => { restore?.(); });

  // 고른 글이 보이는 경우에만 화면을 붙든다. 양 끝이 화면 밖이어도 가운데 줄을 쓸 수 있다.
  const anchor = (beforeResize = false): HTMLElement | null => {
    const element = box.current;
    if (!element) return null;
    const picked = selected(element);
    if (!picked) return pressed.current ?? (click.current === undefined ? null : element);
    // 높이를 잴 때는 글이 이미 밀려나 있을 수 있다. 스크롤과 선택이 유지된 줄만 이전 위치를 기준으로 삼는다.
    const previous = lastVisible.current;
    if (beforeResize && previous?.scrollTop === element.scrollTop && picked.rows.includes(previous.row)) return previous.row;
    const view = element.getBoundingClientRect();
    const rect = picked.range.getBoundingClientRect();
    if (rect.bottom <= view.top || rect.top >= view.bottom) return null;
    return picked.rows.find((row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > view.top && bounds.top < view.bottom;
    }) ?? null;
  };
  // 앞에 메시지가 붙으면 줄 번호가 달라지므로 높이를 맞출 때 요소에서 다시 읽는다.
  // 두 번 누르기를 기다리는 때처럼 고른 줄이 없으면 undefined이고, 목록이 하던 대로 자리를 맞춘다.
  const resizeAnchorIndex = (): number | undefined => {
    const index = anchor(true)?.closest<HTMLElement>("[data-index]")?.dataset.index;
    return index === undefined ? undefined : Number(index);
  };
  // 목록이 높이를 맞추려고 스스로 굴렸을 때 기준 줄의 자리도 함께 옮긴다. 한 번에 여러 줄이 늘면 다음 줄을 맞출 때 바로 쓴다.
  const moved = (before: number, after: number): void => {
    if (lastVisible.current?.scrollTop === before) lastVisible.current.scrollTop = after;
  };
  // 답변을 따라갈 수 있는지 화면을 움직이기 직전에 확인한다.
  const isFrozen = (): boolean => anchor() !== null;
  // 선택, 스크롤, 대화 상자가 바뀔 때 현재 보이는 줄만 기억한다. 선택 범위는 브라우저에서 읽는다.
  const check = (): void => {
    const row = anchor();
    lastVisible.current = row && box.current ? { row, scrollTop: box.current.scrollTop } : null;
    setFrozen(row !== null);
  };
  // 두 번 누르기를 기다리던 일을 취소한다.
  const clearClick = (): void => { clearTimeout(click.current); click.current = undefined; };
  // 전송하거나 채팅이 바뀌면 다른 곳의 선택은 건드리지 않고 즉시 놓는다.
  const release = (): void => {
    clearClick(); pressed.current = null; lastVisible.current = null;
    selected(box.current)?.selection.removeAllRanges();
    setFrozen(false);
  };
  useLayoutEffect(() => release, [owner]);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    // 포인터 신호가 없는 손잡이 끌기나 키보드 선택도 여기서 바로 끝을 맞춘다.
    const changed = (): void => {
      const picked = selected(element);
      if (picked && !pressed.current) { clearClick(); settle(picked); }
      check();
    };
    // 스크롤바를 제외한 본문에서 글을 고르기 전부터 화면을 멈춘다.
    const down = (event: PointerEvent): void => {
      if (event.button !== 0 || !(event.target instanceof HTMLElement)) return;
      const bounds = element.getBoundingClientRect();
      if (event.clientX >= bounds.left + element.clientLeft + element.clientWidth) return;
      clearClick(); pressed.current = event.target; check();
    };
    // 낱말을 고르려고 한 번만 누른 경우에만 잠시 기다린다.
    const up = (event: Event): void => {
      if (!pressed.current) return;
      pressed.current = null;
      if (event.type === "pointerup" && !selected(element)) {
        click.current = setTimeout(() => { click.current = undefined; check(); }, DOUBLE_CLICK_MS);
      }
      changed();
    };
    // 창 밖에서 놓은 뒤 다시 들어온 경우에도 누름을 끝낸다.
    const moved = (event: PointerEvent): void => { if (!event.buttons) up(event); };
    element.addEventListener("pointerdown", down);
    document.addEventListener("selectionchange", changed);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("pointermove", moved, true);
    window.addEventListener("blur", up);
    return () => {
      clearClick();
      element.removeEventListener("pointerdown", down);
      document.removeEventListener("selectionchange", changed);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("pointermove", moved, true);
      window.removeEventListener("blur", up);
    };
  }, [owner]);

  // 보이는 줄과 고른 구간만 남긴다. 바깥으로 끌고 있는 끝은 지금 그릴 줄까지만 따라간다.
  const withHeldRows = (range: ListRange, keys: string[]): number[] => {
    const shown = defaultRangeExtractor(range);
    const picked = selected(box.current);
    if (!picked) return shown;
    const { rows, selection } = picked;
    let first = keys.indexOf(rows[0].dataset.rowKey!);
    let last = keys.indexOf(rows.at(-1)!.dataset.rowKey!);
    if (first < 0 || last < 0) return shown;
    if (pressed.current && !rows.some((row) => row.contains(selection.focusNode))) {
      if (selection.focusNode === picked.range.startContainer && selection.focusOffset === picked.range.startOffset) first = Math.min(last, shown[0]);
      else last = Math.max(first, shown.at(-1)!);
    }
    const kept = new Set(shown);
    for (let i = first; i <= last; i++) kept.add(i);
    return [...kept].sort((a, b) => a - b);
  };
  return { frozen, isFrozen, resizeAnchorIndex, moved, withHeldRows, check, release };
}
