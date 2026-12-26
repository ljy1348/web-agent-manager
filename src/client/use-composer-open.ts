import { useEffect, useRef, useState } from "react";

const CLOSE_DELAY_MS = 150;

// 입력창을 쓰는 동안만 펼친다(#159). 포커스를 잃자마자 줄이면 위쪽 버튼이 움직여 누르던 클릭이 빗나가므로,
// 누르고 있던 손을 뗀 뒤에 줄인다.
export function useComposerOpen(): { open: boolean; onFocus: () => void; onBlur: () => void; collapse: () => void } {
  const [open, setOpen] = useState(false);
  const pressed = useRef(false);
  const focused = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 누른 손이 없고 포커스도 돌아오지 않았을 때만 줄인다.
  function scheduleClose(): void {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { if (!pressed.current && !focused.current) setOpen(false); }, CLOSE_DELAY_MS);
  }
  useEffect(() => {
    const down = (): void => { pressed.current = true; };
    const up = (): void => { pressed.current = false; if (!focused.current) scheduleClose(); };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, []);
  return {
    open,
    onFocus: () => { focused.current = true; clearTimeout(timer.current); setOpen(true); },
    onBlur: () => { focused.current = false; scheduleClose(); },
    // 손을 떼기를 기다리지 않고 바로 줄인다. 대화를 스크롤할 때 쓴다(#189).
    collapse: () => { focused.current = false; clearTimeout(timer.current); setOpen(false); },
  };
}
