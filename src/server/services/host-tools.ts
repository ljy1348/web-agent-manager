import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostContainer, HostTarget, ServiceManagerId, TargetState, ToolReport, ToolState } from "../../shared/host-services";
import { LOG_LINES } from "../../shared/host-services";
import type { LocalizedText } from "../../shared/i18n";
import { stripAnsi } from "../core/security";
import { TextError } from "../core/text-error";
import { maskSecrets } from "./shared-memory";

const LIST_BYTES = 4 * 1024 * 1024;
const LOG_BYTES = 256 * 1024;
const MAX_LINE = 2_000;
const TIMEOUT_MS = 10_000;
// 컨테이너는 멈추라는 신호를 받고도 정리할 시간을 갖는다.
const RESTART_TIMEOUT_MS = 120_000;

export interface ToolOptions { timeoutMs?: number; maxBytes?: number; env?: Record<string, string> }
// missing은 실행 파일이 없는 것, timedOut은 제한 시간이 지나 끊은 것이다. 이때 code는 null이다.
export interface ToolResult { code: number | null; stdout: string; stderr: string; missing: boolean; timedOut: boolean }
export type ToolRun = (file: string, args: string[], options?: ToolOptions) => Promise<ToolResult>;

// 앱으로 켠 WAM은 PATH가 짧아 맥의 도커를 찾지 못할 수 있다.
const MAC_FOLDERS = ["/usr/local/bin", "/opt/homebrew/bin", path.join(os.homedir(), ".docker/bin"), path.join(os.homedir(), ".orbstack/bin"), "/Applications/Docker.app/Contents/Resources/bin"];

// 셸을 거치지 않고 실행한다. 출력이 한도를 넘으면 뒤쪽만 남기고, 잘린 첫 줄은 버린다(비밀값이 반만 남으면 가리지 못한다).
export const runTool: ToolRun = (file, args, options = {}) => new Promise((resolve) => {
  const limit = options.maxBytes ?? LIST_BYTES;
  const env = { ...process.env, LC_ALL: "C.UTF-8", LANG: "C.UTF-8", ...(process.platform === "darwin" ? { PATH: [process.env.PATH, ...MAC_FOLDERS].filter(Boolean).join(path.delimiter) } : {}), ...options.env };
  const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
  const collect = (stream: NodeJS.ReadableStream): (() => string) => {
    const chunks: Buffer[] = []; let bytes = 0; let cut = false;
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk); bytes += chunk.length;
      while (chunks.length > 1 && bytes - chunks[0].length >= limit) { bytes -= chunks.shift()!.length; cut = true; }
    });
    return () => { const text = Buffer.concat(chunks).toString("utf8"); return cut ? text.slice(text.indexOf("\n") + 1 || text.length) : text; };
  };
  const [stdout, stderr] = [collect(child.stdout), collect(child.stderr)];
  let timedOut = false; let settled = false;
  const finish = (code: number | null, extra: Partial<ToolResult> = {}): void => {
    if (settled) return;
    settled = true; clearTimeout(timer);
    resolve({ code, stdout: stdout(), stderr: stderr(), missing: false, timedOut, ...extra });
  };
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); finish(null); }, options.timeoutMs ?? TIMEOUT_MS);
  child.on("error", (error: NodeJS.ErrnoException) => finish(null, error.code === "ENOENT" ? { missing: true } : { stderr: error.message }));
  child.on("close", (code) => finish(code));
});

// 화면에 보일 짧은 오류. 도구가 준 첫 줄만 쓴다.
export function toolError(result: ToolResult): string {
  if (result.timedOut) return "";
  return maskSecrets(stripAnsi(result.stderr || result.stdout)).trim().split("\n")[0].slice(0, 300);
}

const failure = <T extends HostTarget>(state: ToolState, result: ToolResult): ToolReport<T> => ({ state, error: state === "error" ? toolError(result) : "", items: [] });

// 도커가 없는지, 꺼졌는지, 권한이 없는지 가린다.
export function dockerState(result: ToolResult): ToolState {
  if (result.missing || /could not be found in this WSL/i.test(result.stdout)) return "none";
  if (result.code === 0) return "ok";
  if (/permission denied|access is denied/i.test(result.stderr)) return "denied";
  if (/cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|error during connect|connection refused/i.test(result.stderr)) return "off";
  return "error";
}

// 도커가 준 상태를 화면의 상태로 바꾼다. 137과 143은 사람이 멈췄을 때 흔한 값이라 문제로 보지 않는다.
function containerState(state: string, status: string): TargetState {
  if (state === "running") return /\(unhealthy\)/.test(status) ? "failed" : "running";
  if (state === "restarting" || state === "removing") return "changing";
  const code = Number(/^Exited \((\d+)\)/.exec(status)?.[1] ?? 0);
  if (state === "dead" || (state === "exited" && ![0, 137, 143].includes(code))) return "failed";
  return ["exited", "created", "paused"].includes(state) ? "stopped" : "unknown";
}

export interface ContainerEntry extends HostContainer { id: string; hostNetwork: boolean }

// `docker ps --format json`의 한 줄마다 있는 컨테이너를 읽는다.
export function parseDockerPs(output: string): ContainerEntry[] {
  return output.split("\n").flatMap((line): ContainerEntry[] => {
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { return []; }
    const text = (key: string): string => (typeof row?.[key] === "string" ? row[key] as string : "");
    // 예전 방식으로 연결한 컨테이너는 이름이 "web,app/db"처럼 여러 개로 나온다.
    const name = text("Names").split(",").find((item) => item && !item.includes("/"));
    if (!name || !/^[0-9a-f]{12,64}$/.test(text("ID"))) return [];
    return [{
      kind: "container", id: text("ID"), name, title: name, hostNetwork: text("Networks") === "host", image: text("Image"), state: containerState(text("State"), text("Status")), detail: text("Status"),
      ports: [...new Set(text("Ports").split(",").map((port) => port.trim()).filter((port) => port.includes("->")))],
      project: /(?:^|,)com\.docker\.compose\.project=([^,]+)/.exec(text("Labels"))?.[1] ?? null,
    }];
  }).sort((a, b) => (a.project ?? "").localeCompare(b.project ?? "") || a.name.localeCompare(b.name));
}

// 멈춘 것까지 모든 컨테이너를 읽는다.
export async function listContainers(run: ToolRun): Promise<ToolReport<ContainerEntry>> {
  const result = await run("docker", ["ps", "--all", "--no-trunc", "--format", "{{json .}}"]);
  const state = dockerState(result);
  return state === "ok" ? { state, error: "", items: parseDockerPs(result.stdout) } : failure(state, result);
}

export type RestartOutcome = { state: "done" | "failed" | "denied" | "unknown"; error: string };
// 재시작 명령의 결과. 명령은 끊겼어도 도커나 systemd는 계속하고 있을 수 있어, 그때는 실패라고 하지 않는다.
function restartOutcome(result: ToolResult): RestartOutcome {
  if (result.code === 0) return { state: "done", error: "" };
  const error = toolError(result);
  if (result.missing) return { state: "failed", error };
  if (result.code === null || /connection reset|connection timed out|unexpected EOF|\bEOF$|error during connect|deadline exceeded|request canceled|disconnected|transport endpoint/im.test(result.stderr)) return { state: "unknown", error };
  return { state: /permission denied|access (?:is )?denied|not permitted|authentication (?:is )?required/i.test(result.stderr) ? "denied" : "failed", error };
}

// 컨테이너 하나를 재시작한다. 이름이 아니라 방금 확인한 번호로 해서 그사이 이름이 바뀐 다른 컨테이너를 건드리지 않는다.
export async function restartContainer(run: ToolRun, id: string): Promise<RestartOutcome> {
  return restartOutcome(await run("docker", ["restart", id], { timeoutMs: RESTART_TIMEOUT_MS }));
}

// 로그의 비밀값을 가리고 마지막 줄들만 남긴다. 개인 키의 앞부분이 잘려 있으면 끝 표시까지 모두 가린다.
export function cleanLog(raw: string, limit = LOG_LINES): string[] {
  const text = stripAnsi(raw.replace(/\r\n?/g, "\n")).replace(/[^\P{Cc}\n\t]/gu, "")
    .replace(/^[\s\S]*?-----END [^-\n]*PRIVATE KEY-----/, (head) => (head.includes("-----BEGIN ") ? head : "[가림]"));
  const shown = maskSecrets(text).trimEnd();
  return shown ? shown.split("\n").slice(-limit).map((line) => line.slice(0, MAX_LINE)) : [];
}

export interface LogText { lines: string[]; note: LocalizedText | null }
const EMPTY = new TextError("아직 남긴 로그가 없습니다.").localized;
const DENIED = new TextError("WAM을 실행하는 계정에 이 로그를 볼 권한이 없습니다.").localized;
// 읽은 결과가 비었으면 그 이유를 붙인다.
const logText = (lines: string[], note: LocalizedText | null = null): LogText => ({ lines, note: note ?? (lines.length ? null : EMPTY) });
const failed = (result: ToolResult): LogText => {
  if (/permission denied|access is denied/i.test(result.stderr)) return logText([], DENIED);
  const error = toolError(result);
  return logText([], (error ? new TextError("로그를 읽지 못했습니다: {error}", { error }) : new TextError("로그를 읽는 데 너무 오래 걸려 멈췄습니다.")).localized);
};

// 컨테이너의 최근 로그. 표준 출력과 오류가 따로 오므로 시각 순서로 합친다.
export async function containerLog(run: ToolRun, id: string): Promise<LogText> {
  const result = await run("docker", ["logs", "--timestamps", "--tail", String(LOG_LINES), id], { maxBytes: LOG_BYTES });
  if (result.code !== 0) return failed(result);
  let last = "";
  const stamped = `${result.stdout}\n${result.stderr}`.split("\n").filter(Boolean).map((line) => ({ at: last = /^\d{4}-\d\d-\d\dT\S+/.exec(line)?.[0] ?? last, line }));
  return logText(cleanLog(stamped.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((item) => item.line).join("\n")));
}

// pid는 서비스의 대표 프로세스(없으면 0), group은 리눅스의 cgroup, dependents는 이 서비스가 멈추면 함께 멈추는 서비스다. 재시작해도 되는지 볼 때만 쓴다(#277).
export interface ServiceEntry extends HostTarget { pid: number; group: string; dependents: string[] }
export interface ServiceManager {
  id: ServiceManagerId;
  // 이 컴퓨터에 있는 모든 서비스
  list(): Promise<ToolReport<ServiceEntry>>;
  // 등록한 서비스들의 지금 상태
  status(names: string[]): Promise<ToolReport<ServiceEntry>>;
  log(service: HostTarget): Promise<LogText>;
  restart(service: HostTarget): Promise<RestartOutcome>;
}

const service = (name: string, title: string, state: TargetState, detail: string, own: Partial<Pick<ServiceEntry, "pid" | "group" | "dependents">> = {}): ServiceEntry => ({ kind: "service", name, title: title || name, state, detail, pid: 0, group: "", dependents: [], ...own });
const gone = (name: string): ServiceEntry => service(name, name, "missing", "");

// systemd가 없는지, 이 컴퓨터가 systemd로 켜지지 않았는지, 권한이 없는지 가린다.
export function systemdState(result: ToolResult): ToolState {
  if (result.missing) return "none";
  if (result.code === 0) return "ok";
  if (/permission denied|access denied|operation not permitted|authentication required/i.test(result.stderr)) return "denied";
  if (/not been booted with systemd|failed to connect to (?:the )?(?:user |system )?(?:scope )?bus|host is down|failed to get d-bus connection/i.test(result.stderr)) return "off";
  return "error";
}

function unitState(load: string, active: string): TargetState {
  if (load === "not-found") return "missing";
  if (active === "active") return "running";
  if (["activating", "deactivating", "reloading", "refreshing", "maintenance"].includes(active)) return "changing";
  return active === "failed" ? "failed" : active === "inactive" ? "stopped" : "unknown";
}

// systemctl list-units와 list-unit-files의 글 출력을 합친다. 예전 systemd에는 JSON 출력이 없다.
export function parseSystemdLists(units: string, files: string, prefix = ""): ServiceEntry[] {
  const found = new Map<string, ServiceEntry>();
  for (const line of units.split("\n")) {
    const match = /^\W*(\S+\.service)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (match && match[2] !== "not-found") found.set(match[1], service(prefix + match[1], match[5], unitState(match[2], match[3]), `${match[3]} (${match[4]})`));
  }
  for (const line of files.split("\n")) {
    const match = /^(\S+\.service)\s+(\S+)/.exec(line);
    // 이름이 @로 끝나는 것은 틀이고, 별명은 원래 이름으로 이미 나온다.
    if (match && !match[1].includes("@.") && match[2] !== "alias" && !found.has(match[1])) found.set(match[1], service(prefix + match[1], match[1], "stopped", match[2]));
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// `systemctl show`는 물어본 순서대로 빈 줄로 나눠 답한다.
export function parseSystemdShow(output: string): Array<Record<string, string>> {
  return output.trim().split(/\n\s*\n/).map((block) => Object.fromEntries(block.split("\n").map((line) => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; })));
}

const USER_UNIT = "user/";
const SHOWN = "--property=Id,Description,LoadState,ActiveState,SubState,MainPID,ControlGroup,RequiredBy,BoundBy,ConsistsOf";

// 시스템 서비스와, 이 계정의 서비스(user/ 를 앞에 붙인다)를 함께 다룬다.
function systemd(run: ToolRun): ServiceManager {
  const scope = (user: boolean): string[] => [...(user ? ["--user"] : []), "--no-pager"];
  const listScope = async (user: boolean): Promise<ToolReport<ServiceEntry>> => {
    const units = await run("systemctl", [...scope(user), "list-units", "--type=service", "--all", "--plain", "--no-legend", "--full"]);
    const state = systemdState(units);
    if (state !== "ok") return failure(state, units);
    const files = await run("systemctl", [...scope(user), "list-unit-files", "--type=service", "--no-legend", "--full"]);
    return { state, error: "", items: parseSystemdLists(units.stdout, files.code === 0 ? files.stdout : "", user ? USER_UNIT : "") };
  };
  const showScope = async (user: boolean, names: string[]): Promise<ToolReport<ServiceEntry>> => {
    const units = names.map((name) => (user ? name.slice(USER_UNIT.length) : name));
    // 등록한 것이 없어도 systemd를 쓸 수 있는지는 알린다.
    const result = await run("systemctl", units.length ? [...scope(user), "show", SHOWN, "--", ...units] : [...scope(user), "show", "--property=Version"]);
    const state = systemdState(result);
    if (state !== "ok") return failure(state, result);
    const blocks = units.length ? parseSystemdShow(result.stdout) : [];
    return { state, error: "", items: names.map((name, index) => { const block = blocks[index]; return block ? service(name, block.Description === units[index] ? name : block.Description, unitState(block.LoadState, block.ActiveState), `${block.ActiveState} (${block.SubState})`,
      { pid: Number(block.MainPID) || 0, group: block.ControlGroup ?? "", dependents: [block.RequiredBy, block.BoundBy, block.ConsistsOf].join(" ").split(/\s+/).filter(Boolean) }) : gone(name); }) };
  };
  return {
    id: "systemd",
    list: async () => {
      const [system, user] = [await listScope(false), await listScope(true)];
      return { ...(system.state === "ok" ? system : user.state === "ok" ? user : system), items: [...system.items, ...user.items] };
    },
    status: async (names) => {
      const own = names.filter((name) => name.startsWith(USER_UNIT));
      const system = await showScope(false, names.filter((name) => !own.includes(name)));
      if (!own.length) return system;
      const user = await showScope(true, own);
      return { ...system, items: [...system.items, ...(user.state === "ok" ? user.items : own.map((name) => ({ ...gone(name), state: "unknown" as const })))] };
    },
    log: async (target) => {
      const user = target.name.startsWith(USER_UNIT);
      const result = await run("journalctl", ["--no-pager", "--output=short-iso", `--lines=${LOG_LINES}`, user ? `--user-unit=${target.name.slice(USER_UNIT.length)}` : `--unit=${target.name}`], { maxBytes: LOG_BYTES });
      if (result.missing || result.code !== 0) return failed(result);
      const lines = /^-- No entries --\s*$/.test(result.stdout) ? [] : cleanLog(result.stdout);
      // 권한이 모자라면 실패하지 않고 볼 수 있는 것만 준다.
      return logText(lines, /not seeing messages from other users|insufficient permissions/i.test(result.stderr) && !lines.length ? DENIED : null);
    },
    // 암호를 묻는 창을 띄우지 않는다. 지금 계정에 권한이 없으면 그대로 실패한다.
    restart: async (target) => {
      const user = target.name.startsWith(USER_UNIT);
      return restartOutcome(await run("systemctl", [...(user ? ["--user"] : []), "--no-ask-password", "restart", "--", user ? target.name.slice(USER_UNIT.length) : target.name], { timeoutMs: RESTART_TIMEOUT_MS }));
    },
  };
}

// launchctl의 "PID 종료값 이름" 줄을 읽는다. 애플이 운영체제에 넣은 수백 개는 뺀다.
export function parseLaunchd(output: string, domain: string): ServiceEntry[] {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+|-)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (!match || match[3] === "Label" || /^com\.apple\.|^0x/.test(match[3])) return [];
    const pid = Number(match[1]) || 0; const code = Number(match[2]) || 0;
    return [service(`${domain}/${match[3]}`, match[3], pid ? "running" : code ? "failed" : "stopped", pid ? `pid ${pid}` : `exit ${code}`, { pid })];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

// 파일의 뒤쪽만 읽는다. 로그 자리에 연결된 장치나 폴더는 읽지 않는다.
function readTail(file: string): string {
  const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile()) return "";
    const buffer = Buffer.alloc(Math.min(stat.size, LOG_BYTES));
    const read = fs.readSync(handle, buffer, 0, buffer.length, stat.size - buffer.length);
    const text = buffer.toString("utf8", 0, read);
    return stat.size > LOG_BYTES ? text.slice(text.indexOf("\n") + 1 || text.length) : text;
  } finally { fs.closeSync(handle); }
}

// 맥의 시스템 서비스와 로그인한 계정의 서비스를 다룬다. 이름은 launchctl이 쓰는 "system/이름", "gui/501/이름"이다.
function launchd(run: ToolRun, uid: number, tail: (file: string) => string): ServiceManager {
  const list = async (): Promise<ToolReport<ServiceEntry>> => {
    const own = await run("/bin/launchctl", ["list"]);
    if (own.missing || own.code !== 0) return failure(own.missing ? "none" : /not permitted|denied/i.test(own.stderr) ? "denied" : "error", own);
    const system = uid === 0 ? null : await run("/bin/launchctl", ["print", "system"]);
    const block = /\n\tservices = \{\n([\s\S]*?)\n\t\}/.exec(system?.stdout ?? "")?.[1] ?? "";
    return { state: "ok", error: "", items: [...parseLaunchd(own.stdout, uid === 0 ? "system" : `gui/${uid}`), ...parseLaunchd(block, "system")] };
  };
  return {
    id: "launchd", list, status: (names) => pick(list(), names),
    log: async (target) => {
      const result = await run("/bin/launchctl", ["print", target.name]);
      if (result.code !== 0) return failed(result);
      const files = [...new Set([...result.stdout.matchAll(/^\s*std(?:out|err) path = (\/.+)$/gm)].map((match) => match[1].trim()))].filter((file) => !file.startsWith("/dev/"));
      if (!files.length) return logText([], new TextError("이 서비스는 로그 파일을 정해 두지 않아 보여 줄 로그가 없습니다.").localized);
      try { return logText(files.flatMap((file) => cleanLog(tail(file), Math.floor(LOG_LINES / files.length)))); } catch (error) {
        return logText([], /^(?:EACCES|EPERM)$/.test((error as NodeJS.ErrnoException).code ?? "") ? DENIED : EMPTY);
      }
    },
    restart: async (target) => restartOutcome(await run("/bin/launchctl", ["kickstart", "-k", target.name], { timeoutMs: RESTART_TIMEOUT_MS })),
  };
}

const POWERSHELL = ["-NoProfile", "-NonInteractive", "-Command"];
const UTF8 = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;";
const WINDOWS_LIST = `${UTF8}ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Service -ErrorAction Stop | Select-Object Name,DisplayName,State,StartMode,ExitCode,ProcessId)`;
// 권한이 없으면 5로 끝낸다. 오류 글은 윈도우의 언어에 따라 달라 숫자로 가린다. 의존하는 서비스가 있으면 함께 멈추지 않고 실패한다.
const WINDOWS_RESTART = `${UTF8}try{Restart-Service -Name $env:WAM_SERVICE_NAME -ErrorAction Stop}catch{[Console]::Error.WriteLine($_.Exception.Message);$x=$_.Exception;while($x){if($x.NativeErrorCode -eq 5){exit 5};$x=$x.InnerException};exit 1}`;
// 윈도우 서비스에는 따로 로그가 없어, 이벤트 로그에서 그 서비스가 남긴 것과 켜지고 꺼진 기록을 찾는다. 이름은 환경 변수로 넘겨 명령에 섞이지 않게 한다.
const WINDOWS_LOG = `${UTF8}$n=@($env:WAM_SERVICE_NAME,$env:WAM_SERVICE_TITLE)|Select-Object -Unique;$e=@();foreach($p in $n){try{$e+=Get-WinEvent -FilterHashtable @{LogName='Application','System';ProviderName=$p} -MaxEvents ${LOG_LINES} -ErrorAction Stop}catch{}};try{$e+=Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Service Control Manager'} -MaxEvents 1000 -ErrorAction Stop|Where-Object{@($_.Properties.Value|Where-Object{$n -contains $_}).Count}}catch{};$e|Sort-Object TimeCreated|Select-Object -Last ${LOG_LINES}|ForEach-Object{$_.TimeCreated.ToString('s')+' '+($_.Message -replace '\\s+',' ')}`;

// PowerShell이 준 서비스 목록을 읽는다. State는 윈도우의 언어와 상관없이 영어다.
export function parseWindowsServices(output: string): ServiceEntry[] {
  let rows: unknown;
  try { rows = JSON.parse(output); } catch { return []; }
  return (Array.isArray(rows) ? rows : [rows]).flatMap((row: Record<string, unknown> | null) => {
    if (typeof row?.Name !== "string" || !row.Name) return [];
    const state = String(row.State ?? "");
    const stopped = row.ExitCode === 0 || row.ExitCode === 1077 || row.StartMode === "Disabled" ? "stopped" as const : "failed" as const;
    return [service(row.Name, String(row.DisplayName ?? ""), state === "Running" ? "running" : state === "Stopped" ? stopped : / Pending$/.test(state) ? "changing" : state === "Paused" ? "stopped" : "unknown", state, { pid: Number(row.ProcessId) || 0 })];
  }).sort((a, b) => a.title.localeCompare(b.title));
}

function windows(run: ToolRun): ServiceManager {
  const list = async (): Promise<ToolReport<ServiceEntry>> => {
    const result = await run("powershell.exe", [...POWERSHELL, WINDOWS_LIST], { timeoutMs: 20_000 });
    if (result.missing || result.code !== 0) return failure(result.missing ? "none" : /access is denied|PermissionDenied/i.test(result.stderr) ? "denied" : "error", result);
    return { state: "ok", error: "", items: parseWindowsServices(result.stdout) };
  };
  return {
    id: "windows", list, status: (names) => pick(list(), names),
    log: async (target) => {
      const result = await run("powershell.exe", [...POWERSHELL, WINDOWS_LOG], { timeoutMs: 20_000, maxBytes: LOG_BYTES, env: { WAM_SERVICE_NAME: target.name, WAM_SERVICE_TITLE: target.title } });
      return result.code === 0 ? logText(cleanLog(result.stdout)) : failed(result);
    },
    // Restart-Service는 이름의 *와 []를 여러 서비스로 읽으므로 그런 이름은 실행하지 않는다.
    restart: async (target) => {
      if (/[*?[\]`]/.test(target.name)) return { state: "failed", error: target.name };
      const result = await run("powershell.exe", [...POWERSHELL, WINDOWS_RESTART], { timeoutMs: RESTART_TIMEOUT_MS, env: { WAM_SERVICE_NAME: target.name } });
      return result.code === 5 ? { state: "denied", error: toolError(result) } : restartOutcome(result);
    },
  };
}

// 전체 목록에서 등록한 것만 고른다. 이제 없는 것도 자리를 남긴다.
async function pick(all: Promise<ToolReport<ServiceEntry>>, names: string[]): Promise<ToolReport<ServiceEntry>> {
  const found = await all;
  return found.state === "ok" ? { ...found, items: names.map((name) => found.items.find((item) => item.name === name) ?? gone(name)) } : found;
}

// 이 운영체제의 서비스 관리자. 모르는 운영체제면 null이다.
export function serviceManager(run: ToolRun, platform: NodeJS.Platform = process.platform, uid = process.getuid?.() ?? 0, tail = readTail): ServiceManager | null {
  if (platform === "linux") return systemd(run);
  if (platform === "darwin") return launchd(run, uid, tail);
  return platform === "win32" ? windows(run) : null;
}
