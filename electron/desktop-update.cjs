const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// Electron의 fs는 app.asar를 폴더로 취급해 이전 버전 폴더를 지우지 못한다. 지울 때는 원래 fs를 쓴다(#179).
const { rmSync } = (() => { try { return require("original-fs"); } catch { return fs; } })();

// 데스크톱 앱이 스스로 새 버전으로 바뀌는 과정(#148). 내려받기와 검사는 서버(self-update.ts)가 끝내 둔다.
// 서버가 "새 버전으로 바꿔 달라"고 앱에 알리는 종료 코드. update-swap.ts의 값과 같다.
const UPDATE_EXIT_CODE = 75;
const APP_NAME = "web-agent-manager";

function canWrite(directory) {
  const probe = path.join(directory, `.wam-write-${process.pid}`);
  try { fs.writeFileSync(probe, ""); fs.rmSync(probe, { force: true }); return true; } catch { return false; }
}

// 같은 자리에 있는 파일이 켤 때의 그 파일인지 견줄 때 쓴다.
function fileId(file) { try { const { dev, ino } = fs.statSync(file); return `${dev}:${ino}`; } catch { return ""; } }

// 이 앱이 스스로 교체할 수 있으면 바꿀 대상과 준비 폴더를 알려준다. 없으면 null이고 화면은 설치 파일 링크만 보인다.
function findUpdateTarget({ platform = process.platform, packaged, execPath, dataDir, appImage = process.env.APPIMAGE, appDir = process.env.APPDIR }) {
  if (!packaged) return null;
  if (platform === "win32") {
    const directory = path.dirname(execPath);
    // 모든 사용자용으로 설치해 쓸 수 없는 폴더면 관리자 권한이 필요하다.
    if (!canWrite(directory)) return null;
    if (fs.existsSync(path.join(directory, `Uninstall ${APP_NAME}.exe`))) return { app: execPath, directory: path.join(dataDir, ".update", "desktop") };
    // 제거 프로그램이 없으면 zip을 푼 포터블이다. 이름만 바꿔 교체하도록 같은 디스크에 준비한다(#179).
    const node = path.join(directory, "resources", "node", "node.exe");
    return fs.existsSync(node) ? { app: execPath, directory: path.join(directory, `.${APP_NAME}-update`), portable: true, node } : null;
  }
  if (platform === "linux") {
    // AppImage는 파일 하나라 통째로 바꾼다(#380). deb는 관리자 권한이 필요해 새 설치 파일을 안내한다.
    // 다른 AppImage가 띄운 터미널에서 켜면 그 프로그램의 값을 물려받는다. 이 앱이 그 파일에서 풀린 것일 때만 자기 파일로 본다.
    if (!appImage || !appDir || !execPath.startsWith(`${path.resolve(appDir)}${path.sep}`)) return null;
    if (!fs.existsSync(appImage) || !canWrite(path.dirname(appImage))) return null;
    return { app: appImage, directory: path.join(path.dirname(appImage), `.${APP_NAME}-update`), appImage: true, file: fileId(appImage) };
  }
  if (platform !== "darwin") return null;
  const app = path.resolve(execPath, "../../..");
  // macOS가 임시 읽기 전용 위치로 옮겨 실행한 앱은 원래 위치를 알 수 없다.
  if (!app.endsWith(".app") || app.includes("/AppTranslocation/") || !canWrite(path.dirname(app)) || !canWrite(app)) return null;
  // 이름만 바꿔 교체하도록 앱과 같은 디스크에 둔다.
  return { app, directory: path.join(path.dirname(app), `.${APP_NAME}-update`) };
}

// 이 컴퓨터에서 만든 앱을 업데이트로 쓰려고 두는 폴더(#357). 데이터 폴더를 옮겨도 scripts/local-build.mjs가 같은 곳을 찾게 앱의 기본 폴더에 둔다.
const localBuildsDir = (userData) => path.join(userData, "local-builds");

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
  if (target) try { rmSync(target.directory, { recursive: true, force: true }); } catch { /* 다음에 지운다. */ }
}

// 앱이 완전히 꺼진 뒤 폴더 이름을 바꿔 교체하고 다시 켠다. 새 앱이 켜졌다는 표시가 없으면 이전 앱으로 되돌린다.
const SWAP_SCRIPT = `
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

// 리눅스에는 macOS의 open이 없어, 같은 이름으로 앱 파일을 직접 켠다.
const LINUX_OPEN = `
open() { [ -x "$2" ] || return 1; "$2" >/dev/null 2>&1 & }
`;

// 켜져 있는 AppImage가 넣은 값에서 곧 사라질 임시 폴더를 뺀다. 새 앱은 자기 폴더를 다시 넣는다.
function withoutAppDir(env = process.env) {
  if (!env.APPDIR) return env;
  const { APPDIR: mounted, APPIMAGE: _file, ARGV0: _name, ...rest } = env;
  return Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, value.includes(mounted) ? value.split(":").filter((item) => !item.startsWith(mounted)).join(":") : value]).filter(([, value]) => value !== ""));
}

const swapScript = (target) => (target.appImage ? LINUX_OPEN : "") + SWAP_SCRIPT;
// 준비 폴더에서 앱이나 이전 앱을 부르는 이름.
const appFile = (target, name) => path.join(target.directory, `${name}${target.appImage ? ".AppImage" : ".app"}`);

function runDetached(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, env: withoutAppDir() });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

// 포터블 교체 프로그램과 node.exe를 준비 폴더로 복사해 띄운다. 앱 폴더의 것을 그대로 쓰면 실행 중이라 바꿀 수 없다.
async function launchPortableSwap(target, pid, options) {
  const tools = path.join(target.directory, "swap");
  fs.mkdirSync(tools, { recursive: true });
  const node = path.join(tools, "node.exe");
  fs.copyFileSync(target.node, node);
  fs.writeFileSync(path.join(tools, "swap.cjs"), fs.readFileSync(path.join(__dirname, "portable-swap.cjs")));
  const settings = path.join(tools, "options.json");
  fs.writeFileSync(settings, JSON.stringify({ pid, directory: path.dirname(target.app), exe: path.basename(target.app), ...options }));
  return runDetached(node, [path.join(tools, "swap.cjs"), settings]);
}

// 준비된 새 버전으로 바꾸는 프로그램을 띄운다. 부른 쪽은 바로 앱을 끝내야 한다.
async function launchUpdate({ platform = process.platform, target, version, pid = process.pid, timeoutSeconds = 90, logFile = "" }) {
  if (target.portable) {
    const next = path.join(target.directory, "next");
    if (!fs.existsSync(path.join(next, path.basename(target.app)))) throw new Error("준비된 새 앱이 없습니다.");
    return launchPortableSwap(target, pid, { next, previous: path.join(target.directory, "previous"), launched: path.join(target.directory, "launched"), timeoutSeconds, logFile });
  }
  if (platform === "win32") {
    const installer = path.join(target.directory, `${APP_NAME}.Setup.${version}.exe`);
    if (!fs.existsSync(installer)) throw new Error("준비된 설치 파일이 없습니다.");
    return runDetached(installer, ["--updated", "/S", "--force-run"]);
  }
  const next = appFile(target, path.join("next", APP_NAME));
  if (!fs.existsSync(next)) throw new Error("준비된 새 앱이 없습니다.");
  // 켜 둔 사이 사용자가 같은 자리에 둔 다른 파일을 지우지 않는다.
  if (target.file && fileId(target.app) !== target.file) throw new Error("앱을 켠 뒤 앱 파일이 바뀌어 업데이트하지 않았습니다. 앱을 껐다가 다시 켜 주세요.");
  return runDetached("/bin/sh", ["-c", swapScript(target), "sh", String(pid), target.app, next, appFile(target, "previous"), path.join(target.directory, "launched"), String(timeoutSeconds)]);
}

// 새 버전의 서버가 뜨지 않을 때 되돌릴 이전 앱이 있는지(macOS, Windows 포터블, AppImage).
function hasPrevious(target) {
  return Boolean(target) && fs.existsSync(target.portable ? path.join(target.directory, "previous", path.basename(target.app)) : appFile(target, "previous"));
}

// 보관한 이전 앱으로 되돌리는 프로그램을 띄운다. 부른 쪽은 바로 앱을 끝내야 한다.
function launchRevert({ target, pid = process.pid }) {
  if (target.portable) return launchPortableSwap(target, pid, { next: path.join(target.directory, "previous"), previous: path.join(target.directory, "failed"), launched: "", timeoutSeconds: 0 });
  return runDetached("/bin/sh", ["-c", swapScript(target), "sh", String(pid), target.app, appFile(target, "previous"), appFile(target, "failed"), "", "0"]);
}

// 앱을 켤 때 지난 업데이트의 흔적을 정리한다. 막 새 버전으로 바뀐 직후면 true이고, 서버가 뜬 뒤 finishUpdate로 마무리한다.
function settleOnStart(dataDir, target, version) {
  const pending = readPending(dataDir);
  if (pending?.to === version) { if (target) markLaunched(target); return true; }
  if (pending) finishUpdate(dataDir, target, "새 버전으로 바꾸지 못해 이전 버전을 그대로 씁니다.");
  else if (target) try { rmSync(target.directory, { recursive: true, force: true }); } catch { /* 다음에 지운다. */ }
  return false;
}

// 새 버전이 켜졌음을 교체 프로그램에 알린다.
function markLaunched(target) {
  try { fs.writeFileSync(path.join(target.directory, "launched"), ""); } catch { /* 준비 폴더가 없으면 업데이트 직후가 아니다. */ }
}

module.exports = { UPDATE_EXIT_CODE, findUpdateTarget, readPending, writePending, finishUpdate, launchUpdate, hasPrevious, launchRevert, settleOnStart, localBuildsDir, withoutAppDir };
