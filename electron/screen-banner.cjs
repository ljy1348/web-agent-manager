// 서버가 화면 조작을 시작하고 끝낼 때 표준 출력에 쓰는 줄. src/server/services/screen/desktop-indicator.ts와 같아야 한다.
const MARK = "@@wam-screen-control ";

// 나뉘어 들어오는 출력에서 표시 줄만 찾아 알린다.
function createMarkReader(onChange) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line === `${MARK}on`) onChange(true);
      if (line === `${MARK}off`) onChange(false);
    }
    buffer = buffer.slice(-4096);
  };
}

const PAGE = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:space-between;gap:12px;box-sizing:border-box;padding:0 8px 0 16px;border:1px solid #ffffff30;border-radius:12px;background:#1b1f24;color:#fff;font:600 13px system-ui,sans-serif;-webkit-user-select:none}
a{padding:8px 14px;border-radius:8px;background:#e5484d;color:#fff;text-decoration:none}</style><span>AI가 이 화면을 조작하고 있습니다</span><a href="wam-screen:stop">멈추기</a>`;

// 조작하는 동안 화면 위쪽 가운데에 표시를 띄운다. 창을 앞으로 가져오지 않아 조작을 방해하지 않는다(#216).
function createScreenBanner(onStop) {
  const { BrowserWindow, screen } = require("electron");
  let window = null;
  return (active) => {
    if (!active) { window?.destroy(); window = null; return; }
    if (window) return;
    const { x, y, width } = screen.getPrimaryDisplay().workArea;
    window = new BrowserWindow({ width: 330, height: 48, x: Math.round(x + (width - 330) / 2), y: y + 8, frame: false, transparent: true, resizable: false, focusable: false, skipTaskbar: true, hasShadow: false, show: false, alwaysOnTop: true, title: "WAM 화면 조작 표시", webPreferences: { sandbox: true, contextIsolation: true, javascript: false } });
    window.setAlwaysOnTop(true, "screen-saver");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    window.webContents.on("will-navigate", (event, url) => { event.preventDefault(); if (url === "wam-screen:stop") onStop(); });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.on("closed", () => { window = null; });
    void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
    window.once("ready-to-show", () => window?.showInactive());
  };
}

module.exports = { createMarkReader, createScreenBanner };
