const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, powerSaveBlocker, session, shell, Tray } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const { randomInt } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { appendCapped, readTail, createAppLog } = require("./app-log.cjs");
const { normalizeServerUrl, isUnencryptedPublic, readSavedServer, saveServer, readOpensMain, saveOpensMain, probeServer } = require("./connection.cjs");
const { UPDATE_EXIT_CODE, findUpdateTarget, readPending, writePending, finishUpdate, launchUpdate, hasPrevious, launchRevert, settleOnStart, localBuildsDir } = require("./desktop-update.cjs");
const { applyMainRoutes, routeKey } = require("./main-route.cjs");
const { buildReport, issueUrl, logDates } = require("./problem-report.cjs");
const { ensureTmuxFromTerminal } = require("./mac-tmux.cjs");
const { DEFAULT_PORT, readSavedMode, saveMode, detectAddresses, normalizeLocalConfig, readLocalConfig, saveLocalConfig, readKeepAwake, saveKeepAwake, bundledNode, readLoginShellPath, macLaunchEnvironment, findCommand } = require("./local-node.cjs");

let mainWindow = null;
let serverProcess = null;
let backendRoot = "";
// 이 PC에서 띄운 서버의 주소. 다른 WAM에 접속만 하는 앱이면 비어 있다.
let serverUrl = "";
// 접속한 다른 WAM(메인)의 주소.
let mainUrl = "";
// 이 PC의 서버를 켜 둔 채 창에는 메인 WAM을 여는 중인지(#300).
let opensMain = false;
// "local": 앱 안에서 서버 실행, "remote": 다른 WAM에 접속(#139), "choose": 첫 실행 선택 화면(#156).
let mode = "local";
let remoteMode = false;
// 저장된 로컬 서버 설정(Windows·macOS·선택형). null이면 Linux 기존 방식(임의 포트, 이 PC 전용)이다.
let localConfig = null;
let tray = null;
let quitting = false;
// 절전을 막고 있으면 그 요청 번호(#175).
let sleepBlocker = null;
// 첫 창을 만든 뒤인지. 그 전에 온 activate가 창을 하나 더 만들지 않게 한다.
let started = false;
let startHidden = process.argv.includes("--hidden");
// 스스로 교체할 수 있는 앱이면 바꿀 대상과 준비 폴더(#148).
let updateTarget = null;
// 방금 새 버전으로 바뀌어 서버가 뜨는지 확인하는 중인지.
let justUpdated = false;

const ENV_SERVER_URL = () => process.env.WEB_AGENT_MANAGER_SERVER_URL || process.env.MYAGENT_SERVER_URL || "";

// 시작 방식을 정한다. 환경변수가 우선이고, Windows·macOS(또는 DESKTOP_MODE=choose)는 첫 실행에 사용자가 고른 방식을 저장해 쓴다.
// Linux 기본은 예전처럼 앱 안의 로컬 서버다.
function resolveMode() {
  const forced = process.env.WEB_AGENT_MANAGER_DESKTOP_MODE;
  if (ENV_SERVER_URL() || forced === "remote") return "remote";
  if (forced === "local") return "local";
  if (usesChooser()) return readSavedMode(app.getPath("userData")) ?? "choose";
  return "local";
}

// 첫 실행 선택·트레이를 쓰는 설치본인지(Windows·macOS 또는 시험용 DESKTOP_MODE=choose).
function usesChooser() {
  return process.platform === "win32" || process.platform === "darwin" || process.env.WEB_AGENT_MANAGER_DESKTOP_MODE === "choose";
}

function setMode(next) {
  mode = next;
  remoteMode = next === "remote";
}

// 백엔드 루트를 찾는다. macOS는 node-pty가 app.asar 경로를 다시 바꿔 터미널을 못 띄우므로 asar 없이 묶어 개발 저장소와 같은 구조다(#144).
function resolveBackendRoot() {
  return app.isPackaged && process.platform !== "darwin" ? path.join(process.resourcesPath, "app.asar.unpacked") : path.resolve(__dirname, "..");
}

// 다른 로컬 프로세스의 고정 포트 선점 가능성을 줄인 데스크톱 전용 주소를 만든다.
function createLocalServerUrl() {
  return `http://127.0.0.1:${randomInt(20_000, 60_000)}`;
}

// 앱 창·상태 확인은 항상 이 PC 루프백으로 연다. 공개 주소(Tailscale 등)는 다른 컴퓨터 접속용이라 이 PC 안에서 안 닿을 수 있다(#156).
function localAppUrl(config) {
  return `http://127.0.0.1:${config.port}`;
}

// 창에 다른 WAM을 여는 중인지.
function viewsMain() {
  return remoteMode || opensMain;
}

// 창에 여는 WAM의 주소.
function viewedUrl() {
  return viewsMain() ? mainUrl : serverUrl;
}

// 다른 컴퓨터(메인 WAM)가 이 서버에 접속할 주소. 외부 접속을 허용하지 않았으면 앱 주소와 같다.
function publicServerUrl() {
  return localConfig?.publicUrl ?? serverUrl;
}

// 데스크톱 창 내부 이동을 앱 화면과 선택한 WAM 서버 origin으로 제한한다.
function isAllowedNavigation(url) {
  const withoutQuery = url.split(/[?#]/, 1)[0];
  if (["setup.html", "connect.html", "mode.html"].some((page) => withoutQuery === pathToFileURL(path.join(__dirname, page)).href)) return true;
  try {
    return new URL(url).origin === new URL(viewedUrl()).origin;
  } catch {
    return false;
  }
}

// 허용되지 않은 창 내부 이동을 막고 일반 웹 주소는 시스템 브라우저로 넘긴다.
function guardNavigation(event, url) {
  if (isAllowedNavigation(url)) return;
  event.preventDefault();
  if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
}

// 서버를 실행할 Node.js 경로. Windows·macOS 설치 파일은 함께 넣은 Node를 쓰고, 그 밖에는 시스템 Node를 찾는다.
function resolveNodeCommand() {
  if (process.env.WEB_AGENT_MANAGER_NODE || process.env.MYAGENT_NODE) {
    return process.env.WEB_AGENT_MANAGER_NODE || process.env.MYAGENT_NODE;
  }
  const bundled = bundledNode(process.resourcesPath);
  if (bundled) return bundled;
  const candidates = process.platform === "darwin"
    ? ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
    : process.platform === "win32" ? [] : ["/usr/local/bin/node", "/usr/bin/node"];
  return candidates.find((candidate) => fs.existsSync(candidate)) || "node";
}

function dataDir() {
  return localConfig?.dataDir ?? path.join(app.getPath("userData"), "data");
}

// 서버 자식 프로세스 출력을 Electron 사용자 데이터 로그에 이어 쓴다.
function appendServerLog(chunk) {
  appendCapped(path.join(app.getPath("userData"), "server.log"), String(chunk));
}

// 앱에서 난 문제를 app.log에 남긴다. 창에만 떴다 사라지던 시작·연결 실패도 나중에 볼 수 있다(#180).
let writeAppLog = null;
function appLog(level, scope, message) {
  writeAppLog ??= createAppLog(app.getPath("userData"));
  writeAppLog(level, scope, message);
}

// 처리하지 못한 예외를 기록만 한다. 오류 창 같은 기본 동작은 그대로 둔다.
process.on("uncaughtExceptionMonitor", (error, origin) => appLog("error", "app", `${origin}: ${error instanceof Error ? error.stack || error.message : String(error)}`));

// 로컬 web-agent-manager 서버가 응답할 때까지 제한 시간 동안 기다린다. Windows 첫 실행은 백신 검사로 느릴 수 있어 넉넉히 둔다.
async function waitForServer(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!serverProcess) return false;
    try {
      const response = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return true;
    } catch {
      // 서버 시작 중에는 연결 실패가 정상이다.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

// 같은 주소에 이미 다른 서버(예: 터미널로 설치한 WAM)가 떠 있으면 그 서버를 자기 것으로 착각하지 않도록 먼저 막는다.
async function assertPortFree() {
  try {
    await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(1500) });
  } catch {
    return;
  }
  throw new Error(`${serverUrl}을(를) 이미 다른 프로그램(예: 터미널로 설치한 WAM)이 쓰고 있습니다. 그 프로그램을 끄거나, 메뉴의 WAM → 시작 방식 변경에서 다른 포트를 고르세요.`);
}

// 패키지에 포함된 production 서버를 Node로 실행한다. 로컬 설정이 있으면 그 포트·접속 범위·주소를 쓴다.
function startLocalServer() {
  if (serverProcess || remoteMode) return;
  // Windows는 tmux 없이 동작한다. macOS는 없으면 채팅을 열 수 없으므로 서버를 띄우기 전에 알린다(#142).
  const tmux = process.platform === "darwin" ? findCommand("tmux", process.env.PATH) : null;
  if (process.platform === "darwin" && !tmux) throw new Error("tmux가 필요합니다. 터미널에서 brew install tmux를 실행한 뒤 다시 시작하세요.");
  const entry = path.join(backendRoot, "dist", "server", "src", "server", "index.js");
  if (!fs.existsSync(entry)) throw new Error(`web-agent-manager 서버 파일을 찾을 수 없습니다: ${entry}`);
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  // 채팅이 같은 네트워크의 기기에 접속할 수 있게 tmux를 터미널 앱으로 먼저 켠다. 서버 시작은 기다리게 하지 않는다(#206).
  if (tmux) {
    void ensureTmuxFromTerminal({ tmux, directory: app.getPath("userData") }).then((result) => {
      if (result === "started") appLog("info", "tmux", "터미널 앱으로 tmux를 켰습니다.");
      if (result === "failed") appLog("warn", "tmux", "터미널 앱으로 tmux를 켜지 못했습니다. 채팅은 열리지만 같은 네트워크의 기기에 접속하지 못할 수 있습니다.");
    }).catch((error) => appLog("warn", "tmux", error));
  }
  const child = spawn(resolveNodeCommand(), [entry], {
    cwd: backendRoot,
    env: {
      ...process.env,
      NODE_ENV: "production",
      WEB_AGENT_MANAGER_INSTALL_KIND: "desktop",
      WEB_AGENT_MANAGER_DESKTOP_UPDATE_DIR: updateTarget?.directory ?? "",
      WEB_AGENT_MANAGER_DESKTOP_PORTABLE: updateTarget?.portable ? "1" : "",
      WEB_AGENT_MANAGER_LOCAL_BUILDS_DIR: localBuildsDir(app.getPath("userData")),
      WEB_AGENT_MANAGER_HOST: localConfig?.host ?? "127.0.0.1",
      WEB_AGENT_MANAGER_PORT: String(localConfig?.port ?? new URL(serverUrl).port),
      WEB_AGENT_MANAGER_PUBLIC_URL: publicServerUrl(),
      WEB_AGENT_MANAGER_DATA_DIR: dataDir(),
      // 서버의 로그 화면과 연결된 메인이 앱 기록도 읽게 한다(#182).
      WEB_AGENT_MANAGER_APP_LOG_DIR: app.getPath("userData"),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  serverProcess = child;
  child.on("message", (message) => { if (serverProcess === child && message?.type === "main-routes") changeMainRoutes(message.routes); });
  child.stdout.on("data", appendServerLog);
  child.stderr.on("data", appendServerLog);
  child.once("error", (error) => appLog("error", "server", `서버 실행 실패: ${error.message}`));
  child.once("exit", (code) => {
    const stoppedItself = serverProcess === child;
    if (stoppedItself) serverProcess = null;
    if (!serverProcess && !quitting) changeMainRoutes([]);
    if (stoppedItself && !quitting && code !== UPDATE_EXIT_CODE) appLog("error", "server", `서버가 스스로 꺼졌습니다(종료 코드 ${code ?? "없음"}). 자세한 내용은 server.log에 있습니다.`);
    updateTray();
    if (stoppedItself && code === UPDATE_EXIT_CODE && !quitting) void applyUpdate();
  });
  updateTray();
}

// 메인까지의 직접 연결이 열리거나 끊기면 창의 접속을 옮기고, 화면에 실시간 연결을 다시 맺게 한다(#334).
// 다른 메인의 길만 바뀌었으면 보고 있는 화면은 건드리지 않는다.
let routeChange = Promise.resolve();
let currentRoutes = [];
function changeMainRoutes(routes) {
  routeChange = routeChange.then(async () => {
    const moved = routeKey(currentRoutes, viewedUrl()) !== routeKey(routes, viewedUrl());
    await applyMainRoutes(session.defaultSession, routes);
    currentRoutes = routes;
    appLog("info", "route", routes.length ? "메인을 직접 연결로 봅니다." : "메인을 원래 주소로 봅니다.");
    if (moved && viewsMain()) mainWindow?.webContents.send("web-agent-manager:route-changed");
  }).catch((error) => appLog("warn", "route", error));
}

// 서버가 새 버전을 준비하고 끝나면 앱을 바꾸고 다시 켠다. 바꾸지 못하면 이전 버전의 서버를 다시 띄운다(#148).
async function applyUpdate() {
  try {
    const pending = readPending(dataDir());
    if (!pending || !updateTarget) throw new Error("준비된 새 버전이 없습니다.");
    // 창을 숨겨 두고 쓰던 앱은 새 버전도 숨긴 채 켠다.
    writePending(dataDir(), { ...pending, hidden: !mainWindow?.isVisible() });
    await launchUpdate({ target: updateTarget, version: pending.to, logFile: path.join(app.getPath("userData"), "app.log") });
    quitting = true;
    app.quit();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appLog("error", "update", `업데이트 실패: ${message}`);
    try { finishUpdate(dataDir(), updateTarget, message); } catch { /* 서버를 다시 띄우는 것이 먼저다. */ }
    try { startLocalServer(); await loadInitialPage(); }
    catch (failure) { await dialog.showMessageBox({ type: "error", title: "web-agent-manager 시작 실패", message: failure instanceof Error ? failure.message : String(failure) }); }
  }
}

// 새 버전의 서버가 뜨지 않으면 이전 버전으로 되돌릴지 묻는다. 되돌리기로 했으면 true.
async function offerRevert(message) {
  if (!justUpdated || !hasPrevious(updateTarget)) return false;
  appLog("error", "update", `새 버전 v${app.getVersion()}을(를) 시작하지 못했습니다: ${message}`);
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: "error", title: "새 버전 시작 실패", message: `새 버전을 시작하지 못했습니다.\n${message}`,
    buttons: ["이전 버전으로 되돌리기", "그대로 두기"], defaultId: 0, cancelId: 1,
  });
  if (response !== 0) return false;
  stopLocalServer();
  await launchRevert({ target: updateTarget });
  finishUpdate(dataDir(), null, "새 버전이 시작되지 않아 이전 버전으로 되돌렸습니다.");
  quitting = true;
  app.quit();
  return true;
}

// 로컬 서버를 끈다. Windows는 Volta 등 대리 실행 파일이 실제 node를 자식으로 띄우므로 프로세스 트리째 끈다(대리만 끄면 서버가 포트를 잡은 채 남는다).
function stopLocalServer() {
  if (!serverProcess) return;
  const child = serverProcess;
  serverProcess = null;
  if (process.platform === "win32" && child.pid) {
    const result = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
    if (result.status === 0) return;
  }
  child.kill();
}

// 방금 끈 서버가 포트를 놓을 때까지 잠깐 기다린다. 같은 포트로 다시 시작할 때 "이미 사용 중"으로 오인하지 않게 한다.
async function waitUntilStopped(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { await fetch(`${url}/health`, { signal: AbortSignal.timeout(500) }); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// 최초 사용자 생성 여부를 서버의 공개 상태 API로 확인한다.
async function setupRequired() {
  const response = await fetch(`${serverUrl}/api/auth/setup-status`);
  if (!response.ok) throw new Error("초기 설정 상태를 확인하지 못했습니다.");
  return Boolean((await response.json()).setupRequired);
}

// 관리자 생성 스크립트를 민감 값을 출력하지 않고 실행한다.
function createAdmin(username, password) {
  return new Promise((resolve, reject) => {
    const entry = path.join(backendRoot, "dist", "server", "scripts", "create-admin.js");
    const child = spawn(resolveNodeCommand(), [entry], {
      cwd: backendRoot,
      env: {
        ...process.env,
        WEB_AGENT_MANAGER_DATA_DIR: dataDir(),
        WEB_AGENT_MANAGER_ADMIN_USERNAME: username,
        WEB_AGENT_MANAGER_ADMIN_PASSWORD: password,
      },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let errorText = "";
    child.stderr.on("data", (chunk) => {
      errorText += String(chunk);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(errorText.trim() || "관리자 계정을 만들지 못했습니다."));
    });
  });
}

// 데스크톱 시작 시 설치된 Claude·Codex의 스킬과 MCP 연결을 자동 보정한다.
function installAgentIntegrations() {
  if (remoteMode) return Promise.resolve();
  return new Promise((resolve) => {
    const entry = path.join(backendRoot, "dist", "server", "scripts", "install-agent-integrations.js");
    if (!fs.existsSync(entry)) {
      resolve();
      return;
    }
    const child = spawn(resolveNodeCommand(), [entry], {
      cwd: backendRoot,
      env: {
        ...process.env,
        WEB_AGENT_MANAGER_DATA_DIR: dataDir(),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.on("data", appendServerLog);
    child.stderr.on("data", appendServerLog);
    child.once("error", () => resolve());
    child.once("exit", () => resolve());
  });
}

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// 창만 숨기고 앱은 트레이(macOS는 메뉴 막대)에서 계속 돌린다(#174).
function hideWindow() {
  if (!mainWindow) return;
  if (process.platform === "darwin" && mainWindow.isFullScreen()) {
    // 전체 화면인 창을 바로 숨기면 검은 화면이 남으므로 먼저 빠져나온다.
    mainWindow.once("leave-full-screen", () => mainWindow?.hide());
    mainWindow.setFullScreen(false);
  } else {
    mainWindow.hide();
  }
  noticeStillRunning();
}

// 처음 창을 닫았을 때 한 번만 앱이 꺼진 것이 아님을 알린다(#174).
function noticeStillRunning() {
  const marker = path.join(app.getPath("userData"), "background-notice-shown");
  if (fs.existsSync(marker)) return;
  try { fs.writeFileSync(marker, ""); } catch { return; }
  const place = process.platform === "darwin" ? "화면 위쪽 메뉴 막대" : "작업 표시줄 오른쪽 트레이(숨겨진 아이콘 ^ 안에 있을 수 있음)";
  void dialog.showMessageBox({
    type: "info", title: "web-agent-manager", message: "창을 닫아도 계속 실행됩니다.",
    detail: `${place}의 WAM 아이콘에서 다시 열거나 완전히 종료할 수 있습니다.`, buttons: ["확인"],
  });
}

// WAM 화면이 쓰는 권한만 준다. 기본값은 카메라·마이크·위치까지 묻지 않고 모두 허용한다(#303).
const PAGE_PERMISSIONS = new Set(["notifications", "clipboard-sanitized-write", "fullscreen"]);
function limitPagePermissions(session) {
  const allowed = (permission, url) => {
    try { return PAGE_PERMISSIONS.has(permission) && new URL(url).origin === new URL(viewedUrl()).origin; } catch { return false; }
  };
  session.setPermissionRequestHandler((_contents, permission, done, details) => done(allowed(permission, details.requestingUrl)));
  session.setPermissionCheckHandler((_contents, permission, origin) => allowed(permission, origin));
}

// 외부 탐색을 막은 데스크톱 창에서 WAM UI만 연다.
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 360,
    minHeight: 640,
    show: false,
    backgroundColor: "#f3f5f2",
    icon: path.join(__dirname, "icon.png"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.cjs"),
    },
  });
  limitPagePermissions(mainWindow.webContents.session);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => { if (details.reason !== "clean-exit") appLog("error", "window", `화면이 꺼졌습니다: ${details.reason}(${details.exitCode})`); });
  mainWindow.webContents.on("will-navigate", guardNavigation);
  mainWindow.webContents.on("will-redirect", guardNavigation);
  // 중계 모드에서 서버가 꺼졌거나 네트워크가 끊겨 화면을 못 열면 연결 화면으로 돌아간다(-3은 사용자 이동에 따른 취소).
  mainWindow.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!viewsMain() || !isMainFrame || code === -3 || !mainUrl || !url.startsWith(mainUrl)) return;
    void showConnectPage(`${mainUrl}에 연결할 수 없습니다(${description}). 서버 상태를 확인하거나 다른 주소를 입력하세요.`, mainUrl);
  });
  // 트레이가 있으면 창을 닫아도 끄지 않고 숨긴다(#156, #174). 트레이의 "종료"로 끝낸다.
  mainWindow.on("close", (event) => {
    if (tray && !quitting) {
      event.preventDefault();
      hideWindow();
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  mainWindow.once("ready-to-show", () => { if (!startHidden) mainWindow?.show(); });
}

// 중계 모드 연결 화면을 연다. 직전 오류와 입력하던 주소를 함께 보여준다.
async function showConnectPage(error = "", url = mainUrl) {
  if (error) appLog("warn", "connect", `${url || "주소 없음"}: ${error}`);
  mainUrl = url || "";
  refreshMenus();
  await mainWindow.loadFile(path.join(__dirname, "connect.html"), { query: { ...(url ? { url } : {}), ...(error ? { error } : {}), ...(remoteMode ? {} : { local: "1" }) } });
}

// 시작 방식 선택 화면을 연다(#156).
async function showModePage() {
  showWindow();
  await mainWindow.loadFile(path.join(__dirname, "mode.html"));
}

// 원격 WAM을 확인한 뒤 창에 연다. 초기 관리자가 없는 서버는 이 앱에서 만들 수 없으므로 안내만 한다.
// 확인하는 사이 이 컴퓨터의 WAM으로 돌아갔으면 열지 않고 false를 돌려준다.
async function openRemoteServer(url) {
  const { setupRequired: needsSetup } = await probeServer(url);
  if (needsSetup) throw new Error(`${url}에 아직 관리자 계정이 없습니다. 서버 컴퓨터에서 초기 설정(관리자 생성)을 먼저 마치세요.`);
  if (!viewsMain()) return false;
  mainUrl = url;
  refreshMenus();
  await mainWindow.loadURL(mainUrl);
  // 여는 사이에 이 컴퓨터의 WAM으로 바꿨으면 그 선택을 덮어쓰지 않는다.
  return viewsMain();
}

// 이 PC의 서버를 켜 둔 채 창에 메인 WAM을 연다. 접속한 적이 없거나 닿지 않으면 연결 화면을 연다(#300).
async function openMain() {
  opensMain = true;
  showWindow();
  const saved = readSavedServer(app.getPath("userData"));
  if (!saved) return showConnectPage();
  try { if (await openRemoteServer(saved)) saveOpensMain(app.getPath("userData"), true); }
  catch (error) { if (opensMain) await showConnectPage(error instanceof Error ? error.message : String(error), saved); }
}

// 창을 이 컴퓨터의 WAM으로 되돌린다. 접속했던 메인 주소는 남겨 둔다(#300).
async function openThisComputer() {
  // 서버가 꺼져 있으면 여기서 오류가 나고, 보던 화면은 그대로 둔다.
  const needsSetup = await setupRequired();
  opensMain = false;
  saveOpensMain(app.getPath("userData"), false);
  refreshMenus();
  showWindow();
  if (needsSetup) await mainWindow.loadFile(path.join(__dirname, "setup.html"));
  else await mainWindow.loadURL(serverUrl);
}

// 서버를 켜 둔 앱에서 창에 무엇을 볼지 고르는 메뉴 항목
function viewItems() {
  if (mode !== "local") return [];
  const report = (error) => {
    const message = error instanceof Error ? error.message : String(error);
    appLog("error", "window", `화면을 열지 못했습니다: ${message}`);
    refreshMenus();
    void dialog.showMessageBox(mainWindow, { type: "error", title: "web-agent-manager", message: "화면을 열지 못했습니다.", detail: message });
  };
  return [
    { label: "이 컴퓨터의 WAM 보기", type: "radio", checked: !opensMain, click: () => { if (mainWindow) openThisComputer().catch(report); } },
    { label: "메인 WAM 보기(이 컴퓨터의 서버는 계속 실행)", type: "radio", checked: opensMain, click: () => { if (mainWindow) openMain().catch(report); } },
    { type: "separator" },
  ];
}

// 창에 연 WAM이 바뀌면 앱 메뉴와 트레이를 함께 맞춘다.
function refreshMenus() {
  installMenu();
  updateTray();
}

// 중계 모드 시작: 환경변수 주소 → 저장된 주소 순서로 접속하고, 없거나 실패하면 연결 화면을 연다.
async function loadRemoteStartPage() {
  const fromEnv = ENV_SERVER_URL();
  let target = null;
  try { target = fromEnv ? normalizeServerUrl(fromEnv) : readSavedServer(app.getPath("userData")); }
  catch (error) { return showConnectPage(error instanceof Error ? error.message : String(error), fromEnv); }
  if (!target) return showConnectPage();
  try { await openRemoteServer(target); }
  catch (error) { await showConnectPage(error instanceof Error ? error.message : String(error), target); }
}

// macOS 앱 메뉴. ⌘Q를 눌러도 작업이 멈추지 않게 창만 닫고, 완전히 끄는 항목을 따로 둔다(#174).
// 종료 요청(before-quit)은 막지 않는다. 막으면 컴퓨터 끄기와 로그아웃이 멈춘다.
function macAppMenu() {
  if (!staysInBackground()) return { role: "appMenu" };
  return {
    label: app.name,
    submenu: [
      { role: "about" },
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { label: "창 닫기(계속 실행)", accelerator: "Command+Q", click: hideWindow },
      { label: remoteMode ? "완전히 종료" : "완전히 종료(서버도 멈춤)", click: () => { quitting = true; app.quit(); } },
    ],
  };
}

// 신고 내용을 확인하고 고치는 창을 연다. 서버가 켜지지 않아도 쓸 수 있게 앱에 든 화면을 쓴다(#181).
let reportWindow = null;
function openReportWindow() {
  if (reportWindow) return reportWindow.focus();
  reportWindow = new BrowserWindow({
    width: 760, height: 720, minWidth: 360, minHeight: 420, title: "문제 신고", backgroundColor: "#f3f5f2", icon: path.join(__dirname, "icon.png"),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, "preload.cjs") },
  });
  reportWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  reportWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  reportWindow.on("closed", () => { reportWindow = null; });
  void reportWindow.loadFile(path.join(__dirname, "report.html"));
}

// 메뉴. 중계 모드는 연결 서버 변경, 선택형 설치본은 시작 방식 변경·로그 폴더를 둔다.
function installMenu() {
  const wamItems = [
    ...viewItems(),
    ...(viewsMain() ? [{ label: "연결 서버 변경…", click: () => { if (mainWindow) void showConnectPage("", mainUrl); } }] : []),
    ...(usesChooser() ? [{ label: "시작 방식 변경…", click: () => { if (mainWindow) void showModePage(); } }] : []),
    { label: "로그 폴더 열기", click: () => { void shell.openPath(app.getPath("userData")); } },
    { label: "문제 신고…", click: openReportWindow },
  ];
  const template = [
    ...(process.platform === "darwin" ? [macAppMenu()] : []),
    { label: remoteMode ? "연결" : "WAM", submenu: wamItems },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 창을 닫아도 트레이에 남는지. 선택형 설치본에서 시작 방식을 고른 뒤부터다(#156, #174).
function staysInBackground() {
  return usesChooser() && mode !== "choose";
}

// 이 PC에서 WAM을 돌리는 동안만, 사용자가 켜 두었으면 절전을 막는다. 화면은 평소처럼 꺼진다(#175).
function applyKeepAwake() {
  const wanted = staysInBackground() && mode === "local" && readKeepAwake(app.getPath("userData"));
  if (wanted && sleepBlocker === null) sleepBlocker = powerSaveBlocker.start("prevent-app-suspension");
  if (!wanted && sleepBlocker !== null) {
    powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = null;
  }
}

// 트레이 아이콘과 메뉴, 절전 방지를 지금 상태에 맞춘다.
function updateTray() {
  applyKeepAwake();
  if (!staysInBackground()) {
    tray?.destroy();
    tray = null;
    return;
  }
  if (!tray) {
    const icon = nativeImage.createFromPath(path.join(__dirname, "tray.png"));
    // macOS 메뉴 막대는 18px 높이이고, 누르면 메뉴가 열리므로 창을 함께 띄우지 않는다.
    tray = new Tray(process.platform === "darwin" ? icon.resize({ width: 18, height: 18 }) : icon);
    if (process.platform !== "darwin") tray.on("click", showWindow);
  }
  const address = remoteMode ? mainUrl : publicServerUrl();
  const state = remoteMode ? mainUrl || "연결 안 됨" : serverProcess ? publicServerUrl() : "서버 중지됨";
  tray.setToolTip(`web-agent-manager — ${state}`);
  const openAtLogin = app.getLoginItemSettings({ args: ["--hidden"] }).openAtLogin;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "WAM 열기", click: showWindow },
    { label: address ? `접속 주소 복사 (${address})` : "접속 주소 복사", enabled: Boolean(address), click: () => clipboard.writeText(address) },
    { type: "separator" },
    ...viewItems(),
    ...(remoteMode ? [] : [{ label: "절전 방지(화면은 꺼짐)", type: "checkbox", checked: sleepBlocker !== null, click: (item) => { saveKeepAwake(app.getPath("userData"), item.checked); updateTray(); } }]),
    { label: "로그온 시 자동 시작", type: "checkbox", checked: openAtLogin, click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, args: ["--hidden"] }); updateTray(); } },
    { label: "로그 폴더 열기", click: () => { void shell.openPath(app.getPath("userData")); } },
    { label: "문제 신고…", click: openReportWindow },
    { type: "separator" },
    { label: remoteMode ? "종료" : "종료(서버도 멈춤)", click: () => { quitting = true; app.quit(); } },
  ]));
}

const INTEGRATION_WAIT_MS = 1_500;

// 서버가 켜질 때까지 앱이 멈춘 것처럼 보이지 않게 시작 안내를 먼저 띄운다(#192).
async function showLoadingPage() {
  if (mode !== "choose") await mainWindow.loadFile(path.join(__dirname, "loading.html"));
}

// 서버·초기 설정 상태에 맞는 화면을 데스크톱 창에 표시한다.
async function loadInitialPage() {
  if (mode === "choose") return showModePage();
  if (remoteMode) return loadRemoteStartPage();
  const ready = await waitForServer();
  if (!ready) {
    throw new Error(`web-agent-manager 서버가 시작되지 않았습니다. 로그: ${path.join(app.getPath("userData"), "server.log")}`);
  }
  if (justUpdated) { finishUpdate(dataDir(), updateTarget, null); justUpdated = false; }
  updateTray();
  // 연동 확인은 CLI를 실행해 오래 걸릴 수 있다. 화면을 먼저 열고 확인은 뒤에서 마친다(#192).
  await Promise.race([installAgentIntegrations(), new Promise((resolve) => setTimeout(resolve, INTEGRATION_WAIT_MS))]);
  if (await setupRequired()) await mainWindow.loadFile(path.join(__dirname, "setup.html"));
  else if (opensMain) await loadRemoteStartPage();
  else await mainWindow.loadURL(serverUrl);
}

// 앱에 든 화면이 부른 요청만 처리한다. 같은 창에 열리는 WAM 웹 화면은 앱 설정을 바꿀 수 없다(#176).
function handleFrom(page, channel, handler) {
  ipcMain.handle(channel, (event, input) => {
    const frame = event.senderFrame;
    let file = "";
    try { file = fileURLToPath(new URL(frame.url)); } catch { /* 앱 파일이 아닌 화면 */ }
    if (!frame || frame.parent || file !== path.join(__dirname, page)) throw new Error("이 화면에서는 사용할 수 없는 기능입니다.");
    return handler(event, input);
  });
}

// 보고 있는 WAM의 화면에만 이 앱이 켠 서버의 포트를 알려 준다. 켠 서버가 없으면 0이다.
ipcMain.handle("web-agent-manager:server-port", ({ senderFrame }) => {
  const viewed = viewedUrl();
  if (!serverProcess || !viewed || !senderFrame || senderFrame.parent || new URL(senderFrame.url).origin !== new URL(viewed).origin) return 0;
  return Number(localConfig?.port ?? new URL(serverUrl).port);
});

handleFrom("connect.html", "web-agent-manager:inspect-server-url", (_event, input) => {
  const normalized = normalizeServerUrl(input);
  return { normalized, insecure: isUnencryptedPublic(normalized) };
});

// 연결 화면에서 입력한 주소를 확인·저장하고 접속한다. 성공한 주소만 저장한다.
handleFrom("connect.html", "web-agent-manager:connect-server", async (_event, input) => {
  const url = normalizeServerUrl(input);
  let opened = false;
  try { opened = await openRemoteServer(url); } catch (error) { appLog("warn", "connect", `${url}: ${error.message}`); throw error; }
  if (opened) {
    saveServer(app.getPath("userData"), url);
    saveOpensMain(app.getPath("userData"), opensMain);
  }
  return { ok: true, serverUrl: url };
});

handleFrom("connect.html", "web-agent-manager:open-this-computer", async () => {
  if (remoteMode) throw new Error("이 앱은 다른 WAM에 접속만 합니다. 메뉴의 시작 방식 변경에서 이 PC에서 실행을 고르세요.");
  await openThisComputer();
  return { ok: true };
});

// 선택 화면 기본값: 저장된 포트와 이 PC의 Tailscale·사설망 주소 후보.
handleFrom("mode.html", "web-agent-manager:local-defaults", () => ({
  port: readLocalConfig(app.getPath("userData"))?.port ?? DEFAULT_PORT,
  addresses: detectAddresses(),
  running: Boolean(serverProcess),
}));

// "이 PC에서 WAM 실행"을 고르면 설정을 저장하고 서버를 띄운다. 포트가 이미 쓰이면 저장 전에 알린다.
handleFrom("mode.html", "web-agent-manager:choose-local", async (_event, input) => {
  if (!usesChooser()) throw new Error("이 설치본은 시작 방식을 바꿀 수 없습니다.");
  const next = normalizeLocalConfig(input, app.getPath("userData"));
  const previousUrl = serverProcess ? serverUrl : null;
  stopLocalServer();
  if (previousUrl) await waitUntilStopped(previousUrl);
  serverUrl = localAppUrl(next);
  try { await assertPortFree(); } catch (error) { appLog("error", "start", `시작 실패: ${error.message}`); throw error; }
  localConfig = next;
  saveLocalConfig(app.getPath("userData"), next);
  saveMode(app.getPath("userData"), "local");
  setMode("local");
  opensMain = false;
  saveOpensMain(app.getPath("userData"), false);
  updateTarget = findUpdateTarget({ packaged: app.isPackaged, execPath: process.execPath, dataDir: dataDir() });
  installMenu();
  startLocalServer();
  await loadInitialPage();
  return { ok: true, serverUrl };
});

// 켜져 있는 이 컴퓨터의 서버에서 이름까지 가린 신고 글을 받는다. 창과 같은 로그인을 쓰므로, 관리자로 로그인하지 않았으면 빈 글이다.
async function readServerReport() {
  if (!serverProcess) return "";
  try {
    const response = await session.defaultSession.fetch(`${serverUrl}/api/admin/problem-report`, { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(5000) });
    const report = response.ok ? (await response.json()).report : "";
    return typeof report === "string" ? report : "";
  } catch { return ""; }
}

// 이 컴퓨터의 기록으로 신고 글을 직접 만든다. 프로젝트 이름과 채팅 제목을 알 수 없어, 들어 있을 수 있는 값은 뺀다.
function buildLocalReport() {
  const folder = app.getPath("userData"); const logs = path.join(dataDir(), "logs");
  let files = [];
  try { files = fs.readdirSync(logs); } catch { /* 서버를 켠 적이 없으면 폴더가 없다. */ }
  // 서버가 어제 꺼졌어도 원인이 담기게 가장 최근 날짜의 기록을 쓴다.
  const recent = (kind) => { const [date] = logDates(files, kind); return date ? readTail(path.join(logs, `${kind}-${date}.log`)) : ""; };
  return buildReport({
    version: app.getVersion(), installKind: remoteMode ? "데스크톱 앱(다른 WAM에 접속)" : updateTarget?.portable ? "데스크톱 앱(포터블)" : "데스크톱 앱", release: os.release(),
    logs: [
      { title: "앱 기록", kind: "app", text: readTail(path.join(folder, "app.log")) }, { title: "서버 시작 기록", kind: "server", text: readTail(path.join(folder, "server.log")) },
      { title: "서버 기록", kind: "server", text: recent("server") }, { title: "화면 기록", kind: "client", text: recent("client") },
    ],
    names: [os.hostname(), os.userInfo().username], namesKnown: false,
  });
}

// 신고 내용을 만든다. 보내는 일은 사용자가 GitHub 화면에서 직접 한다(#181).
handleFrom("report.html", "web-agent-manager:problem-report", async () => (await readServerReport()) || buildLocalReport());
handleFrom("report.html", "web-agent-manager:open-issue", (_event, report) => shell.openExternal(issueUrl(String(report).slice(0, 200_000))));
handleFrom("report.html", "web-agent-manager:copy-report", (_event, report) => clipboard.writeText(String(report).slice(0, 200_000)));

// "다른 WAM에 접속"을 고르면 연결 화면을 연다. 서버를 켜 두기로 했으면 창만 바꾸고, 아니면 로컬 서버를 멈춘다.
handleFrom("mode.html", "web-agent-manager:choose-remote", async (_event, input) => {
  if (!usesChooser()) throw new Error("이 설치본은 시작 방식을 바꿀 수 없습니다.");
  if (input?.keepServer === true && mode === "local" && serverProcess) {
    opensMain = true;
    await showConnectPage("", readSavedServer(app.getPath("userData")) ?? "");
    return { ok: true };
  }
  opensMain = false;
  serverUrl = "";
  stopLocalServer();
  saveMode(app.getPath("userData"), "remote");
  setMode("remote");
  localConfig = null;
  installMenu();
  updateTray();
  await showConnectPage("", readSavedServer(app.getPath("userData")) ?? "");
  return { ok: true };
});

handleFrom("setup.html", "web-agent-manager:create-admin", async (_event, credentials) => {
  if (remoteMode) throw new Error("중계 모드에서는 관리자 계정을 만들 수 없습니다. 서버 컴퓨터에서 초기 설정을 하세요.");
  if (!(await setupRequired())) throw new Error("초기 관리자 설정이 이미 완료됐습니다.");
  const username = typeof credentials?.username === "string" ? credentials.username.trim() : "";
  const password = typeof credentials?.password === "string" ? credentials.password : "";
  if (!username || password.length < 12) throw new Error("아이디와 12자 이상의 비밀번호가 필요합니다.");
  await createAdmin(username, password);
  await openThisComputer();
  return { ok: true };
});

// 이미 실행 중이면 두 번째 실행은 기존 창을 앞으로 가져오고 끝낸다(트레이 상주 앱이 두 번 뜨지 않게).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);

  app.whenReady().then(async () => {
    backendRoot = resolveBackendRoot();
    if (process.platform === "darwin") Object.assign(process.env, macLaunchEnvironment(process.env, await readLoginShellPath(), os.homedir()));
    setMode(resolveMode());
    if (mode === "local") {
      localConfig = usesChooser() ? readLocalConfig(app.getPath("userData")) : null;
      if (usesChooser() && !localConfig) setMode("choose");
    }
    if (mode === "local") {
      updateTarget = findUpdateTarget({ packaged: app.isPackaged, execPath: process.execPath, dataDir: dataDir() });
      if (readPending(dataDir())?.hidden) startHidden = true;
      const failed = readPending(dataDir());
      justUpdated = settleOnStart(dataDir(), updateTarget, app.getVersion());
      if (failed) appLog(justUpdated ? "info" : "error", "update", justUpdated ? `v${failed.from}에서 v${failed.to}(으)로 바꿨습니다.` : `v${failed.to}(으)로 바꾸지 못해 v${app.getVersion()}을(를) 그대로 씁니다.`);
    }
    opensMain = mode === "local" && readOpensMain(app.getPath("userData"));
    serverUrl = mode === "local" ? (localConfig ? localAppUrl(localConfig) : createLocalServerUrl()) : "";
    createWindow();
    started = true;
    installMenu();
    updateTray();
    try {
      if (mode === "local") {
        if (localConfig) await assertPortFree();
        startLocalServer();
      }
      await showLoadingPage();
      await loadInitialPage();
    } catch (error) {
      showWindow();
      const message = error instanceof Error ? error.message : String(error);
      appLog("error", "start", `시작 실패: ${message}`);
      if (await offerRevert(message)) return;
      // 선택형 설치본은 앱을 끄지 않고 시작 방식 화면으로 돌아가 포트 등을 바꿀 수 있게 한다.
      if (usesChooser()) {
        await dialog.showMessageBox(mainWindow, { type: "error", title: "web-agent-manager 시작 실패", message });
        stopLocalServer();
        await showModePage();
        return;
      }
      await dialog.showMessageBox(mainWindow, { type: "error", title: "web-agent-manager 시작 실패", message });
      app.quit();
    }
  });
}

app.on("before-quit", () => {
  quitting = true;
  stopLocalServer();
});

app.on("window-all-closed", () => {
  if (tray) return;
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  // 창을 닫아 숨긴 상태에서 Dock 아이콘을 누르면 다시 보여준다.
  if (mainWindow) return showWindow();
  // macOS는 로그인 셸 PATH를 읽는 동안에도 activate가 온다. 시작 처리가 창을 만들 때까지 기다린다.
  if (!started) return;
  createWindow();
  void loadInitialPage();
});
