import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const electronDir = path.resolve("electron");
const realRequire = createRequire(path.join(electronDir, "main.cjs"));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

type Item = { label?: string; role?: string; accelerator?: string; checked?: boolean; submenu?: Item[]; click?: (item?: { checked: boolean }) => void };

// 가짜 Electron으로 main.cjs를 그대로 실행한다. 운영체제와 시작 방식만 바꿔 창·트레이·종료 동작을 본다.
async function launch(platform: "win32" | "darwin", mode: "local" | "remote" | "choose", keepAwake = false, main: { url: string; opens: boolean } | null = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-desktop-tray-"));
  roots.push(root);
  const userData = path.join(root, "user");
  fs.mkdirSync(path.join(root, "electron"), { recursive: true });
  fs.mkdirSync(path.join(root, "dist/server/src/server"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist/server/src/server/index.js"), "");
  fs.mkdirSync(userData);
  const localNode = realRequire("./local-node.cjs");
  if (mode !== "choose") localNode.saveMode(userData, mode);
  if (keepAwake) localNode.saveKeepAwake(userData, true);
  if (mode === "local") localNode.saveLocalConfig(userData, { host: "127.0.0.1", port: 4317, publicUrl: "http://127.0.0.1:4317" });

  const connection = realRequire("./connection.cjs");
  if (main) { connection.saveServer(userData, main.url); connection.saveOpensMain(userData, main.opens); }

  const windows: any[] = [];
  const trays: any[] = [];
  const handlers = new Map<string, (event: unknown, input?: unknown) => Promise<unknown>>();
  const blockers = new Set<number>();
  const state = { quit: 0, killed: 0, tmuxStarts: 0, notices: [] as any[], appMenu: [] as Item[], opened: [] as string[], copied: "", down: [] as string[], report: null as null | (() => Promise<unknown>), asked: [] as unknown[][], exitServer: () => undefined as unknown };
  const permissions: { request?: any; check?: any } = {};
  class FakeWindow extends EventEmitter {
    visible = false;
    fullScreen = false;
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: () => undefined, session: { setPermissionRequestHandler: (handler: any) => { permissions.request = handler; }, setPermissionCheckHandler: (handler: any) => { permissions.check = handler; } } });
    constructor() { super(); windows.push(this); }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() { /* 표시 없음 */ }
    restore() { /* 표시 없음 */ }
    isMinimized() { return false; }
    isVisible() { return this.visible; }
    isFullScreen() { return this.fullScreen; }
    setFullScreen(value: boolean) { this.fullScreen = value; }
    // 창에 연 화면. 앱에 든 화면은 파일 이름과 넘긴 값, WAM은 주소다.
    shown = "";
    async loadFile(file: string, options?: { query?: Record<string, string> }) { this.shown = `${path.basename(file)}?${new URLSearchParams(options?.query)}`; this.emit("ready-to-show"); }
    async loadURL(url: string) { this.shown = url; this.emit("ready-to-show"); }
    // 사용자가 창의 닫기 버튼을 누른 것과 같다.
    close() {
      let prevented = false;
      this.emit("close", { preventDefault: () => { prevented = true; } });
      if (prevented) return;
      this.visible = false;
      this.emit("closed");
      app.emit("window-all-closed");
    }
  }
  class FakeTray extends EventEmitter {
    menu: Item[] = [];
    tip = "";
    constructor() { super(); trays.push(this); }
    setToolTip(value: string) { this.tip = value; }
    setContextMenu(value: Item[]) { this.menu = value; }
    destroy() { trays.splice(trays.indexOf(this), 1); }
  }
  const app: any = Object.assign(new EventEmitter(), {
    name: "web-agent-manager", isPackaged: false,
    getPath: () => userData, getVersion: () => "0.9.0", getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings: () => undefined,
    requestSingleInstanceLock: () => true, whenReady: async () => undefined,
    quit: () => { state.quit += 1; app.emit("before-quit"); },
  });
  const electron = {
    session: { defaultSession: { fetch: async (...args: unknown[]) => { state.asked.push(args); if (!state.report) throw new Error("연결 안 됨"); return state.report(); }, setCertificateVerifyProc: () => undefined, setProxy: async () => undefined } },
    app, BrowserWindow: FakeWindow, Tray: FakeTray, clipboard: { writeText: (text: string) => { state.copied = text; } }, shell: { openExternal: async (url: string) => { state.opened.push(url); } }, ipcMain: { handle: (channel: string, handler: (event: unknown, input?: unknown) => Promise<unknown>) => { handlers.set(channel, handler); } },
    powerSaveBlocker: { start: (type: string) => { expect(type).toBe("prevent-app-suspension"); blockers.add(0); return 0; }, stop: (id: number) => blockers.delete(id) },
    dialog: { showMessageBox: async (...args: any[]) => { state.notices.push(args.at(-1)); return { response: 0 }; } },
    Menu: { buildFromTemplate: (items: Item[]) => items, setApplicationMenu: (items: Item[]) => { state.appMenu = items; } },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
  };
  const childProcess = {
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 0, kill: () => { state.killed += 1; } });
      state.exitServer = () => child.emit("exit", 1);
      return child;
    },
    spawnSync: () => ({ status: 1 }),
  };
  // 처음 상태 확인은 포트가 비었는지 보는 것이라 실패해야 한다.
  let calls = 0;
  const fakeFetch = async (url: string) => { calls += 1; if (calls === 1 || state.down.some((prefix) => String(url).startsWith(prefix))) throw new Error("연결 안 됨"); return { ok: true, json: async () => ({ setupRequired: false }) }; };
  const modules: Record<string, unknown> = {
    electron, "node:child_process": childProcess,
    "./local-node.cjs": { ...localNode, readLoginShellPath: async () => "/usr/bin", findCommand: () => "/usr/bin/tmux" },
    "./connection.cjs": { ...connection, probeServer: (url: string) => connection.probeServer(url, fakeFetch) },
    "./mac-tmux.cjs": { ensureTmuxFromTerminal: async () => { state.tmuxStarts += 1; return "running"; } },
  };
  const fakeProcess = { platform, argv: [], env: {}, resourcesPath: path.join(root, "resources"), execPath: "/app", exit: () => undefined, on: () => undefined };
  const run = new Function("require", "__dirname", "process", "fetch", fs.readFileSync(path.join(electronDir, "main.cjs"), "utf8"));
  run((name: string) => modules[name] ?? realRequire(name), path.join(root, "electron"), fakeProcess, fakeFetch);
  await vi.waitFor(() => { expect(windows[0]?.visible).toBe(true); });
  // 앱에 든 화면에서 부른 것처럼 요청한다.
  const invoke = (page: string, channel: string, input?: unknown) => handlers.get(channel)!({ senderFrame: { url: pathToFileURL(path.join(root, "electron", page)).href, parent: null } }, input);
  return { opensMain: () => connection.readOpensMain(userData) as boolean, app, userData, windows, window: windows[0], trays, state, permissions, blockers, invoke, keepAwake: () => localNode.readKeepAwake(userData) };
}

const find = (items: Item[], text: string): Item | undefined => items.flatMap((item) => [item, ...(item.submenu ?? [])]).find((item) => item.label?.startsWith(text));

describe("창을 닫아도 계속 실행 #174", () => {
  for (const platform of ["win32", "darwin"] as const) {
    for (const mode of ["local", "remote"] as const) {
      it(`${platform} ${mode}: 창을 닫으면 숨기만 하고, 트레이에서 다시 열고 완전히 종료한다`, async () => {
        const { app, window, trays, state } = await launch(platform, mode);
        window.close();
        expect(window.visible).toBe(false);
        // 이 맥에서 서버를 띄울 때만 tmux를 준비한다(#206).
        expect(state).toMatchObject({ quit: 0, killed: 0, tmuxStarts: platform === "darwin" && mode === "local" ? 1 : 0 });
        // 꺼진 것이 아니라는 안내는 처음 한 번만 한다.
        expect(state.notices).toHaveLength(1);
        expect(state.notices[0].detail).toContain(platform === "darwin" ? "메뉴 막대" : "트레이");
        find(trays[0].menu, "WAM 열기")!.click!();
        expect(window.visible).toBe(true);
        window.close();
        expect(state.notices).toHaveLength(1);
        // Dock 아이콘을 누르거나 앱을 다시 실행해도 보던 창이 나온다.
        app.emit(platform === "darwin" ? "activate" : "second-instance");
        expect(window.visible).toBe(true);
        find(trays[0].menu, "종료")!.click!();
        expect(state).toMatchObject({ quit: 1, killed: mode === "local" ? 1 : 0 });
      });
    }
  }

  it("맥의 ⌘Q는 창만 닫고, 완전히 종료와 시스템 종료 요청은 막지 않는다", async () => {
    for (const mode of ["local", "remote"] as const) {
      const { app, window, state } = await launch("darwin", mode);
      const items = state.appMenu[0]!.submenu!;
      expect(items.filter((item) => item.accelerator === "Command+Q").map((item) => item.label)).toEqual(["창 닫기(계속 실행)"]);
      expect(items.some((item) => item.role === "quit")).toBe(false);
      find(items, "창 닫기")!.click!();
      expect(window.visible).toBe(false);
      expect(state).toMatchObject({ quit: 0, killed: 0 });
      // 컴퓨터를 끄거나 로그아웃하면 before-quit 뒤에 창이 닫힌다. 이때 막으면 종료가 멈춘다.
      app.emit("before-quit");
      let prevented = false;
      window.emit("close", { preventDefault: () => { prevented = true; } });
      expect(prevented).toBe(false);
      expect(find(items, "완전히 종료")).toBeTruthy();
    }
  });

  it("맥의 전체 화면 창은 전체 화면을 빠져나온 뒤 숨긴다", async () => {
    const { window } = await launch("darwin", "local");
    window.fullScreen = true;
    window.close();
    expect(window).toMatchObject({ fullScreen: false, visible: true });
    window.emit("leave-full-screen");
    expect(window.visible).toBe(false);
  });

  it("시작 방식을 고르기 전에는 창을 닫으면 꺼진다", async () => {
    const choosing = await launch("win32", "choose");
    expect(choosing.trays).toHaveLength(0);
    choosing.window.close();
    expect(choosing.state).toMatchObject({ quit: 1, notices: [] });
    const choosingMac = await launch("darwin", "choose");
    expect(choosingMac.state.appMenu[0]).toEqual({ role: "appMenu" });
  });
});

describe("절전 방지 #175", () => {
  for (const platform of ["win32", "darwin"] as const) {
    it(`${platform}: 기본은 꺼짐이고, 트레이에서 켜고 끄며 선택을 저장한다`, async () => {
      const { trays, blockers, keepAwake } = await launch(platform, "local");
      const item = (): Item => find(trays[0].menu, "절전 방지")!;
      expect(item().checked).toBe(false);
      expect(blockers.size).toBe(0);
      item().click!({ checked: true });
      expect(item().checked).toBe(true);
      expect(blockers.size).toBe(1);
      expect(keepAwake()).toBe(true);
      item().click!({ checked: false });
      expect(item().checked).toBe(false);
      expect(blockers.size).toBe(0);
      expect(keepAwake()).toBe(false);
    });
  }

  it("켜 두면 다음 실행에도 막고, 다른 WAM에 접속으로 바꾸면 푼다", async () => {
    const { trays, blockers, invoke, keepAwake } = await launch("win32", "local", true);
    expect(blockers.size).toBe(1);
    expect(find(trays[0].menu, "절전 방지")!.checked).toBe(true);
    await invoke("mode.html", "web-agent-manager:choose-remote");
    expect(blockers.size).toBe(0);
    expect(find(trays[0].menu, "절전 방지")).toBeUndefined();
    // 선택은 남아 있어 이 PC에서 다시 실행하면 이어진다.
    expect(keepAwake()).toBe(true);
    expect((await launch("darwin", "remote", true)).blockers.size).toBe(0);
  });
});

describe("앱 기록과 문제 신고 #180 #181", () => {
  it("창이 꺼진 원인을 남기고, 메뉴의 문제 신고는 사용자가 누를 때만 가린 내용으로 GitHub을 연다", async () => {
    const { userData, window, windows, state, invoke } = await launch("darwin", "local");
    window.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 5 });
    window.webContents.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
    fs.appendFileSync(path.join(userData, "app.log"), "2026-12-24T00:00:00.000Z WARN  [connect] https://wam.private.example 연결 실패 token=abcdef /home/someone/secret\n");
    const log = fs.readFileSync(path.join(userData, "app.log"), "utf8");
    expect(log).toMatch(/^\S+Z ERROR \[window\] 화면이 꺼졌습니다: oom\(5\)$/m);
    expect(log).not.toContain("clean-exit");

    find(state.appMenu, "문제 신고")!.click!();
    expect(windows).toHaveLength(2);
    const report = await invoke("report.html", "web-agent-manager:problem-report") as string;
    expect(report).toContain("oom(5)");
    for (const secret of ["wam.private.example", "abcdef", "someone"]) expect(report).not.toContain(secret);
    expect(state.opened).toEqual([]);
    await invoke("report.html", "web-agent-manager:open-issue", `${report}\n내가 적은 설명`);
    expect(state.opened).toHaveLength(1);
    expect(new URL(state.opened[0]).searchParams.get("body")).toContain("내가 적은 설명");
    await invoke("report.html", "web-agent-manager:copy-report", report);
    expect(state.copied).toBe(report);
    // 다른 화면에서는 부를 수 없다.
    expect(() => invoke("connect.html", "web-agent-manager:problem-report")).toThrow(/사용할 수 없는/);
  });

  // 어제 날짜로 남은 서버 기록을 만든다.
  function writeOldLog(userData: string) {
    const logs = path.join(userData, "data", "logs"); fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, "server-2026-12-22.log"), "2026-12-22T00:00:00.000Z ERROR [startup] 더 오래된 실패\n");
    fs.writeFileSync(path.join(logs, "server-2026-12-23.log"), `2026-12-23T00:00:00.000Z ERROR [startup] 시작 작업이 실패했습니다 {"title":"월급표 정리","error":"EADDRINUSE moonbase"}\n`);
  }

  it("서버가 켜져 있으면 창의 로그인으로 서버가 만든 글을 받고, 로그인하지 않았으면 이름이 들어갈 수 있는 값을 뺀다 #385", async () => {
    const { userData, state, invoke } = await launch("darwin", "local");
    writeOldLog(userData);
    const ask = () => invoke("report.html", "web-agent-manager:problem-report") as Promise<string>;
    state.report = async () => ({ ok: true, json: async () => ({ report: "서버가 만든 글" }) });
    expect(await ask()).toBe("서버가 만든 글");
    expect(state.asked).toEqual([["http://127.0.0.1:4317/api/admin/problem-report", expect.objectContaining({ credentials: "include" })]]);
    state.report = async () => ({ ok: false, json: async () => ({ error: "로그인이 필요합니다." }) });
    const report = await ask();
    expect(report).toContain("시작 작업이 실패했습니다");
    for (const secret of ["월급표", "moonbase"]) expect(report).not.toContain(secret);
  });

  it("서버가 꺼졌으면 묻지 않고, 오늘 것이 아니어도 가장 최근 기록으로 만든다 #385", async () => {
    const { userData, state, invoke } = await launch("darwin", "local");
    writeOldLog(userData);
    state.exitServer();
    const report = await invoke("report.html", "web-agent-manager:problem-report") as string;
    expect(state.asked).toEqual([]);
    expect(report).toContain("시작 작업이 실패했습니다"); expect(report).toContain("EADDRINUSE"); expect(report).toContain("서버가 스스로 꺼졌습니다");
    expect(report).toContain("이름 목록을 읽지 못해"); expect(report).not.toContain("더 오래된 실패");
    for (const secret of ["월급표", "moonbase"]) expect(report).not.toContain(secret);
  });
});

describe("서버를 켜 둔 채 메인 WAM 보기 #300", () => {
  const LOCAL = "http://127.0.0.1:4317"; const MAIN = "https://main.example";

  for (const platform of ["win32", "darwin"] as const) {
    it(`${platform}: 메인을 열어도 서버를 끄지 않고, 메뉴와 트레이에서 오가며 다음 실행에도 이어진다`, async () => {
      const { window, trays, state, permissions, invoke, opensMain, userData } = await launch(platform, "local");
      await vi.waitFor(() => expect(window.shown).toBe(LOCAL));
      expect(find(state.appMenu, "이 컴퓨터의 WAM 보기")!.checked).toBe(true);
      // 처음에는 주소를 물어본다.
      find(trays[0].menu, "메인 WAM 보기")!.click!();
      await vi.waitFor(() => expect(window.shown).toBe("connect.html?local=1"));
      await invoke("connect.html", "web-agent-manager:connect-server", MAIN);
      expect(window.shown).toBe(MAIN);
      expect([state.killed, opensMain()]).toEqual([0, true]);
      expect(find(state.appMenu, "메인 WAM 보기")!.checked).toBe(true);
      // 다른 컴퓨터가 접속할 주소는 이 컴퓨터의 것 그대로다.
      expect(trays[0].tip).toContain(LOCAL);
      find(trays[0].menu, "접속 주소 복사")!.click!();
      expect(state.copied).toBe(LOCAL);

      // 화면이 쓰는 권한만, 지금 보는 WAM에만 준다(#303).
      const may = (permission: string, url: string): boolean => { let result = false; permissions.request({}, permission, (value: boolean) => { result = value; }, { requestingUrl: url }); expect(permissions.check({}, permission, url)).toBe(result); return result; };
      expect([may("notifications", `${MAIN}/`), may("media", `${MAIN}/`), may("geolocation", `${MAIN}/`), may("notifications", "https://other.example/")]).toEqual([true, false, false, false]);

      // 메인 안에서 이동하는 것만 창에서 열고, 이 컴퓨터의 주소는 밖에서 연다.
      const move = (url: string): boolean => { let stopped = false; window.webContents.emit("will-navigate", { preventDefault: () => { stopped = true; } }, url); return stopped; };
      expect([move(`${MAIN}/?chat=1`), move(`${LOCAL}/`)]).toEqual([false, true]);

      find(state.appMenu, "이 컴퓨터의 WAM 보기")!.click!();
      await vi.waitFor(() => expect(window.shown).toBe(LOCAL));
      expect(opensMain()).toBe(false);
      // 주소를 기억하므로 다음부터는 바로 열린다.
      find(state.appMenu, "메인 WAM 보기")!.click!();
      await vi.waitFor(() => expect(window.shown).toBe(MAIN));
      expect(realRequire("./connection.cjs").readSavedServer(userData)).toBe(MAIN);
      expect(state.killed).toBe(0);
    });
  }

  it("메인을 보던 앱은 다음에도 서버를 켜고 메인을 연다. 메인이 꺼져 있으면 이유와 돌아가는 길을 보여준다", async () => {
    const { window, state, invoke, trays } = await launch("darwin", "local", false, { url: MAIN, opens: true });
    await vi.waitFor(() => expect(window.shown).toBe(MAIN));
    expect(state.tmuxStarts).toBe(1);
    state.down.push(MAIN);
    window.webContents.emit("did-fail-load", {}, -102, "CONNECTION_REFUSED", `${MAIN}/`, true);
    await vi.waitFor(() => expect(window.shown).toMatch(/^connect\.html\?.*error=.*local=1$/));
    await expect(invoke("connect.html", "web-agent-manager:connect-server", MAIN)).rejects.toThrow(/연결할 수 없습니다/);
    await invoke("connect.html", "web-agent-manager:open-this-computer");
    expect(window.shown).toBe(LOCAL);
    // 이 컴퓨터의 서버가 꺼져 있으면 보던 메인을 그대로 두고 알린다.
    state.down.length = 0;
    find(trays[0].menu, "메인 WAM 보기")!.click!();
    await vi.waitFor(() => expect(window.shown).toBe(MAIN));
    state.down.push(LOCAL);
    find(trays[0].menu, "이 컴퓨터의 WAM 보기")!.click!();
    await vi.waitFor(() => expect(state.notices.at(-1)?.message).toBe("화면을 열지 못했습니다."));
    expect(window.shown).toBe(MAIN);
    expect(find(trays[0].menu, "메인 WAM 보기")!.checked).toBe(true);
  });

  it("시작 방식에서 다른 WAM에 접속을 골라도 서버를 켜 둘 수 있고, 끄기로 하면 전처럼 멈춘다", async () => {
    const kept = await launch("win32", "local");
    expect(await kept.invoke("mode.html", "web-agent-manager:local-defaults")).toMatchObject({ running: true });
    await kept.invoke("mode.html", "web-agent-manager:choose-remote", { keepServer: true });
    expect([kept.window.shown, kept.state.killed]).toEqual(["connect.html?local=1", 0]);
    const stopped = await launch("win32", "local");
    await stopped.invoke("mode.html", "web-agent-manager:choose-remote", { keepServer: false });
    expect([stopped.window.shown, stopped.state.killed]).toEqual(["connect.html?", 1]);
    await expect(stopped.invoke("connect.html", "web-agent-manager:open-this-computer")).rejects.toThrow(/접속만/);
    expect(find(stopped.trays[0].menu, "메인 WAM 보기")).toBeUndefined();
  });
});
