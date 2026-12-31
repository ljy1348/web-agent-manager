import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeLeftover } from "../src/server/services/browser-launch";

// 맥에서 시험이 어떻게 켜든 창이 뜨지 않게 감싼다(#355). 창이 뜨면 그 컴퓨터를 쓸 수 없다.
// 사용자의 키체인도 건드리지 않게 한다. 처음 보는 크로미움은 키체인의 답을 기다리느라 페이지를 열지 못한다.
export function quietBrowser(executable: string | null): string | null {
  if (!executable || process.platform !== "darwin") return executable;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wam-quiet-browser-")), "browser");
  // 시험이 강제로 끝나도 크롬이 남지 않게 한다. 남으면 Dock의 크롬이 창 없는 그 크롬으로 이어져 사용자의 크롬이 켜지지 않는다.
  const watch = "(while kill -0 $$; do kill -0 $PPID || { kill $$; break; }; sleep 1; done) >/dev/null 2>&1 </dev/null &";
  fs.writeFileSync(file, `#!/bin/sh\n${watch}\nexec '${executable.replaceAll("'", `'\\''`)}' --headless=new --use-mock-keychain "$@"\n`, { mode: 0o700 });
  return file;
}

// 시험이 도중에 실패해 닫지 못한 크롬을 닫는다. 프로필에 적힌 그 크롬이 맞을 때만 끝낸다.
export async function closeLeftBrowsers(profiles: Iterable<string>): Promise<void> {
  for (const profile of profiles) await closeLeftover(profile).catch((error) => console.error("시험 크롬을 닫지 못했습니다", profile, error));
}
