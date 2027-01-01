import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import * as pty from "node-pty";
import type { IPty } from "node-pty";
import { SHELL_MAX_COLS, SHELL_MAX_ROWS, SHELL_MIN_COLS, SHELL_MIN_ROWS, type ShellApproval, type ShellInfo, type ShellState } from "../../shared/shells";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { ChatGrants } from "./chat-grants";
import { createLogger } from "../core/logger";
import type { ServerCapacity } from "../core/server-capacity";
import { findExecutable } from "./agent-integration";
import type { ComputerAccessService } from "./computer-access";
import { directTerminalExists, getDirectTerminal, killDirectTerminal, spawnDirectTerminal, usesDirectTerminals } from "./direct-terminal";
import { isReadOnlyChat } from "./project-profile-launch";
import { SentCommands } from "./sent-commands";
import { maskSecrets } from "./shared-memory";
import { TerminalScreen } from "./terminal-screen";
import { exactTmuxTarget, exitTmuxCopyMode, scrollTmuxHistory, sendTmuxKey, sendTmuxText, startTmuxSession } from "./tmux-input";
import { ToolApprovals, type Ticket } from "./tool-approvals";
import { TextError } from "../core/text-error";

const log = createLogger("chat-shells");
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 36;
const SWEEP_MS = 60_000;
// 명령 하나는 길어야 10분이다. 이만큼 지나도 보는 쪽이 없는 명령용 터미널은 닫지 못하고 끊긴 것이다. 그 전에는 끊겼어도 명령이 돌고 있을 수 있어 두고 본다.
const COMMAND_IDLE = "-15 minutes";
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

// number가 음수면 다른 컴퓨터의 에이전트가 명령 하나를 실행하려고 연 터미널이다. 사용자와 에이전트의 목록에 넣지 않는다(#381).
interface ShellRow { id: string; chat_id: number; number: number; cwd: string; tmux_name: string }
// 입력줄에 남은 글. 숫자는 그 채팅의 에이전트가 넣고 아직 실행하지 않은 것이고, unknown은 서버를 다시 켜 알 수 없는 것이다.
type Unsent = "user" | "unknown" | number | null;
// 화면마다 따로 붙어 크기와 지난 출력이 서로 섞이지 않는다. 직접 띄운 터미널은 연결 하나를 나눠 본다.
interface Viewer { client: IPty | null; cols: number; rows: number; held: boolean; lost: number }
// 에이전트의 입력 요청. waiting에서 sent(넣음)나 over(넣지 않음)로 한 번만 바뀐다.
// 넣는 일은 허용한 그 자리에서 끝나고, 에이전트의 도구는 결과를 받아 갈 뿐이다. 같은 요청을 다시 부른 도구만 받아 가고, 받아 가면 지운다.
interface ShellRequest extends Omit<ShellApproval, "id" | "chatId">, Ticket {
  row: ShellRow;
  signature: string;
  // 카드를 띄울 때 돌던 프로그램과 폴더
  place: string;
  state: "waiting" | "sent" | "over";
  // 터미널에 보내기 시작한 때. 0이면 아무것도 보내지 않았다.
  sentAt: number;
  // 넣지 않고 끝난 까닭
  outcome: AgentShellResult | null;
  // 결과를 받지 않은 AI에게 이미 넣었다거나 넣지 못했다고 따로 알렸는지
  told: boolean;
  // 지금 답이나 결과를 기다리는 도구 호출 수
  callers: number;
}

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
  approvals?: ToolApprovals;
  // 다른 컴퓨터에서 실행할 명령도 같은 카드로 허용받는다(#338).
  computers?: () => Pick<ComputerAccessService, "approval" | "decide">;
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

const CANCELLED: AgentShellResult = { status: "stopped", message: "사용자나 다른 채팅이 터미널을 썼거나 시간이 지나 요청을 취소했습니다. 화면을 다시 읽고 필요하면 다시 요청하세요." };

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const number = Math.round(Number(value));
  return Number.isFinite(number) && number > 0 ? Math.min(max, Math.max(min, number)) : fallback;
};

// 채팅 옆에서 사용자가 명령을 실행하고 에이전트가 함께 보는 터미널(#313). 채팅마다 따로 쓴다(#332).
export class ChatShellService {
  private readonly live = new Map<string, Live>();
  // 요청 번호로 둔다. 화면에는 먼저 온 것부터 보인다.
  private readonly requests = new Map<string, ShellRequest>();
  private readonly grants: ChatGrants;
  private readonly sent: SentCommands;
  private readonly approvals: ToolApprovals;
  private readonly lastUsed = new Map<number, string>();
  private readonly timer: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly dependencies: ChatShellDependencies) {
    this.grants = new ChatGrants(dependencies.database); this.sent = new SentCommands(dependencies.database);
    this.approvals = dependencies.approvals ?? new ToolApprovals(dependencies.database);
    this.timer = setInterval(() => { try { this.sweep(); } catch (error) { log.warn("터미널을 정리하지 못했습니다", { error }); } }, SWEEP_MS);
    this.timer.unref();
  }

  state(chatId: number): ShellState { this.assertChat(chatId); return this.stateOf(chatId); }

  // 채팅의 작업 폴더에서 새 터미널을 연다. 명령용은 목록에 없으므로 연 것을 opened로 따로 알린다.
  create(chatId: number, userId: number, forCommand = false): ShellState & { opened: Pick<ShellInfo, "id" | "cwd"> } {
    const { database, capacity } = this.dependencies;
    this.assertChat(chatId);
    const { workspace } = database.prepare("SELECT COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { workspace: string };
    if (!fs.existsSync(workspace)) throw new TextError("작업 폴더를 찾을 수 없습니다.");
    const limit = Math.min(32, Math.max(4, Math.floor(capacity().cpuCores * 4)));
    this.forgetEnded();
    const open = this.rows();
    if (open.length >= limit) throw new TextError("이 컴퓨터에서 동시에 켤 수 있는 터미널은 {max}개입니다. 쓰지 않는 터미널을 닫아 주세요.", { max: limit });
    const used = new Set(open.filter((row) => row.chat_id === chatId).map((row) => row.number));
    const step = forCommand ? -1 : 1;
    let number = step;
    while (used.has(number)) number += step;
    const id = crypto.randomUUID();
    const row: ShellRow = { id, chat_id: chatId, number, cwd: workspace, tmux_name: `wam_shell_${id.slice(0, 8)}` };
    const { command, args } = userShell();
    const live = this.liveOf(row, null);
    if (usesDirectTerminals()) {
      let child: IPty;
      try {
        child = spawnDirectTerminal(row.tmux_name, command, args, { cwd: workspace, env: {}, cols: live.cols, rows: live.rows });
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
      const started = startTmuxSession(row.tmux_name, { cols: live.cols, rows: live.rows, cwd: workspace, env: { WAM_TERMINAL: String(number) }, command, args });
      if (started.status !== 0 || !this.exists(row)) { this.live.delete(id); throw started.stderr?.trim() ? new TextError("터미널을 열지 못했습니다. {error}", { error: started.stderr.trim() }) : new TextError("터미널을 열지 못했습니다."); }
      spawnSync("tmux", ["set-option", "-t", exactTmuxTarget(row.tmux_name), "status", "off"], { stdio: "ignore" });
      // 여러 화면이 함께 보면 가장 작은 화면에 맞춰야 어디에서도 잘리지 않는다.
      spawnSync("tmux", ["set-option", "-w", "-t", exactTmuxTarget(row.tmux_name), "window-size", "smallest"], { stdio: "ignore" });
    }
    database.prepare("INSERT INTO chat_shells(id, chat_id, number, cwd, tmux_name) VALUES (?, ?, ?, ?, ?)").run(id, chatId, number, workspace, row.tmux_name);
    this.touch(row);
    writeAudit(database, userId, "shell.open", "chat", String(chatId), { number });
    return { ...this.changed(row), opened: { id, cwd: workspace } };
  }

  close(chatId: number, shellId: unknown, userId: number): ShellState {
    this.assertChat(chatId);
    const row = this.rows(chatId).find((item) => item.id === shellId);
    if (row) {
      this.kill(row);
      writeAudit(this.dependencies.database, userId, "shell.close", "chat", String(chatId), { number: row.number });
      return this.changed(row);
    }
    return this.publish(chatId);
  }

  // 사용자의 답을 받는다. 허용하면 그 자리에서 터미널에 넣으므로, 허용과 실행 사이에 상태가 바뀌지 않는다. AI가 이미 돌아갔으면 결과를 받으러 오게 알린다.
  decide(chatId: number, requestId: unknown, decision: unknown, userId: number): ShellState {
    this.assertChat(chatId);
    if (decision !== "deny" && decision !== "once" && decision !== "always") throw new TextError("승인 여부를 확인해 주세요.");
    if (this.dependencies.computers?.().decide(chatId, requestId, decision, userId)) return this.publish(chatId);
    const request = this.requests.get(String(requestId));
    if (!request || request.chatId !== chatId || request.state !== "waiting" || !this.approvals.isOpen(request)) return this.approvals.reject(chatId, requestId, decision !== "deny");
    const record = (): void => writeAudit(this.dependencies.database, userId, "shell.approval", "chat", String(chatId), { number: request.number, decision });
    if (decision === "deny") {
      this.approvals.answer(request, false, () => { this.finish(request, { status: "denied", message: "사용자가 거절했습니다. 다른 방법으로 우회하지 말고 사용자에게 물어보세요." }); record(); });
      return this.publish(chatId);
    }
    const { row } = request;
    let tried = false;
    try {
      this.approvals.answer(request, true, () => {
        tried = true; record();
        if (!this.row(row.id) || this.place(row) !== request.place) throw new TextError("요청한 뒤 터미널의 프로그램이나 폴더가 바뀌어 넣지 않았습니다. AI가 다시 요청하면 확인해 주세요.");
        this.insert(row, this.liveOf(row), request, decision === "always");
      });
    } catch (error) {
      // 이어서 할 수 없는 채팅이다. 아무것도 하지 않고 카드를 둔다.
      if (!tried) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.finish(request, { status: request.sentAt ? "unknown" : "stopped", message });
      request.told = this.approvals.fail(request, request.sentAt ? "허용받아 터미널에 넣다가 실패했습니다. 일부가 이미 들어가 실행되었을 수 있으니 같은 입력을 바로 되풀이하지 마세요." : "그사이 터미널의 상태가 바뀌어 넣지 않았습니다.");
      this.publish(chatId);
      throw error;
    }
    return this.publish(chatId);
  }

  // 화면을 보기 시작한다. 새로 붙으면 tmux가 지금 화면을 색까지 처음부터 그려 준다. 먼저 보던 화면은 건드리지 않는다.
  view(shellId: string, key: object, cols: unknown, rows: unknown): void {
    const row = this.row(shellId);
    if (!row || !this.exists(row)) { if (row) this.forget(row); return; }
    const live = this.liveOf(row);
    // 보던 화면이 길만 바꿔 다시 붙은 것이면, 위로 올려 보던 자리를 그대로 둔다.
    const watched = live.viewers.size > 0;
    this.release(live, key);
    const viewer: Viewer = { client: null, cols: clamp(cols, SHELL_MIN_COLS, SHELL_MAX_COLS, DEFAULT_COLS), rows: clamp(rows, SHELL_MIN_ROWS, SHELL_MAX_ROWS, DEFAULT_ROWS), held: false, lost: 0 };
    if (!watched) { exitTmuxCopyMode(row.tmux_name); live.scrolled = false; }
    live.viewers.set(key, viewer);
    this.touch(row);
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
    if (this.stopped) return;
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
      this.touch(row);
      if (this.cancelWaiting(row.id)) this.publish(row.chat_id);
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
    this.assertChat(chatId);
    const { shells } = this.stateOf(chatId);
    if (!shells.length) return { terminals: [], message: "열린 WAM 터미널이 없습니다. 사용자에게 채팅 위의 터미널 단추를 눌러 열어 달라고 알려 주세요." };
    return this.read(this.pick(chatId, params.terminal), shells, params.lines);
  }

  // 에이전트의 글이나 키를 터미널에 넣고 바뀐 화면을 돌려준다. 계속 허용한 채팅이 아니면 사용자에게 먼저 묻는다.
  // 넣고 결과를 전하지 못한 요청은 같은 요청이 다시 올 때까지 남긴다. 다른 요청에는 이미 넣었다고 한 번 알리기만 한다.
  async agentWrite(chatId: number, params: Record<string, unknown>, signal?: AbortSignal): Promise<AgentShellResult> {
    this.assertChat(chatId);
    if (isReadOnlyChat(this.dependencies.database, chatId)) throw new Error("읽기 전용 채팅은 터미널에 입력할 수 없습니다.");
    const { text, key, lines } = params;
    if ((typeof text === "string") === (typeof key === "string")) throw new Error("text와 key 가운데 하나만 넣어 주세요.");
    if (typeof key === "string" && !KEYS[key]) throw new Error(`누를 수 있는 키: ${Object.keys(KEYS).join(", ")}`);
    // 보이지 않는 글자가 섞이면 사용자가 승인한 글과 실행되는 글이 달라진다.
    if (typeof text === "string" && (!text.trim() || text.length > MAX_INPUT || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))) throw new Error(`줄바꿈과 보이지 않는 글자가 없는 ${MAX_INPUT}자 이하의 한 줄만 넣을 수 있습니다. 여러 명령은 나눠서 보내세요.`);
    if (signal?.aborted) throw new Error("도구의 연결이 끊겨 터미널에 넣지 않았습니다.");
    const kind: ShellApproval["kind"] = typeof key === "string" ? "key" : params.enter !== false ? "run" : "text";
    const input = String(key ?? text);
    const signature = JSON.stringify([kind, input]);
    // 앞선 요청은 그 요청이 간 곳에서 찾는다. 마지막에 쓴 터미널은 그사이 바뀌거나 닫힐 수 있어 새 입력에만 쓴다.
    const { terminal } = params;
    // 거절한 뒤 사용자가 새로 말했거나, 시간이 지났거나, 넣지 못한 까닭을 이미 채팅에 알렸으면 지난 요청이다. 다시 온 것은 새로 묻는다.
    for (const item of this.requests.values()) if (item.chatId === chatId && !item.callers && !item.sentAt && (this.approvals.overruled(item) || item.state === "waiting" && !this.approvals.isOpen(item) || item.told)) { this.requests.delete(item.id); this.approvals.drop(item); }
    const mine = [...this.requests.values()].filter((item) => item.chatId === chatId && (terminal === undefined || terminal === null || item.number === Number(terminal)));
    const same = mine.find((item) => item.signature === signature);
    if (same?.state === "sent") return { ...this.alreadySent(same, "한 번 더 실행하려면"), ...await this.deliver(same, lines, signal) };
    if (same) return this.deliver(same, lines, signal);
    const unread = mine.find((item) => item.state === "sent" && !item.told && !item.callers);
    if (unread) {
      unread.told = true; this.approvals.taken(unread);
      return { ...this.alreadySent(unread, "이번 요청이 여전히 필요하면"), ...await this.result(unread, lines) };
    }
    const row = this.pick(chatId, terminal);
    const others = mine.filter((item) => item.row.id === row.id);
    if (others.some((item) => item.callers)) return { status: "busy", message: "이 터미널에 보낸 앞선 요청이 끝나지 않아 넣지 않았습니다. 그 결과를 받은 뒤 다시 보내세요." };
    for (const item of others) if (item.state !== "sent") { this.requests.delete(item.id); this.approvals.drop(item); }
    // 서버가 다시 켜지기 전에 넣고 결과를 전하지 못한 입력이다. 이미 실행되었을 수 있어 바로 되풀이하지 않는다.
    const sending = this.sendingOf(row, kind, input); const left = this.sent.unanswered(chatId, sending);
    if (left) {
      this.sent.forget(left);
      return { ...this.read(row, this.stateOf(chatId).shells, lines), status: "unknown", message: "앞서 이 터미널에 같은 입력을 넣었고 결과를 전하지 못했습니다. 이미 실행되었을 수 있어 이번에는 넣지 않았습니다. 화면을 먼저 확인하고, 그래도 필요하면 같은 요청을 한 번 더 부르세요." };
    }
    const live = this.liveOf(row);
    this.assertReady(row, live, chatId, kind === "key" ? input : null);
    const request: ShellRequest = this.approvals.open("terminal", chatId, {
      number: row.number, command: this.command(row), kind, input,
      row, signature, place: this.place(row), state: "waiting" as ShellRequest["state"], sentAt: 0, outcome: null as AgentShellResult | null, told: false, callers: 0,
    });
    if (this.grants.find(row.chat_id, "shell", row.id) !== null) this.insert(row, live, request);
    this.requests.set(request.id, request);
    this.publish(chatId);
    if (request.state === "waiting") this.approvals.announce(request, "shell-approval", `터미널 ${row.number} 입력 승인 필요`, "터미널 입력 승인 필요", maskSecrets(input).slice(0, 200));
    return this.deliver(request, lines, signal);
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

  // 지운 채팅의 터미널과 버려진 명령용 터미널을 끝내고, 이미 끝난 터미널을 목록에서 뺀다.
  sweep(): void {
    const { database } = this.dependencies;
    for (const row of this.rows()) if (!database.prepare("SELECT 1 FROM chats WHERE id = ?").get(row.chat_id)) this.kill(row);
    const old = database.prepare("SELECT id, chat_id, number, cwd, tmux_name FROM chat_shells WHERE number < 0 AND created_at < datetime('now', ?)").all(COMMAND_IDLE) as ShellRow[];
    for (const row of old) if (!this.live.get(row.id)?.viewers.size) this.kill(row);
    this.forgetEnded();
    // 넣은 요청은 결과를 전할 때까지 남긴다.
    for (const request of this.requests.values()) if (request.state !== "sent" && request.expiresAt < Date.now()) {
      this.finish(request, CANCELLED); this.approvals.expire(request);
      this.requests.delete(request.id);
      this.publish(request.chatId);
    }
  }

  // 끝난 터미널을 정리한다. 목록에 없는 것만 하나씩 다시 확인해, 목록을 한 번 못 읽었다고 살아 있는 것을 지우지 않는다.
  private forgetEnded(): void {
    const panes = this.panes();
    for (const row of this.rows()) if (!panes.has(row.tmux_name) && !this.exists(row)) this.forget(row);
  }

  // 잘린 개인키까지 함께 가린 뒤 요청한 줄 수만 남긴다.
  private read(row: ShellRow, shells: ShellInfo[], lines: unknown): AgentShellResult {
    const count = clamp(lines, 1, MAX_LINES, DEFAULT_LINES);
    const content = maskSecrets(this.text(row, MAX_LINES)).split("\n").slice(-count).join("\n").slice(-MAX_CONTENT);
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
  private async settle(row: ShellRow, deadline: number): Promise<void> {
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
    if (!this.exists(row)) throw new TextError("터미널이 닫혔습니다.");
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

  // 넣은 입력을 적어 둘 때 쓰는 이름. 같은 글이라도 터미널이 다르면 다른 입력이다.
  private sendingOf(row: ShellRow, kind: ShellApproval["kind"], input: string): string { return JSON.stringify(["terminal", row.id, kind, input]); }

  // 요청을 터미널에 넣는다. 확인부터 입력까지 기다리는 곳이 없어 그 사이 다른 입력이 끼지 않는다.
  // always면 이 터미널을 계속 허용한다. 허용을 저장하지 못하면 넣지 않고, 넣지 못하면 허용도 남기지 않는다.
  private insert(row: ShellRow, live: Live, request: ShellRequest, always = false): void {
    const { chatId, input } = request;
    const key = request.kind === "key" ? input : null;
    this.assertReady(row, live, chatId, key);
    try {
      if (always) this.grants.add(chatId, "shell", row.id);
      this.sent.remember(chatId, this.sendingOf(row, request.kind, input), request.id);
      this.cancelWaiting(row.id, request);
      exitTmuxCopyMode(row.tmux_name);
      live.scrolled = false;
      // 도중에 실패하면 글이 남았을 수 있으므로 먼저 적어 둔다.
      request.sentAt = Date.now();
      if (key !== "Escape") live.typing = chatId;
      if (key) sendTmuxKey(row.tmux_name, KEYS[key]); else sendTmuxText(row.tmux_name, input);
      if (request.kind === "run") sendTmuxKey(row.tmux_name, "Enter");
    } catch (error) {
      if (always) this.grants.remove(chatId, "shell", row.id);
      if (!request.sentAt) throw error;
      log.warn("터미널에 넣다가 실패했습니다", { chatId, error });
      throw new TextError("터미널에 넣다가 실패했습니다. 일부가 이미 들어갔을 수 있어 다시 넣지 않습니다. 터미널을 확인해 주세요.");
    }
    if (request.kind === "run" || key === "Enter" || key === "Ctrl+C") live.typing = null;
    request.state = "sent";
    writeAudit(this.dependencies.database, null, "shell.agent_input", "chat", String(chatId), { number: row.number });
  }

  // 넣지 않고 끝낸다. 기다리던 도구는 부른 쪽이 approvals로 깨운다.
  private finish(request: ShellRequest, outcome: AgentShellResult): void {
    if (request.state === "waiting") Object.assign(request, { state: "over", outcome });
  }

  // 터미널에 무엇이든 들어가면 카드에 보인 상태가 아니므로, 답을 기다리는 요청을 취소한다.
  private cancelWaiting(shellId: string, except?: ShellRequest): boolean {
    const waiting = [...this.requests.values()].filter((item) => item.row.id === shellId && item.state === "waiting" && item !== except);
    for (const request of waiting) { this.finish(request, CANCELLED); this.approvals.expire(request); }
    return waiting.length > 0;
  }

  private alreadySent(request: ShellRequest, next: string): AgentShellResult {
    const ago = Math.round((Date.now() - request.sentAt) / 1_000);
    return { status: "already_sent", message: `앞서 보낸 요청(${maskSecrets(request.input).slice(0, 200)})은 ${ago}초 전에 터미널에 넣었습니다. 이번 요청은 넣지 않았습니다. 화면을 확인하고, ${next} 다시 부르세요.` };
  }

  // 요청의 결과를 도구에 돌려준다. 답이 아직이면 잠깐 기다리고, 연결이 끊겨 전하지 못하면 다음 호출이 받게 남긴다.
  private async deliver(request: ShellRequest, lines: unknown, signal?: AbortSignal): Promise<AgentShellResult> {
    request.callers += 1;
    try {
      if (request.state === "waiting") await this.approvals.wait(request, signal);
      // 기다리는 사이 바뀐 상태를 읽는다.
      const { state, outcome } = request as ShellRequest;
      if (state === "waiting") return { status: "waiting_for_user", message: "사용자의 승인을 기다립니다. 허용하면 바로 터미널에 넣습니다. 사용자에게 채팅 위의 터미널 요청을 확인해 달라고 알리고 차례를 마치세요. 사용자가 답하면 이 채팅에 새 메시지로 알립니다. 그때 같은 요청을 다시 불러 결과를 받으세요. 두 번 넣지 않습니다." };
      const result = state === "sent" ? await this.result(request, lines) : outcome!;
      // 이 호출이 전하므로 채팅에 따로 알리지 않는다.
      if (!signal?.aborted) { this.requests.delete(request.id); this.approvals.drop(request); this.sent.forget(request.id); }
      return result;
    } finally { request.callers -= 1; }
  }

  // 넣은 뒤의 화면을 읽는다.
  private async result({ row, sentAt }: ShellRequest, lines: unknown): Promise<AgentShellResult> {
    await this.settle(row, sentAt + SETTLE_MS);
    if (!this.exists(row)) { this.forget(row); return { status: "closed", message: "터미널이 끝났습니다." }; }
    return this.read(row, this.stateOf(row.chat_id).shells, lines);
  }

  private pick(chatId: number, number: unknown): ShellRow {
    const panes = this.panes();
    const rows = this.rows(chatId).filter((row) => row.number > 0 && (panes.has(row.tmux_name) || directTerminalExists(row.tmux_name)));
    const last = this.lastUsed.get(chatId);
    const found = number === undefined || number === null ? rows.find((row) => row.id === last) ?? rows.at(-1) : rows.find((row) => row.number === Number(number));
    if (!found) throw new Error(rows.length ? `터미널 번호를 확인하세요. 열린 터미널: ${rows.map((row) => row.number).join(", ")}` : "열린 WAM 터미널이 없습니다. 사용자에게 채팅 위의 터미널 단추로 열어 달라고 알려 주세요.");
    return found;
  }

  private stateOf(chatId: number): ShellState {
    const panes = this.panes();
    const shells = this.rows(chatId).filter((row) => row.number > 0).flatMap((row): ShellInfo[] => {
      const direct = directTerminalExists(row.tmux_name);
      const pane = panes.get(row.tmux_name);
      return direct || pane ? [{ id: row.id, number: row.number, cwd: pane?.cwd || row.cwd, command: direct ? null : SHELL_NAMES.test(pane!.command) ? "" : pane!.command, direct }] : [];
    });
    const approval = [...this.requests.values()].find((item) => item.chatId === chatId && item.state === "waiting" && this.approvals.isOpen(item));
    return { chatId, shells, approval: approval ? { id: approval.id, chatId, number: approval.number, command: approval.command, kind: approval.kind, input: approval.input } : this.dependencies.computers?.().approval(chatId) ?? null };
  }

  // 다른 컴퓨터의 명령 승인이 바뀌었을 때 화면에 알린다.
  refresh(chatId: number): void { this.publish(chatId); }

  private publish(chatId: number): ShellState {
    const state = this.stateOf(chatId);
    this.dependencies.transport.shellState(state);
    return state;
  }

  // 터미널이 생기거나 없어진 것을 화면에 알린다. 명령용은 목록에 없어 알릴 것이 없다.
  private changed(row: ShellRow): ShellState { return row.number > 0 ? this.publish(row.chat_id) : this.stateOf(row.chat_id); }

  // 사용자가 마지막으로 쓴 터미널로 적는다.
  private touch(row: ShellRow): void { if (row.number > 0) this.lastUsed.set(row.chat_id, row.id); }

  private command(row: ShellRow): string | null { return this.stateOf(row.chat_id).shells.find((item) => item.id === row.id)?.command ?? null; }

  // 지금 도는 프로그램과 폴더. 카드를 띄운 뒤 달라졌는지 본다.
  private place(row: ShellRow): string {
    const shell = this.stateOf(row.chat_id).shells.find((item) => item.id === row.id);
    return JSON.stringify([shell?.command, shell?.cwd]);
  }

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
    this.grants.drop("shell", row.id);
    // 넣은 요청은 남겨, 다시 부른 도구가 다른 터미널에 또 넣지 않고 끝났다는 결과를 받게 한다.
    for (const request of this.requests.values()) if (request.row.id === row.id && request.state === "waiting") {
      this.finish(request, { status: "closed", message: "터미널이 끝났습니다." }); request.told = this.approvals.fail(request, "그 터미널이 닫혀 넣지 않았습니다.");
    }
    if (this.lastUsed.get(row.chat_id) === row.id) this.lastUsed.delete(row.chat_id);
    if (this.dependencies.database.prepare("DELETE FROM chat_shells WHERE id = ?").run(row.id).changes) this.changed(row);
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
    const live: Live = { viewers: new Map(), screen: null, replay: "", cut: false, cols: DEFAULT_COLS, rows: DEFAULT_ROWS, lastUserInputAt: 0, typing, scrolled: false };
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

  private rows(chatId?: number): ShellRow[] {
    const sql = "SELECT id, chat_id, number, cwd, tmux_name FROM chat_shells";
    return (chatId === undefined ? this.dependencies.database.prepare(`${sql} ORDER BY number`).all() : this.dependencies.database.prepare(`${sql} WHERE chat_id = ? ORDER BY number`).all(chatId)) as ShellRow[];
  }

  private row(shellId: string): ShellRow | undefined {
    return this.dependencies.database.prepare("SELECT id, chat_id, number, cwd, tmux_name FROM chat_shells WHERE id = ?").get(shellId) as ShellRow | undefined;
  }

  private assertChat(chatId: number): void {
    if (!Number.isInteger(chatId) || !this.dependencies.database.prepare("SELECT 1 FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(chatId)) throw new TextError("채팅을 찾을 수 없습니다.");
  }
}
