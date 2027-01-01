import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BrowserChannel } from "../../shared/browser";
import { LANGUAGES, type Language } from "../../shared/i18n";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import { CdpBrowser, type CdpContext, type CdpPage } from "./browser-cdp";
import { usesDirectTerminals } from "./direct-terminal";
import { exactTmuxTarget, startTmuxSession } from "./tmux-input";

// 크롬을 창 없이 직접 켠 뒤 순수 CDP로 연결한다(#318, #342). 화면은 채팅 옆에서만 보므로 사람이 쓰는 화면에 창을 띄우지 않고, 리눅스 서버에 가상 화면도 필요 없다(#355).
const log = createLogger("browser");
const START_TIMEOUT_MS = 20_000;
// 맥의 Brave는 스스로 새 버전을 받아 끌 때 앱을 바꾼다. WAM이 확인하지 않은 파일로 바뀌고 버전도 어긋난다(#355). 다른 브라우저는 이 값을 무시한다.
const NO_SELF_UPDATE = "--disable-brave-update";
const CLOSE_TIMEOUT_MS = 5_000;
// 사용자가 자기 브라우저에서 허용을 누를 시간
const ATTACH_TIMEOUT_MS = 80_000;
const PORT_FILE = "wam-browser.json";
// 이 프로필의 브라우저가 창으로 켰을 때 쓰는 이름
const NAME_FILE = "wam-browser-name";
export const SCREEN = { width: 1_920, height: 1_200 };
// 창 없이 켰을 때 페이지가 처음 갖는 크기. 보는 화면이 생기면 그 크기로 바꾼다.
const WINDOWLESS_SIZE = [1_296, 888];
const PASSED_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "USER", "USERNAME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "SYSTEMROOT", "WINDIR", "COMSPEC", "FONTCONFIG_PATH"];

export interface LaunchedBrowser {
  context: CdpContext;
  // 쓰던 브라우저에 연결했으면 그 종류. 이때 context에는 사용자의 다른 탭도 있으므로 탭은 pages로만 찾는다(#291).
  attached: BrowserChannel | null;
  pages(): CdpPage[];
  newPage(): Promise<CdpPage>;
  onPage(listener: (page: CdpPage) => void): void;
  // 스스로 끝나 프로필까지 저장했으면 true. 멈춰서 강제로 끝냈거나 갑자기 꺼졌으면 false다.
  close(): Promise<boolean>;
}
export interface LaunchOptions {
  executablePath: string; profile: string; env: Record<string, string>; language?: Language; onDownload: () => void; findProgram?: (name: string) => string | null; throughTmux?: boolean;
  // 이 서버가 쓸 수 있는 CPU 코어 수. 컨테이너의 한도면 호스트의 코어보다 적다.
  cpuCores?: number;
}
// 켜 둔 크롬의 프로세스. tmux를 거쳐 켜면 우리의 자식이 아니라서 번호로 다룬다.
// exit는 끝난 이유다. tmux를 거치면 알 수 없다.
interface Running { pid: number | undefined; ended(): boolean; exit?(): { code: number | null; signal: string | null }; kill(): void }

// WAM이 켠 브라우저는 모든 탭을 WAM이 쓴다.
const everyPage = (context: CdpContext): Pick<LaunchedBrowser, "attached" | "pages" | "newPage" | "onPage"> => ({
  attached: null,
  pages: () => context.pages(),
  newPage: () => context.newPage(),
  onPage: (listener) => { context.on("page", listener); },
});

// 서버의 비밀 환경변수를 브라우저에 넘기지 않는다.
export const browserEnv = (): Record<string, string> => Object.fromEntries(PASSED_ENV.flatMap((name) => process.env[name] ? [[name, process.env[name]!]] : []));

const root = (): boolean => process.getuid?.() === 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const hasLinuxGpu = (): boolean => process.platform === "linux" && fs.existsSync("/dev/dri");

// WAM 언어 설정에 맞는 Chrome 로케일·Accept-Language·LANGUAGE 값을 돌려준다.
function browserLocale(language: Language = "ko"): { locale: string; acceptLanguages: string; envLanguage: string } {
  const locale = LANGUAGES.find((item) => item.id === language)?.locale ?? "ko-KR";
  const base = locale.split("-")[0];
  const envBase = locale.replace("-", "_");
  return {
    locale,
    acceptLanguages: base === "en" ? `${locale},en` : `${locale},${base},en-US,en`,
    envLanguage: `${envBase}:${base}`,
  };
}

// Chrome 프로필의 언어 선호 설정을 WAM 언어에 맞춘다. OS 로케일이 POSIX여도 웹 요청과 navigator.languages가 일치한다.
function applyProfileLanguage(profile: string, acceptLanguages: string): void {
  const dir = path.join(profile, "Default");
  const file = path.join(dir, "Preferences");
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const prefs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> : {};
    const intl = (prefs.intl && typeof prefs.intl === "object" && !Array.isArray(prefs.intl) ? prefs.intl : {}) as Record<string, unknown>;
    if (intl.accept_languages === acceptLanguages && intl.selected_languages === acceptLanguages) return;
    prefs.intl = { ...intl, accept_languages: acceptLanguages, selected_languages: acceptLanguages };
    fs.writeFileSync(file, JSON.stringify(prefs), { mode: 0o600 });
  } catch (error) {
    log.warn("브라우저 언어 설정을 저장하지 못했습니다", { error });
  }
}

// PATH에서 프로그램을 찾는다.
function findProgram(name: string): string | null {
  return (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, name)).find((file) => fs.existsSync(file)) ?? null;
}

// 비어 있는 포트를 고른다. 크롬은 포트를 0으로 맡기면 자동화 중이라고 표시한다.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)); });
  });
}

// 그 포트에서 답하는 크롬이 스스로 알리는 값. 없으면 null이다.
async function describeChrome(port: number): Promise<Record<string, unknown> | null> {
  try { return await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })).json() as Record<string, unknown>; } catch { return null; }
}

// 같은 브라우저를 창으로 켰을 때의 이름과 상표 정보(Client Hints). 창 없이 켜면 이름에만 Headless가 붙는다.
// program은 그 브라우저의 실행 파일이다. 프로필은 다른 브라우저로 옮겨 갈 수 있다.
interface BrowserName { program: string; version: string; userAgent: string; metadata: Record<string, unknown> }

// 켜진 브라우저가 페이지에 알리는 이름과 상표 정보를 읽는다. 크롬은 빈 페이지에는 상표 정보를 알려 주지 않아 크롬 안의 페이지에서 읽는다.
async function readName(context: CdpContext): Promise<Pick<BrowserName, "userAgent" | "metadata">> {
  const page = await context.newPage();
  try {
    await page.goto("chrome://version");
    return await page.evaluate(async () => ({
      userAgent: navigator.userAgent,
      metadata: await (navigator as unknown as { userAgentData: { getHighEntropyValues(hints: string[]): Promise<Record<string, unknown>> } }).userAgentData.getHighEntropyValues(["architecture", "bitness", "fullVersionList", "model", "platformVersion", "wow64", "formFactors"]),
    }));
  } finally { await page.close(); }
}

// 이름을 정하지 않고 켠 브라우저에서, 창으로 켰을 때의 이름을 알아낸다.
async function learnName(browser: CdpBrowser): Promise<Pick<BrowserName, "userAgent" | "metadata">> {
  const { userAgent, metadata } = await readName(browser.contexts()[0]);
  return { userAgent: userAgent.replace("HeadlessChrome/", "Chrome/"), metadata };
}

// 실행 옵션으로 이름을 정하면 Brave는 상표를, 크롬은 CPU 종류 같은 자세한 값을 비운다. 원래와 다르면 앞서 읽은 값을 페이지와 워커에 돌려준다(#389).
async function restoreMetadata(context: CdpContext, { userAgent, metadata }: BrowserName): Promise<void> {
  if (!isDeepStrictEqual((await readName(context)).metadata, metadata)) await context.setName({ userAgent, userAgentMetadata: metadata });
}

// 그 포트에서 답하는 크롬의 연결 주소. 없으면 null이다.
async function endpoint(port: number): Promise<string | null> {
  const url = (await describeChrome(port))?.webSocketDebuggerUrl;
  return typeof url === "string" ? url : null;
}

// 그 번호의 프로세스가 아직 있는지. 권한이 없어 신호를 못 보내도 있는 것이다.
function alive(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  // tmux는 끝난 자식의 번호를 늦게 거둘 때가 있다. 그 번호는 이미 끝난 것이다.
  return process.platform === "win32" || !spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 }).stdout?.trim().startsWith("Z");
}

// 그 번호가 이 프로필로 켠 크롬인지. 번호는 다른 프로그램이 다시 쓸 수 있어 실행 인자로 확인한다. 윈도우에서는 알 수 없어 false다.
function usesProfile(pid: number, profile: string): boolean {
  if (!pid || process.platform === "win32") return false;
  return ` ${spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 }).stdout ?? ""}`.includes(` --user-data-dir=${profile} `);
}

// 크롬에 닫으라고 하고 끝날 때까지 기다린다. 크롬이 멈춰 답하지 않아도 정해진 시간 안에 돌아온다.
async function askToClose(browser: CdpBrowser, gone: () => boolean | Promise<boolean>): Promise<boolean> {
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
  let url = port ? await endpoint(port) : null;
  // 서버가 바쁘면 답이 늦을 수 있다. 프로세스가 아직 있으면 몇 번 더 물어본다.
  for (let tries = 0; port && !url && tries < 3 && alive(pid); tries += 1) { await sleep(300); url = await endpoint(port); }
  // 연결 주소는 켤 때마다 새로 만들어져, 같은 포트를 쓰게 된 다른 크롬과 구분된다. 주소를 적기 전에 서버가 꺼졌으면 프로세스 번호로 본다.
  // 멈춰서 답하지 않는 크롬은 실행할 때 준 프로필 폴더로 알아본다.
  const stuck = !url && usesProfile(pid, profile);
  if (stuck || url && (own ? url === own : alive(pid))) {
    const gone = async (): Promise<boolean> => !await endpoint(port) && !alive(pid);
    const browser = url ? await CdpBrowser.connect(url, { timeout: START_TIMEOUT_MS }).catch(() => null) : null;
    try {
      let closed = Boolean(browser) && await askToClose(browser!, gone);
      // WAM이 켠 그 크롬이 틀림없는데 닫히지 않는다. 두면 이 프로필을 다시 쓸 수 없으므로 끝낸다.
      if (!closed && pid && (usesProfile(pid, profile) || own && await endpoint(port) === own)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* 그사이 끝났다. */ }
        for (const until = Date.now() + 2_000; !closed && Date.now() < until;) { closed = await gone(); if (!closed) await sleep(50); }
      }
      if (!closed && !await gone()) throw new TextError("앞서 켠 브라우저가 닫히지 않아 새로 켜지 않았습니다. 잠시 뒤 다시 열어 주세요.");
    } finally { void browser?.close().catch(() => undefined); }
  }
  fs.rmSync(file, { force: true });
}

// 프로필의 잠금이 가리키는 크롬이 아직 도는지. 잠금은 `컴퓨터이름-PID`를 가리키는 링크다(리눅스·맥).
function lockedByOther(profile: string): boolean {
  try { const pid = Number(/-(\d+)$/.exec(fs.readlinkSync(path.join(profile, "SingletonLock")))?.[1]); return pid > 0 && alive(pid); } catch { return false; }
}

// 크롬을 끝낸다. 스스로 닫게 해 로그인을 저장하고, 멈춰 있으면 강제로 끝낸다.
async function closeChrome(chrome: Running, browser: CdpBrowser | null, profile?: string): Promise<boolean> {
  const clean = !chrome.ended() && Boolean(browser?.isConnected()) && await askToClose(browser!, () => chrome.ended());
  if (!chrome.ended()) {
    chrome.kill();
    const until = Date.now() + 2_000;
    while (!chrome.ended() && Date.now() < until) await sleep(50);
  }
  // 같은 프로필을 쓰는 다른 크롬이 살아 있으면 그 잠금을 지우지 않는다. 지우면 둘이 함께 써 로그인이 깨진다.
  if (!clean && profile && !lockedByOther(profile)) {
    for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
      fs.rmSync(path.join(profile, lock), { force: true });
    }
  }
  void browser?.close().catch(() => undefined);
  return clean;
}

// 루트로 켠 크롬의 그래픽 프로세스는 루트의 특권을 내려놓는다. 다른 사용자의 홈처럼 남에게 닫힌 폴더 아래에 브라우저가 있으면
// 제 그래픽 파일을 열지 못해 WebGL이 꺼진다(#390). 특권 없이도 그 폴더까지 들어갈 수 있는 그룹을 고른다. 바꿀 필요가 없거나 그런 그룹이 없으면 undefined다.
export function groupToReach(file: string): number | undefined {
  if (!root()) return undefined;
  const folders: fs.Stats[] = [];
  for (let folder = path.dirname(file); ; folder = path.dirname(folder)) { folders.push(fs.statSync(folder)); if (folder === path.dirname(folder)) break; }
  const opens = (groups: number[]): boolean => folders.every(({ uid, gid, mode }) => mode & (uid === 0 ? 0o100 : groups.includes(gid) ? 0o010 : 0o001));
  if (opens([process.getgid!(), ...process.getgroups!()])) return undefined;
  const group = folders.map(({ gid }) => gid).find((gid) => opens([gid]));
  if (group === undefined) log.warn("브라우저가 있는 폴더의 권한 때문에 WebGL이 켜지지 않을 수 있습니다", { folder: path.dirname(file) });
  return group;
}

// 크롬을 직접 켠다. group을 주면 그 그룹으로 켠다.
function startDirectly(executablePath: string, args: string[], env: Record<string, string>, group?: number): Running {
  const child = spawn(executablePath, args, { env, stdio: "ignore", detached: process.platform !== "win32", ...(group === undefined ? {} : { gid: group }) });
  let failed = false;
  child.once("error", () => { failed = true; });
  return {
    pid: child.pid,
    ended: () => failed || child.exitCode !== null || child.signalCode !== null,
    exit: () => ({ code: child.exitCode, signal: child.signalCode }),
    kill: () => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* 이미 끝났거나 단일 프로세스 */ }
      }
      child.kill("SIGKILL");
    },
  };
}

// 화면 없이 빈 프로필로 한 번 켜서 도는지 보고 버전을 돌려준다. 켜지지 않으면 이유를 알린다(#355).
export async function probeBrowser(executablePath: string): Promise<string> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wam-browser-check-")); const port = await freePort();
  const child = spawn(executablePath, ["--headless=new", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--disable-dev-shm-usage", NO_SELF_UPDATE,
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), ...(process.platform === "linux" ? ["--password-store=basic"] : []), ...(root() ? ["--no-sandbox"] : []), "about:blank"], { env: browserEnv(), stdio: ["ignore", "ignore", "pipe"] });
  let output = ""; let failed = false;
  child.stderr.on("data", (data: Buffer) => { output = `${output}${data}`.slice(-20_000); });
  child.once("error", (error) => { failed = true; output = error.message; });
  const ended = (): boolean => failed || child.exitCode !== null || child.signalCode !== null;
  try {
    for (const until = Date.now() + 2 * START_TIMEOUT_MS; !ended() && Date.now() < until; await sleep(100)) {
      const version = /\d+(?:\.\d+){3}/.exec(String((await describeChrome(port))?.Browser))?.[0];
      if (version) return version;
    }
    const missing = process.platform === "linux" ? [...(spawnSync("ldd", [executablePath], { encoding: "utf8", timeout: 5_000 }).stdout ?? "").matchAll(/^\s*(\S+) => not found/gm)].map((match) => match[1]) : [];
    if (missing.length) throw new TextError("이 컴퓨터에 전용 브라우저가 쓰는 시스템 라이브러리가 없습니다: {names}", { names: [...new Set(missing)].join(", ") });
    // 우분투 등은 일반 사용자가 내려받은 크로뮴의 샌드박스를 막는다. 샌드박스를 끄고 켜지는 않는다.
    if (/No usable sandbox|SUID sandbox helper/.test(output)) throw new TextError("이 리눅스는 내려받은 브라우저의 보호 기능(샌드박스)을 막습니다. 배포판의 패키지로 설치한 Chrome이나 Brave를 써 주세요.");
    throw new TextError("받은 전용 브라우저가 이 컴퓨터에서 켜지지 않았습니다: {reason}", { reason: output.trim().split("\n").at(-1)?.slice(0, 300) || `${child.signalCode ?? child.exitCode ?? "timeout"}` });
  } finally {
    child.kill("SIGKILL");
    for (const until = Date.now() + 5_000; !ended() && Date.now() < until;) await sleep(50);
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
}

// 맥은 정식 서명이 없는 앱이 켠 크롬이 같은 네트워크의 기기에 접속하지 못하게 막는다. 터미널에서 켠 tmux를 거치면 막지 않는다(#206, #336).
// tmux가 꺼져 있으면 null이다. 여기서 tmux를 켜면 채팅까지 막힌다.
function startThroughTmux(name: string, cwd: string, executablePath: string, args: string[], env: Record<string, string>): Running | null {
  const tmux = (...words: string[]): string | null => { const { status, stdout } = spawnSync("tmux", words, { encoding: "utf8", timeout: 5_000 }); return status === 0 ? stdout.trim() : null; };
  // tmux 서버의 환경변수를 넘기지 않고 크롬으로 프로세스를 교체한다.
  const command = ["-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), executablePath, ...args];
  if (startTmuxSession(name, { cols: 80, rows: 24, cwd, env: {}, command: "/usr/bin/env", args: command, existingServerOnly: true }).status !== 0) return null;
  const current = (): number => Number(tmux("display-message", "-p", "-t", exactTmuxTarget(name), "#{pane_pid}")) || 0;
  const pid = current();
  // 번호는 다른 프로그램이 다시 쓸 수 있어, 아직 그 창의 크롬일 때만 끝낸다.
  return { pid: pid || undefined, ended: () => !alive(pid), kill: () => { if (pid && current() === pid) try { process.kill(pid, "SIGKILL"); } catch { /* 그사이 끝났다. */ } } };
}

// 켜져 있는 사용자의 브라우저에 연결해 새 탭을 연다. 사용자가 원격 디버깅을 켜고 연결할 때마다 허용해야 한다(#291).
export async function attachBrowser(channel: BrowserChannel, endpointUrl: string = channel): Promise<LaunchedBrowser> {
  const name = channel === "chrome" ? "Chrome" : "Edge";
  let browser: CdpBrowser;
  // 쓰던 브라우저의 내려받기나 화면 설정을 바꾸지 않는다.
  try { browser = await CdpBrowser.connect(endpointUrl, { noDefaults: true, timeout: ATTACH_TIMEOUT_MS }); } catch (error) {
    const text = String(error);
    log.info("쓰던 브라우저에 연결하지 못했습니다", { channel, error });
    throw /DevToolsActivePort|ECONNREFUSED/.test(text) ? new TextError("이 컴퓨터에서 켜져 있는 {name}에 연결할 수 없습니다. {name} 주소창에 {scheme}://inspect/#remote-debugging을 열어 원격 디버깅을 허용한 뒤 다시 눌러 주세요.", { name, scheme: channel === "chrome" ? "chrome" : "edge" }) : new TextError("{name}에서 연결을 허용하지 않았습니다. 다시 누르고 {name}에 뜨는 창에서 허용해 주세요.", { name });
  }
  const context = browser.contexts()[0];
  // 듣는 곳이 없으면 사용자의 다른 탭에 뜬 확인창까지 저절로 닫힌다.
  context.on("dialog", () => undefined);
  const own = new Set<CdpPage>();
  const listeners: Array<(page: CdpPage) => void> = [];
  try { own.add(await context.newPage({ focus: false })); } catch (error) { void browser.close().catch(() => undefined); throw error; }
  const add = (page: CdpPage): void => { own.add(page); for (const listener of listeners) listener(page); };
  // WAM의 탭에서 열린 새 창만 함께 쓴다. 사용자가 연 탭은 보지 않는다.
  context.on("page", (page: CdpPage) => { void page.opener().then((opener) => { if (opener && own.has(opener)) add(page); }).catch(() => undefined); });
  return {
    context, attached: channel,
    pages: () => context.pages().filter((page) => own.has(page)),
    newPage: async () => { const page = await context.newPage({ focus: false }); add(page); return page; },
    onPage: (listener) => { listeners.push(listener); },
    // 연결만 끊는다. 브라우저와 탭은 그대로 둔다.
    close: async () => { await browser.close(); return true; },
  };
}

// 이 프로세스가 쓸 수 있는 CPU 번호. 리눅스가 아니면 비어 있다.
function allowedCpus(): number[] {
  if (process.platform !== "linux") return [];
  try { return cpuList(/^Cpus_allowed_list:\s*(\S+)/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1] ?? ""); } catch { return []; }
}

// "0-3,8"을 번호로 푼다.
export function cpuList(text: string): number[] {
  return text.split(",").filter(Boolean).flatMap((part) => { const [from, to = from] = part.split("-").map(Number); return Array.from({ length: to - from + 1 }, (_, index) => from + index); });
}

// 컨테이너의 CPU 한도가 호스트의 코어보다 적으면 브라우저를 한도만큼의 코어에 묶는다. 묶지 않으면 크롬이 모든 코어로 한꺼번에 일해
// 0.1초치 한도를 앞에서 다 쓰고, 남은 시간에는 WAM까지 함께 멈춘다. 페이지를 여는 내내 이것이 되풀이됐다(#369).
export function keepWithinCores(program: string, args: string[], cores: number | undefined, cpus: number[], taskset: string | null): { program: string; args: string[] } {
  const count = Math.ceil(cores ?? Infinity);
  if (!taskset || count < 1 || count >= cpus.length) return { program, args };
  return { program: taskset, args: ["-c", cpus.slice(0, count).join(","), program, ...args] };
}

// 맥에서는 기존 tmux 서버를 거쳐 실행하고, 그 외에는 직접 실행한다.
async function startProgram(options: LaunchOptions, name: string, env: Record<string, string>, program: string, args: string[]): Promise<Running> {
  const throughTmux = options.throughTmux ?? (process.platform === "darwin" && !usesDirectTerminals());
  const child = throughTmux ? startThroughTmux(name, options.profile, program, args, env) : null;
  if (throughTmux && !child) log.warn("tmux가 꺼져 있어 브라우저를 직접 켭니다. 맥에서는 같은 네트워크의 기기에 접속하지 못할 수 있습니다.");
  if (child) return child;
  const cpus = allowedCpus(); const kept = keepWithinCores(program, args, options.cpuCores, cpus, cpus.length ? (options.findProgram ?? findProgram)("taskset") : null);
  // 있어도 쓸 수 없는 컴퓨터에서는 묶지 않고 켠다.
  const usable = kept.program === program || await new Promise<boolean>((resolve) => { execFile(kept.program, ["-c", kept.args[1], "true"], { timeout: 5_000 }, (error) => resolve(!error)); });
  if (!usable) log.warn("브라우저를 정한 코어에 묶지 못해 그대로 켭니다", { cpus: kept.args[1] });
  return startDirectly(usable ? kept.program : program, usable ? kept.args : args, env, groupToReach(program));
}

// 프로필 하나로 브라우저를 켠다.
export async function launchBrowser(options: LaunchOptions): Promise<LaunchedBrowser> {
  const { executablePath, profile, onDownload } = options;
  const { locale, acceptLanguages, envLanguage } = browserLocale(options.language);
  const env: Record<string, string> = { ...options.env, LANGUAGE: envLanguage };
  await closeLeftover(profile);
  applyProfileLanguage(profile, acceptLanguages);
  let chrome: Running | null = null; let browser: CdpBrowser | null = null;
  try {
    let port = 0;
    const args = [
      `--user-data-dir=${profile}`, `--lang=${locale}`,
      "--no-first-run", "--no-default-browser-check", "--hide-crash-restore-bubble", NO_SELF_UPDATE,
      // 창이 가려져 있어도 채팅 옆 화면은 계속 그려야 한다.
      "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
      // 키체인 암호를 묻는 창은 채팅 옆에서 보이지 않는다.
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ...(process.platform === "linux" ? ["--password-store=basic", "--disable-dev-shm-usage"] : []),
      // 그래픽카드가 없는 리눅스에서는 WebGL을 끈다. CPU로 흉내 내면 그래픽 이름이 SwiftShader로 보여 검색을 막는 사이트가 있다. 크롬은 옵션이 없어도 스스로 흉내 낸다(#395).
      ...(process.platform === "linux" && !hasLinuxGpu() ? ["--disable-3d-apis"] : []),
      ...(root() ? ["--no-sandbox"] : []),
      // 리눅스에서 창 없이 켜면 마우스가 없다고 여겨, 올려야 열리는 메뉴가 나오지 않는다. 마우스는 채팅 옆 화면에서 온다.
      ...(process.platform === "linux" ? ["--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4"] : []),
      "--headless=new", `--screen-info={${SCREEN.width}x${SCREEN.height}}`, `--window-size=${WINDOWLESS_SIZE.join()}`,
    ];
    // 이름을 페이지마다 CDP로 바꾸면 워커와 다른 사이트의 틀, 요청 헤더에는 Headless가 남아 이름이 둘이 된다. 켤 때 정하면 모든 곳이 같다(#389).
    const nameFile = path.join(profile, NAME_FILE); let name: BrowserName | null = null;
    try { const saved = JSON.parse(fs.readFileSync(nameFile, "utf8")) as BrowserName; if (saved.program === executablePath) name = saved; } catch { /* 이 프로필을 처음 켠다. */ }
    const remember = (url?: string): void => fs.writeFileSync(path.join(profile, PORT_FILE), JSON.stringify({ port, pid: chrome?.pid, url }), { mode: 0o600 });
    let turn = 0;
    // 그 이름으로 켜서 답할 때까지 기다린다. proven은 이 브라우저가 이번에 이미 한 번 켜졌는지다.
    const bring = async (as: BrowserName | null, proven: boolean): Promise<{ url: string; version: string }> => {
      // tmux가 앞의 것을 아직 거두지 않았거나, 꺼진 사이에 다른 프로그램이 포트를 가져갔을 수 있어 켤 때마다 이름과 포트를 달리한다.
      // Brave는 크롬과 달리 지난번 탭을 되살리는 것이 기본이라, 이름을 읽고 다시 켤 때도 앞의 탭이 남는다. 로그인은 여기에 없다(#355).
      const start = async (): Promise<void> => { fs.rmSync(path.join(profile, "Default", "Sessions"), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); port = await freePort(); chrome = await startProgram(options, `wam-browser-${port}-${turn += 1}`, env, executablePath, [...args, `--remote-debugging-port=${port}`, ...(as ? [`--user-agent=${as.userAgent}`] : []), "about:blank"]); remember(); };
      await start(); let again = true;
      for (let until = Date.now() + START_TIMEOUT_MS; Date.now() < until; await sleep(100)) {
        if (chrome!.ended()) {
          // 맥에서 크롬이 켜지다 스스로 죽을 때가 있다(SIGABRT). 한 번만 다시 켠다. 종료 코드로 끝났으면 다시 켜도 같지만, 앞서 켜졌던 것이면 다시 켠다.
          const exit = chrome!.exit?.(); again &&= proven || !exit || Boolean(exit.signal); log.warn("브라우저가 켜지자마자 꺼졌습니다", { exit, again });
          if (!again) throw new TextError("브라우저가 켜지자마자 꺼졌습니다. 이 프로젝트의 브라우저 창이 이미 열려 있는지 확인해 주세요.");
          again = false; await start(); until = Date.now() + START_TIMEOUT_MS; continue;
        }
        const described = await describeChrome(port);
        if (typeof described?.webSocketDebuggerUrl === "string") return { url: described.webSocketDebuggerUrl, version: /\/([\d.]+)/.exec(String(described.Browser))?.[1] ?? "" };
      }
      throw new TextError("브라우저가 제때 켜지지 않았습니다. 다시 열어 주세요.");
    };
    const quit = async (url: string): Promise<void> => { const running = await CdpBrowser.connect(url, { timeout: START_TIMEOUT_MS }); await closeChrome(chrome!, running, profile); };
    let ready = await bring(name, false);
    // 처음 켰거나 브라우저의 버전이 바뀌었으면 이름을 정하지 않고 켜서 읽은 뒤 다시 켠다. 다음부터는 한 번에 켜진다.
    if (name?.version !== ready.version) {
      if (name) { await quit(ready.url); name = null; ready = await bring(null, true); }
      const running = await CdpBrowser.connect(ready.url, { timeout: START_TIMEOUT_MS });
      try { name = { program: executablePath, version: ready.version, ...await learnName(running) }; } catch (error) { log.warn("브라우저의 이름을 읽지 못해 그대로 켭니다", { error }); }
      if (name) { fs.writeFileSync(nameFile, JSON.stringify(name), { mode: 0o600 }); await closeChrome(chrome!, running, profile); ready = await bring(name, true); } else void running.close().catch(() => undefined);
    }
    const { url } = ready;
    remember(url);
    browser = await CdpBrowser.connect(url, { timeout: START_TIMEOUT_MS });
    const cdp = await browser.newBrowserCDPSession();
    cdp.on("Browser.downloadWillBegin", onDownload);
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    const running = chrome!; const connected = browser; const context = browser.contexts()[0];
    if (name) await restoreMetadata(context, name).catch((error) => log.warn("브라우저의 상표 정보를 맞추지 못했습니다", { error }));
    return {
      context, ...everyPage(context),
      close: async () => { const clean = await closeChrome(running, connected, profile); fs.rmSync(path.join(profile, PORT_FILE), { force: true }); return clean; },
    };
  } catch (error) {
    if (chrome) await closeChrome(chrome, browser, profile);
    throw error;
  }
}
