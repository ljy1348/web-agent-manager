import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { ensureTmuxFromTerminal, startScript } = createRequire(import.meta.url)("../electron/mac-tmux.cjs");
// GitHub 검사 컴퓨터처럼 tmux가 없으면 실제로 켜는 시험은 건너뛴다. 맥 빌드에서 같은 동작을 다시 확인한다.
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    spawnSync(path.join(root, "tmux"), ["kill-server"], { stdio: "ignore" });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 실제 채팅이 도는 tmux를 건드리지 않게 소켓을 임시 폴더로 돌린 tmux를 만든다.
function isolatedTmux(): { root: string; tmux: string; sessions: () => string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam mac's tmux-"));
  roots.push(root);
  const tmux = path.join(root, "tmux");
  fs.writeFileSync(tmux, `#!/bin/sh\nunset TMUX\nexec "$(PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin command -v tmux)" -S "$(dirname "$0")/socket" -f /dev/null "$@"\n`, { mode: 0o755 });
  return { root, tmux, sessions: () => spawnSync(tmux, ["list-sessions", "-F", "#{session_name}"], { encoding: "utf8" }).stdout.trim() };
}

// 터미널 앱이 .command 파일을 실행하는 것과 같은 일을 한다.
const runScript = (file: string) => spawnSync("/bin/sh", [file], { stdio: "ignore" }).status === 0;

describe("맥에서 tmux를 터미널 앱으로 켜기 (#206)", () => {
  it.skipIf(!hasTmux)("꺼져 있으면 터미널에 맡겨 켜고, 다시 부르면 건드리지 않는다", async () => {
    const { root, tmux, sessions } = isolatedTmux();
    const open = vi.fn(runScript);
    expect(await ensureTmuxFromTerminal({ tmux, directory: root, open })).toBe("started");
    expect(sessions()).toBe("wam-keep");
    expect(fs.statSync(path.join(root, "wam-tmux-start.command")).mode & 0o777).toBe(0o700);
    expect(await ensureTmuxFromTerminal({ tmux, directory: root, open })).toBe("running");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.skipIf(!hasTmux)("채팅이 이미 돌고 있으면 스크립트를 직접 실행해도 세션을 더 만들지 않는다", () => {
    const { root, tmux, sessions } = isolatedTmux();
    spawnSync(tmux, ["new-session", "-d", "-s", "chat"]);
    const file = path.join(root, "start.command");
    fs.writeFileSync(file, startScript(tmux));
    expect(runScript(file)).toBe(true);
    expect(sessions()).toBe("chat");
  });

  it("터미널 앱을 열지 못하거나 tmux가 켜지지 않으면 오류 없이 실패로 끝낸다", async () => {
    const { root, tmux } = isolatedTmux();
    expect(await ensureTmuxFromTerminal({ tmux, directory: root, open: () => false })).toBe("failed");
    expect(await ensureTmuxFromTerminal({ tmux, directory: root, open: () => true, timeoutMs: 300 })).toBe("failed");
  });

  it("다른 탭이 있는 창은 닫지 않는다", () => {
    expect(startScript("/opt/homebrew/bin/tmux")).toContain("(count of tabs) is 1");
  });
});
