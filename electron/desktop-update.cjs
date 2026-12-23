const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// 데스크톱 앱이 스스로 새 버전으로 바뀌는 과정(#148). 내려받기와 검사는 서버(self-update.ts)가 끝내 둔다.
// 서버가 "새 버전으로 바꿔 달라"고 앱에 알리는 종료 코드. update-swap.ts의 값과 같다.
const UPDATE_EXIT_CODE = 75;
const APP_NAME = "web-agent-manager";

function canWrite(directory) {
  const probe = path.join(directory, `.wam-write-${process.pid}`);
  try { fs.writeFileSync(probe, ""); fs.rmSync(probe, { force: true }); return true; } catch { return false; }
}

// 이 앱이 스스로 교체할 수 있으면 바꿀 대상과 준비 폴더를 알려준다. 없으면 null이고 화면은 설치 파일 링크만 보인다.
function findUpdateTarget({ platform = process.platform, packaged, execPath, dataDir }) {
  if (!packaged) return null;
  if (platform === "win32") {
    const directory = path.dirname(execPath);
    // zip으로 푼 앱에는 제거 프로그램이 없다. 모든 사용자용으로 설치해 쓸 수 없는 폴더면 관리자 권한이 필요하다.
    if (!fs.existsSync(path.join(directory, `Uninstall ${APP_NAME}.exe`)) || !canWrite(directory)) return null;
    return { app: execPath, directory: path.join(dataDir, ".update", "desktop") };
  }
  if (platform !== "darwin") return null;
  const app = path.resolve(execPath, "../../..");
  // macOS가 임시 읽기 전용 위치로 옮겨 실행한 앱은 원래 위치를 알 수 없다.
  if (!app.endsWith(".app") || app.includes("/AppTranslocation/") || !canWrite(path.dirname(app)) || !canWrite(app)) return null;
  // 이름만 바꿔 교체하도록 앱과 같은 디스크에 둔다.
  return { app, directory: path.join(path.dirname(app), `.${APP_NAME}-update`) };
}

const stateFile = (dataDir, name) => path.join(dataDir, ".update", name);

function readPending(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(stateFile(dataDir, "pending.json"), "utf8"));
    return typeof value?.from === "string" && /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(value?.to) ? value : null;
  } catch { return null; }
}

function writePending(dataDir, pending) {
  fs.writeFileSync(stateFile(dataDir, "pending.json"), JSON.stringify(pending));
}

// 업데이트 결과를 남기고 대기 표시와 준비 폴더를 치운다. 화면이 이 결과를 읽는다.
function finishUpdate(dataDir, target, error) {
  const pending = readPending(dataDir);
  if (!pending) return;
  fs.writeFileSync(stateFile(dataDir, "result.json"), JSON.stringify({ from: pending.from, to: pending.to, ok: error === null, error, at: new Date().toISOString() }));
  fs.rmSync(stateFile(dataDir, "pending.json"), { force: true });
  // Windows는 방금 끝난 설치 파일이 잠깐 잠겨 있을 수 있다. 남아도 다음 업데이트 때 지운다.
  if (target) try { fs.rmSync(target.directory, { recursive: true, force: true }); } catch { /* 다음에 지운다. */ }
}

// 앱이 완전히 꺼진 뒤 폴더 이름을 바꿔 교체하고 다시 켠다. 새 앱이 켜졌다는 표시가 없으면 이전 앱으로 되돌린다.
const MAC_SWAP_SCRIPT = `
pid=$1; app=$2; next=$3; previous=$4; launched=$5; limit=$6
n=0
while kill -0 "$pid" 2>/dev/null; do n=$((n+1)); [ "$n" -gt 300 ] && exit 1; sleep 0.2; done
rm -rf "$previous"
[ -n "$launched" ] && rm -f "$launched"
swapped=0
if mv "$app" "$previous"; then
  if mv "$next" "$app"; then swapped=1; else mv "$previous" "$app"; fi
fi
if open -n "$app"; then
  [ "$swapped" = 1 ] && [ -n "$launched" ] || exit 0
  n=0
  # 새 앱은 서버까지 뜨면 준비 폴더를 통째로 치운다. 이전 앱이 없어진 것도 성공이다.
  while [ "$n" -lt "$limit" ]; do [ -e "$launched" ] && exit 0; [ -e "$previous" ] || exit 0; n=$((n+1)); sleep 1; done
fi
[ "$swapped" = 1 ] || exit 1
rm -rf "$next"
mv "$app" "$next" && mv "$previous" "$app"
open -n "$app"
`;

function runDetached(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

// 준비된 새 버전으로 바꾸는 프로그램을 띄운다. 부른 쪽은 바로 앱을 끝내야 한다.
async function launchUpdate({ platform = process.platform, target, version, pid = process.pid, timeoutSeconds = 90 }) {
  if (platform === "win32") {
    const installer = path.join(target.directory, `${APP_NAME}.Setup.${version}.exe`);
    if (!fs.existsSync(installer)) throw new Error("준비된 설치 파일이 없습니다.");
    return runDetached(installer, ["--updated", "/S", "--force-run"]);
  }
  const next = path.join(target.directory, "next", `${APP_NAME}.app`);
  if (!fs.existsSync(next)) throw new Error("준비된 새 앱이 없습니다.");
  return runDetached("/bin/sh", ["-c", MAC_SWAP_SCRIPT, "sh", String(pid), target.app, next, path.join(target.directory, "previous.app"), path.join(target.directory, "launched"), String(timeoutSeconds)]);
}

// 새 버전의 서버가 뜨지 않을 때 되돌릴 이전 앱이 있는지(macOS만).
function hasPrevious(target) {
  return Boolean(target) && fs.existsSync(path.join(target.directory, "previous.app"));
}

// 보관한 이전 앱으로 되돌리는 프로그램을 띄운다. 부른 쪽은 바로 앱을 끝내야 한다.
function launchRevert({ target, pid = process.pid }) {
  return runDetached("/bin/sh", ["-c", MAC_SWAP_SCRIPT, "sh", String(pid), target.app, path.join(target.directory, "previous.app"), path.join(target.directory, "failed.app"), "", "0"]);
}

// 앱을 켤 때 지난 업데이트의 흔적을 정리한다. 막 새 버전으로 바뀐 직후면 true이고, 서버가 뜬 뒤 finishUpdate로 마무리한다.
function settleOnStart(dataDir, target, version) {
  const pending = readPending(dataDir);
  if (pending?.to === version) { if (target) markLaunched(target); return true; }
  if (pending) finishUpdate(dataDir, target, "새 버전으로 바꾸지 못해 이전 버전을 그대로 씁니다.");
  else if (target) try { fs.rmSync(target.directory, { recursive: true, force: true }); } catch { /* 다음에 지운다. */ }
  return false;
}

// 새 버전이 켜졌음을 교체 프로그램에 알린다.
function markLaunched(target) {
  try { fs.writeFileSync(path.join(target.directory, "launched"), ""); } catch { /* 준비 폴더가 없으면 업데이트 직후가 아니다. */ }
}

module.exports = { UPDATE_EXIT_CODE, findUpdateTarget, readPending, writePending, finishUpdate, launchUpdate, hasPrevious, launchRevert, settleOnStart };
