import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BrowserApp } from "../../shared/browser";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import { extractLargeZip } from "../core/unzip";
import { findBrowserExecutable } from "./browser-rules";
import { browserEnv, probeBrowser } from "./browser-launch";

const log = createLogger("browser");
// 구글이 자동화용으로 공개하는 Chrome for Testing. 앱 식별자가 달라 사용자의 크롬과 섞이지 않는다(#355).
const CATALOG_URL = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";
const FILE_ROOT = "https://storage.googleapis.com/chrome-for-testing-public/";
const PLATFORMS: Record<string, { name: string; file: string }> = {
  "darwin-arm64": { name: "mac-arm64", file: "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" },
  "darwin-x64": { name: "mac-x64", file: "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" },
  "win32-x64": { name: "win64", file: "chrome.exe" },
  "linux-x64": { name: "linux64", file: "chrome" },
  "linux-arm64": { name: "linux-arm64", file: "chrome" },
};
const VERSION = /^\d+(?:\.\d+){3}$/;
const CHECK_MS = 24 * 60 * 60_000;
// 아무것도 오지 않으면 끊긴 것으로 본다.
const STALL_MS = 60_000;
// 받은 파일과 푼 파일이 함께 있을 자리. 푼 크기는 받은 크기의 두 배쯤이다.
const DISK_TIMES = 3.5;

interface Release { version: string; url: string; bytes: number }
export interface DedicatedBrowserOptions {
  dataDir: string;
  // 쓰는 중인 브라우저가 있으면 옛 버전을 지우지 않는다.
  busy: () => boolean;
  // 아래는 시험에서 바꿔 끼운다.
  platform?: NodeJS.Platform; arch?: string; env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch; installed?: () => string | null; probe?: (file: string) => Promise<string>; freeBytes?: () => number;
}

const newer = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });
const major = (version: string | null | undefined): number => Number(version?.split(".")[0]) || 0;

// 설치된 브라우저의 버전. 켜지 않고 파일에서 읽는다. 맥에서 켜면 사용자의 크롬과 섞이고, 윈도우에서는 --version이 창을 띄운다.
async function installedVersion(file: string): Promise<string | null> {
  try {
    if (process.platform === "darwin") return /<key>CFBundleShortVersionString<\/key>\s*<string>([\d.]+)</.exec(fs.readFileSync(path.join(path.dirname(file), "..", "Info.plist"), "utf8"))?.[1] ?? null;
    if (process.platform === "win32") return fs.readdirSync(path.dirname(file)).filter((name) => VERSION.test(name)).sort(newer).at(-1) ?? null;
    return await new Promise((resolve) => { execFile(file, ["--version"], { env: browserEnv(), timeout: 5_000 }, (error, stdout) => resolve(error ? null : /\d+(?:\.\d+)+/.exec(stdout)?.[0] ?? null)); });
  } catch { return null; }
}

// WAM 브라우저로 쓸 프로그램을 고르고, 전용 브라우저를 사용자가 시킬 때만 받아 둔다(#355).
export class DedicatedBrowser {
  private readonly root: string;
  private readonly platform: { name: string; file: string } | undefined;
  private release: { value: Release; at: number } | null = null;
  private job: { received: number; checking: boolean } | null = null;
  private error: BrowserApp["error"] = null;

  constructor(private readonly options: DedicatedBrowserOptions) {
    this.root = path.join(options.dataDir, "browser-app");
    this.platform = PLATFORMS[`${options.platform ?? process.platform}-${options.arch ?? process.arch}`];
  }

  // 화면에 보일 상태. 받을 수 있는 버전을 하루에 한 번 확인한다.
  async status(): Promise<BrowserApp> {
    if (this.platform && !this.fixed() && !this.job && Date.now() - (this.release?.at ?? 0) > CHECK_MS) await this.findRelease().catch((error) => log.warn("전용 브라우저의 새 버전을 확인하지 못했습니다", { error }));
    const version = this.versions().at(-1) ?? null;
    const release = this.release?.value;
    return {
      supported: Boolean(this.platform) && !this.fixed(), version,
      available: release && (!version || newer(release.version, version) > 0) ? { version: release.version, bytes: release.bytes } : null,
      job: this.job && { ...this.job }, error: this.error,
      useInstalled: this.useInstalled(), hasInstalled: Boolean(this.installed()),
    };
  }

  // 받기 시작한다. 이미 받고 있으면 그대로 둔다.
  download(): void {
    if (this.job) return;
    this.job = { received: 0, checking: false }; this.error = null;
    void this.install().catch((error: unknown) => {
      log.warn("전용 브라우저를 준비하지 못했습니다", { error });
      this.error = error instanceof TextError ? error.localized : new TextError("전용 브라우저를 받지 못했습니다: {reason}", { reason: error instanceof Error ? error.message : String(error) }).localized;
    }).finally(() => { this.job = null; });
  }

  // 전용 브라우저가 막히는 사이트를 위해, 이 컴퓨터에 설치된 브라우저로 열게 한다.
  setUseInstalled(on: boolean): void {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = path.join(this.root, "use-installed");
    if (on) fs.writeFileSync(file, ""); else fs.rmSync(file, { force: true });
  }

  // 이 프로필을 열 프로그램. 더 새로운 브라우저가 쓰던 프로필은 열면 로그인이 깨질 수 있어 열지 않는다.
  async choose(profile: string): Promise<string> {
    const own = this.fixed() || this.useInstalled() ? undefined : this.versions().at(-1);
    const file = own ? this.fileOf(own) : this.installed();
    if (!file) throw this.fixed() || !this.platform
      ? new TextError("이 컴퓨터에서 Chrome을 찾지 못했습니다. Chrome이나 Edge를 설치한 뒤 다시 열어 주세요.")
      : new TextError("이 컴퓨터에 쓸 브라우저가 없습니다. 채팅 옆 브라우저를 열어 전용 브라우저를 받아 주세요.");
    if (this.fixed()) return file;
    let saved = 0;
    try { saved = major(fs.readFileSync(path.join(profile, "Last Version"), "utf8").trim()); } catch { /* 처음 쓰는 프로필이다. */ }
    const now = major(own ?? await installedVersion(file));
    if (saved && now && now < saved) throw own
      ? new TextError("이 프로젝트의 로그인은 더 새로운 브라우저({saved})로 저장돼 있어 전용 브라우저({now})로 열지 않았습니다. 로그인은 그대로 있습니다. 전용 브라우저를 업데이트하거나, 브라우저 메뉴에서 설치된 브라우저로 여세요.", { saved, now })
      : new TextError("이 프로젝트의 로그인은 더 새로운 브라우저({saved})로 저장돼 있어 설치된 브라우저({now})로 열지 않았습니다. 로그인은 그대로 있습니다. 설치된 브라우저를 업데이트하거나, 브라우저 메뉴에서 전용 브라우저로 여세요.", { saved, now });
    return file;
  }

  // 쓰지 않는 옛 버전과 받다 만 파일을 지운다. 윈도우에서 쓰는 중이면 이름을 바꿀 수 없어 그대로 남는다.
  prune(): void {
    if (this.job || this.options.busy()) return;
    const keep = this.versions().at(-1);
    for (const name of this.entries()) {
      if (name === keep || !VERSION.test(name) && !name.startsWith(".")) continue;
      const old = path.join(this.root, name.startsWith(".") ? name : `.old-${name}`);
      try { if (!name.startsWith(".")) fs.renameSync(path.join(this.root, name), old); } catch { continue; }
      void fs.promises.rm(old, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }

  private fixed(): boolean { return Boolean((this.options.env ?? process.env).WEB_AGENT_MANAGER_BROWSER_PATH); }
  private installed(): string | null { return (this.options.installed ?? findBrowserExecutable)(); }
  private useInstalled(): boolean { return fs.existsSync(path.join(this.root, "use-installed")); }
  private entries(): string[] { try { return fs.readdirSync(this.root); } catch { return []; } }
  private fileOf(version: string): string { return path.join(this.root, version, `chrome-${this.platform!.name}`, ...this.platform!.file.split("/")); }
  private versions(): string[] { return this.platform ? this.entries().filter((name) => VERSION.test(name) && fs.existsSync(this.fileOf(name))).sort(newer) : []; }

  // 공식 목록에서 지금의 안정판을 찾는다. 공식 주소가 아니면 쓰지 않는다.
  private async findRelease(): Promise<Release> {
    const fetcher = this.options.fetcher ?? fetch;
    const { name } = this.platform!;
    const reply = await fetcher(CATALOG_URL, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
    const stable = (await reply.json() as { channels?: { Stable?: { version?: unknown; downloads?: { chrome?: Array<{ platform: string; url: string }> } } } }).channels?.Stable;
    const version = String(stable?.version); const url = `${FILE_ROOT}${version}/${name}/chrome-${name}.zip`;
    if (!VERSION.test(version) || stable?.downloads?.chrome?.find((item) => item.platform === name)?.url !== url) throw new TextError("공식 목록에서 이 컴퓨터에 맞는 파일을 찾지 못했습니다.");
    const head = await fetcher(url, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(15_000) });
    const bytes = Number(head.headers.get("content-length"));
    if (!head.ok || !bytes) throw new Error(`HTTP ${head.status}`);
    this.release = { value: { version, url, bytes }, at: Date.now() };
    return this.release.value;
  }

  // 받고, 풀고, 한 번 켜서 버전을 확인한 뒤에만 쓸 수 있는 자리로 옮긴다.
  private async install(): Promise<void> {
    if (!this.platform || this.fixed()) throw new TextError("이 컴퓨터에서는 전용 브라우저를 쓸 수 없습니다.");
    const { version, url, bytes } = await this.findRelease();
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    for (const name of this.entries()) if (name.startsWith(".")) fs.rmSync(path.join(this.root, name), { recursive: true, force: true, maxRetries: 3 });
    const { bavail, bsize } = fs.statfsSync(this.root);
    if ((this.options.freeBytes?.() ?? bavail * bsize) < bytes * DISK_TIMES) throw new TextError("디스크에 {size}MB가 비어 있어야 전용 브라우저를 받을 수 있습니다.", { size: Math.ceil(bytes * DISK_TIMES / 1e6) });
    const place = path.join(this.root, `.new-${process.pid}`); const zip = path.join(place, "chrome.zip");
    fs.mkdirSync(place, { mode: 0o700 });
    try {
      await this.fetchTo(url, zip, bytes);
      this.job!.checking = true;
      await extractLargeZip(zip, path.join(place, "out"));
      const ran = await (this.options.probe ?? probeBrowser)(path.join(place, "out", `chrome-${this.platform.name}`, ...this.platform.file.split("/")));
      if (ran !== version) throw new TextError("받은 브라우저의 버전이 공식 목록과 다릅니다({version}).", { version: ran });
      // 윈도우는 방금 끈 프로그램의 파일을 잠시 잡고 있다.
      for (let tries = 0; ; tries += 1) {
        try { if (!this.versions().includes(version)) fs.renameSync(path.join(place, "out"), path.join(this.root, version)); break; } catch (error) { if (tries >= 20) throw error; await new Promise((resolve) => { setTimeout(resolve, 250); }); }
      }
    } finally { await fs.promises.rm(place, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined); }
    this.job = null;
    this.prune();
  }

  // 받으면서 진행 상황을 세고, 크기와 서버가 알려 준 MD5가 맞는지 본다. 공식 목록에는 해시가 없다.
  private async fetchTo(url: string, target: string, bytes: number): Promise<void> {
    const stall = new AbortController(); let timer = setTimeout(() => stall.abort(), STALL_MS);
    try {
      const reply = await (this.options.fetcher ?? fetch)(url, { redirect: "error", signal: stall.signal });
      if (!reply.ok || !reply.body) throw new Error(`HTTP ${reply.status}`);
      const hash = crypto.createHash("md5"); const { job } = this;
      await pipeline(Readable.fromWeb(reply.body as never), async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          clearTimeout(timer); timer = setTimeout(() => stall.abort(), STALL_MS);
          hash.update(chunk); job!.received += chunk.length;
          if (job!.received > bytes) break;
          yield chunk;
        }
      }, fs.createWriteStream(target, { mode: 0o600 }));
      const expected = /md5=([\w+/=]+)/.exec(reply.headers.get("x-goog-hash") ?? "")?.[1];
      if (job!.received !== bytes || expected && hash.digest("base64") !== expected) throw new TextError("받은 파일이 온전하지 않습니다. 다시 받아 주세요.");
    } catch (error) { throw stall.signal.aborted ? new TextError("내려받기가 멈췄습니다. 다시 받아 주세요.") : error; } finally { clearTimeout(timer); }
  }
}
