const STEP_MS = 700;

// 작업 중 표시를 1초에 한두 번만 바꾼다. CSS 애니메이션은 점 하나만 깜빡여도 화면을 1초에 60번 그려 휴대폰 배터리를 쓴다(#248).
export function startSlowBlink(): () => void {
  let step = 0;
  const timer = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    step = (step + 1) % 3;
    document.documentElement.dataset.blink = String(step);
  }, STEP_MS);
  return () => clearInterval(timer);
}
