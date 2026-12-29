import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import type { BrowserChannel } from "../../shared/browser";
import { createLogger } from "../core/logger";
import { usesDirectTerminals } from "./direct-terminal";
import { exactTmuxTarget, startTmuxSession } from "./tmux-input";

// 사람이 직접 쓰는 브라우저이므로 크롬을 평소처럼 보통 창으로 켠 뒤 연결한다(#318). Playwright가 켜면
// 자동화 표시와 HeadlessChrome이라는 이름이 붙어, 사람이 눌러도 막는 사이트가 많다.
const log = createLogger("browser");
const START_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 5_000;
// 사용자가 자기 브라우저에서 허용을 누를 시간
const ATTACH_TIMEOUT_MS = 80_000;
const PORT_FILE = "wam-browser.json";

export interface LaunchedBrowser {
  context: BrowserContext;
  // 보통 창을 띄울 화면이 없어 화면 없는 자동화 방식으로 켰다. 막는 사이트가 있다.
  limited: boolean;
  // 쓰던 브라우저에 연결했으면 그 종류. 이때 context에는 사용자의 다른 탭도 있으므로 탭은 pages로만 찾는다(#291).
  attached: BrowserChannel | null;
  pages(): Page[];
  newPage(): Promise<Page>;
  onPage(listener: (page: Page) => void): void;
  // 스스로 끝나 프로필까지 저장했으면 true. 멈춰서 강제로 끝냈거나 갑자기 꺼졌으면 false다.
  close(): Promise<boolean>;
}
export interface LaunchOptions { executablePath: string; profile: string; env: Record<string, string>; onDownload: () => void; findProgram?: (name: string) => string | null; throughTmux?: boolean }
// 켜 둔 크롬의 프로세스. tmux를 거쳐 켜면 우리의 자식이 아니라서 번호로 다룬다.
interface Running { pid: number | undefined; ended(): boolean; kill(): void }

// WAM이 켠 브라우저는 모든 탭을 WAM이 쓴다.
const everyPage = (context: BrowserContext): Pick<LaunchedBrowser, "attached" | "pages" | "newPage" | "onPage"> => ({ attached: null, pages: () => context.pages(), newPage: () => context.newPage(), onPage: (listener) => { context.on("page", listener); } });

const root = (): boolean => process.getuid?.() === 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

// PATH에서 프로그램을 찾는다.
function findProgram(name: string): string | null {
  return (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, name)).find((file) => fs.existsSync(file)) ?? null;
}

// 모니터가 없는 리눅스에서 창을 띄울 가상 화면. 마지막 프로그램이 닫히면 스스로 꺼진다.
async function virtualDisplay(program: string, env: Record<string, string>): Promise<{ child: ChildProcess; display: string }> {
  const child = spawn(program, ["-displayfd", "3", "-screen", "0", "1920x1200x24", "-nolisten", "tcp", "-terminate"], { env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true });
  const number = await new Promise<string>((resolve, reject) => {
    const fail = (): void => { child.kill(); reject(new Error("가상 화면을 켜지 못했습니다.")); };
    const timer = setTimeout(fail, START_TIMEOUT_MS);
    let text = "";
    child.once("error", fail);
    child.once("exit", fail);
    child.stdio[3]!.on("data", (data: Buffer) => { text += data; if (!text.includes("\n")) return; clearTimeout(timer); child.off("exit", fail); resolve(text.trim()); });
  });
  return { child, display: `:${number}` };
}

// 비어 있는 포트를 고른다. 크롬은 포트를 0으로 맡기면 자동화 중이라고 표시한다.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)); });
  });
}

// 그 포트에서 답하는 크롬의 연결 주소. 없으면 null이다.
async function endpoint(port: number): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) });
    const { webSocketDebuggerUrl } = await response.json() as { webSocketDebuggerUrl?: unknown };
    return typeof webSocketDebuggerUrl === "string" ? webSocketDebuggerUrl : null;
  } catch { return null; }
}

// 그 번호의 프로세스가 아직 있는지. 권한이 없어 신호를 못 보내도 있는 것이다.
function alive(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  // tmux는 끝난 자식의 번호를 늦게 거둘 때가 있다. 그 번호는 이미 끝난 것이다.
  return process.platform === "win32" || !spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 }).stdout?.trim().startsWith("Z");
}

// 크롬에 닫으라고 하고 끝날 때까지 기다린다. 크롬이 멈춰 답하지 않아도 정해진 시간 안에 돌아온다.
async function askToClose(browser: Browser, gone: () => boolean | Promise<boolean>): Promise<boolean> {
  const until = Date.now() + CLOSE_TIMEOUT_MS;
  void browser.newBrowserCDPSession().then((cdp) => cdp.send("Browser.close")).catch(() => undefined);
  while (Date.now() < until) { if (await gone()) return true; await sleep(50); }
  return false;
}

// 서버가 갑자기 꺼지면 로그인한 크롬만 남는다. 기록한 그 크롬일 때만 닫고, 닫지 못하면 다시 찾을 수 있게 기록을 남긴다.
// 크롬은 연결을 끊은 뒤에도 프로필에 쓰므로 프로세스가 끝날 때까지 기다린다.
export async function closeLeftover(profile: string): Promise<void> {
  const file = path.join(profile, PORT_FILE);
  let port = 0; let pid = 0; let own: unknown;
  try { const saved = JSON.parse(fs.readFileSync(file, "utf8")); port = Number(saved.port) || 0; pid = Number(saved.pid) || 0; own = saved.url; } catch { return; }
  const url = port ? await endpoint(port) : null;
  // 연결 주소는 켤 때마다 새로 만들어져, 같은 포트를 쓰게 된 다른 크롬과 구분된다. 주소를 적기 전에 서버가 꺼졌으면 프로세스 번호로 본다.
  if (url && (own ? url === own : alive(pid))) {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(url, { timeout: START_TIMEOUT_MS });
    try {
      if (!await askToClose(browser, async () => !await endpoint(port) && !alive(pid))) throw new Error("앞서 켠 브라우저가 닫히지 않습니다.");
    } finally { void browser.close().catch(() => undefined); }
  }
  fs.rmSync(file, { force: true });
}

// 크롬을 끝낸다. 스스로 닫게 해 로그인을 저장하고, 멈춰 있으면 강제로 끝낸다.
async function closeChrome(chrome: Running, browser: Browser | null): Promise<boolean> {
  const clean = !chrome.ended() && Boolean(browser?.isConnected()) && await askToClose(browser!, () => chrome.ended());
  if (!chrome.ended()) chrome.kill();
  void browser?.close().catch(() => undefined);
  return clean;
}

// 크롬을 직접 켠다.
function startDirectly(executablePath: string, args: string[], env: Record<string, string>): Running {
  const child = spawn(executablePath, args, { env, stdio: "ignore", detached: process.platform !== "win32" });
  let failed = false;
  child.once("error", () => { failed = true; });
  return { pid: child.pid, ended: () => failed || child.exitCode !== null || child.signalCode !== null, kill: () => { child.kill("SIGKILL"); } };
}

// 맥은 정식 서명이 없는 앱이 켠 크롬이 같은 네트워크의 기기에 접속하지 못하게 막는다. 터미널에서 켠 tmux를 거치면 막지 않는다(#206, #336).
// tmux가 꺼져 있으면 null이다. 여기서 tmux를 켜면 채팅까지 막힌다.
function startThroughTmux(name: string, cwd: string, executablePath: string, args: string[], env: Record<string, string>): Running | null {
  const tmux = (...words: string[]): string | null => { const { status, stdout } = spawnSync("tmux", words, { encoding: "utf8", timeout: 5_000 }); return status === 0 ? stdout.trim() : null; };
  // tmux 서버의 환경변수는 넘기지 않는다. env는 크롬으로 바뀌므로 창의 프로세스 번호가 곧 크롬의 번호다.
  const command = ["-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executablePath, ...args];
  if (startTmuxSession(name, { cols: 80, rows: 24, cwd, env: {}, command: "/usr/bin/env", args: command, existingServerOnly: true }).status !== 0) return null;
  const current = (): number => Number(tmux("display-message", "-p", "-t", exactTmuxTarget(name), "#{pane_pid}")) || 0;
  const pid = current();
  // 번호는 다른 프로그램이 다시 쓸 수 있어, 아직 그 창의 크롬일 때만 끝낸다.
  return { pid: pid || undefined, ended: () => !alive(pid), kill: () => { if (pid && current() === pid) try { process.kill(pid, "SIGKILL"); } catch { /* 그사이 끝났다. */ } } };
}

// 화면 없는 자동화 방식. 가상 화면을 쓸 수 없는 서버에서만 쓴다.
async function launchLimited({ executablePath, profile, env, onDownload }: LaunchOptions): Promise<LaunchedBrowser> {
  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: true, viewport: null, acceptDownloads: false, env,
    // 크롬은 관리자 계정에서 격리 기능을 켠 채로 뜨지 않는다.
    chromiumSandbox: !root(),
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
  });
  const watch = (page: { on(event: "download", listener: () => void): unknown }): void => { page.on("download", onDownload); };
  context.pages().forEach(watch); context.on("page", watch);
  return { context, limited: true, ...everyPage(context), close: async () => { await context.close(); return true; } };
}

// 켜져 있는 사용자의 브라우저에 연결해 새 탭을 연다. 사용자가 원격 디버깅을 켜고 연결할 때마다 허용해야 한다(#291).
export async function attachBrowser(channel: BrowserChannel, endpoint: string = channel): Promise<LaunchedBrowser> {
  const { chromium } = await import("playwright-core");
  const name = channel === "chrome" ? "Chrome" : "Edge";
  let browser: Browser;
  // 쓰던 브라우저의 내려받기나 화면 설정을 바꾸지 않는다.
  try { browser = await chromium.connectOverCDP(endpoint, { noDefaults: true, timeout: ATTACH_TIMEOUT_MS }); } catch (error) {
    const text = String(error);
    log.info("쓰던 브라우저에 연결하지 못했습니다", { channel, error });
    throw new Error(/DevToolsActivePort|ECONNREFUSED/.test(text)
      ? `이 컴퓨터에서 켜져 있는 ${name}에 연결할 수 없습니다. ${name} 주소창에 ${channel === "chrome" ? "chrome" : "edge"}://inspect/#remote-debugging을 열어 원격 디버깅을 허용한 뒤 다시 눌러 주세요.`
      : `${name}에서 연결을 허용하지 않았습니다. 다시 누르고 ${name}에 뜨는 창에서 허용해 주세요.`);
  }
  const context = browser.contexts()[0];
  // 듣는 곳이 없으면 사용자의 다른 탭에 뜬 확인창까지 저절로 닫힌다.
  context.on("dialog", () => undefined);
  const own = new Set<Page>();
  const listeners: Array<(page: Page) => void> = [];
  try { own.add(await context.newPage()); } catch (error) { void browser.close().catch(() => undefined); throw error; }
  const add = (page: Page): void => { own.add(page); for (const listener of listeners) listener(page); };
  // WAM의 탭에서 열린 새 창만 함께 쓴다. 사용자가 연 탭은 보지 않는다.
  context.on("page", (page) => { void page.opener().then((opener) => { if (opener && own.has(opener)) add(page); }).catch(() => undefined); });
  return {
    context, limited: false, attached: channel,
    pages: () => context.pages().filter((page) => own.has(page)),
    newPage: async () => { const page = await context.newPage(); add(page); return page; },
    onPage: (listener) => { listeners.push(listener); },
    // 연결만 끊는다. 브라우저와 탭은 그대로 둔다.
    close: async () => { await browser.close(); return true; },
  };
}

// 프로필 하나로 브라우저를 켠다.
export async function launchBrowser(options: LaunchOptions): Promise<LaunchedBrowser> {
  const { executablePath, profile, onDownload } = options;
  const env = { ...options.env };
  await closeLeftover(profile).catch((error) => log.warn("남은 브라우저를 닫지 못했습니다", { error }));
  let screen: ChildProcess | null = null;
  if (process.platform === "linux") {
    const program = (options.findProgram ?? findProgram)("Xvfb");
    const display = program ? await virtualDisplay(program, env).catch((error) => { log.warn("가상 화면을 켜지 못했습니다", { error }); return null; }) : null;
    if (!display) return launchLimited(options);
    screen = display.child; env.DISPLAY = display.display;
  }
  let chrome: Running | null = null; let browser: Browser | null = null;
  try {
    const port = await freePort();
    const args = [
      `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check", "--hide-crash-restore-bubble",
      // 창이 가려져 있어도 채팅 옆 화면은 계속 그려야 한다.
      "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
      // 키체인 암호를 묻는 창은 채팅 옆에서 보이지 않는다.
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ...(process.platform === "linux" ? ["--password-store=basic", "--ozone-platform=x11", "--disable-dev-shm-usage"] : []),
      ...(root() ? ["--no-sandbox"] : []),
      "about:blank",
    ];
    const throughTmux = options.throughTmux ?? (process.platform === "darwin" && !usesDirectTerminals());
    chrome = throughTmux ? startThroughTmux(`wam-browser-${port}`, profile, executablePath, args, env) : null;
    if (throughTmux && !chrome) log.warn("tmux가 꺼져 있어 브라우저를 직접 켭니다. 맥에서는 같은 네트워크의 기기에 접속하지 못할 수 있습니다.");
    chrome ??= startDirectly(executablePath, args, env);
    const { pid } = chrome;
    const remember = (url?: string): void => fs.writeFileSync(path.join(profile, PORT_FILE), JSON.stringify({ port, pid, url }), { mode: 0o600 });
    remember();
    let url: string | null = null;
    for (const until = Date.now() + START_TIMEOUT_MS; !url && Date.now() < until;) {
      if (chrome.ended()) throw new Error("브라우저가 켜지자마자 꺼졌습니다. 이 프로젝트의 브라우저 창이 이미 열려 있는지 확인해 주세요.");
      url = await endpoint(port);
      if (!url) await sleep(100);
    }
    if (!url) throw new Error("브라우저가 제때 켜지지 않았습니다. 다시 열어 주세요.");
    remember(url);
    const { chromium } = await import("playwright-core");
    browser = await chromium.connectOverCDP(url, { timeout: START_TIMEOUT_MS });
    const cdp = await browser.newBrowserCDPSession();
    cdp.on("Browser.downloadWillBegin", onDownload);
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    const running = chrome; const connected = browser; const context = browser.contexts()[0];
    return {
      context, limited: false, ...everyPage(context),
      close: async () => { const clean = await closeChrome(running, connected); screen?.kill(); fs.rmSync(path.join(profile, PORT_FILE), { force: true }); return clean; },
    };
  } catch (error) {
    if (chrome) await closeChrome(chrome, browser);
    screen?.kill();
    throw error;
  }
}
