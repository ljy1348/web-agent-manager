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
const APPROVAL_LIFE_MS = 10 * 60_000;
const SWEEP_MS = 60_000;
const USER_TYPING_MS = 2_000;
const SETTLE_MS = 3_000;
const DEFAULT_LINES = 200;
const MAX_LINES = 2_000;
const MAX_CONTENT = 60_000;
const MAX_INPUT = 2_000;
const REPLAY_CHARS = 200_000;
const SHELL_NAMES = /^-?(?:sh|bash|zsh|fish|dash|ksh|tcsh|csh|nu|pwsh|powershell|cmd)(?:\.exe)?$/i;
const PASSWORD_PROMPT = /(?:password|passphrase|passcode|verification code|\bPIN\b|\bOTP\b|암호|비밀번호|인증 ?번호)[^\n]{0,80}[:：]\s*$/i;
const KEYS: Record<string, string> = { Enter: "Enter", "Ctrl+C": "C-c", Escape: "Escape", Tab: "Tab", ArrowUp: "Up", ArrowDown: "Down" };

interface ShellRow { id: string; project_id: number; number: number; cwd: string; tmux_name: string }
interface PendingApproval extends ShellApproval { shellId: string; signature: string; expiresAt: number; decision?: "allow" | "deny"; settle: Array<() => void> }

// 켜져 있는 터미널의 실행 중 상태. 서버를 다시 켜면 tmux에 남은 터미널에 새로 붙는다.
interface Live {
  client: IPty | null;
  // 직접 띄운 터미널만 쓴다. 다시 열 때 되돌려 줄 출력과 에이전트가 읽을 화면이다.
  screen: TerminalScreen | null;
  replay: string;
  cols: number;
  rows: number;
  userInputs: number;
  lastUserInputAt: number;
  // 사용자가 쓰다 만 글이 있으면 에이전트의 글이 그 뒤에 붙는다.
  typing: boolean;
  scrolled: boolean;
  queue: Promise<unknown>;
}

export interface ShellTransport {
  shellOutput(shellId: string, payload: { data: string; cols: number; rows: number }): void;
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
  return [...new Set(names)].filter((name) => /^(?:WEB_AGENT_MANAGER_|SLACK_|NTFY_)\w+$|^NODE_ENV$/i.test(name));
}

// 입력한 글이 화면에 보이지 않는 상태인지 본다. 셸도 글자를 직접 그리려고 echo를 끄므로, 줄 단위로 받는 중일 때만 비밀번호로 본다.
export function hidesInput(stty: string): boolean {
  return /(?:^|[\s;])-echo(?=[\s;]|$)/.test(stty) && /(?:^|[\s;])icanon(?=[\s;]|$)/.test(stty);
}

// 사용자가 보낸 키를 보고, 입력창에 쓰다 만 글이 남았는지 어림한다.
export function leavesUnsentText(data: string, before: boolean): boolean {
  // 방향키 같은 제어 신호는 글이 아니다.
  const text = data.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|.)?/g, "");
  const sent = Math.max(text.lastIndexOf("\r"), text.lastIndexOf("\n"), text.lastIndexOf("\x03"), text.lastIndexOf("\x15"));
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
  private readonly approvals = new Map<number, PendingApproval>();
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
    const open = this.rows().filter((row) => this.exists(row));
    if (open.length >= limit) throw new Error(`이 컴퓨터에서 동시에 켤 수 있는 터미널은 ${limit}개입니다. 쓰지 않는 터미널을 닫아 주세요.`);
    const used = new Set(open.filter((row) => row.project_id === projectId).map((row) => row.number));
    let number = 1;
    while (used.has(number)) number += 1;
    const id = crypto.randomUUID();
    const row: ShellRow = { id, project_id: projectId, number, cwd: workspace, tmux_name: `wam_shell_${id.slice(0, 8)}` };
    const { command, args } = userShell();
    const live = this.liveOf(row);
    if (usesDirectTerminals()) {
      const child = spawnDirectTerminal(row.tmux_name, command, args, { cwd: workspace, env: Object.fromEntries(serverOnlyVariables(Object.keys(process.env)).map((name) => [name, ""])), cols: live.cols, rows: live.rows });
      live.screen = new TerminalScreen({ cols: live.cols, rows: live.rows, scrollback: MAX_LINES });
      child.onData((data) => {
        live.replay = `${live.replay}${data}`.slice(-REPLAY_CHARS);
        live.screen?.write(data);
        this.output(row, live, data);
      });
      child.onExit(() => this.forget(row));
    } else {
      // tmux는 서버를 처음 띄운 프로세스의 환경을 물려준다.
      const inherited = spawnSync("tmux", ["show-environment", "-g"], { encoding: "utf8" }).stdout ?? "";
      const hidden = serverOnlyVariables([...Object.keys(process.env), ...inherited.split("\n").map((line) => line.split("=")[0])]);
      const started = startTmuxSession(row.tmux_name, { cols: live.cols, rows: live.rows, cwd: workspace, env: { WAM_TERMINAL: String(number) }, command: "env", args: [...hidden.flatMap((name) => ["-u", name]), command, ...args] });
      if (started.status !== 0 || !this.exists(row)) { this.live.delete(id); throw new Error(`터미널을 열지 못했습니다. ${started.stderr?.trim() ?? ""}`.trim()); }
      spawnSync("tmux", ["set-option", "-t", exactTmuxTarget(row.tmux_name), "status", "off"], { stdio: "ignore" });
    }
    database.prepare("DELETE FROM project_shells WHERE project_id = ? AND number = ?").run(projectId, number);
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
    const approval = this.approvals.get(projectId);
    if (!approval || approval.id !== approvalId || approval.decision) throw new Error("이미 끝난 승인 요청입니다.");
    if (approval.chatId !== chatId) throw new Error("다른 채팅의 승인 요청입니다. 요청한 채팅을 확인해 주세요.");
    if (decision !== "deny" && decision !== "once" && decision !== "always") throw new Error("승인 여부를 확인해 주세요.");
    writeAudit(this.dependencies.database, userId, "shell.approval", "chat", String(chatId), { number: approval.number, decision });
    if (decision === "always") this.allowed.add(`${chatId} ${approval.shellId}`);
    approval.decision = decision === "deny" ? "deny" : "allow";
    for (const settle of approval.settle.splice(0)) settle();
    return this.publish(projectId);
  }

  // 화면을 보기 시작한다. 다시 붙으면 tmux가 지금 화면을 색까지 처음부터 그려 준다.
  view(shellId: string, cols: unknown, rows: unknown): void {
    const row = this.row(shellId);
    if (!row || !this.exists(row)) { if (row) this.forget(row); return; }
    const live = this.liveOf(row);
    live.cols = clamp(cols, SHELL_MIN_COLS, SHELL_MAX_COLS, live.cols);
    live.rows = clamp(rows, SHELL_MIN_ROWS, SHELL_MAX_ROWS, live.rows);
    this.lastUsed.set(row.project_id, row.id);
    const direct = getDirectTerminal(row.tmux_name);
    if (direct) {
      direct.resize(live.cols, live.rows);
      live.screen?.resize(live.cols, live.rows);
      this.output(row, live, `\x1bc${live.replay}`);
      return;
    }
    this.detach(live);
    exitTmuxCopyMode(row.tmux_name);
    live.scrolled = false;
    const client = pty.spawn("tmux", ["-u", "attach-session", "-t", exactTmuxTarget(row.tmux_name)], {
      name: "xterm-256color", cols: live.cols, rows: live.rows, cwd: os.homedir(), env: { ...process.env, TMUX: "", TERM: "xterm-256color" } as Record<string, string>,
    });
    live.client = client;
    client.onData((data) => { if (live.client === client) this.output(row, live, data); });
    client.onExit(() => {
      if (live.client !== client) return;
      live.client = null;
      if (!this.exists(row)) this.forget(row);
    });
  }

  // 아무도 보지 않으면 연결만 끊는다. 명령은 계속 돈다.
  unview(shellId: string): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    if (!live || !row) return;
    if (live.scrolled) { exitTmuxCopyMode(row.tmux_name); live.scrolled = false; }
    this.detach(live);
  }

  input(shellId: string, data: string): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    if (!live || !row || !data || data.length > 1_000_000) return;
    const target = live.client ?? getDirectTerminal(row.tmux_name);
    if (!target) return;
    // 지난 출력을 보던 중이면 최신 화면으로 돌아와야 글이 셸로 간다.
    if (live.scrolled) { exitTmuxCopyMode(row.tmux_name); live.scrolled = false; }
    // 터미널이 스스로 보내는 응답(색, 커서 위치, 포커스)은 사용자의 입력이 아니다.
    if (!/^(?:\x1b\[[?>]?[\d;]*[cRnIO]|\x1b\][\s\S]*?(?:\x07|\x1b\\))+$/.test(data)) {
      live.userInputs += 1;
      live.lastUserInputAt = Date.now();
      live.typing = leavesUnsentText(data, live.typing);
      this.lastUsed.set(row.project_id, row.id);
    }
    target.write(data);
  }

  scroll(shellId: string, lines: number): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    if (!live?.client || !row) return;
    live.scrolled = scrollTmuxHistory(row.tmux_name, Math.max(-500, Math.min(500, Math.trunc(lines))));
  }

  resize(shellId: string, cols: unknown, rows: unknown): void {
    const live = this.live.get(shellId);
    const row = this.row(shellId);
    if (!live || !row) return;
    const nextCols = clamp(cols, SHELL_MIN_COLS, SHELL_MAX_COLS, live.cols);
    const nextRows = clamp(rows, SHELL_MIN_ROWS, SHELL_MAX_ROWS, live.rows);
    if (nextCols === live.cols && nextRows === live.rows) return;
    live.cols = nextCols;
    live.rows = nextRows;
    (live.client ?? getDirectTerminal(row.tmux_name))?.resize(nextCols, nextRows);
    live.screen?.resize(nextCols, nextRows);
    // 같은 터미널을 보는 다른 화면도 같은 크기로 그려야 줄이 어긋나지 않는다.
    this.output(row, live, "");
  }

  // 에이전트에게 터미널 목록과 최근 출력을 준다. 번호가 없으면 사용자가 마지막으로 쓴 터미널이다.
  agentRead(chatId: number, params: Record<string, unknown>): AgentShellResult {
    const projectId = this.projectOf(chatId);
    const { shells } = this.stateOf(projectId);
    if (!shells.length) return { terminals: [], message: "열린 WAM 터미널이 없습니다. 사용자에게 채팅 위의 터미널 단추를 눌러 열어 달라고 알려 주세요." };
    return this.read(this.pick(projectId, params.terminal), shells, params.lines);
  }

  // 사용자가 허용한 때만 에이전트의 글이나 키를 터미널에 넣고, 바뀐 화면을 돌려준다.
  async agentWrite(chatId: number, params: Record<string, unknown>): Promise<AgentShellResult> {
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
    const task = live.queue.then(async () => {
      this.assertReady(row, live);
      const inputs = live.userInputs;
      if (!this.allowed.has(`${chatId} ${row.id}`)) {
        const waiting = await this.askUser(row, chatId, typeof text === "string" ? `${text}${submit ? " ⏎" : ""}` : String(key));
        if (waiting) return waiting;
        if (live.userInputs !== inputs) throw new Error("승인을 기다리는 사이 사용자가 터미널을 직접 썼습니다. 화면을 다시 읽고 시도해 주세요.");
        this.assertReady(row, live);
      }
      exitTmuxCopyMode(row.tmux_name);
      live.scrolled = false;
      if (typeof text === "string") { sendTmuxText(row.tmux_name, text); if (submit) sendTmuxKey(row.tmux_name, "Enter"); else live.typing = true; } else {
        sendTmuxKey(row.tmux_name, KEYS[String(key)]);
      }
      writeAudit(this.dependencies.database, null, "shell.agent_input", "chat", String(chatId), { number: row.number });
      await this.settle(row);
      if (!this.exists(row)) { this.forget(row); return { status: "closed", message: "터미널이 끝났습니다." }; }
      return this.read(row, this.stateOf(projectId).shells, params.lines);
    });
    live.queue = task.catch(() => undefined);
    return task;
  }

  shutdown(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const [id, live] of this.live) {
      this.detach(live);
      const row = this.row(id);
      if (row && directTerminalExists(row.tmux_name)) killDirectTerminal(row.tmux_name);
      live.screen?.dispose();
    }
    this.live.clear();
  }

  // 지운 프로젝트의 터미널을 끝내고, 이미 끝난 터미널을 목록에서 뺀다.
  sweep(): void {
    const { database } = this.dependencies;
    for (const row of this.rows()) {
      if (!database.prepare("SELECT 1 FROM projects WHERE id = ?").get(row.project_id)) this.kill(row);
      else if (!this.exists(row)) this.forget(row);
    }
  }

  private read(row: ShellRow, shells: ShellInfo[], lines: unknown): AgentShellResult {
    const count = clamp(lines, 1, MAX_LINES, DEFAULT_LINES);
    const all = this.text(row, count).split("\n");
    const content = maskSecrets(all.slice(-count).join("\n")).slice(-MAX_CONTENT);
    return {
      terminal: row.number, command: shells.find((item) => item.id === row.id)?.command ?? null, content,
      terminals: shells.map(({ number, cwd, command }) => ({ terminal: number, cwd, command })),
    };
  }

  // 지난 출력까지 이어진 글로 읽는다. 폭 때문에 나뉜 줄은 합친다.
  private text(row: ShellRow, lines: number): string {
    if (directTerminalExists(row.tmux_name)) return this.live.get(row.id)?.screen?.text() ?? "";
    const result = spawnSync("tmux", ["-u", "capture-pane", "-p", "-J", "-t", exactTmuxTarget(row.tmux_name), "-S", String(-lines)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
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

  private assertReady(row: ShellRow, live: Live): void {
    if (!this.exists(row)) throw new Error("터미널이 닫혔습니다.");
    if (Date.now() - live.lastUserInputAt < USER_TYPING_MS) throw new Error("사용자가 터미널을 직접 쓰고 있습니다. 끝날 때까지 기다린 뒤 다시 시도하세요.");
    if (this.asksPassword(row)) throw new Error("터미널이 비밀번호를 기다리고 있습니다. 비밀번호는 사용자가 직접 입력해야 합니다.");
    if (live.typing) throw new Error("사용자가 터미널에 쓰다 만 글이 있습니다. 사용자에게 Enter로 실행하거나 Ctrl+C로 지워 달라고 알려 주세요.");
  }

  // 비밀번호를 기다리는 중인지 본다. 원격 접속 안에서는 단말 설정으로 알 수 없어 마지막 줄의 문구도 본다.
  private asksPassword(row: ShellRow): boolean {
    if (PASSWORD_PROMPT.test(this.text(row, 5).split("\n").filter((line) => line.trim()).at(-1) ?? "")) return true;
    if (directTerminalExists(row.tmux_name) || process.platform === "win32") return false;
    const tty = this.panes().get(row.tmux_name)?.tty;
    if (!tty) return false;
    const result = spawnSync("stty", [process.platform === "darwin" ? "-f" : "-F", tty, "-a"], { encoding: "utf8", timeout: 2_000 });
    return result.status === 0 && hidesInput(result.stdout);
  }

  // 승인받을 글을 화면에 띄우고 잠깐 기다린다. 답이 없으면 에이전트가 같은 요청을 다시 부른다.
  private async askUser(row: ShellRow, chatId: number, input: string): Promise<AgentShellResult | null> {
    const { database, notifications } = this.dependencies;
    const projectId = row.project_id;
    const signature = JSON.stringify([chatId, row.id, input]);
    let approval = this.approvals.get(projectId);
    if (approval && approval.chatId !== chatId && !approval.decision && approval.expiresAt >= Date.now()) return { status: "waiting_for_user", message: "다른 채팅의 터미널 승인 요청이 먼저 기다리고 있습니다. 사용자가 답한 뒤 같은 요청을 다시 부르세요." };
    if (!approval || approval.signature !== signature || approval.expiresAt < Date.now()) {
      this.dropApproval(projectId);
      const chat = database.prepare("SELECT title FROM chats WHERE id = ?").get(chatId) as { title: string | null } | undefined;
      approval = { id: crypto.randomUUID(), chatId, chatTitle: chat?.title?.slice(0, 80) ?? "", number: row.number, command: this.command(row), input, shellId: row.id, signature, expiresAt: Date.now() + APPROVAL_LIFE_MS, settle: [] };
      this.approvals.set(projectId, approval);
      this.publish(projectId);
      void notifications?.notify(`shell-approval:${approval.id}`, "approval_requested", `터미널 ${row.number} 입력 승인 필요`, { push: { title: "터미널 입력 승인 필요", body: maskSecrets(input).slice(0, 200), chatId } }).catch(() => undefined);
    }
    const current = approval;
    if (!current.decision) await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, APPROVAL_WAIT_MS);
      current.settle.push(() => { clearTimeout(timer); resolve(); });
    });
    if (this.approvals.get(projectId) !== current) return { status: "stopped", message: "승인 요청이 취소되었습니다." };
    if (!current.decision) return { status: "waiting_for_user", message: "사용자의 승인을 기다립니다. 사용자에게 채팅 위의 터미널 요청을 확인해 달라고 알리고, 승인되면 같은 요청을 다시 부르세요." };
    this.approvals.delete(projectId);
    this.publish(projectId);
    return current.decision === "allow" ? null : { status: "denied", message: "사용자가 거절했습니다. 다른 방법으로 우회하지 말고 사용자에게 물어보세요." };
  }

  private dropApproval(projectId: number): void {
    const approval = this.approvals.get(projectId);
    this.approvals.delete(projectId);
    for (const settle of approval?.settle.splice(0) ?? []) settle();
  }

  private pick(projectId: number, number: unknown): ShellRow {
    const rows = this.rows(projectId).filter((row) => this.exists(row));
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
    const approval = this.approvals.get(projectId);
    const shown = approval && !approval.decision && approval.expiresAt >= Date.now();
    return { projectId, shells, approval: shown ? { id: approval.id, chatId: approval.chatId, chatTitle: approval.chatTitle, number: approval.number, command: approval.command, input: approval.input } : null };
  }

  private publish(projectId: number): ShellState {
    const state = this.stateOf(projectId);
    this.dependencies.transport.shellState(state);
    return state;
  }

  private command(row: ShellRow): string | null { return this.stateOf(row.project_id).shells.find((item) => item.id === row.id)?.command ?? null; }

  private output(row: ShellRow, live: Live, data: string): void { this.dependencies.transport.shellOutput(row.id, { data, cols: live.cols, rows: live.rows }); }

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
    if (live) { this.detach(live); live.screen?.dispose(); }
    for (const key of this.allowed) if (key.endsWith(` ${row.id}`)) this.allowed.delete(key);
    if (this.approvals.get(row.project_id)?.shellId === row.id) this.dropApproval(row.project_id);
    if (this.lastUsed.get(row.project_id) === row.id) this.lastUsed.delete(row.project_id);
    if (this.dependencies.database.prepare("DELETE FROM project_shells WHERE id = ?").run(row.id).changes) this.publish(row.project_id);
  }

  private detach(live: Live): void {
    const { client } = live;
    live.client = null;
    try { client?.kill(); } catch { /* 이미 끊긴 연결 */ }
  }

  private liveOf(row: ShellRow): Live {
    const found = this.live.get(row.id);
    if (found) return found;
    const live: Live = { client: null, screen: null, replay: "", cols: DEFAULT_COLS, rows: DEFAULT_ROWS, userInputs: 0, lastUserInputAt: 0, typing: false, scrolled: false, queue: Promise.resolve() };
    this.live.set(row.id, live);
    return live;
  }

  private exists(row: ShellRow): boolean {
    if (directTerminalExists(row.tmux_name)) return true;
    return !usesDirectTerminals() && spawnSync("tmux", ["has-session", "-t", exactTmuxTarget(row.tmux_name)], { stdio: "ignore" }).status === 0;
  }

  // -u가 없으면 UTF-8 설정이 없는 환경에서 tmux가 탭과 한글을 _로 바꾼다.
  private panes(): Map<string, { command: string; cwd: string; tty: string }> {
    const found = new Map<string, { command: string; cwd: string; tty: string }>();
    if (usesDirectTerminals()) return found;
    const result = spawnSync("tmux", ["-u", "list-panes", "-a", "-F", "#{session_name}\t#{pane_current_command}\t#{pane_tty}\t#{pane_current_path}"], { encoding: "utf8" });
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
