import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Browser, BrowserContext } from "playwright-core";
import { createLogger } from "../core/logger";

// 사람이 직접 쓰는 브라우저이므로 크롬을 평소처럼 보통 창으로 켠 뒤 연결한다(#318). Playwright가 켜면
// 자동화 표시와 HeadlessChrome이라는 이름이 붙어, 사람이 눌러도 막는 사이트가 많다.
const log = createLogger("browser");
const START_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 5_000;
const PORT_FILE = "wam-browser.json";

export interface LaunchedBrowser {
  context: BrowserContext;
  // 보통 창을 띄울 화면이 없어 화면 없는 자동화 방식으로 켰다. 막는 사이트가 있다.
  limited: boolean;
  close(): Promise<void>;
}
export interface LaunchOptions { executablePath: string; profile: string; env: Record<string, string>; onDownload: () => void; findProgram?: (name: string) => string | null }

const root = (): boolean => process.getuid?.() === 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const ended = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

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
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

// 크롬에 닫으라고 하고 끝날 때까지 기다린다. 크롬이 멈춰 답하지 않아도 정해진 시간 안에 돌아온다.
async function askToClose(browser: Browser, gone: () => boolean | Promise<boolean>): Promise<boolean> {
  const until = Date.now() + CLOSE_TIMEOUT_MS;
  void browser.newBrowserCDPSession().then((cdp) => cdp.send("Browser.close")).catch(() => undefined);
  while (Date.now() < until) { if (await gone()) return true; await sleep(50); }
  return false;
}

// 명령줄이 바로 이 프로필로 켠 크롬인지. project-1이 project-10에 걸리지 않게 끝까지 견준다.
export function usesProfile(commandLine: string, profile: string): boolean {
  const flag = `--user-data-dir=${profile}`;
  for (let at = commandLine.indexOf(flag); at >= 0; at = commandLine.indexOf(flag, at + 1)) if (/^(?:$|[\s"'])/.test(commandLine.slice(at + flag.length))) return true;
  return false;
}

// 서버가 갑자기 꺼지면 로그인한 크롬만 남는다. 이 프로필로 켠 크롬이 맞을 때만 닫고, 닫지 못하면 다시 찾을 수 있게 기록을 남긴다.
// 크롬은 연결을 끊은 뒤에도 프로필에 쓰므로 프로세스가 끝날 때까지 기다린다.
export async function closeLeftover(profile: string): Promise<void> {
  const file = path.join(profile, PORT_FILE);
  let port = 0; let pid = 0;
  try { const saved = JSON.parse(fs.readFileSync(file, "utf8")); port = Number(saved.port) || 0; pid = Number(saved.pid) || 0; } catch { return; }
  const url = port ? await endpoint(port) : null;
  if (url) {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(url, { timeout: START_TIMEOUT_MS });
    try {
      const info = browser.newBrowserCDPSession().then((cdp) => cdp.send("SystemInfo.getInfo"));
      const found = await Promise.race([info, sleep(CLOSE_TIMEOUT_MS).then(() => null)]);
      if (!found || (usesProfile(found.commandLine, profile) && !await askToClose(browser, async () => !await endpoint(port) && !alive(pid)))) throw new Error("앞서 켠 브라우저가 닫히지 않습니다.");
    } finally { void browser.close().catch(() => undefined); }
  }
  fs.rmSync(file, { force: true });
}

// 크롬을 끝낸다. 스스로 닫게 해 로그인을 저장하고, 멈춰 있으면 강제로 끝낸다.
async function closeChrome(chrome: ChildProcess, browser: Browser | null): Promise<void> {
  if (!ended(chrome) && !(browser?.isConnected() && await askToClose(browser, () => ended(chrome)))) chrome.kill("SIGKILL");
  void browser?.close().catch(() => undefined);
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
  return { context, limited: true, close: () => context.close() };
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
  let chrome: ChildProcess | null = null; let browser: Browser | null = null;
  try {
    const port = await freePort();
    chrome = spawn(executablePath, [
      `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check", "--hide-crash-restore-bubble",
      // 창이 가려져 있어도 채팅 옆 화면은 계속 그려야 한다.
      "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
      // 키체인 암호를 묻는 창은 채팅 옆에서 보이지 않는다.
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ...(process.platform === "linux" ? ["--password-store=basic", "--ozone-platform=x11", "--disable-dev-shm-usage"] : []),
      ...(root() ? ["--no-sandbox"] : []),
      "about:blank",
    ], { env, stdio: "ignore", detached: process.platform !== "win32" });
    let failed: Error | null = null;
    chrome.once("error", (error) => { failed = error; });
    fs.writeFileSync(path.join(profile, PORT_FILE), JSON.stringify({ port, pid: chrome.pid }), { mode: 0o600 });
    let url: string | null = null;
    for (const until = Date.now() + START_TIMEOUT_MS; !url && Date.now() < until;) {
      if (failed || ended(chrome)) throw new Error("브라우저가 켜지자마자 꺼졌습니다. 이 프로젝트의 브라우저 창이 이미 열려 있는지 확인해 주세요.");
      url = await endpoint(port);
      if (!url) await sleep(100);
    }
    if (!url) throw new Error("브라우저가 제때 켜지지 않았습니다. 다시 열어 주세요.");
    const { chromium } = await import("playwright-core");
    browser = await chromium.connectOverCDP(url, { timeout: START_TIMEOUT_MS });
    const cdp = await browser.newBrowserCDPSession();
    cdp.on("Browser.downloadWillBegin", onDownload);
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    const running = chrome; const connected = browser; const context = browser.contexts()[0];
    return {
      context, limited: false,
      close: async () => { await closeChrome(running, connected); screen?.kill(); fs.rmSync(path.join(profile, PORT_FILE), { force: true }); },
    };
  } catch (error) {
    if (chrome) await closeChrome(chrome, browser);
    screen?.kill();
    throw error;
  }
}
