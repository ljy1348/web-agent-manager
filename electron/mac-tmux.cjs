// 맥에서 tmux를 기본 터미널 앱으로 켠다. 앱이 직접 켜면 채팅에서 같은 네트워크의 다른 기기에 접속할 때 막힌다(#206).
// 정식 서명이 없는 앱은 로컬 네트워크 허용이 유지되지 않지만, 터미널에서 켠 프로그램과 그 자식은 자동으로 허용된다(Apple TN3179).
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const KEEP_SESSION = "wam-keep";
const SCRIPT_NAME = "wam-tmux-start.command";

/** 셸에서 그대로 한 단어로 읽히게 감싼다. */
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/** 터미널 앱이 실행할 스크립트. tmux를 켜고, 이 스크립트 때문에 열린 창만 닫는다. */
function startScript(tmux) {
  // 다른 탭이 있는 창은 사용자가 쓰던 창일 수 있어 닫지 않는다.
  const close = 'tell application "Terminal" to close (every window whose (count of tabs) is 1 and (tty of first tab) is "TTY")';
  return `#!/bin/sh
# web-agent-manager가 맥을 켠 뒤 한 번 실행한다. 채팅이 도는 tmux를 켜고 이 창은 저절로 닫힌다.
TMUX_BIN=${quote(tmux)}
"$TMUX_BIN" list-sessions >/dev/null 2>&1 || "$TMUX_BIN" new-session -d -s ${KEEP_SESSION} -c "$HOME"
if TTY="$(tty)"; then
  SCRIPT="$(printf '%s' ${quote(close)} | sed "s|TTY|$TTY|")"
  "$TMUX_BIN" run-shell -b "sleep 1; osascript -e '$SCRIPT' >/dev/null 2>&1 || true"
fi
exit 0
`;
}

/** tmux 서버가 떠 있는지 본다. */
function tmuxRunning(tmux) {
  return spawnSync(tmux, ["list-sessions"], { stdio: "ignore", timeout: 5_000 }).status === 0;
}

/**
 * tmux가 꺼져 있으면 터미널 앱으로 켜고 준비될 때까지 기다린다.
 * 이미 켜져 있으면 돌던 채팅이 있으므로 건드리지 않는다. 실패해도 채팅을 열 때 앱이 직접 켜므로 앱 시작을 막지 않는다.
 */
async function ensureTmuxFromTerminal({ tmux, directory, timeoutMs = 15_000, open = (file) => spawnSync("/usr/bin/open", ["-g", "-j", "-a", "Terminal", file], { stdio: "ignore", timeout: 10_000 }).status === 0 }) {
  if (tmuxRunning(tmux)) return "running";
  const file = path.join(directory, SCRIPT_NAME);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, startScript(tmux), { mode: 0o700 });
  fs.chmodSync(file, 0o700);
  if (!open(file)) return "failed";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (tmuxRunning(tmux)) return "started";
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return "failed";
}

module.exports = { KEEP_SESSION, ensureTmuxFromTerminal, startScript };
