const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// 데스크톱 앱의 실행 모드와 로컬 WAM 서버 설정(#156). 비밀 값은 저장하지 않는다.
const MODE_FILE = "desktop-mode.json";
const LOCAL_FILE = "local-node.json";
const KEEP_AWAKE_FILE = "keep-awake.json";
const DEFAULT_PORT = 4317;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

// 저장된 모드("local" | "remote"). 없으면 null(첫 실행).
function readSavedMode(userDataDir) {
  const mode = readJson(path.join(userDataDir, MODE_FILE))?.mode;
  return mode === "local" || mode === "remote" ? mode : null;
}

function saveMode(userDataDir, mode) {
  if (mode !== "local" && mode !== "remote") throw new Error("알 수 없는 실행 모드입니다.");
  writeJson(path.join(userDataDir, MODE_FILE), { mode });
}

// Tailscale(100.64.0.0/10) → 사설망 IPv4 순서로 이 PC의 접속 주소 후보를 만든다.
function detectAddresses(interfaces = os.networkInterfaces()) {
  const tailnet = [];
  const lan = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      if (entry.internal) continue;
      const [a, b] = entry.address.split(".").map(Number);
      if (a === 100 && b >= 64 && b <= 127) tailnet.push(entry.address);
      else if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) lan.push(entry.address);
    }
  }
  return [...tailnet, ...lan];
}

// 창에서 받은 로컬 서버 설정을 검증해 서버 실행 값으로 만든다. 외부 접속은 Tailscale·사설망 주소만 허용한다.
function normalizeLocalConfig(input, userDataDir) {
  const port = Number(input?.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("포트는 1024~65535 사이 숫자여야 합니다.");
  const allowNetwork = input?.allowNetwork === true;
  let address = "127.0.0.1";
  if (allowNetwork) {
    address = String(input?.address ?? "").trim();
    const [a, b] = address.split(".").map(Number);
    const privateAddress = /^\d+\.\d+\.\d+\.\d+$/.test(address) && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
    if (!privateAddress) throw new Error("다른 컴퓨터 접속은 Tailscale(100.x) 또는 사설망 IPv4 주소만 쓸 수 있습니다.");
  }
  return {
    host: allowNetwork ? "0.0.0.0" : "127.0.0.1",
    port,
    publicUrl: `http://${address}:${port}`,
    dataDir: path.join(userDataDir, "data"),
  };
}

function readLocalConfig(userDataDir) {
  const saved = readJson(path.join(userDataDir, LOCAL_FILE));
  if (!saved || typeof saved.publicUrl !== "string" || !Number.isInteger(saved.port)) return null;
  // 데이터 폴더는 저장하지 않고 항상 userData 기준으로 계산해, 경로가 바뀌어도 데이터가 따로 놀지 않게 한다.
  return { host: saved.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1", port: saved.port, publicUrl: saved.publicUrl, dataDir: path.join(userDataDir, "data") };
}

function saveLocalConfig(userDataDir, config) {
  writeJson(path.join(userDataDir, LOCAL_FILE), { host: config.host, port: config.port, publicUrl: config.publicUrl });
}

// 절전 방지를 켜 두었는지. 배터리를 쓰므로 기본은 꺼짐이다(#175).
function readKeepAwake(userDataDir) {
  return readJson(path.join(userDataDir, KEEP_AWAKE_FILE))?.enabled === true;
}

function saveKeepAwake(userDataDir, enabled) {
  writeJson(path.join(userDataDir, KEEP_AWAKE_FILE), { enabled: enabled === true });
}

// Windows·macOS 설치 파일에 함께 넣은 Node(없으면 null). 네이티브 모듈과 같은 Node 버전이다.
function bundledNode(resourcesPath, platform = process.platform) {
  if (!["win32", "darwin"].includes(platform) || !resourcesPath) return null;
  const candidate = path.join(resourcesPath, "node", platform === "win32" ? "node.exe" : "node");
  return fs.existsSync(candidate) ? candidate : null;
}

const SHELL_PATH_MARK = "__WAM_PATH__";

// 셸 시작 파일이 출력한 다른 글자 사이에서 표시로 감싼 PATH만 꺼낸다.
function parseShellPath(output) {
  return String(output).split(SHELL_PATH_MARK)[1]?.trim() ?? "";
}

// 로그인 셸이 쓰는 PATH를 읽는다. 셸이 느리거나 실패하면 빈 값을 돌려줘 기본 폴더만 쓴다(#142).
function readLoginShellPath(shell = process.env.SHELL || "/bin/zsh") {
  return new Promise((resolve) => {
    const child = execFile(shell, ["-ilc", `printf '${SHELL_PATH_MARK}%s${SHELL_PATH_MARK}' "$PATH"`], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" }, (_error, stdout) => resolve(parseShellPath(stdout)));
    child.stdin?.end();
  });
}

// Finder에서 켠 macOS 앱은 PATH가 짧고 언어 설정이 없어 tmux·CLI를 찾지 못하고 한글이 깨진다. 터미널과 같은 값을 만든다(#142).
function macLaunchEnvironment(env, shellPath, homeDir) {
  const directories = [...shellPath.split(":"), "/opt/homebrew/bin", "/usr/local/bin", path.posix.join(homeDir, ".local/bin"), ...(env.PATH || "").split(":")];
  return {
    PATH: [...new Set(directories.filter((directory) => directory.startsWith("/")))].join(":"),
    ...(env.LC_ALL || env.LC_CTYPE || env.LANG ? {} : { LANG: "en_US.UTF-8" }),
  };
}

// PATH에서 실행할 수 있는 명령을 찾는다(없으면 null).
function findCommand(command, searchPath) {
  for (const directory of (searchPath || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* 다음 폴더를 본다. */ }
  }
  return null;
}

module.exports = { DEFAULT_PORT, readSavedMode, saveMode, detectAddresses, normalizeLocalConfig, readLocalConfig, saveLocalConfig, readKeepAwake, saveKeepAwake, bundledNode, parseShellPath, readLoginShellPath, macLaunchEnvironment, findCommand };
