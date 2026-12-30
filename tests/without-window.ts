import type * as ChildProcess from "node:child_process";

// 윈도우에서 시험이 켜는 크롬에 창을 띄우지 않는 옵션을 더한다. 맥은 실행 파일을 감싸서 한다(quiet-browser.ts).
// 사용자가 쓰는 화면에 창이 뜨지 않게 하려는 것이다. 창이 있어야 하는 것은 WAM_TEST_BROWSER_WINDOW=1로 돌린다(#355).
export function withoutWindow(real: typeof ChildProcess): typeof ChildProcess {
  if (process.platform !== "win32" || process.env.WAM_TEST_BROWSER_WINDOW === "1") return real;
  const spawn = (file: string, args: string[], options: ChildProcess.SpawnOptions): ChildProcess.ChildProcess =>
    real.spawn(file, args.some((arg) => arg.startsWith("--user-data-dir=")) && !args.includes("--headless=new") ? ["--headless=new", ...args] : args, options);
  return { ...real, spawn: spawn as typeof real.spawn };
}
