#!/usr/bin/env bash
# 빌드한 macOS 앱을 Finder와 같은 환경으로 켜서, 함께 넣은 Node로 서버가 뜨고 tmux 폴더가 PATH에 있는지 확인한다(#142).
# GitHub 빌드 컴퓨터 전용이다. 앱 설정 폴더에 시작 방식을 직접 쓰므로 실제 쓰는 Mac에서는 실행하지 않는다.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "GitHub Actions에서만 실행합니다."; exit 1; }

app="$(find release/desktop -maxdepth 2 -name 'web-agent-manager.app' | head -1)"
data="$HOME/Library/Application Support/web-agent-manager"
port=4317
[ -d "$app" ] || { echo "앱을 찾지 못했습니다."; exit 1; }
mkdir -p "$data"
echo '{"mode":"local"}' > "$data/desktop-mode.json"
echo "{\"host\":\"127.0.0.1\",\"port\":$port,\"publicUrl\":\"http://127.0.0.1:$port\"}" > "$data/local-node.json"

# env로 비운 뒤 open으로 켜면 이 셸의 PATH가 넘어가지 않는다.
env -i HOME="$HOME" USER="$USER" PATH=/usr/bin:/bin:/usr/sbin:/sbin open -n "$app"
for _ in $(seq 90); do curl -fs -m 2 "http://127.0.0.1:$port/health" && break; sleep 1; done
echo
curl -fs -m 5 "http://127.0.0.1:$port/health" >/dev/null || { echo "서버가 응답하지 않습니다."; cat "$data/server.log" || true; exit 1; }

pid="$(lsof -tiTCP:$port -sTCP:LISTEN | head -1)"
command_line="$(ps -o command= -p "$pid")"
echo "서버: $command_line"
[[ "$command_line" == *"/Contents/Resources/node/node "* ]] || { echo "함께 넣은 Node로 켜지지 않았습니다."; exit 1; }
server_path="$(ps eww -o command= -p "$pid" | tr ' ' '\n' | sed -n 's/^PATH=//p' | head -1)"
echo "PATH: $server_path"
[[ ":$server_path:" == *":$(dirname "$(command -v tmux)"):"* ]] || { echo "tmux 폴더가 PATH에 없습니다."; exit 1; }

# 앱과 같은 Node·같은 파일로 터미널을 실제로 띄운다. 서버 응답만 보면 posix_spawnp 실패를 놓친다(#144).
root="$app/Contents/Resources/app"
[ -x "$root/node_modules/node-pty/prebuilds/darwin-$(uname -m | sed 's/x86_64/x64/')/spawn-helper" ] || { echo "spawn-helper에 실행 권한이 없습니다."; exit 1; }
"$app/Contents/Resources/node/node" -e '
  const term = require(process.argv[1] + "/node_modules/node-pty").spawn("/bin/echo", ["terminal-ok"], { cwd: "/tmp" });
  let out = "";
  term.onData((data) => { out += data; });
  term.onExit(() => { console.log("터미널: " + out.trim()); process.exit(out.includes("terminal-ok") ? 0 : 1); });
  setTimeout(() => { console.log("터미널이 응답하지 않습니다."); process.exit(1); }, 15000);
' "$PWD/$root"

osascript -e 'tell application "web-agent-manager" to quit' || true
for _ in $(seq 20); do curl -fs -m 1 "http://127.0.0.1:$port/health" >/dev/null || { echo "앱을 끄자 서버도 꺼졌습니다."; exit 0; }; sleep 1; done
echo "앱을 껐지만 서버가 남아 있습니다."; exit 1
