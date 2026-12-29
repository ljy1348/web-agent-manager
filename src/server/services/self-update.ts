import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createLogger } from "../core/logger";
import { extractZip } from "../core/unzip";
import { evaluateUpdate, parseCurrentVersion, parsePreview, parseUpdatePolicy, type UpdateAdvisory, type UpdateChoice, type UpdatePolicy } from "../core/update-policy";
import { readUpdateResult, UPDATE_DIR, writePending, type UpdateResult } from "../core/update-swap";
import { resolveExecutableCommand } from "../core/windows-command";
import { findExecutable } from "./agent-integration";
import type { Notifier } from "./notifier";

const log = createLogger("self-update");
const REPOSITORY = "ljy1348/web-agent-manager";
const RELEASES_URL = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=100`;
const POLICY_URL = `https://raw.githubusercontent.com/${REPOSITORY}/main/update-policy.json`;
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const AUTO_RETRY_INTERVAL_MS = 5 * 60_000;
const IDLE_POLL_MS = 5_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;

// 설치 방식. 압축 배포(archive)와 macOS·Windows 데스크톱 앱은 스스로 교체하고 나머지는 방법을 안내한다.
export type InstallKind = "archive" | "desktop" | "docker" | "source";

interface UpdateState { autoPatch: boolean; checkedAt: string | null; released: string[]; policy: UpdatePolicy }

export interface UpdateStatus {
  enabled: boolean;
  current: string;
  installKind: InstallKind;
  // 이 화면에서 바로 설치할 수 있는지.
  canInstall: boolean;
  // 재시작하면 실행 중인 채팅의 CLI도 꺼지는지(tmux를 쓰지 않는 Windows).
  restartStopsChats: boolean;
  // 지금 작업 중인 채팅이 있는지.
  busy: boolean;
  autoPatch: boolean;
  checkedAt: string | null;
  checkError: string | null;
  required: boolean;
  advisories: UpdateAdvisory[];
  choices: UpdateChoice[];
  // 직접 골라야만 받는 시험용 버전. 알림과 자동 업데이트에는 쓰지 않는다(#319).
  preview: { version: string } | null;
  progress: { version: string; step: "download" | "install" | "wait" | "restart" } | null;
  installError: string | null;
  lastResult: UpdateResult | null;
  releasesUrl: string;
}

export interface SelfUpdateDependencies {
  rootDir: string;
  dataDir: string;
  enabled: boolean;
  notifications: Notifier;
  // 작업 중인 채팅이 없어 지금 재시작해도 되는지 알려준다.
  isIdle: () => boolean;
  backupDatabase: (target: string) => Promise<unknown>;
  // 정상 종료한 뒤 실행기가 새 버전으로 바꾸도록 넘긴다.
  restart: () => void;
  restartStopsChats?: boolean;
  installKind?: InstallKind;
  launcher?: boolean;
  // 데스크톱 앱이 스스로 교체할 수 있을 때, 새 버전을 준비해 둘 폴더(#148).
  desktopUpdateDir?: string | null;
  // zip을 풀어 쓰는 Windows 앱이면 설치 파일 대신 포터블 zip을 받는다(#179).
  portable?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  extractApp?: (archive: string, directory: string) => Promise<void>;
  fetcher?: typeof fetch;
  installPackages?: (directory: string) => Promise<void>;
  idlePollMs?: number;
}

export function readAppVersion(rootDir: string): string {
  const value = (JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as { version?: unknown }).version;
  return typeof value === "string" ? value : "0.0.0";
}

// 설치 방식을 알아낸다. 데스크톱 앱과 Docker 이미지는 실행할 때 환경변수로 알린다.
export function detectInstallKind(rootDir: string, env: NodeJS.ProcessEnv = process.env): InstallKind {
  const declared = env.WEB_AGENT_MANAGER_INSTALL_KIND;
  if (declared === "desktop" || declared === "docker") return declared;
  return fs.existsSync(path.join(rootDir, "RELEASE_TARGET.txt")) ? "archive" : "source";
}

// 이 컴퓨터에서 받을 압축 파일의 대상 이름.
export function releaseTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  if (platform === "win32") return "windows-x64";
  if (platform === "darwin") return arch === "arm64" ? "macos-arm64" : "macos-x64";
  return "linux-x64";
}

// 이 컴퓨터에 맞는 데스크톱 앱 파일 이름. 릴리스에 올릴 때 이름의 공백은 점으로 바뀐다(#148).
export function desktopAsset(version: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch, portable = false): string {
  if (platform === "win32") return portable ? `web-agent-manager-${version}-windows-portable.zip` : `web-agent-manager.Setup.${version}.exe`;
  return `web-agent-manager-${version}${arch === "arm64" ? "-arm64" : ""}-mac.zip`;
}

// macOS 앱은 심볼릭 링크와 실행 권한을 지켜야 해서 시스템 도구로 푼다.
function extractMacApp(archive: string, directory: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/ditto", ["-x", "-k", archive, directory], { timeout: INSTALL_TIMEOUT_MS }, (error) => error ? reject(new Error(`받은 앱을 풀지 못했습니다: ${error.message.slice(-300)}`)) : resolve());
  });
}

// Windows에 들어 있는 tar로 zip을 푼다. 한글 사용자 이름이 든 경로를 인자로 못 읽어 상대 경로로 넘긴다(#246). 500MB가 넘어 서버가 직접 풀면 그동안 화면이 멈춘다(#179).
function extractWindowsApp(archive: string, directory: string): Promise<void> {
  fs.mkdirSync(directory, { recursive: true });
  const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return new Promise((resolve, reject) => {
    execFile(tar, ["-xf", path.relative(directory, archive)], { cwd: directory, timeout: INSTALL_TIMEOUT_MS, windowsHide: true }, (error) => error ? reject(new Error(`받은 앱을 풀지 못했습니다: ${error.message.slice(-300)}`)) : resolve());
  });
}

// lockfile 그대로 운영 의존성을 설치한다.
function npmInstall(directory: string): Promise<void> {
  const resolved = resolveExecutableCommand("npm", ["ci", "--omit=dev"], findExecutable);
  return new Promise((resolve, reject) => {
    execFile(resolved.command, resolved.args, { cwd: directory, timeout: INSTALL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsVerbatimArguments: resolved.verbatim, windowsHide: true },
      (error, _stdout, stderr) => error ? reject(new Error(`의존성을 설치하지 못했습니다: ${(stderr || error.message).trim().slice(-500)}`)) : resolve());
  });
}

// 새 버전 확인, 필수 여부 판정, 압축 배포의 설치 준비를 맡는다(#118).
export class SelfUpdateService {
  readonly current: string;
  private readonly installKind: InstallKind;
  private readonly launcher: boolean;
  private readonly desktopUpdateDir: string | null;
  private readonly portable: boolean;
  // 교체 기록과 DB 백업을 두는 곳. 데스크톱 앱은 앱 폴더째 바뀌므로 데이터 폴더에 둔다.
  private readonly updateRoot: string;
  private readonly fetcher: typeof fetch;
  private readonly stateFile: string;
  private state: UpdateState;
  private checkError: string | null = null;
  private installError: string | null = null;
  private progress: UpdateStatus["progress"] = null;
  private checking: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly dependencies: SelfUpdateDependencies) {
    this.current = readAppVersion(dependencies.rootDir);
    this.installKind = dependencies.installKind ?? detectInstallKind(dependencies.rootDir);
    this.launcher = dependencies.launcher ?? process.env.WEB_AGENT_MANAGER_LAUNCHER === "1";
    this.desktopUpdateDir = this.installKind === "desktop" ? dependencies.desktopUpdateDir ?? (process.env.WEB_AGENT_MANAGER_DESKTOP_UPDATE_DIR || null) : null;
    this.portable = dependencies.portable ?? process.env.WEB_AGENT_MANAGER_DESKTOP_PORTABLE === "1";
    this.updateRoot = this.installKind === "desktop" ? dependencies.dataDir : dependencies.rootDir;
    this.fetcher = dependencies.fetcher ?? fetch;
    this.stateFile = path.join(dependencies.dataDir, "updates.json");
    this.state = this.readState();
  }

  // 확인 결과를 파일에 남겨, 재시작하거나 인터넷이 끊겨도 필수 상태가 풀리지 않게 한다.
  private readState(): UpdateState {
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as Partial<UpdateState>;
      return {
        autoPatch: saved.autoPatch === true,
        checkedAt: typeof saved.checkedAt === "string" ? saved.checkedAt : null,
        released: Array.isArray(saved.released) ? saved.released.filter((item): item is string => typeof item === "string") : [],
        policy: parseUpdatePolicy({ schema: 1, advisories: saved.policy?.advisories ?? [] }),
      };
    } catch {
      return { autoPatch: false, checkedAt: null, released: [], policy: { advisories: [] } };
    }
  }

  private saveState(change: Partial<UpdateState>): void {
    this.state = { ...this.state, ...change };
    const temporary = `${this.stateFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.state), { mode: 0o600 });
    fs.renameSync(temporary, this.stateFile);
  }

  status(): UpdateStatus {
    const { enabled } = this.dependencies;
    const evaluated = enabled ? evaluateUpdate(this.current, this.state.released, this.state.policy) : { advisories: [], choices: [], preview: null, required: false };
    return {
      enabled, current: this.current, installKind: this.installKind, canInstall: enabled && (this.installKind === "archive" ? this.launcher : this.desktopUpdateDir !== null),
      restartStopsChats: this.dependencies.restartStopsChats === true, busy: !this.dependencies.isIdle(), autoPatch: this.state.autoPatch, checkedAt: this.state.checkedAt, checkError: this.checkError, ...evaluated,
      progress: this.progress, installError: this.installError, lastResult: readUpdateResult(this.updateRoot),
      releasesUrl: `https://github.com/${REPOSITORY}/releases`,
    };
  }

  setAutoPatch(autoPatch: boolean): UpdateStatus {
    this.saveState({ autoPatch });
    return this.status();
  }

  // 공개된 버전과 필수 정책을 읽는다. 하나라도 실패하면 이전에 확인한 값을 그대로 둔다.
  check(): Promise<void> {
    if (!this.dependencies.enabled) return Promise.resolve();
    this.checking ??= this.fetchLatest().finally(() => { this.checking = null; });
    return this.checking;
  }

  private async fetchLatest(): Promise<void> {
    try {
      const [releases, policy] = await Promise.all([this.fetchJson(RELEASES_URL), this.fetchPolicy()]);
      if (!Array.isArray(releases)) throw new Error("릴리스 목록 형식을 알 수 없습니다.");
      const checksums = this.desktopUpdateDir ? "RELEASE-SHA256SUMS" : "SHA256SUMS";
      const released = releases
        // 설치 파일을 올리는 중인 릴리스는 체크섬이 없으므로 아직 내놓지 않는다. 사전 릴리스는 번호로 구분되는 미리보기만 읽는다(#319).
        .filter((item) => item?.draft === false && (item?.prerelease === false || parsePreview(String(item?.tag_name)) !== null) && Array.isArray(item.assets) && item.assets.some((asset: any) => asset?.name === checksums))
        // 데스크톱 앱은 이 컴퓨터용 파일이 올라온 릴리스만 설치할 수 있다.
        .filter((item) => !this.desktopUpdateDir || item.assets.some((asset: any) => asset?.name === this.assetName(String(item.tag_name).replace(/^v/, ""))))
        .map((item) => String(item.tag_name)).filter((tag) => parseCurrentVersion(tag));
      this.saveState({ released, policy, checkedAt: new Date().toISOString() });
      this.checkError = null;
      // 내려받기 같은 일시적인 실패는 다음 확인 뒤 다시 시도할 수 있게 한다.
      this.installError = null;
      this.notifyAvailable();
    } catch (error) {
      this.checkError = error instanceof Error ? error.message : String(error);
      log.warn("새 버전을 확인하지 못했습니다", { error: this.checkError });
    }
  }

  // 정책 파일이 아직 없으면(404) 전에 확인한 정책을 그대로 쓴다. 처음이면 필수 업데이트가 없는 상태다(#147).
  private async fetchPolicy(): Promise<UpdatePolicy> {
    const response = await this.request(POLICY_URL);
    if (response.status === 404) return this.state.policy;
    return parseUpdatePolicy(await this.readJson(response));
  }

  private async fetchJson(url: string): Promise<any> {
    return this.readJson(await this.request(url));
  }

  private request(url: string): Promise<Response> {
    return this.fetcher(url, { headers: { "user-agent": "web-agent-manager" }, signal: AbortSignal.timeout(20_000) });
  }

  private async readJson(response: Response): Promise<any> {
    if (!response.ok) throw new Error(`업데이트 정보를 읽지 못했습니다(HTTP ${response.status}).`);
    return response.json();
  }

  // 같은 버전은 한 번만 알린다. 중복은 알림 ID로 걸러진다.
  private notifyAvailable(): void {
    const { required, choices } = this.status();
    if (!choices.length) return;
    const versions = choices.map((choice) => `v${choice.version}`).join(", ");
    void this.dependencies.notifications.notify(`wam-update:${required ? "required" : "available"}:${versions}`, "wam_update_available",
      required ? `web-agent-manager 필수 업데이트가 있습니다: ${versions}` : `web-agent-manager 새 버전이 나왔습니다: ${versions}`);
  }

  // 고른 버전을 설치할 준비를 하고 재시작을 요청한다. 준비는 뒤에서 이어지고 진행 상태로 알린다.
  // 자동 설치는 준비하는 동안 시작된 작업이 끝날 때까지 재시작을 미룬다.
  install(version: string, automatic = false): UpdateStatus {
    const status = this.status();
    if (!status.canInstall) throw new Error("이 설치 방식은 여기서 업데이트할 수 없습니다. 안내에 따라 직접 업데이트하세요.");
    if (this.progress) throw new Error("이미 업데이트하고 있습니다.");
    if (status.preview?.version !== version && !status.choices.some((choice) => choice.version === version)) throw new Error("설치할 수 있는 버전이 아닙니다. 다시 확인해 주세요.");
    this.installError = null;
    this.progress = { version, step: "download" };
    void this.prepare(version).then(() => this.restartWhenReady(version, automatic)).catch((error) => {
      this.progress = null;
      this.installError = error instanceof Error ? error.message : String(error);
      fs.rmSync(path.join(this.updateRoot, UPDATE_DIR, "staged"), { recursive: true, force: true });
      if (this.desktopUpdateDir) fs.rmSync(this.desktopUpdateDir, { recursive: true, force: true });
      log.error("업데이트를 준비하지 못했습니다", { version, error: this.installError });
    });
    return this.status();
  }

  // DB를 백업하고 재시작한다. 자동 설치는 준비·백업하는 사이에 작업이 시작되거나 설정이 꺼질 수 있어 매번 다시 확인한다.
  private async restartWhenReady(version: string, automatic: boolean): Promise<void> {
    const { backupDatabase, isIdle, restart, idlePollMs = IDLE_POLL_MS } = this.dependencies;
    const assertStillWanted = (): void => {
      if (automatic && !this.state.autoPatch) throw new Error("자동 업데이트를 꺼서 설치를 취소했습니다.");
    };
    do {
      assertStillWanted();
      while (automatic && !isIdle()) {
        this.progress = { version, step: "wait" };
        await new Promise((resolve) => setTimeout(resolve, idlePollMs).unref());
        assertStillWanted();
      }
      await backupDatabase(path.join(this.updateRoot, UPDATE_DIR, "before-update.sqlite"));
      assertStillWanted();
    } while (automatic && !isIdle());
    writePending(this.updateRoot, { from: this.current, to: version });
    this.progress = { version, step: "restart" };
    if (automatic) return restart();
    // 직접 설치할 때는 화면이 재시작 단계를 읽을 시간을 준다.
    setTimeout(restart, 1_500).unref();
  }

  // 내려받아 체크섬을 확인하고, 옆 폴더에 완전히 설치한다.
  private async prepare(version: string): Promise<void> {
    if (this.desktopUpdateDir) return this.prepareDesktop(version, this.desktopUpdateDir);
    const { rootDir } = this.dependencies;
    const workDir = path.join(rootDir, UPDATE_DIR);
    const staged = path.join(workDir, "staged");
    const name = `web-agent-manager-server-v${version}-${releaseTarget()}.zip`;
    const base = `https://github.com/${REPOSITORY}/releases/download/v${version}`;
    fs.rmSync(staged, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const [sums, archive] = await Promise.all([this.download(`${base}/SHA256SUMS`, 60_000), this.download(`${base}/${name}`, 10 * 60_000)]);
    const expected = sums.toString("utf8").split("\n").map((line) => line.trim().split(/\s+/)).find((parts) => parts[1] === name)?.[0];
    if (!expected || createHash("sha256").update(archive).digest("hex") !== expected) throw new Error("내려받은 파일이 공개된 체크섬과 다릅니다.");
    const archivePath = path.join(workDir, "download.zip");
    fs.writeFileSync(archivePath, archive);
    try { extractZip(archivePath, staged); } finally { fs.rmSync(archivePath, { force: true }); }
    const required = ["start-server.mjs", "dist/server/src/server/index.js", "dist/server/scripts/start-server.js"];
    if (readAppVersion(staged) !== version || !required.every((name) => fs.existsSync(path.join(staged, name)))) {
      throw new Error("내려받은 파일의 버전이나 구성이 올바르지 않습니다.");
    }
    this.progress = { version, step: "install" };
    await (this.dependencies.installPackages ?? npmInstall)(staged);
  }

  private assetName(version: string): string {
    return desktopAsset(version, this.dependencies.platform, this.dependencies.arch, this.portable);
  }

  // 데스크톱 앱 파일을 받아 확인하고, 앱이 바로 교체할 수 있게 준비해 둔다. 교체와 재실행은 앱이 맡는다(#148).
  private async prepareDesktop(version: string, directory: string): Promise<void> {
    const name = this.assetName(version);
    const base = `https://github.com/${REPOSITORY}/releases/download/v${version}`;
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.updateRoot, UPDATE_DIR), { recursive: true, mode: 0o700 });
    const target = path.join(directory, name);
    const [sums, digest] = await Promise.all([this.download(`${base}/RELEASE-SHA256SUMS`, 60_000), this.downloadTo(`${base}/${name}`, target, 30 * 60_000)]);
    const expected = sums.toString("utf8").split("\n").map((line) => line.trim().split(/\s+/)).find((parts) => parts[1] === name)?.[0];
    if (!expected || digest !== expected) throw new Error("내려받은 파일이 공개된 체크섬과 다릅니다.");
    const mac = (this.dependencies.platform ?? process.platform) === "darwin";
    if (!mac && !this.portable) return;
    this.progress = { version, step: "install" };
    const next = path.join(directory, "next");
    await (this.dependencies.extractApp ?? (mac ? extractMacApp : extractWindowsApp))(target, next);
    fs.rmSync(target, { force: true });
    const contents = path.join(next, "web-agent-manager.app", "Contents");
    const required = mac ? [path.join(contents, "MacOS", "web-agent-manager")] : [path.join(next, "web-agent-manager.exe"), path.join(next, "resources", "app.asar"), path.join(next, "resources", "node", "node.exe")];
    if (!required.every((file) => fs.existsSync(file)) || readAppVersion(mac ? path.join(contents, "Resources", "app") : path.join(next, "resources", "app.asar.unpacked")) !== version) {
      throw new Error("내려받은 앱의 버전이나 구성이 올바르지 않습니다.");
    }
  }

  // 큰 파일을 메모리에 모두 올리지 않고 저장하면서 체크섬을 구한다.
  private async downloadTo(url: string, target: string, timeoutMs: number): Promise<string> {
    const response = await this.fetcher(url, { headers: { "user-agent": "web-agent-manager" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok || !response.body) throw new Error(`설치 파일을 내려받지 못했습니다(HTTP ${response.status}).`);
    const hash = createHash("sha256");
    const hashing = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } });
    await pipeline(Readable.fromWeb(response.body as never), hashing, fs.createWriteStream(target, { mode: 0o600 }));
    return hash.digest("hex");
  }

  private async download(url: string, timeoutMs: number): Promise<Buffer> {
    const response = await this.fetcher(url, { headers: { "user-agent": "web-agent-manager" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`설치 파일을 내려받지 못했습니다(HTTP ${response.status}).`);
    return Buffer.from(await response.arrayBuffer());
  }

  // 자동 업데이트를 켰고 작업 중인 채팅이 없을 때만 같은 버전대의 패치를 설치한다. 설치했다가 되돌린 버전은 다시 시도하지 않는다.
  tryAutoPatch(): void {
    const status = this.status();
    const patch = status.choices.find((choice) => choice.kind === "patch");
    if (!status.autoPatch || !status.canInstall || !patch || this.progress || this.installError) return;
    if (status.lastResult && !status.lastResult.ok && status.lastResult.to === patch.version) return;
    if (!this.dependencies.isIdle()) return;
    this.install(patch.version, true);
  }

  start(): void {
    if (!this.dependencies.enabled) return;
    const first = setTimeout(() => { void this.check().then(() => this.tryAutoPatch()); }, 60_000);
    const checks = setInterval(() => { void this.check(); }, CHECK_INTERVAL_MS);
    const autos = setInterval(() => this.tryAutoPatch(), AUTO_RETRY_INTERVAL_MS);
    this.timers = [first, checks, autos];
    for (const timer of this.timers) timer.unref();
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }
}
