import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import * as pty from "node-pty";
import type { IPty } from "node-pty";
import { SHELL_MAX_COLS, SHELL_MAX_ROWS, SHELL_MIN_COLS, SHELL_MIN_ROWS, type ShellApproval, type ShellInfo, type ShellState } from "../../shared/shells";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import type { ServerCapacity } from "../core/server-capacity";
import { findExecutable } from "./agent-integration";
import { directTerminalExists, getDirectTerminal, killDirectTerminal, spawnDirectTerminal, usesDirectTerminals } from "./direct-terminal";
import type { Notifier } from "./notifier";
import { isReadOnlyChat } from "./project-profile-launch";
import { maskSecrets } from "./shared-memory";
import { TerminalScreen } from "./terminal-screen";
import { exactTmuxTarget, exitTmuxCopyMode, scrollTmuxHistory, sendTmuxKey, sendTmuxText, startTmuxSession } from "./tmux-input";

const log = createLogger("chat-shells");
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 36;
const APPROVAL_WAIT_MS = 25_000;
// 도구의 제한 시간 안에 답하도록, 앞선 요청을 이보다 오래 기다린 요청은 실행하지 않는다.
const QUEUE_WAIT_MS = 25_000;
const APPROVAL_LIFE_MS = 10 * 60_000;
// 받은 답은 에이전트가 같은 요청을 다시 부를 때까지만 남긴다.
const DECISION_LIFE_MS = 2 * 60_000;
const SWEEP_MS = 60_000;
const USER_TYPING_MS = 2_000;
const SETTLE_MS = 3_000;
const DEFAULT_LINES = 200;
const MAX_LINES = 2_000;
const MAX_CONTENT = 60_000;
const MAX_INPUT = 2_000;
const REPLAY_CHARS = 200_000;
const TMUX_TIMEOUT_MS = 5_000;
// 느린 화면에 보낼 것이 이만큼 밀리면 멈추고, 빠지면 잇는다.
const BACKLOG_HIGH = 1024 * 1024;
const BACKLOG_LOW = 256 * 1024;
const SHELL_NAMES = /^-?(?:sh|bash|zsh|fish|dash|ksh|tcsh|csh|nu|pwsh|powershell|cmd)(?:\.exe)?$/i;
const PASSWORD_WORDS = /password|passphrase|passcode|verification code|\bPIN\b|\bOTP\b|암호|비밀번호|인증 ?번호/i;
const PASSWORD_PROMPT = /(?:password|passphrase|passcode|verification code|\bPIN\b|\bOTP\b|암호|비밀번호|인증 ?번호)[^\n]{0,80}[:：]\s*$/i;
const KEYS: Record<string, string> = { Enter: "Enter", "Ctrl+C": "C-c", Escape: "Escape", Tab: "Tab", ArrowUp: "Up", ArrowDown: "Down" };

interface ShellRow { id: string; project_id: number; number: number; cwd: string; tmux_name: string }
// 입력줄에 남은 글. 숫자는 그 채팅의 에이전트가 넣고 아직 실행하지 않은 것이고, unknown은 서버를 다시 켜 알 수 없는 것이다.
type Unsent = "user" | "unknown" | number | null;
// 화면마다 따로 붙어 크기와 지난 출력이 서로 섞이지 않는다. 직접 띄운 터미널은 연결 하나를 나눠 본다.
interface Viewer { client: IPty | null; cols: number; rows: number; held: boolean; lost: number }
interface PendingApproval extends ShellApproval { projectId: number; shellId: string; always?: boolean; signature: string; expiresAt: number; decision?: "allow" | "deny"; settle: Array<() => void> }

// 켜져 있는 터미널의 실행 중 상태. 서버를 다시 켜면 tmux에 남은 터미널에 새로 붙는다.
interface Live {
  viewers: Map<object, Viewer>;
  // 직접 띄운 터미널만 쓴다. 다시 열 때 되돌려 줄 출력과 에이전트가 읽을 화면이다.
  screen: TerminalScreen | null;
  replay: string;
  // 앞부분이 잘려 나가 되돌려 준 출력만으로는 지금 화면이 되지 않는다.
  cut: boolean;
  cols: number;
  rows: number;
  lastUserInputAt: number;
  // 쓰다 만 글이 있으면 에이전트의 글이 그 뒤에 붙는다.
  typing: Unsent;
  scrolled: boolean;
  queue: Promise<unknown>;
  // 넣었지만 결과를 아직 돌려주지 못한 요청. 연결이 끊겨 다시 부르면 또 넣지 않고 화면만 준다.
  unanswered: Map<string, { at: number; pressed: boolean }>;
}

export interface ShellTransport {
  // 그 화면에만 보내고, 아직 나가지 못한 양을 돌려준다.
  shellOutput(viewer: object, shellId: string, payload: { data: string; cols: number; rows: number }): number;
  shellBacklog(viewer: object): number;
  shellState(state: ShellState): void;
}

export interface ChatShellDependencies {
  database: AppDatabase;
  transport: ShellTransport;
  capacity: () => Pick<ServerCapacity, "cpuCores">;
  notifications?: Notifier;
}

export type AgentShellResult = Record<string, unknown>;

// 사용자가 평소 쓰는 셸. 윈도우는 PowerShell이다.
export function userShell(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } {
  if (platform === "win32") return { command: findExecutable("pwsh") ? "pwsh" : "powershell", args: ["-NoLogo"] };
  let login: string | null = null;
  try { login = os.userInfo().shell; } catch { /* 계정 정보가 없는 컨테이너 */ }
  const command = [env.SHELL, login, "/bin/bash", "/bin/sh"].find((file) => file && !/(?:nologin|false)$/.test(file) && fs.existsSync(file)) ?? "/bin/sh";
  return { command, args: ["-l"] };
}

// WAM 서버가 자기용으로 받은 환경변수 이름. 비밀값이 섞여 있고, NODE_ENV가 남으면 npm이 개발용 패키지를 설치하지 않는다.
export function serverOnlyVariables(names: string[]): string[] {
  return [...new Set(names)].filter((name) => /^(?:WEB_AGENT_MANAGER_|MYAGENT_|SLACK_|NTFY_)\w+$|^NODE_ENV$/i.test(name));
}

// 입력한 글이 화면에 보이지 않는 상태인지 본다. 셸도 글자를 직접 그리려고 echo를 끄므로, 줄 단위로 받는 중일 때만 비밀번호로 본다.
export function hidesInput(stty: string): boolean {
  return /(?:^|[\s;])-echo(?=[\s;]|$)/.test(stty) && /(?:^|[\s;])icanon(?=[\s;]|$)/.test(stty);
}

// 사용자가 보낸 키를 보고, 입력창에 쓰다 만 글이 남았는지 어림한다.
export function leavesUnsentText(data: string, before: boolean): boolean {
  // 지난 명령 불러오기, 자동 완성, 붙여넣기 뒤에는 무엇이 남았는지 알 수 없어 남은 것으로 본다.
  const tail = data.slice(Math.max(...["\r", "\n", "\x03"].map((key) => data.lastIndexOf(key))) + 1);
  if (/\x1b(?:\[|O)[AB]|\x1b\[201~|[\t\x0e\x10\x12\x19]/.test(tail)) return true;
  // 그 밖의 방향키 같은 제어 신호는 글이 아니다. Ctrl+U는 커서 앞만 지우기도 해 비운 것으로 보지 않는다.
  const text = data.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|.)?/g, "");
  const sent = Math.max(text.lastIndexOf("\r"), text.lastIndexOf("\n"), text.lastIndexOf("\x03"));
  const rest = text.slice(sent + 1);
  return /[^\x00-\x1f\x7f]/.test(rest) || sent < 0 && before;
}

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const number = Math.round(Number(value));
  return Number.isFinite(number) && number > 0 ? Math.min(max, Math.max(min, number)) : fallback;
};

// 채팅 옆에서 사용자가 명령을 실행하고 에이전트가 함께 보는 터미널(#313). 프로젝트의 채팅이 함께 쓴다.
export class ChatShellService {
  private readonly live = new Map<string, Live>();
  // 터미널과 채팅마다 하나씩 받고, 화면에는 프로젝트에서 먼저 온 것부터 보인다.
  private readonly approvals = new Map<string, PendingApproval>();
  // 사용자가 "이 채팅은 계속 허용"한 "채팅 터미널". 서버를 다시 켜면 다시 묻는다.
  private readonly allowed = new Set<string>();
  private readonly lastUsed = new Map<number, string>();
  private readonly timer: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly dependencies: ChatShellDependencies) {
    this.timer = setInterval(() => { try { this.sweep(); } catch (error) { log.warn("터미널을 정리하지 못했습니다", { error }); } }, SWEEP_MS);
    this.timer.unref();
  }

  state(chatId: number): ShellState { return this.stateOf(this.projectOf(chatId)); }

  // 채팅의 작업 폴더에서 새 터미널을 연다.
  create(chatId: number, userId: number): ShellState {
    const { database, capacity } = this.dependencies;
    const projectId = this.projectOf(chatId);
    const { workspace } = database.prepare("SELECT COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { workspace: string };
    if (!fs.existsSync(workspace)) throw new Error("작업 폴더를 찾을 수 없습니다.");
    const limit = Math.min(32, Math.max(4, Math.floor(capacity().cpuCores * 4)));
    this.forgetEnded();
    const open = this.rows();
    if (open.length >= limit) throw new Error(`이 컴퓨터에서 동시에 켤 수 있는 터미널은 ${limit}개입니다. 쓰지 않는 터미널을 닫아 주세요.`);
    const used = new Set(open.filter((row) => row.project_id === projectId).map((row) => row.number));
    let number = 1;
    while (used.has(number)) number += 1;
    const id = crypto.randomUUID();
    const row: ShellRow = { id, project_id: projectId, number, cwd: workspace, tmux_name: `wam_shell_${id.slice(0, 8)}` };
    const { command, args } = userShell();
    const live = this.liveOf(row, null);
    if (usesDirectTerminals()) {
      let child: IPty;
      try {
        child = spawnDirectTerminal(row.tmux_name, command, args, { cwd: workspace, env: Object.fromEntries(serverOnlyVariables(Object.keys(process.env)).map((name) => [name, ""])), cols: live.cols, rows: live.rows });
      } catch (error) { this.live.delete(id); throw error; }
      live.screen = new TerminalScreen({ cols: live.cols, rows: live.rows, scrollback: MAX_LINES });
      child.onData((data) => {
        // 화면에 반영한 순서대로 보내야, 다시 그린 화면과 그 뒤의 출력이 빠짐없이 이어진다.
        live.screen?.write(data, () => {
          live.replay += data;
          if (live.replay.length > REPLAY_CHARS) { live.replay = live.replay.slice(-REPLAY_CHARS); live.cut = true; }
          for (const [key, viewer] of live.viewers) if (!viewer.held) this.send(row, live, key, viewer, data);
        });
      });
      child.onExit(() => this.forget(row));
    } else {
      // tmux는 서버를 처음 띄운 프로세스의 환경을 물려준다.
      const inherited = spawnSync("tmux", ["show-environment", "-g"], { encoding: "utf8" }).stdout ?? "";
      const hidden = serverOnlyVariables([...Object.keys(process.env), ...inherited.split("\n").map((line) => line.split("=")[0])]);
      const started = startTmuxSession(row.tmux_name, { cols: live.cols, rows: live.rows, cwd: workspace, env: { WAM_TERMINAL: String(number) }, command: "env", args: [...hidden.flatMap((name) => ["-u", name]), command, ...args] });
      if (started.status !== 0 || !this.exists(row)) { this.live.delete(id); throw new Error(`터미널을 열지 못했습니다. ${started.stderr?.trim() ?? ""}`.trim()); }
      spawnSync("tmux", ["set-option", "-t", exactTmuxTarget(row.tmux_name), "status", "off"], { stdio: "ignore" });
      // 여러 화면이 함께 보면 가장 작은 화면에 맞춰야 어디에서도 잘리지 않는다.
      spawnSync("tmux", ["set-option", "-w", "-t", exactTmuxTarget(row.tmux_name), "window-size", "smallest"], { stdio: "ignore" });
    }
    database.prepare("INSERT INTO project_shells(id, project_id, number, cwd, tmux_name) VALUES (?, ?, ?, ?, ?)").run(id, projectId, number, workspace, row.tmux_name);
    this.lastUsed.set(projectId, id);
    writeAudit(database, userId, "shell.open", "chat", String(chatId), { number });
    return this.publish(projectId);
  }

  close(chatId: number, shellId: unknown, userId: number): ShellState {
    const projectId = this.projectOf(chatId);
    const row = this.rows(projectId).find((item) => item.id === shellId);
    if (row) {
      this.kill(row);
      writeAudit(this.dependencies.database, userId, "shell.close", "chat", String(chatId), { number: row.number });
    }
    return this.publish(projectId);
  }

  decide(chatId: number, approvalId: unknown, decision: unknown, userId: number): ShellState {
    const projectId = this.projectOf(chatId);
    const approval = [...this.approvals.values()].find((item) => item.projectId === projectId && item.id === approvalId);
    if (!approval || approval.decision) throw new Error("이미 끝난 승인 요청입니다.");
    if (approval.chatId !== chatId) throw new Error("다른 채팅의 승인 요청입니다. 요청한 채팅을 확인해 주세요.");
    if (decision !== "deny" && decision !== "once" && decision !== "always") throw new Error("승인 여부를 확인해 주세요.");
    const target = this.row(approval.shellId);
    // 카드를 띄운 뒤 다른 프로그램이 열렸으면 사용자가 본 것과 다른 곳에 들어간다.
    if (decision !== "deny" && (approval.expiresAt < Date.now() || !target || this.command(target) !== approval.command)) {
      this.dropApproval(approval.shellId, chatId);
      this.publish(projectId);
      throw new Error("요청한 뒤 시간이 지났거나 터미널에서 도는 프로그램이 바뀌어 취소했습니다. AI가 다시 요청하면 확인해 주세요.");
    }
    writeAudit(this.dependencies.database, userId, "shell.approval", "chat", String(chatId), { number: approval.number, decision });
    // 계속 허용은 이 요청을 실제로 넣은 뒤 적용한다. 넣지 못하면 함께 취소된다.
    approval.always = decision === "always";
    approval.expiresAt = Math.min(approval.expiresAt, Date.now() + DECISION_LIFE_MS);
    approval.decision = decision === "deny" ? "deny" : "allow";
    for (const settle of approval.settle.splice(0)) settle();
    return this.publish(projectId);
  }

  // 화면을 보기 시작한다. 새로 붙으면 tmux가 지금 화면을 색까지 처음부터 그려 준다. 먼저 보던 화면은 건드리지 않는다.
  view(shellId: string, key: object, cols: unknown, rows: unknown): void {
    const row = this.row(shellId);
    if (!row || !this.exists(row)) { if (row) this.forget(row); return; }
    const live = this.liveOf(row);
    this.release(live, key);
    const viewer: Viewer = { client: null, cols: clamp(cols, SHELL_MIN_COLS, SHELL_MAX_COLS, DEFAULT_COLS), rows: clamp(rows, SHELL_MIN_ROWS, SHELL_MAX_ROWS, DEFAULT_ROWS), held: false, lost: 0 };
    if (!live.viewers.size) { exitTmuxCopyMode(row.tmux_name); live.scrolled = false; }
    live.viewers.set(key, viewer);
    this.lastUsed.set(row.project_id, row.id);
    if (directTerminalExists(row.tmux_name)) {
      viewer.held = true;
      this.fitDirect(row, live);
      this.redraw(row, live, key, viewer);
      return;
    }
    this.attach(row, live, key, viewer);
  }

  // 화면 하나를 tmux에 붙인다. 연결만 끊기고 터미널은 살아 있으면 간격을 늘려 가며 다시 붙는다.
  private attach(row: ShellRow, live: Live, key: object, viewer: Viewer): void {
    const attachedAt = Date.now();
    const retry = (): void => {
      viewer.lost = Date.now() - attachedAt > 10_000 ? 1 : viewer.lost + 1;
      setTimeout(() => { if (!this.stopped && live.viewers.get(key) === viewer && this.row(row.id)) this.attach(row, live, key, viewer); }, Math.min(300 * viewer.lost, 5_000)).unref();
    };
    let client: IPty;
    try {
      client = pty.spawn("tmux", ["-u", "attach-session", "-t", exactTmuxTarget(row.tmux_name)], {
        name: "xterm-256color", cols: viewer.cols, rows: viewer.rows, cwd: os.homedir(), env: { ...process.env, TMUX: "", TERM: "xterm-256color" } as Record<string, string>,
      });
    } catch { retry(); return; }
    viewer.client = client;
    client.onData((data) => { if (live.viewers.get(key) === viewer) this.send(row, live, key, viewer, data); });
    client.onExit(() => {
      if (live.viewers.get(key) !== viewer) return;
      viewer.client = null;
      if (!this.exists(row)) { this.forget(row); return; }
      retry();
    });
  }

  // 이 화면의 연결만 끊는다. 명령은 계속 돈다.
  unview(shellId: string, key: object): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    if (!live || !row) return;
    this.release(live, key);
    if (live.viewers.size) this.fitDirect(row, live);
    else if (live.scrolled) { exitTmuxCopyMode(row.tmux_name); live.scrolled = false; }
  }

  input(shellId: string, key: object, data: string): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    if (!live || !row || !data || data.length > 1_000_000) return;
    const target = live.viewers.get(key)?.client ?? getDirectTerminal(row.tmux_name);
    if (!target) return;
    // 지난 출력을 보던 중이면 최신 화면으로 돌아와야 글이 셸로 간다.
    if (live.scrolled) { exitTmuxCopyMode(row.tmux_name); live.scrolled = false; }
    // 터미널이 스스로 보내는 응답(색, 커서 위치, 포커스)은 사용자의 입력이 아니다.
    if (!/^(?:\x1b\[[?>]?[\d;]*[cRnIO]|\x1b\][\s\S]*?(?:\x07|\x1b\\))+$/.test(data)) {
      live.lastUserInputAt = Date.now();
      const unsent = leavesUnsentText(data, live.typing !== null);
      if (!unsent) live.typing = null; else if (live.typing !== "unknown") live.typing = "user";
      this.lastUsed.set(row.project_id, row.id);
      // 사용자가 손을 대면 카드에 보인 상태가 아니므로, 답을 받았더라도 아직 넣지 않은 요청은 취소한다.
      if (this.dropApproval(row.id)) this.publish(row.project_id);
    }
    target.write(data);
  }

  scroll(shellId: string, key: object, lines: number): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    if (!live?.viewers.get(key)?.client || !row) return;
    live.scrolled = scrollTmuxHistory(row.tmux_name, Math.max(-500, Math.min(500, Math.trunc(lines))));
  }

  resize(shellId: string, key: object, cols: unknown, rows: unknown): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    const viewer = live?.viewers.get(key);
    if (!live || !row || !viewer) return;
    viewer.cols = clamp(cols, SHELL_MIN_COLS, SHELL_MAX_COLS, viewer.cols);
    viewer.rows = clamp(rows, SHELL_MIN_ROWS, SHELL_MAX_ROWS, viewer.rows);
    viewer.client?.resize(viewer.cols, viewer.rows);
    this.fitDirect(row, live);
    // 화면이 정한 크기와 실제 크기가 다르면 줄이 어긋난다.
    this.send(row, live, key, viewer, "");
  }

  // 에이전트에게 터미널 목록과 최근 출력을 준다. 번호가 없으면 사용자가 마지막으로 쓴 터미널이다.
  agentRead(chatId: number, params: Record<string, unknown>): AgentShellResult {
    const projectId = this.projectOf(chatId);
    const { shells } = this.stateOf(projectId);
    if (!shells.length) return { terminals: [], message: "열린 WAM 터미널이 없습니다. 사용자에게 채팅 위의 터미널 단추를 눌러 열어 달라고 알려 주세요." };
    return this.read(this.pick(projectId, params.terminal), shells, params.lines);
  }

  // 사용자가 허용한 때만 에이전트의 글이나 키를 터미널에 넣고, 바뀐 화면을 돌려준다.
  // 요청한 도구의 연결이 끊겼으면(signal) 나중에 허용돼도 넣지 않는다.
  async agentWrite(chatId: number, params: Record<string, unknown>, signal?: AbortSignal): Promise<AgentShellResult> {
    const projectId = this.projectOf(chatId);
    if (isReadOnlyChat(this.dependencies.database, chatId)) throw new Error("읽기 전용 채팅은 터미널에 입력할 수 없습니다.");
    const { text, key } = params;
    if ((typeof text === "string") === (typeof key === "string")) throw new Error("text와 key 가운데 하나만 넣어 주세요.");
    if (typeof key === "string" && !KEYS[key]) throw new Error(`누를 수 있는 키: ${Object.keys(KEYS).join(", ")}`);
    // 보이지 않는 글자가 섞이면 사용자가 승인한 글과 실행되는 글이 달라진다.
    if (typeof text === "string" && (!text.trim() || text.length > MAX_INPUT || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))) throw new Error(`줄바꿈과 보이지 않는 글자가 없는 ${MAX_INPUT}자 이하의 한 줄만 넣을 수 있습니다. 여러 명령은 나눠서 보내세요.`);
    const submit = params.enter !== false;
    const row = this.pick(projectId, params.terminal);
    const live = this.liveOf(row);
    const pressed = typeof key === "string" ? key : null;
    const askedAt = Date.now();
    const kind: ShellApproval["kind"] = pressed ? "key" : submit ? "run" : "text";
    const input = pressed ?? String(text);
    const signature = JSON.stringify([chatId, row.id, kind, input]);
    const task = live.queue.then(async () => {
      if (signal?.aborted || Date.now() - askedAt > QUEUE_WAIT_MS) throw new Error("앞선 터미널 요청을 기다리다 시간이 지나 넣지 않았습니다. 화면을 다시 읽고 시도해 주세요.");
      for (const [sent, { at }] of live.unanswered) if (Date.now() - at > DECISION_LIFE_MS) live.unanswered.delete(sent);
      if (live.unanswered.has(signature)) {
        const result: AgentShellResult = { status: "already_sent", message: "같은 요청을 이미 터미널에 넣었고, 결과를 돌려주기 전에 연결이 끊겼습니다. 다시 넣지 않았으니 화면을 확인하세요. 한 번 더 실행하려면 다시 부르세요.", ...this.read(row, this.stateOf(projectId).shells, params.lines) };
        live.unanswered.delete(signature);
        return result;
      }
      let always = false;
      this.assertReady(row, live, chatId, pressed);
      if (!this.allowed.has(`${chatId} ${row.id}`)) {
        const waiting = await this.askUser(row, chatId, kind, input, signature, signal);
        if (typeof waiting === "object") return waiting;
        always = waiting === "always";
        this.assertReady(row, live, chatId, pressed);
      }
      exitTmuxCopyMode(row.tmux_name);
      live.scrolled = false;
      if (pressed) {
        sendTmuxKey(row.tmux_name, KEYS[pressed]);
        if (pressed === "Enter" || pressed === "Ctrl+C") live.typing = null; else if (pressed !== "Escape") live.typing = chatId;
      } else {
        sendTmuxText(row.tmux_name, String(text));
        // Enter가 실패하면 글만 남으므로 먼저 적어 둔다.
        live.typing = chatId;
        if (submit) { sendTmuxKey(row.tmux_name, "Enter"); live.typing = null; }
      }
      // Enter 같은 키는 입력줄이 바뀌면 다른 뜻이 되므로, 무엇이든 새로 넣으면 앞의 키 기록은 버린다.
      for (const [sent, record] of live.unanswered) if (record.pressed) live.unanswered.delete(sent);
      live.unanswered.set(signature, { at: Date.now(), pressed: Boolean(pressed) });
      // 폴더나 화면이 바뀌었을 수 있으므로, 다른 채팅이 먼저 받아 둔 승인은 다시 묻는다.
      if (this.dropApproval(row.id)) this.publish(projectId);
      if (always) this.allowed.add(`${chatId} ${row.id}`);
      writeAudit(this.dependencies.database, null, "shell.agent_input", "chat", String(chatId), { number: row.number });
      await this.settle(row);
      if (!this.exists(row)) { this.forget(row); return { status: "closed", message: "터미널이 끝났습니다." }; }
      const result = this.read(row, this.stateOf(projectId).shells, params.lines);
      if (!signal?.aborted) live.unanswered.delete(signature);
      return result;
    });
    live.queue = task.catch(() => undefined);
    return task;
  }

  shutdown(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const [id, live] of this.live) {
      this.releaseAll(live);
      const row = this.row(id);
      if (row && directTerminalExists(row.tmux_name)) killDirectTerminal(row.tmux_name);
      live.screen?.dispose();
    }
    this.live.clear();
  }

  // 지운 프로젝트의 터미널을 끝내고, 이미 끝난 터미널을 목록에서 뺀다.
  sweep(): void {
    const { database } = this.dependencies;
    for (const row of this.rows()) if (!database.prepare("SELECT 1 FROM projects WHERE id = ?").get(row.project_id)) this.kill(row);
    this.forgetEnded();
    for (const { expiresAt, projectId, shellId, chatId } of [...this.approvals.values()]) if (expiresAt < Date.now()) { this.dropApproval(shellId, chatId); this.publish(projectId); }
  }

  // 끝난 터미널을 정리한다. 목록에 없는 것만 하나씩 다시 확인해, 목록을 한 번 못 읽었다고 살아 있는 것을 지우지 않는다.
  private forgetEnded(): void {
    const panes = this.panes();
    for (const row of this.rows()) if (!panes.has(row.tmux_name) && !this.exists(row)) this.forget(row);
  }

  private read(row: ShellRow, shells: ShellInfo[], lines: unknown): AgentShellResult {
    const count = clamp(lines, 1, MAX_LINES, DEFAULT_LINES);
    // 여러 줄짜리 비밀값의 앞부분만 잘려 나가면 알아볼 수 없으므로 전체를 가린 뒤에 자른다.
    // 개인키의 첫 줄이 그보다 앞에 있으면 끝 줄을 보고 가린다.
    const text = this.text(row, MAX_LINES).replace(/(?:^[A-Za-z0-9+/=]+\n)+(?=-----END [A-Z ]*PRIVATE KEY-----)/gm, "[가림]\n");
    const content = maskSecrets(text).split("\n").slice(-count).join("\n").slice(-MAX_CONTENT);
    return {
      terminal: row.number, command: shells.find((item) => item.id === row.id)?.command ?? null, content,
      terminals: shells.map(({ number, cwd, command }) => ({ terminal: number, cwd, command })),
    };
  }

  // 지난 출력까지 이어진 글로 읽는다. 폭 때문에 나뉜 줄은 합친다.
  private text(row: ShellRow, lines: number): string {
    if (directTerminalExists(row.tmux_name)) return this.live.get(row.id)?.screen?.logicalText() ?? "";
    const result = spawnSync("tmux", ["-u", "capture-pane", "-p", "-J", "-t", exactTmuxTarget(row.tmux_name), "-S", String(-lines)], { encoding: "utf8", timeout: TMUX_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    if (result.status !== 0) throw new Error("터미널 화면을 읽지 못했습니다.");
    return result.stdout.split("\n").map((line) => line.trimEnd()).join("\n").trimEnd();
  }

  // 화면이 더 바뀌지 않을 때까지 잠깐 기다린다. 오래 걸리는 명령은 도중 화면을 돌려준다.
  private async settle(row: ShellRow): Promise<void> {
    const deadline = Date.now() + SETTLE_MS;
    let last: string | null = null;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!this.exists(row)) return;
      const now = this.text(row, 50);
      if (now === last) return;
      last = now;
    }
  }

  private assertReady(row: ShellRow, live: Live, chatId: number, key: string | null): void {
    if (!this.exists(row)) throw new Error("터미널이 닫혔습니다.");
    if (Date.now() - live.lastUserInputAt < USER_TYPING_MS) throw new Error("사용자가 터미널을 직접 쓰고 있습니다. 끝날 때까지 기다린 뒤 다시 시도하세요.");
    if (this.asksPassword(row)) throw new Error("터미널이 비밀번호를 기다리고 있습니다. 비밀번호는 사용자가 직접 입력해야 합니다.");
    if (live.typing === null || key && live.typing === chatId || key === "Ctrl+C" && live.typing === "unknown") return;
    if (live.typing === chatId) throw new Error("앞서 넣은 글이나 누른 키 뒤에 이어질 수 있어 넣지 않았습니다. key로 Enter나 Ctrl+C를 먼저 보내세요.");
    throw new Error(live.typing === "unknown" ? "서버를 다시 켜 터미널에 쓰다 만 글이 있는지 알 수 없습니다. 사용자에게 그 터미널에서 Enter나 Ctrl+C를 한 번 눌러 달라고 알려 주세요."
      : "터미널에 쓰다 만 글이 있습니다. 사용자에게 Enter로 실행하거나 Ctrl+C로 지워 달라고 알려 주세요.");
  }

  // 비밀번호를 기다리는 중인지 본다. 리눅스와 맥은 단말 설정으로 안다. 원격 접속 안이나 윈도우에서는 설정을 볼 수 없어
  // 마지막 줄에 비밀번호를 뜻하는 말이 있으면 명령을 받는 줄이 아닌 한 기다리는 것으로 본다.
  private asksPassword(row: ShellRow): boolean {
    const last = this.text(row, 5).split("\n").filter((line) => line.trim()).at(-1)?.trim() ?? "";
    if (PASSWORD_PROMPT.test(last)) return true;
    const pane = directTerminalExists(row.tmux_name) ? undefined : this.panes().get(row.tmux_name);
    if (pane?.tty) {
      const { status, stdout } = spawnSync("stty", [process.platform === "darwin" ? "-f" : "-F", pane.tty, "-a"], { encoding: "utf8", timeout: 2_000 });
      if (status === 0 && hidesInput(stdout)) return true;
      if (status === 0 && (/(?:^|[\s;])icanon(?=[\s;]|$)/.test(stdout) || SHELL_NAMES.test(pane.command))) return false;
    }
    return PASSWORD_WORDS.test(last) && !/[$#%>❯]$/.test(last);
  }

  // 승인받을 글을 화면에 띄우고 잠깐 기다린다. 답이 없으면 에이전트가 같은 요청을 다시 부른다.
  private async askUser(row: ShellRow, chatId: number, kind: ShellApproval["kind"], input: string, signature: string, signal?: AbortSignal): Promise<AgentShellResult | "once" | "always"> {
    const { database, notifications } = this.dependencies;
    const projectId = row.project_id;
    const slot = `${row.id} ${chatId}`;
    let approval = this.approvals.get(slot);
    if (!approval || approval.signature !== signature || approval.expiresAt < Date.now()) {
      this.dropApproval(row.id, chatId);
      const chat = database.prepare("SELECT title FROM chats WHERE id = ?").get(chatId) as { title: string | null } | undefined;
      approval = { id: crypto.randomUUID(), chatId, chatTitle: chat?.title?.slice(0, 80) ?? "", number: row.number, command: this.command(row), kind, input, projectId, shellId: row.id, signature, expiresAt: Date.now() + APPROVAL_LIFE_MS, settle: [] };
      this.approvals.set(slot, approval);
      this.publish(projectId);
      void notifications?.notify(`shell-approval:${approval.id}`, "approval_requested", `터미널 ${row.number} 입력 승인 필요`, { push: { title: "터미널 입력 승인 필요", body: maskSecrets(input).slice(0, 200), chatId } }).catch(() => undefined);
    }
    const current = approval;
    if (!current.decision) await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, APPROVAL_WAIT_MS);
      const done = (): void => { clearTimeout(timer); resolve(); };
      current.settle.push(done);
      signal?.addEventListener("abort", done, { once: true });
    });
    if (this.approvals.get(slot) !== current) return { status: "stopped", message: "사용자가 터미널을 직접 썼거나 상태가 바뀌어 요청을 취소했습니다. 화면을 다시 읽고 필요하면 다시 요청하세요." };
    // 받은 답은 남겨 두어, 도구가 같은 요청을 다시 부르면 그때 쓴다.
    if (signal?.aborted) throw new Error("도구의 연결이 끊겨 터미널에 넣지 않았습니다.");
    if (!current.decision) return { status: "waiting_for_user", message: "사용자의 승인을 기다립니다. 사용자에게 채팅 위의 터미널 요청을 확인해 달라고 알리고, 승인되면 같은 요청을 다시 부르세요." };
    this.approvals.delete(slot);
    this.publish(projectId);
    if (current.decision === "allow" && this.command(row) !== current.command) return { status: "stopped", message: "승인받은 뒤 터미널에서 도는 프로그램이 바뀌어 넣지 않았습니다. 화면을 다시 읽고 필요하면 다시 요청하세요." };
    return current.decision === "allow" ? current.always ? "always" : "once" : { status: "denied", message: "사용자가 거절했습니다. 다른 방법으로 우회하지 말고 사용자에게 물어보세요." };
  }

  // 터미널의 승인 요청을 취소한다. 채팅을 주면 그 채팅의 것만 취소하고, 아니면 거절한 답은 남겨 같은 것을 다시 묻지 않는다.
  private dropApproval(shellId: string, chatId?: number): boolean {
    let dropped = false;
    for (const [slot, approval] of this.approvals) {
      if (approval.shellId !== shellId || (chatId === undefined ? approval.decision === "deny" : approval.chatId !== chatId)) continue;
      dropped = true;
      this.approvals.delete(slot);
      for (const settle of approval.settle.splice(0)) settle();
    }
    return dropped;
  }

  private pick(projectId: number, number: unknown): ShellRow {
    const panes = this.panes();
    const rows = this.rows(projectId).filter((row) => panes.has(row.tmux_name) || directTerminalExists(row.tmux_name));
    const last = this.lastUsed.get(projectId);
    const found = number === undefined || number === null ? rows.find((row) => row.id === last) ?? rows.at(-1) : rows.find((row) => row.number === Number(number));
    if (!found) throw new Error(rows.length ? `터미널 번호를 확인하세요. 열린 터미널: ${rows.map((row) => row.number).join(", ")}` : "열린 WAM 터미널이 없습니다. 사용자에게 채팅 위의 터미널 단추로 열어 달라고 알려 주세요.");
    return found;
  }

  private stateOf(projectId: number): ShellState {
    const panes = this.panes();
    const shells = this.rows(projectId).flatMap((row): ShellInfo[] => {
      const direct = directTerminalExists(row.tmux_name);
      const pane = panes.get(row.tmux_name);
      return direct || pane ? [{ id: row.id, number: row.number, cwd: pane?.cwd || row.cwd, command: direct ? null : SHELL_NAMES.test(pane!.command) ? "" : pane!.command, direct }] : [];
    });
    const approval = [...this.approvals.values()].find((item) => item.projectId === projectId && !item.decision && item.expiresAt >= Date.now());
    return { projectId, shells, approval: approval ? { id: approval.id, chatId: approval.chatId, chatTitle: approval.chatTitle, number: approval.number, command: approval.command, kind: approval.kind, input: approval.input } : null };
  }

  private publish(projectId: number): ShellState {
    const state = this.stateOf(projectId);
    this.dependencies.transport.shellState(state);
    return state;
  }

  private command(row: ShellRow): string | null { return this.stateOf(row.project_id).shells.find((item) => item.id === row.id)?.command ?? null; }

  // 한 화면에 출력을 보낸다. 느린 화면은 멈춰 두었다가 이어서 보내 서버 메모리가 쌓이지 않게 한다.
  private send(row: ShellRow, live: Live, key: object, viewer: Viewer, data: string): void {
    const { transport } = this.dependencies;
    const { cols, rows } = viewer.client ? viewer : live;
    if (transport.shellOutput(key, row.id, { data, cols, rows }) < BACKLOG_HIGH || viewer.held) return;
    viewer.held = true;
    viewer.client?.pause();
    const timer = setInterval(() => {
      const current = live.viewers.get(key) === viewer;
      if (current && transport.shellBacklog(key) > BACKLOG_LOW) return;
      clearInterval(timer);
      if (!current) return;
      if (live.screen) { this.redraw(row, live, key, viewer); return; }
      viewer.held = false;
      viewer.client?.resume();
    }, 200);
    timer.unref();
  }

  // 직접 띄운 터미널의 지난 출력을 처음부터 다시 보낸다. 앞부분이 잘렸으면 지금 화면을 덧그려 맞추고,
  // 전체 화면 프로그램이 떠 있으면 닫을 때 돌아갈 셸 화면부터 그린다.
  private redraw(row: ShellRow, live: Live, key: object, viewer: Viewer): void {
    live.screen?.write("", () => {
      if (live.viewers.get(key) !== viewer) return;
      viewer.held = false;
      const before = live.cut && live.screen?.beforeFullScreen() || live.replay;
      this.send(row, live, key, viewer, `\x1bc${before}${live.cut ? live.screen?.ansiSnapshot() ?? "" : ""}`);
    });
  }

  // 직접 띄운 터미널은 크기가 하나라 보고 있는 화면 가운데 가장 작은 것에 맞춘다.
  private fitDirect(row: ShellRow, live: Live): void {
    const direct = getDirectTerminal(row.tmux_name);
    if (!direct || !live.viewers.size) return;
    const viewers = [...live.viewers.values()];
    const cols = Math.min(...viewers.map((viewer) => viewer.cols));
    const rows = Math.min(...viewers.map((viewer) => viewer.rows));
    if (cols === live.cols && rows === live.rows) return;
    live.cols = cols;
    live.rows = rows;
    direct.resize(cols, rows);
    live.screen?.resize(cols, rows);
    for (const [key, viewer] of live.viewers) if (!viewer.held) this.send(row, live, key, viewer, "");
  }

  private kill(row: ShellRow): void {
    if (directTerminalExists(row.tmux_name)) killDirectTerminal(row.tmux_name);
    else if (!usesDirectTerminals()) spawnSync("tmux", ["kill-session", "-t", exactTmuxTarget(row.tmux_name)], { stdio: "ignore" });
    this.forget(row);
  }

  // 끝난 터미널을 목록과 허용에서 지우고 보고 있던 화면에 알린다.
  private forget(row: ShellRow): void {
    // 서버를 끄는 중에 끝난 터미널은 DB가 닫힌 뒤일 수 있다. 다음에 켤 때 정리한다.
    if (this.stopped) return;
    const live = this.live.get(row.id);
    this.live.delete(row.id);
    if (live) { this.releaseAll(live); live.screen?.dispose(); }
    for (const key of this.allowed) if (key.endsWith(` ${row.id}`)) this.allowed.delete(key);
    this.dropApproval(row.id);
    if (this.lastUsed.get(row.project_id) === row.id) this.lastUsed.delete(row.project_id);
    if (this.dependencies.database.prepare("DELETE FROM project_shells WHERE id = ?").run(row.id).changes) this.publish(row.project_id);
  }

  private release(live: Live, key: object): void {
    const client = live.viewers.get(key)?.client;
    live.viewers.delete(key);
    try { client?.kill(); } catch { /* 이미 끊긴 연결 */ }
  }

  private releaseAll(live: Live): void { for (const key of [...live.viewers.keys()]) this.release(live, key); }

  // 서버를 다시 켜 새로 붙는 터미널에는 쓰다 만 글이 남아 있을 수 있다.
  private liveOf(row: ShellRow, typing: Unsent = "unknown"): Live {
    const found = this.live.get(row.id);
    if (found) return found;
    const live: Live = { viewers: new Map(), screen: null, replay: "", cut: false, cols: DEFAULT_COLS, rows: DEFAULT_ROWS, lastUserInputAt: 0, typing, scrolled: false, queue: Promise.resolve(), unanswered: new Map() };
    this.live.set(row.id, live);
    return live;
  }

  private exists(row: ShellRow): boolean {
    if (directTerminalExists(row.tmux_name)) return true;
    if (usesDirectTerminals()) return false;
    // 서버가 바빠 제때 답을 받지 못한 것(null)을 끝난 것으로 보면 돌고 있는 터미널을 잃는다.
    const { status } = spawnSync("tmux", ["has-session", "-t", exactTmuxTarget(row.tmux_name)], { stdio: "ignore", timeout: TMUX_TIMEOUT_MS });
    return status === 0 || status === null;
  }

  // -u가 없으면 UTF-8 설정이 없는 환경에서 tmux가 탭과 한글을 _로 바꾼다.
  private panes(): Map<string, { command: string; cwd: string; tty: string }> {
    const found = new Map<string, { command: string; cwd: string; tty: string }>();
    if (usesDirectTerminals()) return found;
    const result = spawnSync("tmux", ["-u", "list-panes", "-a", "-F", "#{session_name}\t#{pane_current_command}\t#{pane_tty}\t#{pane_current_path}"], { encoding: "utf8", timeout: TMUX_TIMEOUT_MS });
    for (const line of result.status === 0 ? result.stdout.split("\n") : []) {
      const [name, command, tty, ...cwd] = line.split("\t");
      if (name?.startsWith("wam_shell_")) found.set(name, { command, tty, cwd: cwd.join("\t") });
    }
    return found;
  }

  private rows(projectId?: number): ShellRow[] {
    const sql = "SELECT id, project_id, number, cwd, tmux_name FROM project_shells";
    return (projectId === undefined ? this.dependencies.database.prepare(`${sql} ORDER BY number`).all() : this.dependencies.database.prepare(`${sql} WHERE project_id = ? ORDER BY number`).all(projectId)) as ShellRow[];
  }

  private row(shellId: string): ShellRow | undefined {
    return this.dependencies.database.prepare("SELECT id, project_id, number, cwd, tmux_name FROM project_shells WHERE id = ?").get(shellId) as ShellRow | undefined;
  }

  private projectOf(chatId: number): number {
    const row = Number.isInteger(chatId) ? this.dependencies.database.prepare("SELECT project_id AS id FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(chatId) as { id: number } | undefined : undefined;
    if (!row) throw new Error("채팅을 찾을 수 없습니다.");
    return row.id;
  }
}
