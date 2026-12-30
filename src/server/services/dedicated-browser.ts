import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BrowserApp } from "../../shared/browser";
import { createLogger } from "../core/logger";
import { plainText } from "../../shared/i18n";
import { errorValue, TextError } from "../core/text-error";
import { extractLargeZip } from "../core/unzip";
import { findBrowserExecutable } from "./browser-rules";
import { probeBrowser } from "./browser-launch";

const log = createLogger("browser");
// 전용 브라우저로 쓰는 Brave의 공식 배포(#355). 구글의 Chrome for Testing은 쿠팡이 자주 막고 보호된 영상을 틀지 못했다.
const CATALOG_URL = "https://api.github.com/repos/brave/brave-browser/releases/latest";
const FILE_ROOT = "https://github.com/brave/brave-browser/releases/download/";
// name은 받을 파일, file은 푼 폴더 안의 실행 파일
const PLATFORMS: Record<string, { name: (version: string) => string; file: string }> = {
  "darwin-arm64": { name: (version) => `brave-v${version}-darwin-arm64.zip`, file: "Brave Browser.app/Contents/MacOS/Brave Browser" },
  "darwin-x64": { name: (version) => `brave-v${version}-darwin-x64.zip`, file: "Brave Browser.app/Contents/MacOS/Brave Browser" },
  "win32-arm64": { name: (version) => `brave-v${version}-win32-arm64.zip`, file: "brave.exe" },
  "win32-x64": { name: (version) => `brave-v${version}-win32-x64.zip`, file: "brave.exe" },
  "linux-x64": { name: (version) => `brave-browser-${version}-linux-amd64.zip`, file: "brave" },
  "linux-arm64": { name: (version) => `brave-browser-${version}-linux-arm64.zip`, file: "brave" },
};
const VERSION = /^\d+(?:\.\d+){3}$/;
const CHECK_MS = 24 * 60 * 60_000;
// 목록에 접속하지 못하는 컴퓨터에서 화면을 열 때마다 기다리지 않게 한다.
const RETRY_MS = 10 * 60_000;
// 아무것도 오지 않으면 끊긴 것으로 본다.
const STALL_MS = 60_000;
// 받은 파일과 푼 파일이 함께 있을 자리. 푼 크기는 받은 크기의 두 배쯤이다.
const DISK_TIMES = 3.5;

interface Release { version: string; chromium: string; url: string; bytes: number; sha256: string }
export interface DedicatedBrowserOptions {
  dataDir: string;
  // 쓰는 중인 브라우저가 있으면 옛 버전을 지우지 않는다.
  busy: () => boolean;
  // 아래는 시험에서 바꿔 끼운다.
  platform?: NodeJS.Platform; arch?: string; env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch; installed?: () => string | null; probe?: (file: string) => Promise<string>; freeBytes?: () => number;
}

const newer = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

// 새 프로필에서 보호된 영상에 필요한 구글 부품(Widevine)을 받게 하고, 사용 통계는 보내지 않게 한다. Brave는 창의 안내에서 묻는데 WAM 화면에는 그 안내가 보이지 않는다.
export function prepareBraveProfile(profile: string): void {
  const file = path.join(profile, "Local State"); let state: { brave?: object } = {};
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* 처음 만드는 프로필이다. */ }
  fs.writeFileSync(file, JSON.stringify({ ...state, brave: { ...state.brave, widevine_opted_in: true, p3a: { enabled: false, notice_acknowledged: true }, stats: { reporting_enabled: false } } }), { mode: 0o600 });
}

// WAM 브라우저로 쓸 프로그램을 고르고, 전용 브라우저를 사용자가 시킬 때만 받아 둔다(#355).
export class DedicatedBrowser {
  private readonly root: string;
  private readonly platform: (typeof PLATFORMS)[string] | undefined;
  private release: Release | null = null;
  // 새 버전을 확인하는 일과 다음에 확인할 때
  private check: { next: number; done: Promise<void> } | null = null;
  private job: { received: number; checking: boolean } | null = null;
  private error: BrowserApp["error"] = null;

  constructor(private readonly options: DedicatedBrowserOptions) {
    this.root = path.join(options.dataDir, "browser-app");
    this.platform = PLATFORMS[`${options.platform ?? process.platform}-${options.arch ?? process.arch}`];
  }

  // 화면에 보일 상태. 받을 수 있는 버전을 하루에 한 번 확인한다.
  async status(): Promise<BrowserApp> {
    if (this.platform && !this.fixed() && !this.job && Date.now() >= (this.check?.next ?? 0)) {
      const check = { next: Date.now() + RETRY_MS, done: this.findRelease().then(() => { check.next = Date.now() + CHECK_MS; }, (error) => log.warn("전용 브라우저의 새 버전을 확인하지 못했습니다", { error })) };
      this.check = check;
    }
    await this.check?.done;
    const version = this.versions().at(-1) ?? null;
    const { release } = this;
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
      // 이 칸에는 대신 보일 문장이 없어, 값 속의 틀을 모르는 옛 화면에서도 읽히게 이유는 글로 넣는다.
      this.error = new TextError("전용 브라우저를 받지 못했습니다: {reason}", { reason: plainText(errorValue(error)) }).localized;
    }).finally(() => { this.job = null; });
  }

  // 전용 브라우저가 막히는 사이트를 위해, 이 컴퓨터에 설치된 브라우저로 열게 한다.
  setUseInstalled(on: boolean): void {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = path.join(this.root, "use-installed");
    if (on) fs.writeFileSync(file, ""); else fs.rmSync(file, { force: true });
  }

  // 열 프로그램. own은 전용 브라우저의 버전이고, 그것이 켜지지 않으면 fallback으로 연다.
  choose(): { file: string; own: string | null; fallback: string | null } {
    const own = this.fixed() || this.useInstalled() ? undefined : this.versions().at(-1);
    const installed = this.installed();
    if (own) return { file: this.fileOf(own), own, fallback: installed };
    if (!installed) throw this.fixed() || !this.platform
      ? new TextError("이 컴퓨터에서 Chrome을 찾지 못했습니다. Chrome이나 Edge를 설치한 뒤 다시 열어 주세요.")
      : new TextError("이 컴퓨터에 쓸 브라우저가 없습니다. 채팅 옆 브라우저를 열어 전용 브라우저를 받아 주세요.");
    return { file: installed, own: null, fallback: null };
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
  // 고른 뒤 그 브라우저를 지웠으면 따르지 않는다. 화면에서 되돌릴 수 없게 된다.
  private useInstalled(): boolean { return fs.existsSync(path.join(this.root, "use-installed")) && Boolean(this.installed()); }
  private entries(): string[] { try { return fs.readdirSync(this.root); } catch { return []; } }
  private fileOf(version: string): string { return path.join(this.root, version, ...this.platform!.file.split("/")); }
  private versions(): string[] { return this.platform ? this.entries().filter((name) => VERSION.test(name) && fs.existsSync(this.fileOf(name))).sort(newer) : []; }

  // 공식 배포에서 지금의 정식판을 찾는다. 공식 주소가 아니거나 해시가 없으면 쓰지 않는다. 시험판이 정식판으로 표시될 때도 있어 이름을 함께 본다.
  private async findRelease(): Promise<Release> {
    const reply = await (this.options.fetcher ?? fetch)(CATALOG_URL, { redirect: "error", headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(15_000) });
    // 로그인하지 않은 조회는 같은 인터넷 주소에서 한 시간에 60번까지다.
    if (reply.status === 403 || reply.status === 429) throw new TextError("GitHub의 조회 한도에 걸렸습니다. 한 시간 안에 풀리니 나중에 다시 받아 주세요.");
    if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
    const latest = await reply.json() as { name?: unknown; assets?: Array<{ name: string; size: number; digest?: string | null; browser_download_url: string }> };
    const [, brave, chromium] = /^Release v(\d+\.\d+\.\d+) \(Chromium (\d+(?:\.\d+){3})\)/.exec(String(latest.name)) ?? [];
    const name = brave && this.platform!.name(brave); const asset = latest.assets?.find((item) => item.name === name);
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? "")?.[1];
    if (!asset || !sha256 || !(asset.size > 0) || asset.browser_download_url !== `${FILE_ROOT}v${brave}/${name}`) throw new TextError("공식 목록에서 이 컴퓨터에 맞는 파일을 찾지 못했습니다.");
    // Brave가 프로필에 적는 버전과 같은 모양(크로뮴의 앞자리와 Brave의 버전)이라 프로필의 버전과 견줄 수 있다.
    this.release = { version: `${Number.parseInt(chromium, 10)}.${brave}`, chromium, url: asset.browser_download_url, bytes: asset.size, sha256 };
    return this.release;
  }

  // 받고, 풀고, 한 번 켜서 버전을 확인한 뒤에만 쓸 수 있는 자리로 옮긴다.
  private async install(): Promise<void> {
    if (!this.platform || this.fixed()) throw new TextError("이 컴퓨터에서는 전용 브라우저를 쓸 수 없습니다.");
    const { version, chromium, url, bytes, sha256 } = this.release ?? await this.findRelease();
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    for (const name of this.entries()) if (name.startsWith(".")) fs.rmSync(path.join(this.root, name), { recursive: true, force: true, maxRetries: 3 });
    const { bavail, bsize } = fs.statfsSync(this.root);
    if ((this.options.freeBytes?.() ?? bavail * bsize) < bytes * DISK_TIMES) throw new TextError("디스크에 {size}MB가 비어 있어야 전용 브라우저를 받을 수 있습니다.", { size: Math.ceil(bytes * DISK_TIMES / 1e6) });
    const place = path.join(this.root, `.new-${process.pid}`); const zip = path.join(place, "browser.zip");
    fs.mkdirSync(place, { mode: 0o700 });
    try {
      await this.fetchTo(url, zip, bytes, sha256);
      this.job!.checking = true;
      await extractLargeZip(zip, path.join(place, "out"));
      const ran = await (this.options.probe ?? probeBrowser)(path.join(place, "out", ...this.platform.file.split("/")));
      if (ran !== chromium) throw new TextError("받은 브라우저의 버전이 공식 목록과 다릅니다({version}).", { version: ran });
      // 윈도우는 방금 끈 프로그램의 파일을 잠시 잡고 있다.
      for (let tries = 0; ; tries += 1) {
        try { if (!this.versions().includes(version)) fs.renameSync(path.join(place, "out"), path.join(this.root, version)); break; } catch (error) { if (tries >= 20) throw error; await new Promise((resolve) => { setTimeout(resolve, 250); }); }
      }
    } finally { await fs.promises.rm(place, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined); }
    this.job = null;
    this.prune();
  }

  // 받으면서 진행 상황을 세고, 크기와 공식 배포에 적힌 해시가 맞는지 본다. 파일은 다른 주소로 넘겨받는다.
  private async fetchTo(url: string, target: string, bytes: number, sha256: string): Promise<void> {
    const stall = new AbortController(); let timer = setTimeout(() => stall.abort(), STALL_MS);
    try {
      const reply = await (this.options.fetcher ?? fetch)(url, { signal: stall.signal });
      if (!reply.ok || !reply.body) throw new Error(`HTTP ${reply.status}`);
      const hash = crypto.createHash("sha256"); const { job } = this;
      await pipeline(Readable.fromWeb(reply.body as never), async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          clearTimeout(timer); timer = setTimeout(() => stall.abort(), STALL_MS);
          hash.update(chunk); job!.received += chunk.length;
          if (job!.received > bytes) break;
          yield chunk;
        }
      }, fs.createWriteStream(target, { mode: 0o600 }));
      if (job!.received !== bytes || hash.digest("hex") !== sha256) throw new TextError("받은 파일이 온전하지 않습니다. 다시 받아 주세요.");
    } catch (error) { throw stall.signal.aborted ? new TextError("내려받기가 멈췄습니다. 다시 받아 주세요.") : error; } finally { clearTimeout(timer); }
  }
}
