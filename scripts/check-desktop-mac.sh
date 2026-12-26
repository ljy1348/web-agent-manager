#!/usr/bin/env bash
# 빌드한 macOS 앱을 Finder와 같은 환경으로 켜서, 함께 넣은 Node로 서버가 뜨고 tmux 폴더가 PATH에 있는지 확인한다(#142). 앱이 스스로 새 버전으로 바뀌는 과정도 실제로 돌린다(#148).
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

# 앱이 tmux를 터미널 앱으로 켰는지, macOS가 그 책임 프로그램을 터미널로 보는지 확인한다. 아니면 채팅에서 같은 네트워크 기기에 접속하지 못한다(#206).
if tmux -V >/dev/null 2>&1; then
  for _ in $(seq 20); do tmux has-session -t wam-keep 2>/dev/null && break; sleep 1; done
  tmux has-session -t wam-keep || { echo "tmux가 켜지지 않았습니다."; cat "$data/app.log" || true; exit 1; }
  tmux_pid="$(tmux display-message -p -t wam-keep '#{pid}')"
  responsible="$(sudo launchctl procinfo "$tmux_pid" 2>/dev/null | sed -n 's/^responsible path = //p' | head -1)"
  echo "터미널 tmux 책임 프로그램: ${responsible:-알 수 없음}"
  [[ "$responsible" == *"/Terminal.app/"* ]] || { echo "tmux가 터미널 앱 소속이 아닙니다."; exit 1; }
  sleep 4
  echo "터미널 창 수: $(osascript -e 'tell application "Terminal" to count windows' 2>&1 || true)"
fi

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
# 앱에 묶인 부품이 터미널을 닫을 때 파일을 남기지 않는지 확인한다. 남으면 며칠 뒤 새 채팅이 막힌다(#204).
"$app/Contents/Resources/node/node" scripts/check-pty-leak.mjs "$PWD/$root/node_modules/node-pty"

osascript -e 'tell application "web-agent-manager" to quit' || true
stopped=0
for _ in $(seq 20); do curl -fs -m 1 "http://127.0.0.1:$port/health" >/dev/null || { stopped=1; break; }; sleep 1; done
[ "$stopped" = 1 ] || { echo "앱을 껐지만 서버가 남아 있습니다."; exit 1; }
echo "앱을 끄자 서버도 꺼졌습니다."

# 같은 앱을 새 버전 자리에 두고, 앱이 쓰는 교체 프로그램으로 실제로 바꿔 켠다(#148).
app="$PWD/$app"; root="$PWD/$root"
update="$(dirname "$app")/.web-agent-manager-update"
version="$("$app/Contents/Resources/node/node" -p "require(process.argv[1]).version" "$root/package.json")"
echo "앱 버전: $version"
mkdir -p "$update/next" "$data/data/.update"
ditto "$app" "$update/next/web-agent-manager.app"
touch "$update/next/web-agent-manager.app/Contents/Resources/updated-copy"
echo "{\"from\":\"0.0.1\",\"to\":\"$version\"}" > "$data/data/.update/pending.json"
"$app/Contents/Resources/node/node" -e '
  const [script, app, directory, version, pid] = process.argv.slice(1);
  require(script).launchUpdate({ target: { app, directory }, version, pid }).catch((error) => { console.error(error); process.exit(1); });
' "$PWD/electron/desktop-update.cjs" "$app" "$update" "$version" 999999
for _ in $(seq 90); do [ -e "$data/data/.update/result.json" ] && break; sleep 1; done
echo "업데이트 결과: $(cat "$data/data/.update/result.json" 2>/dev/null || echo 없음)"
# 앱은 결과를 먼저 남기고 이전 앱을 지우므로 다 지울 때까지 기다린다.
for _ in $(seq 60); do [ -e "$update" ] || break; sleep 1; done
grep -q '"ok":true' "$data/data/.update/result.json" || { echo "업데이트 결과가 성공이 아닙니다."; tail -50 "$data/server.log" || true; exit 1; }
[ -e "$app/Contents/Resources/updated-copy" ] || { echo "새 앱으로 바뀌지 않았습니다."; ls -la "$(dirname "$app")" "$update" || true; exit 1; }
[ ! -e "$update" ] || { echo "준비 폴더가 남아 있습니다."; ls -la "$update"; exit 1; }
curl -fs -m 5 "http://127.0.0.1:$port/health" >/dev/null || { echo "바뀐 앱의 서버가 응답하지 않습니다."; exit 1; }
echo "업데이트 확인: 새 앱으로 바뀌고 이전 앱을 정리했습니다."
osascript -e 'tell application "web-agent-manager" to quit' || true
