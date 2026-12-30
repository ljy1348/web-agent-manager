import { useEffect, useRef, useState, type RefObject } from "react";
import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";

// 놓은 뒤 이만큼은 그대로 둔다. 두 번 눌러 낱말을 고르는 사이에 글이 움직이지 않게 한다.
const RELEASE_MS = 400;

export interface TextHold {
  // 그릴 때 쓰는 값. 지금 바로 알아야 하면 isHolding을 쓴다.
  holding: boolean;
  isHolding: () => boolean;
  // 누르고 있거나 고르기 시작한 줄. 그 위의 줄이 늘거나 줄어도 이 줄은 제자리에 둔다.
  heldRow: () => string | null;
  // 보이는 줄에 골라 둔 줄을 더한다. 문서에서 빠지면 선택이 풀리고 복사한 글에서도 빠진다.
  withHeldRows: (range: Range, keys: string[]) => number[];
}

// 그 자리가 속한 줄의 번호. 줄 밖이면 null이다.
function rowKeyOf(node: Node | null): string | null {
  return (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey ?? null;
}

// 사용자가 이 상자의 글을 누르고 있거나 골라 두었는지 본다. 그동안에는 화면을 저절로 옮기지 않는다(#374).
export function useTextHold(box: RefObject<HTMLElement | null>): TextHold {
  const [holding, setHolding] = useState(false);
  const state = useRef({ pressed: null as Node | null, heldAt: 0 });
  const selected = (): Selection | null => {
    const selection = document.getSelection();
    return selection && !selection.isCollapsed && box.current?.contains(selection.anchorNode) ? selection : null;
  };
  const isHolding = (): boolean => state.current.pressed !== null || selected() !== null || Date.now() - state.current.heldAt < RELEASE_MS;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = (): void => {
      clearTimeout(timer);
      if (state.current.pressed || selected()) { state.current.heldAt = Date.now(); setHolding(true); return; }
      timer = setTimeout(() => setHolding(false), RELEASE_MS);
    };
    const down = (event: PointerEvent): void => {
      if (event.pointerType !== "mouse" || event.button !== 0 || !box.current?.contains(event.target as Node)) return;
      state.current.pressed = event.target as Node; update();
    };
    const up = (): void => { if (state.current.pressed) { state.current.heldAt = Date.now(); state.current.pressed = null; update(); } };
    document.addEventListener("selectionchange", update); document.addEventListener("pointerdown", down, true);
    for (const name of ["pointerup", "pointercancel", "blur"]) window.addEventListener(name, up, true);
    return () => {
      clearTimeout(timer); document.removeEventListener("selectionchange", update); document.removeEventListener("pointerdown", down, true);
      for (const name of ["pointerup", "pointercancel", "blur"]) window.removeEventListener(name, up, true);
    };
  }, []);
  const heldRow = (): string | null => rowKeyOf(selected()?.anchorNode ?? state.current.pressed);
  const withHeldRows = (range: Range, keys: string[]): number[] => {
    const shown = defaultRangeExtractor(range); const selection = selected();
    if (!selection) return shown;
    const [from = -1, to = -1] = [selection.anchorNode, selection.focusNode]
      .map((node) => keys.indexOf(rowKeyOf(node) ?? "")).sort((a, b) => a - b);
    // 한쪽 끝이 줄 밖이면 다른 쪽 줄만 남긴다.
    const first = from < 0 ? to : from; if (first < 0) return shown;
    const rows = new Set(shown); for (let index = first; index <= to; index += 1) rows.add(index);
    return [...rows].sort((a, b) => a - b);
  };
  return { holding, isHolding, heldRow, withHeldRows };
}
