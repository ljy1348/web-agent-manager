import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import type { DeviceTestCommands, DeviceTestReport, DeviceTestStep } from "../../shared/device-tests";
import { createLogger } from "../core/logger";
import { killProcessTree } from "../core/windows-command";
import { serverOnlyVariables } from "./chat-shells";
import { maskSecrets } from "./shared-memory";
import { checkoutBundleFile } from "./task-workspaces";
import { newVerificationFolder } from "./verification-workspaces";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

const log = createLogger("device-tests");
const STEP_LIMIT_MS = 2 * 60 * 60_000;
const KILL_GRACE_MS = 5_000;
// 메인이 답을 기다리는 시간보다 짧게 둔다.
const STOP_WAIT_MS = 10_000;
const SHUTDOWN_WAIT_MS = 3_000;
const KEEP_TEMPORARY_MS = 24 * 60 * 60_000;
const TAIL_CHARS = 12_000;
const LOG_LIMIT = 50 * 1024 * 1024;
const MAX_FAILURES = 50;
// 보내는 쪽이 사라진 것으로 보고 다른 업로드를 받는 시간
const UPLOAD_IDLE_MS = 60_000;
export const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const KEEP_RUNS = 20;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;
// 시험 도구들이 실패한 시험 하나를 적는 모양(Vitest·Jest, Playwright, TAP, pytest, Go, Rust)
const FAILURE = /^\s*(?:FAIL(?:ED)?\s+\S|[✘×✗✕]\s|\d+\) \S.* › |not ok \d|--- FAIL: |test .+ \.\.\. FAILED$)/;
const NOT_FOUND = new Set([127, 9009]);
const CANCELLED = phrase("멈춘 시험입니다.");
const delay = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });
const BUSY = phrase("이 컴퓨터에서 이미 다른 시험을 돌리고 있습니다. 끝난 뒤 다시 시작해 주세요.");

// 시험할 컴퓨터가 요청을 거절하는 오류를 만든다.
const refused = (text: string): TextError => TextError.from({ text }, 409);
const MAX_COMMAND = 500;
const MAX_TESTS = 10;

// 저장하거나 받은 명령을 확인한다. 한 줄에 명령 하나다.
export function parseDeviceTestCommands(value: unknown): DeviceTestCommands {
  const input = (value ?? {}) as { prepare?: unknown; tests?: unknown };
  const line = (item: unknown): string => {
    const text = typeof item === "string" ? item.trim() : "";
    if (text.length > MAX_COMMAND || /[\r\n\0]/.test(text)) throw new TextError("명령은 한 줄에 {max}자까지 적을 수 있습니다.", { max: MAX_COMMAND });
    return text;
  };
  const tests = (Array.isArray(input.tests) ? input.tests : []).map(line).filter(Boolean);
  if (!tests.length) throw new TextError("실행할 시험 명령을 하나 이상 적어 주세요.");
  if (tests.length > MAX_TESTS) throw new TextError("시험 명령은 {max}개까지 적을 수 있습니다.", { max: MAX_TESTS });
  return { prepare: line(input.prepare ?? ""), tests };
}

// 색과 커서 이동 표시를 뺀다.
const plain = (text: string): string => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

// 보여줄 단계. 명령에 적힌 비밀값은 여기서 가려, 화면·에이전트·알림·기록 어디에도 원문이 가지 않게 한다. 실행에는 원문을 쓴다.
export const pendingSteps = (commands: DeviceTestCommands): DeviceTestStep[] => [commands.prepare, ...commands.tests].filter(Boolean).map((command) => ({ command: maskSecrets(command), status: "pending", seconds: null }));

interface Upload { id: string; next: number; bytes: number; chunk: { abort: AbortController; done: Promise<void> } | null; at: number }
interface Active { report: DeviceTestReport; child: ChildProcess | null; stopping: boolean; logged: number; done: Promise<void> }
export interface DeviceTestRunnerDependencies { dataDir: string; homeDir: string; workspaceRoot: () => string; stepLimitMs?: number }

// 받은 코드를 새 폴더에 풀어 정해진 명령을 차례로 실행한다. AI를 거치지 않으며, 한 컴퓨터에서 한 번에 하나만 돌린다(#306).
export class DeviceTestRunner {
  private active: Active | null = null;
  // 멈추라고 한 시험. 늦게 도착한 조각이나 시작 요청이 다시 살리지 못하게 한다.
  private readonly cancelled = new Set<string>();
  private upload: Upload | null = null;
  // 마지막으로 끝난 시험. 결과를 파일에 적지 못했어도 물어보면 알려 준다.
  private finished: DeviceTestReport | null = null;
  private readonly folder: string;

  constructor(private readonly dependencies: DeviceTestRunnerDependencies) { this.folder = path.join(dependencies.dataDir, "device-tests"); }

  // 코드 묶음의 조각을 순서대로 이어 붙인다. 전체 크기는 제한하지 않고, 풀 자리가 남는지만 본다.
  async receive(id: unknown, index: number, body: Readable): Promise<{ bytes: number }> {
    if (typeof id !== "string" || !RUN_ID.test(id)) throw new TextError("시험 번호가 올바르지 않습니다.");
    if (this.cancelled.has(id)) throw refused(CANCELLED);
    if (this.active || (this.upload && this.upload.id !== id && this.uploading())) throw refused(BUSY);
    if (index === 0 && this.upload?.id !== id) { this.dropUpload(); fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 }); this.forgetOld(); this.upload = { id, next: 0, bytes: 0, chunk: null, at: Date.now() }; }
    const upload = this.upload;
    if (upload?.id !== id || upload.chunk || index !== upload.next) throw new TextError("코드를 받는 순서가 맞지 않습니다. 처음부터 다시 시작해 주세요.", {}, 409);
    const abort = new AbortController(); const done = this.append(upload, body, abort.signal);
    upload.chunk = { abort, done };
    try { await done; } finally { upload.chunk = null; }
    return { bytes: upload.bytes };
  }

  // 조각 하나를 파일에 붙인다. 실패하거나 멈추면 받은 것을 모두 버린다.
  private async append(upload: Upload, body: Readable, signal: AbortSignal): Promise<void> {
    try {
      const { bavail, bsize } = await fs.promises.statfs(this.folder);
      if (bavail * bsize < upload.bytes * 2 + MAX_CHUNK_BYTES) throw new TextError("그 컴퓨터의 디스크 공간이 부족합니다.", {}, 507);
      let size = 0;
      await pipeline(body, async function* (source) { for await (const chunk of source as AsyncIterable<Buffer>) { size += chunk.length; if (size > MAX_CHUNK_BYTES) throw new TextError("조각이 너무 큽니다.", {}, 413); yield chunk; } }, fs.createWriteStream(this.bundle(upload.id), { flags: "a", mode: 0o600 }), { signal });
      upload.next += 1; upload.bytes += size; upload.at = Date.now();
    } catch (error) { this.dropUpload(); throw signal.aborted ? refused(CANCELLED) : error; }
  }

  private bundle(id: string): string { return path.join(this.folder, `${id}.bundle`); }
  private dropUpload(): void { if (this.upload) fs.rmSync(this.bundle(this.upload.id), { force: true }); this.upload = null; }
  // 코드를 받는 중인지. 다음 조각이 오랫동안 없으면 보내는 쪽이 사라진 것으로 본다.
  private uploading(): boolean { return this.upload !== null && (this.upload.chunk !== null || Date.now() - this.upload.at < UPLOAD_IDLE_MS); }

  // 받은 코드로 시험을 등록하고 바로 돌려준다. 푸는 것부터는 뒤에서 이어가므로, 실패한 이유도 시험 결과에 남는다.
  // 같은 번호로 다시 오면 앞서 시작한 것을 돌려준다.
  start(input: { id?: unknown; branch?: unknown; folder?: unknown; commands?: unknown }): DeviceTestReport {
    if (typeof input.id !== "string" || !RUN_ID.test(input.id)) throw new TextError("시험 번호가 올바르지 않습니다.");
    const known = this.report(input.id);
    if (known) return known;
    if (this.active) throw refused(BUSY);
    if (this.cancelled.has(input.id)) throw refused(CANCELLED);
    if (this.upload?.id !== input.id || this.upload.chunk) throw new TextError("받은 코드가 없습니다. 처음부터 다시 시작해 주세요.", {}, 409);
    try {
      const inside = typeof input.folder === "string" ? input.folder : "";
      if (path.isAbsolute(inside) || inside.split(/[\\/]/).includes("..")) throw new TextError("시험할 폴더가 올바르지 않습니다.");
      const commands = parseDeviceTestCommands(input.commands);
      const report: DeviceTestReport = { id: input.id, status: "running", steps: pendingSteps(commands), failures: [], tail: "", error: null };
      this.save(report);
      const active: Active = { report, child: null, stopping: false, logged: 0, done: Promise.resolve() };
      this.active = active;
      active.done = this.run(active, input.branch, inside, [commands.prepare, ...commands.tests].filter(Boolean), Boolean(commands.prepare));
      return report;
    } catch (error) { this.dropUpload(); throw error; }
  }

  // 돌고 있거나 끝난 시험의 상태. 돌던 중에 서버가 꺼졌으면 실패로 본다.
  report(id: unknown): DeviceTestReport | null {
    if (typeof id !== "string" || !RUN_ID.test(id)) return null;
    for (const known of [this.active?.report, this.finished]) if (known?.id === id) return known;
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(this.folder, `${id}.json`), "utf8")) as DeviceTestReport;
      return saved.status === "running" ? { ...saved, status: "failed", error: phrase("시험하던 컴퓨터의 WAM이 다시 시작돼 중단됐습니다.") } : saved;
    } catch { return null; }
  }

  // 시험을 멈춘다. 이 번호는 다시 시작되지 않는다. 시작한 적이 없으면 null, 정리가 오래 걸리면 아직 도는 상태를 돌려준다.
  async stop(id: string, waitMs = STOP_WAIT_MS): Promise<DeviceTestReport | null> {
    if (!RUN_ID.test(id)) return null;
    this.cancelled.add(id);
    // 받는 중이면 끊고, 받던 것을 다 버린 뒤에 답한다. 답을 받은 쪽은 바로 다음 시험을 시작할 수 있다.
    if (this.upload?.id === id && !this.active) { const { chunk } = this.upload; chunk?.abort.abort(); await chunk?.done.catch(() => undefined); this.dropUpload(); }
    if (this.active?.report.id === id) { const { active } = this; active.stopping = true; if (active.child) void this.endGroup(active.child); await Promise.race([active.done, delay(waitMs)]); }
    return this.report(id);
  }

  // 코드를 받거나 시험하는 중인지. 자동 업데이트가 도중에 끊지 않게 한다.
  busy(): boolean { return this.active !== null || this.uploading(); }

  // 서버를 끄는 쪽이 오래 기다려 주지 않으므로 짧게만 기다린다.
  async shutdown(): Promise<void> { if (this.active) await this.stop(this.active.report.id, SHUTDOWN_WAIT_MS); }

  // 코드를 풀어 시험을 끝까지 돌리고 상태를 확정한다. 정리하다 실패해도 다음 시험을 막지 않는다.
  private async run(active: Active, branch: unknown, inside: string, lines: string[], prepared: boolean): Promise<void> {
    const { report } = active; let workspace = "";
    // 시험이 만드는 임시 파일과 tmux 서버가 이 컴퓨터에서 쓰는 것과 섞이지 않게 한다. 소켓 경로는 100자 남짓까지만 되어 짧게 둔다.
    const temporaryRoot = path.join(this.dependencies.homeDir, ".wam-test"); const temporary = path.join(temporaryRoot, report.id.slice(0, 8));
    try {
      this.forgetTemporary(temporaryRoot);
      try { workspace = await newVerificationFolder(this.dependencies.workspaceRoot(), branch, (folder, name) => checkoutBundleFile(folder, name, this.bundle(report.id), true)); } finally { this.dropUpload(); }
      if (!active.stopping) await this.runSteps(active, path.join(workspace, inside), temporary, lines, prepared);
    } catch (error) { report.error = maskSecrets(error instanceof Error ? error.message : String(error)); }
    for (const step of report.steps) if (step.status === "pending" || step.status === "running") step.status = "skipped";
    const cleanups: Array<() => unknown> = [
      () => this.closeTmux(temporary),
      ...[workspace, temporary].filter(Boolean).map((folder) => () => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })),
      () => { if (fs.existsSync(temporaryRoot) && !fs.readdirSync(temporaryRoot).length) fs.rmdirSync(temporaryRoot); },
    ];
    for (const cleanup of cleanups) try { await cleanup(); } catch (error) { log.warn("시험을 정리하지 못했습니다", { error }); }
    report.status = active.stopping ? "stopped" : report.error || report.steps.some((step) => step.status !== "passed") ? "failed" : "passed";
    this.finished = report; this.active = null;
    try { this.save(report); } catch (error) { log.warn("시험 결과를 저장하지 못했습니다", { error }); }
  }

  // 앱이 갑자기 꺼지거나 파일이 잠겨 지우지 못한 지난 시험의 임시 폴더를 치운다.
  private forgetTemporary(root: string): void {
    for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const folder = path.join(root, name);
      try { if (Date.now() - fs.statSync(folder).mtimeMs > KEEP_TEMPORARY_MS) fs.rmSync(folder, { recursive: true, force: true }); } catch (error) { log.warn("지난 시험의 임시 폴더를 지우지 못했습니다", { error }); }
    }
  }

  // 명령을 차례로 실행한다.
  private async runSteps(active: Active, cwd: string, temporary: string, lines: string[], prepared: boolean): Promise<void> {
    const { report } = active;
    fs.mkdirSync(temporary, { recursive: true, mode: 0o700 });
    const place = fs.realpathSync(temporary);
    const output = fs.createWriteStream(path.join(this.folder, `${report.id}.log`), { mode: 0o600 });
    output.on("error", (error) => log.warn("시험 기록을 남기지 못했습니다", { error }));
    const hidden = new Set([...serverOnlyVariables(Object.keys(process.env)), "TMUX", "TMUX_PANE"]);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !hidden.has(name))), CI: "1", TMPDIR: place, TEMP: place, TMP: place, TMUX_TMPDIR: place };
    try {
      for (const [index, step] of report.steps.entries()) {
        if (active.stopping) break;
        step.status = "running"; this.save(report);
        const started = Date.now();
        const code = await this.execute(active, lines[index], cwd, env, output);
        step.seconds = Math.round((Date.now() - started) / 1000);
        step.status = code === 0 && !active.stopping ? "passed" : "failed";
        if (code !== null && NOT_FOUND.has(code)) report.error = `실행할 프로그램을 찾지 못했습니다: ${step.command}. 이 컴퓨터에 설치돼 있는지 확인해 주세요.`;
        if (index === 0 && prepared && step.status === "failed") break;
      }
    } finally { output.end(); }
  }

  // 명령 하나를 실행하고 종료 값을 돌려준다. 멈추거나 시간이 지나면 null이다.
  private async execute(active: Active, command: string, cwd: string, env: NodeJS.ProcessEnv, output: fs.WriteStream): Promise<number | null> {
    const { report } = active;
    const child = spawn(command, { cwd, env, shell: true, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    active.child = child;
    // 사용자가 쓰는 컴퓨터라 다른 일을 먼저 하게 한다.
    if (child.pid) try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 이미 끝났다 */ }
    let rest = "";
    // 파일에 다 적히기를 기다리는 양까지 센다. 적힌 양만 보면 한꺼번에 쏟아진 출력이 메모리에 쌓인다.
    const record = (text: string): void => { if (active.logged < LOG_LIMIT) { output.write(text); active.logged += text.length; } };
    const append = (text: string): void => {
      const lines = (rest + plain(text)).split(/\r?\n/); rest = lines.pop()!.slice(-4_000);
      for (const line of lines) {
        const failure = FAILURE.test(line) ? maskSecrets(line.trim()).slice(0, 300) : "";
        if (failure && report.failures.length < MAX_FAILURES && !report.failures.includes(failure)) report.failures.push(failure);
      }
      if (!lines.length) return;
      const shown = maskSecrets(`${lines.join("\n")}\n`); record(shown);
      report.tail = maskSecrets(`${report.tail}${shown}`).slice(-TAIL_CHARS);
    };
    append(`$ ${maskSecrets(command)}\n`);
    for (const stream of [child.stdout, child.stderr]) { const decoder = new StringDecoder("utf8"); stream.on("data", (data: Buffer) => append(decoder.write(data))); }
    const closed = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
    let limited = false;
    const timer = setTimeout(() => { limited = true; report.error = phrase("시험이 너무 오래 걸려 멈췄습니다."); void this.endGroup(child); }, this.dependencies.stepLimitMs ?? STEP_LIMIT_MS);
    try {
      const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
      // 뒤에 남긴 서버가 포트나 출력을 쥐고 있을 수 있어, 남은 것까지 끝난 뒤 다음으로 간다.
      await this.endGroup(child, true);
      await Promise.race([closed, delay(KILL_GRACE_MS)]);
      return limited ? null : code;
    } finally { clearTimeout(timer); child.stdout.destroy(); child.stderr.destroy(); active.child = null; append("\n"); }
  }

  // 명령과 그 명령이 띄운 것까지 끝낸다. 내가 띄운 묶음에만 신호를 보내고, 버티면 강제로 끝낸다.
  // Windows는 부모가 끝난 뒤에는 남은 자식을 찾을 수 없어, 부모가 살아 있을 때만 함께 끝낸다.
  private async endGroup(child: ChildProcess, exited = false): Promise<void> {
    if (!child.pid) return;
    if (process.platform === "win32") { if (!exited) killProcessTree(child.pid, () => child.kill()); return; }
    const signal = (name: NodeJS.Signals | 0): boolean => { try { process.kill(-child.pid!, name); return true; } catch { return false; } };
    if (!signal("SIGTERM")) return;
    for (const deadline = Date.now() + KILL_GRACE_MS; Date.now() < deadline;) { await delay(50); if (!signal(0)) return; }
    signal("SIGKILL");
  }

  // 시험이 따로 띄운 tmux 서버는 묶음을 벗어나 남는다. 이 시험의 폴더에 만든 것만 끝낸다.
  private closeTmux(temporary: string): void {
    if (process.platform === "win32" || !fs.existsSync(temporary)) return;
    for (const folder of fs.readdirSync(temporary, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^tmux-\d+$/.test(entry.name)).map((entry) => entry.name)) {
      for (const socket of fs.readdirSync(path.join(temporary, folder))) spawnSync("tmux", ["-S", path.join(temporary, folder, socket), "kill-server"], { stdio: "ignore", timeout: KILL_GRACE_MS });
    }
  }

  private save(report: DeviceTestReport): void {
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(this.folder, `${report.id}.json`), JSON.stringify(report), { mode: 0o600 });
  }

  // 오래된 결과와 기록, 받다 만 코드를 지운다.
  private forgetOld(): void {
    for (const name of fs.readdirSync(this.folder)) if (name.endsWith(".bundle") && name !== `${this.upload?.id}.bundle`) fs.rmSync(path.join(this.folder, name), { force: true });
    const saved = fs.readdirSync(this.folder).filter((name) => RUN_ID.test(name.replace(/\.json$/, "")) && name.endsWith(".json")).map((name) => ({ id: name.slice(0, -5), at: fs.statSync(path.join(this.folder, name)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const { id } of saved.slice(KEEP_RUNS - 1)) for (const kind of ["json", "log"]) fs.rmSync(path.join(this.folder, `${id}.${kind}`), { force: true });
  }
}
