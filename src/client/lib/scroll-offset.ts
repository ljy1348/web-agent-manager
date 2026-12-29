import type { Virtualizer } from "@tanstack/react-virtual";

const SCROLL_IDLE_MS = 150;

// 목록 라이브러리에 스크롤 위치를 알려준다. 기본 구현은 멈춘 뒤 알릴 때 마지막 스크롤 이벤트의 옛 위치를 다시 넣어,
// 그사이 높이를 재며 맞춘 위치가 되돌아가고 화면이 튄다. 그래서 알릴 때마다 실제 위치를 새로 읽는다(#132).
export function observeScrollOffset<T extends Element>(instance: Virtualizer<T, Element>, callback: (offset: number, isScrolling: boolean) => void): (() => void) | undefined {
  const element = instance.scrollElement;
  if (!element) return undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const handleScroll = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => callback(element.scrollTop, false), SCROLL_IDLE_MS);
    callback(element.scrollTop, true);
  };
  element.addEventListener("scroll", handleScroll, { passive: true });
  return () => { clearTimeout(idleTimer); element.removeEventListener("scroll", handleScroll); };
}

// 목록 라이브러리가 기억하는 위치가 갈 수 없을 만큼 아래면 실제 위치로 바로잡는다. 앞에 글을 붙이면 라이브러리는 그 높이만큼 위치를 내려 두는데,
// 대화가 화면보다 짧으면 스크롤이 움직이지 않아 알림이 오지 않고, 위쪽 줄을 그리지 않은 채로 남는다(#327).
export function fixUnreachableOffset<T extends Element>(instance: Virtualizer<T, Element>): void {
  const element = instance.scrollElement;
  if (!element || instance.scrollOffset === null) return;
  if (instance.scrollOffset <= element.scrollHeight - element.clientHeight + 1 || Math.abs(instance.scrollOffset - element.scrollTop) <= 1) return;
  instance.scrollOffset = element.scrollTop;
  instance.options.onChange(instance, false);
}
