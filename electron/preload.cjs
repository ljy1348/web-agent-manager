const { contextBridge, ipcRenderer } = require("electron");

// 메인까지의 길이 바뀌면 화면이 실시간 연결을 새로 맺는다(#334).
ipcRenderer.on("web-agent-manager:route-changed", () => window.dispatchEvent(new Event("web-agent-manager:route-changed")));

contextBridge.exposeInMainWorld("webAgentManagerSetup", {
  createAdmin: (username, password) => ipcRenderer.invoke("web-agent-manager:create-admin", { username, password }),
});

// 중계 모드 연결 화면(#139)과 시작 방식 선택 화면(#156)이 쓰는 브리지. 검증·저장은 메인 프로세스가 한다.
contextBridge.exposeInMainWorld("webAgentManagerDesktop", {
  connect: (serverUrl) => ipcRenderer.invoke("web-agent-manager:connect-server", serverUrl),
  inspectServerUrl: (serverUrl) => ipcRenderer.invoke("web-agent-manager:inspect-server-url", serverUrl),
  localDefaults: () => ipcRenderer.invoke("web-agent-manager:local-defaults"),
  chooseLocal: (settings) => ipcRenderer.invoke("web-agent-manager:choose-local", settings),
  problemReport: () => ipcRenderer.invoke("web-agent-manager:problem-report"),
  openIssue: (report) => ipcRenderer.invoke("web-agent-manager:open-issue", report),
  copyReport: (report) => ipcRenderer.invoke("web-agent-manager:copy-report", report),
  chooseRemote: (keepServer) => ipcRenderer.invoke("web-agent-manager:choose-remote", { keepServer }),
  openThisComputer: () => ipcRenderer.invoke("web-agent-manager:open-this-computer"),
});
