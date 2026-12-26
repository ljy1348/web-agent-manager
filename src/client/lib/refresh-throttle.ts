// 몰려오는 갱신 신호를 묶는다. 첫 신호는 delayMs 뒤에 처리하고, 그 뒤로는 gapMs에 한 번만 처리하되 마지막 신호는 빠뜨리지 않는다(#248).
export function createRefreshThrottle(run: () => void, delayMs: number, gapMs: number): { schedule: () => void; dispose: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRunAt = -Infinity;
  return {
    schedule() {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        lastRunAt = Date.now();
        run();
      }, Math.max(delayMs, lastRunAt + gapMs - Date.now()));
    },
    dispose() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
