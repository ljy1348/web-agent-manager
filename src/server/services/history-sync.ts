import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import type { HistoryBackgroundCommand, HistoryBackgroundTask, ProviderAdapter, HistorySession } from "../providers/provider";
import { isLimitStillPending, pendingLimitNotice } from "./rate-limit-resume";
import { currentRolloutFile, rolloutWrittenAt, isCompressedRollout, plainRolloutPath, readRollout } from "../providers/codex-rollout-file";
import type { Provider } from "../../shared/types";
import { linkCommandRun } from "./command-runs";
import { HistoryFileStates } from "./history-file-states";
import type { RealtimeHub } from "./realtime";
import type { Notifier } from "./notifier";
import type { HistoryCache } from "./history-cache";
import { readWorktree } from "./git-workspaces";
import { lastRecordedAt } from "./idle-chat-reaper";
import { isTemporaryFolder, managedProjectlessWorkspace, mergeProjectlessProjects, projectlessProject, projectlessWorkspace } from "./projectless";
import type { ApprovalService } from "./approval";
import type { AgentAccountService } from "./agent-accounts";
import { setChatBusy, shouldHealStuckBusy } from "../core/chat-busy";
import { tokenUsageSnapshotForChat, type TokenUsageLedger } from "./token-usage-ledger";
import type { HookObserver } from "./agent-hook-events";
import type { TaskCommandService } from "./task-command-service";
import { canonicalPath, isInsideRoot, stripWindowsVerbatimPrefix } from "../core/security";
import { PROVIDER_LABELS } from "../core/provider-labels";
import { normalizePrompt, promptsMatch } from "../core/prompt-match";
import { restMs } from "../core/startup-progress";
import { runningLoop, RUNNING_LOOPS } from "./chat-loops";
import { INTERRUPTED_BY_USER, isUserTurn, matchesQuestion, recordTurnEnds, resumeTurnResults, settleTurns, type TurnResult } from "./turn-results";

// 새 대화를 이어 붙일 빈 채팅의 조건. 공급자와 계정을 차례로 넣는다. 다른 계정에서 생긴 대화를 붙이면 채팅의 계정이 뒤바뀐다(#435).
const BLANK_CHAT = "c.provider = ? AND c.provider_session_id IS NULL AND (c.account_id = ? OR c.account_id IS NULL)";

// 세션 저장소 아래의 JSONL 파일을 재귀적으로 찾는다. Task 도구로 뜬 서브에이전트 기록
// (`<세션ID>/subagents/agent-*.jsonl`)은 내부 레코드에 자기 고유 ID 없이 부모 세션의 sessionId를
// 그대로 들고 있어, 이걸 포함해서 스캔하면 persist()가 "같은 세션"으로 보고 부모 채팅의
// history_file·제목을 서브에이전트 내용으로 덮어써버린다(실사용 보고로 확인, 2026-07-24) —
// subagents 디렉터리 자체를 순회 대상에서 뺀다.
function findJsonlFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const output: string[] = [];
  const walk = (directory: string): void => {
    let entries: fs.Dirent[];
    // 훑는 사이 CLI나 자동 정리가 지운 폴더는 건너뛴다. 여기서 던지면 서버 전체가 꺼진다(#286).
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name === "subagents") continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) output.push(target);
      // Codex가 압축한 기록(#146). 원본이 함께 있으면 원본만 쓴다.
      else if (entry.isFile() && entry.name.startsWith("rollout-") && isCompressedRollout(target) && !fs.existsSync(plainRolloutPath(target))) output.push(target);
    }
  };
  walk(root);
  return output;
}

// 실험실이 만든 격리 작업공간에서 돈 세션은 사람이 여는 채팅이 아니다. 실행마다 worktree가 하나씩
// 생기므로 그대로 두면 비교 한 번에 채팅이 arm 수 × 반복 수만큼 쌓여 목록이 묻힌다. 앱이 관리하는
// 경로이므로 경로만으로 확실히 구분할 수 있다.
export function isLabWorkspace(cwd: string, dataDir: string): boolean {
  let actual: string;
  let root: string;
  try {
    actual = fs.realpathSync(cwd);
    root = fs.realpathSync(dataDir);
  } catch {
    return false;
  }
  return ["experiment-worktrees", "evaluation-workspaces"].some((name) => {
    const managed = path.join(root, name);
    return actual === managed || actual.startsWith(`${managed}${path.sep}`);
  });
}

// 부모 채팅이 시작한 위임 한 건이 알림 기준으로 아직 끝나지 않았는지 본다.
export interface SourceDelegationRow {
  id: string;
  status: string;
  completed_at: string | null;
  created_at: string;
  busy: number;
  chatStatus: string;
}

// 대상이 시작 전이거나 작업 중이면 이 위임은 아직 열린 상태다.
export function isOpenSourceDelegation(row: SourceDelegationRow): boolean {
  if (row.status === "failed" || row.completed_at) return false;
  return row.chatStatus === "starting" || row.busy === 1;
}

// 이 채팅이 시작한 위임 중 아직 안 끝난 목록을 반환한다.
export function listOpenSourceDelegations(database: AppDatabase, chatId: number): SourceDelegationRow[] {
  const rows = database.prepare(`
    SELECT d.id, d.status, d.completed_at, d.created_at, c.busy, c.status AS chatStatus
    FROM delegations d
    JOIN chats c ON c.id = d.target_chat_id
    WHERE d.source_chat_id = ? AND COALESCE(d.idempotency_key, '') NOT LIKE 'scan:%' -- 취약점 검사는 채팅의 작업과 따로 돈다(#213).
  `).all(chatId) as SourceDelegationRow[];
  return rows.filter(isOpenSourceDelegation);
}

// 위임 생성 시각이 부모 턴 종료 후 1분 이내면 그 턴에 속한 작업으로 본다.
function delegationBelongsToTurn(createdAt: string, turnAt: string | undefined): boolean {
  const created = Date.parse(createdAt.includes("T") ? createdAt : `${createdAt.replace(" ", "T")}Z`);
  const ended = turnAt ? Date.parse(turnAt) : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(created) || !Number.isFinite(ended)) return true;
  return created <= ended + 60_000;
}

// 완료 알림을 미루는 까닭. 표(turn_results.held_for)에 적어 서버가 다시 켜져도 이어서 기다린다.
interface HeldFor {
  delegationIds: string[];
  // 뒤에서 도는 작업 때문에 미뤘는지. 한도를 넘겨 보낼 때 아직 도는 작업이 있다고 알린다.
  background: boolean;
}

// 뒤에서 도는 서브 에이전트를 기다려 완료 알림을 미루는 한도. 종료 기록이 빠져도 알림이 영영 막히지 않게 한다.
export const BACKGROUND_HOLD_MS = 60 * 60_000;
// 작업이 끝나면 CLI가 결과를 받아 새 턴을 시작한다. 그 사이의 짧은 틈에 완료 알림이 나가지 않게 기다리는 시간.
export const BACKGROUND_FOLLOW_UP_MS = 10_000;
// 작업 중에도 긴 명령을 기다리는 동안은 기록이 늘지 않는다. 이보다 오래 멈추면 앱이 꺼진 것으로 본다(#151).
const EXTERNAL_SILENCE_MS = 10 * 60_000;
// WAM이 채팅을 끈 직후 CLI가 마저 쓰는 기록은 다른 앱의 작업으로 보지 않는다.
const EXTERNAL_STOP_GRACE_MS = 5_000;
// 대화가 없는 기록이 이만큼 그대로면 더 확인하지 않는다. 방금 만든 기록은 옆 파일이 먼저 생길 수 있어 다시 본다(#198).
const EMPTY_SETTLED_MS = 10 * 60_000;
// 작업 중 표시가 굳었는지 의심하기 전에 기록이 멈춰 있어야 하는 시간.
const BUSY_QUIET_MS = 30_000;
// 서버를 켠 뒤 남은 기록을 읽을 때, 한 번에 이만큼만 읽고 다른 요청에 차례를 넘긴다.
const STARTUP_SLICE_MS = 40;
// 다른 앱에서 이 시간 안에 쓴 대화는 2초마다 확인한다.
const EXTERNAL_WATCH_MS = 60 * 60_000;

const PUSH_EXCERPT_LENGTH = 120;
// 응답 본문이 아닌 중간 기록(도구 호출·결과, 진행 설명 등)은 알림 미리보기에서 뺀다.
const NON_REPLY_KINDS = new Set(["tool_call", "tool_result", "progress_update", "task_notification", "local_command", "compact_summary", "skill_instructions", "cli_note", "peer_message"]);

// 마지막 assistant 본문을 한 줄로 정리해 알림에 넣을 길이로 자른다.
export function completionExcerpt(messages: HistorySession["messages"]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "assistant" || NON_REPLY_KINDS.has(message.kind)) continue;
    const text = shorten(message.content);
    if (text) return text;
  }
  return "";
}

// 푸시 본문에 넣을 한 줄로 줄인다.
function shorten(content: string): string {
  const text = content.replace(/\s+/g, " ").trim();
  return text.length > PUSH_EXCERPT_LENGTH ? `${text.slice(0, PUSH_EXCERPT_LENGTH).trimEnd()}…` : text;
}

// 발견 세션의 작업 경로가 허용된 루트 내부인지 확인한다.
function isAllowedProject(cwd: string, allowedRoots: string[]): boolean {
  const cleaned = stripWindowsVerbatimPrefix(cwd);
  if (!fs.existsSync(cleaned) || !fs.statSync(cleaned).isDirectory()) return false;
  let actual: string;
  try {
    actual = canonicalPath(cleaned);
  } catch {
    return false;
  }
  return allowedRoots.some((root) => {
    if (!fs.existsSync(root)) return false;
    return isInsideRoot(actual, canonicalPath(root));
  });
}

// 두 경로가 같은 폴더인지 본다. Windows는 대소문자를 구분하지 않는다.
function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// 기록 파일에서 대화를 시작한 작업 폴더(처음 나오는 cwd)를 읽는다. 첫 줄에 긴 지침이 들어갈 수 있어 앞 1MB까지 본다.
function firstHistoryCwd(file: string): string | null {
  let fd: number | null = null;
  try {
    let head: Buffer;
    if (isCompressedRollout(file)) head = readRollout(file).subarray(0, 1024 * 1024);
    else {
      fd = fs.openSync(file, "r");
      head = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 1024 * 1024));
      fs.readSync(fd, head, 0, head.length, 0);
    }
    for (const line of head.toString("utf8").split("\n")) {
      try {
        const record = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
        const cwd = record.cwd ?? record.payload?.cwd;
        if (typeof cwd === "string" && cwd) return stripWindowsVerbatimPrefix(cwd);
      } catch { /* 빈 줄이나 잘린 마지막 줄은 건너뛴다. */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// 기록이 그사이 바뀌었는지 견줄 값을 만든다. 턴의 끝을 기록 밖에 적는 공급자(Antigravity)는 그 값도 함께 본다(#400).
function fileStamp(stat: fs.Stats, adapter: ProviderAdapter, file: string): string {
  return `${stat.mtimeMs}:${stat.size}:${adapter.turnState?.(file) ?? ""}`;
}

// 공급자 전역 세션 기록을 프로젝트·채팅 테이블에 동기화한다.
// 메시지 본문은 DB에 미러링하지 않고 항상 JSONL을 신뢰 가능한 단일 소스로 그때그때 읽는다(history-cache 참고).
export class HistorySynchronizer {
  // 마지막으로 읽은 때의 수정 시각과 크기. 윈도우의 Codex 기록은 늘어도 수정 시각이 그대로라 크기도 본다(#246).
  private readonly seenFiles = new Map<string, string>();
  // Grok처럼 한 세션의 본문·턴 종료·토큰이 여러 파일로 갈리는 공급자를 위해, DB가 가리키는 주 기록
  // 파일에서 실제 원본 파일 묶음을 역으로 찾는다. 전체 발견 스캔 때 채워 활성 채팅의 빠른 확인에 쓴다.
  private readonly sourceFilesByHistoryFile = new Map<string, Set<string>>();
  private readonly lastSeenMessageId = new Map<number, string>();
  // 채팅별로 마지막에 본 기록의 폴더. 폴더가 바뀐 순간을 알아내는 데 쓴다(#267).
  private readonly sessionFolders = new Map<number, string>();
  private readonly lastSeenTurnEnd = new Map<number, string>();
  // 켤 때 지난번에 읽은 자리를 이어받았고 아직 다시 읽지 않은 채팅
  private readonly resumedChats = new Set<number>();
  // 채팅별로 뒤에서 도는 작업과 마지막 종료 시각(#108·#108).
  private readonly backgroundByChat = new Map<number, { adapter: ProviderAdapter; file: string; tasks: HistoryBackgroundTask[]; endedAt: string | null; commands: HistoryBackgroundCommand[]; sessionId: string }>();
  // 본문 파일별로 마지막에 확인한 "토큰이 붙은 메시지 수"와 턴의 끝. 사이드카 갱신이 화면에 보일 변화인지 가린다.
  private readonly lastSidecarState = new Map<string, string>();
  // 꺼진 채팅 가운데 마지막 질문의 답변이 끝나지 않은 기록(#151).
  private readonly openTurns = new Map<number, { adapter: ProviderAdapter; file: string; sessionId: string }>();
  // WAM이 그 채팅을 마지막으로 켜 두고 있던 시각.
  private readonly lastManagedAt = new Map<number, number>();
  private readonly createdAt = Date.now();
  // 이번 확인에서 새로 읽은, 시킨 채팅을 아직 찾지 않은 명령 실행.
  private readonly commandRuns = new Map<number, HistorySession>();
  private readonly fileStates: HistoryFileStates;
  // 허용되지 않은 폴더라 채팅으로 만들지 않은 기록과 그 폴더. 폴더만 다시 확인한다.
  private readonly blockedFiles = new Map<string, { mtimeMs: number; cwd: string }>();
  // 굳은 작업 중 표시를 확인하려고 전체를 다시 읽은 기록의 수정 시각.
  private readonly recheckedBusy = new Map<number, number>();
  // 켠 뒤에 이어서 읽을 기록 파일(#198).
  private readonly startupFiles = new Map<string, { adapter: ProviderAdapter; accountId: number }>();
  private startupTimer?: NodeJS.Timeout;
  private activeTimer?: NodeJS.Timeout;
  private discoveryTimer?: NodeJS.Timeout;
  // 기록에서 한도 안내를 찾으면 채팅을 리밋 대기에 올리게 한다(#220).
  onLimitNotice?: (chatId: number, notice: string) => void;

  constructor(
    private readonly config: AppConfig,
    private readonly database: AppDatabase,
    private readonly adapters: ProviderAdapter[],
    private readonly realtime: RealtimeHub,
    private readonly notifications: Notifier,
    private readonly historyCache: HistoryCache,
    private readonly approvals: ApprovalService,
    private readonly accounts: AgentAccountService,
    private readonly tokenUsage?: TokenUsageLedger,
    // 폴링이 찾은 턴 종료를 훅 도착과 대조하는 관찰기(#93). 없으면 관찰하지 않는다.
    private readonly hookObserver?: Pick<HookObserver, "recordPollingTurnEnd">,
    private readonly taskCommands?: Pick<TaskCommandService, "observeHistoryMessages">,
  ) {
    this.fileStates = new HistoryFileStates(database);
  }

  // 초기 전체 스캔 뒤 활성 채팅은 빠르게, 새 외부 세션 발견은 느리게 나눠 동기화한다. 예전에는 2초마다
  // 수백 개의 과거 JSONL을 전부 재귀 열거·stat해 4 vCPU 서버 기준 약 3~4% CPU를 상시 사용했다.
  start(activeIntervalMs = 2_000, discoveryIntervalMs = 30_000): void {
    this.database.prepare("UPDATE chats SET external_busy = 0 WHERE external_busy = 1").run();
    resumeTurnResults(this.database);
    this.releaseAbsorbedChats();
    this.revealExternalChats();
    this.fillConversationTimes();
    mergeProjectlessProjects(this.database, this.config);
    try {
      // 채팅이 없어도 골라서 새 채팅을 시작할 수 있게 미리 만들어 둔다(#104).
      projectlessProject(this.database, this.config);
    } catch (error) {
      // 폴더를 만들지 못해도 다른 프로젝트는 그대로 써야 하므로 서버 시작을 막지 않는다.
      console.warn("[web-agent-manager:history]", "projectless-project-failed", error instanceof Error ? error.message : String(error));
    }
    this.startupSync();
    this.activeTimer = setInterval(() => this.syncActive(true), activeIntervalMs);
    this.activeTimer.unref();
    this.discoveryTimer = setInterval(() => this.syncAll(true), discoveryIntervalMs);
    this.discoveryTimer.unref();
  }

  // 기록 동기화 타이머를 종료한다.
  stop(): void {
    if (this.activeTimer) clearInterval(this.activeTimer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
  }

  // 서버를 켤 때 바뀌지 않은 기록은 지난 결과로 이어 간다. 바뀐 것은 열려 있거나 처리 중인 채팅만 바로 읽고,
  // 나머지는 서버가 응답하기 시작한 뒤 나눠 읽는다(#198). 기록이 많아도 기동 제한 시간을 넘기지 않게 한다.
  private startupSync(): void {
    const attention = this.database.prepare(`
      SELECT id, history_file AS historyFile, created_at AS createdAt FROM chats
      WHERE status NOT IN ('stopped', 'error') OR busy = 1
        OR id IN (SELECT chat_id FROM prompt_commands WHERE state IN ('dispatching', 'delivered', 'queued', 'delivery_unknown'))
        OR id IN (SELECT target_chat_id FROM delegations WHERE completed_at IS NULL AND status <> 'failed')
        OR id IN (SELECT source_chat_id FROM delegations WHERE completed_at IS NULL AND status <> 'failed')
        OR id IN (SELECT chat_id FROM turn_results WHERE state = 'checking')
        OR id IN (SELECT chat_id FROM rate_limit_waits) OR id IN (SELECT chat_id FROM (${RUNNING_LOOPS}))
    `).all() as Array<{ id: number; historyFile: string | null; createdAt: string }>;
    const chatIds = new Set(attention.map((chat) => chat.id));
    const files = new Set(attention.map((chat) => chat.historyFile));
    // 꺼져 있는 사이 끝난 턴을 알리도록, 열려 있던 채팅은 지난번에 읽은 자리부터 본다(#400).
    for (const { chatId, lastMessageId, turnEndedAt } of this.fileStates.positions()) {
      if (!chatIds.has(chatId)) continue;
      this.lastSeenMessageId.set(chatId, lastMessageId); this.resumedChats.add(chatId);
      if (turnEndedAt) this.lastSeenTurnEnd.set(chatId, turnEndedAt); else this.lastSeenTurnEnd.delete(chatId);
    }
    // 아직 기록이 연결되지 않은 채팅이 있으면 그 뒤에 쓴 기록에서 바로 찾는다.
    const unboundSince = Math.min(...attention.filter((chat) => !chat.historyFile)
      .map((chat) => Date.parse(chat.createdAt.includes("T") ? chat.createdAt : `${chat.createdAt.replace(" ", "T")}Z`)));
    this.eachHistoryFile((adapter, accountId, file) => {
      const current = currentRolloutFile(file);
      let stat: fs.Stats;
      try { stat = fs.statSync(current); } catch { return; }
      if (this.resumeUnchanged(adapter, current, stat, chatIds)) return;
      if (files.has(file) || files.has(current) || stat.mtimeMs >= unboundSince) this.syncFile(adapter, accountId, file, false);
      else this.startupFiles.set(current, { adapter, accountId });
    });
    // 열려 있는 채팅은 방금 읽었으므로 굳은 표시를 찾느라 다시 읽지 않는다.
    this.finishSyncCycle(false, false);
    this.startupTimer = setTimeout(() => this.continueStartup(), restMs(0));
    this.startupTimer.unref();
  }

  // 지난번에 읽은 뒤 바뀌지 않은 기록이면 읽지 않고 그때의 결과를 이어 쓴다.
  private resumeUnchanged(adapter: ProviderAdapter, file: string, stat: fs.Stats, attention: Set<number>): boolean {
    const state = this.fileStates.unchanged(file, stat);
    if (!state) return false;
    if (state.outcome === "blocked") {
      if (!state.cwd || isAllowedProject(state.cwd, this.config.allowedRoots)) return false;
      this.blockedFiles.set(file, { mtimeMs: stat.mtimeMs, cwd: state.cwd });
      return true;
    }
    if (state.outcome === "chat") {
      const { chatId, historyFile, sessionId } = state;
      if (chatId === null || !historyFile || !sessionId || attention.has(chatId)) return false;
      // 그 사이 채팅이 지워졌거나 다른 세션으로 옮겨졌으면 처음부터 다시 확인한다.
      if (!this.database.prepare("SELECT 1 FROM chats WHERE id = ? AND provider_session_id = ? AND history_file = ?").get(chatId, sessionId, historyFile)) return false;
      if (state.lastMessageId) this.lastSeenMessageId.set(chatId, state.lastMessageId);
      if (state.turnEndedAt) this.lastSeenTurnEnd.set(chatId, state.turnEndedAt);
      if (state.unfinished) this.openTurns.set(chatId, { adapter, file: historyFile, sessionId });
      this.rememberSource(historyFile, file);
      adapter.rememberVisibleHistoryFile?.(file);
    }
    this.seenFiles.set(file, fileStamp(stat, adapter, file));
    return true;
  }

  // 남은 기록을 조금씩 읽는다. 다 읽으면 사라진 파일의 지난 결과를 정리한다.
  private continueStartup(): void {
    const until = Date.now() + STARTUP_SLICE_MS;
    const startedAt = performance.now();
    for (const [file, { adapter, accountId }] of this.startupFiles) {
      this.syncFile(adapter, accountId, file, false);
      if (Date.now() >= until || performance.now() - startedAt >= STARTUP_SLICE_MS) break;
    }
    if (this.startupFiles.size) {
      this.startupTimer = setTimeout(() => this.continueStartup(), restMs(performance.now() - startedAt));
      this.startupTimer.unref();
      return;
    }
    this.finishSyncCycle(false, false);
    const existing = new Set<string>();
    this.eachHistoryFile((_adapter, _accountId, file) => { existing.add(currentRolloutFile(file)); });
    this.fileStates.prune(existing);
  }

  // 한 세션이 여러 파일로 나뉘는 공급자를 위해 본문 파일에 딸린 파일을 기억한다.
  private rememberSource(historyFile: string, file: string): void {
    const sources = this.sourceFilesByHistoryFile.get(historyFile) ?? new Set<string>();
    sources.add(file);
    // 주 기록 자체가 이번 전체 스캔에서 별도 입구로 나오지 않는 공급자도 빠른 확인 대상에 포함한다.
    sources.add(historyFile);
    this.sourceFilesByHistoryFile.set(historyFile, sources);
  }

  // 모든 공급자·계정의 기록 파일을 차례로 넘긴다. 계정마다 설정 디렉터리가 갈라지므로 등록된 계정 전부를 훑는다.
  private eachHistoryFile(visit: (adapter: ProviderAdapter, accountId: number, file: string) => void): void {
    for (const adapter of this.adapters) {
      for (const account of this.accounts.list(adapter.id)) {
        const configDir = this.accounts.cliConfigDir(account);
        const roots = adapter.historyRootsFor ? adapter.historyRootsFor(configDir) : [adapter.historyRootFor(configDir)];
        for (const root of new Set(roots)) for (const file of findJsonlFiles(root)) visit(adapter, account.id, file);
      }
    }
  }

  // 채팅 연결이 끊긴 기록 파일을 다음 전체 스캔에서 다시 반영하게 한다. 파일이 바뀌지 않으면 syncFile이
  // 건너뛰므로, /clear로 채팅이 새 세션으로 옮겨진 옛 대화가 재시작 전까지 어느 채팅에도 등록되지 않았다(#91).
  forgetHistoryFile(file: string): void {
    this.seenFiles.delete(file);
  }

  // 파일 하나의 변경을 확인하고, 바뀐 경우에만 파싱·DB 반영한다.
  private syncFile(adapter: ProviderAdapter, accountId: number, requested: string, notifyCompletion: boolean): void {
    const file = currentRolloutFile(requested);
    // 켤 때 미뤄 둔 기록은 이미 지난 일이라 알리지 않는다.
    const deferred = this.startupFiles.delete(file);
    if (deferred) notifyCompletion = false;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return;
    }
    const mtime = stat.mtimeMs;
    const stamp = fileStamp(stat, adapter, file);
    if (this.seenFiles.get(file) === stamp) return;
    const blocked = this.blockedFiles.get(file);
    if (blocked?.mtimeMs === mtime && !isAllowedProject(blocked.cwd, this.config.allowedRoots)) return;
    this.blockedFiles.delete(file);
    if (adapter.isHiddenHistoryFile?.(file)) {
      this.removeHiddenChat(adapter, file);
      this.seenFiles.set(file, stamp);
      this.fileStates.save(file, stat, { outcome: "hidden" });
      return;
    }
    const session = deferred ? this.historyCache.readOnce(adapter, file) : this.historyCache.get(adapter, file);
    if (!session) {
      if (Date.now() - mtime < EMPTY_SETTLED_MS) return;
      this.seenFiles.set(file, stamp);
      this.fileStates.save(file, stat, { outcome: "empty" });
      return;
    }
    if (!isAllowedProject(session.cwd, this.config.allowedRoots)) {
      this.blockedFiles.set(file, { mtimeMs: mtime, cwd: session.cwd });
      this.fileStates.save(file, stat, { outcome: "blocked", cwd: session.cwd });
      return;
    }
    this.rememberSource(session.historyFile, file);
    // 한 세션이 본문 파일과 사이드카 파일(턴 종료·턴 토큰)로 나뉘는 공급자(Grok)에서는, 사이드카만
    // 바뀌어도 채팅 API가 읽는 본문 파일 캐시에는 새 토큰이 반영되지 않는다. 다만 사이드카는 턴
    // 중에도 계속 쌓이므로 토큰이 늘었거나 턴이 끝났을 때만 본문 캐시를 버린다.
    if (session.historyFile !== file) {
      const usageCount = session.messages.reduce((count, message) => count + (message.tokenUsage ? 1 : 0), 0);
      // 답 없이 오류로 끝난 턴은 토큰이 늘지 않으므로 턴의 끝도 함께 본다(#400).
      const sidecar = JSON.stringify([usageCount, session.turnEndedAt, session.turnFailed, session.turnInterrupted]);
      if (this.lastSidecarState.get(session.historyFile) !== sidecar) {
        this.lastSidecarState.set(session.historyFile, sidecar);
        this.historyCache.invalidate(session.historyFile);
      }
    }
    if (isLabWorkspace(session.cwd, this.config.dataDir)) {
      this.seenFiles.set(file, stamp);
      this.fileStates.save(file, stat, { outcome: "hidden" });
      return;
    }
    const persisted = this.persist(adapter, session, notifyCompletion, accountId);
    this.seenFiles.set(file, stamp);
    if (!persisted) this.fileStates.forget(file);
    else this.fileStates.save(file, stat, { outcome: "chat", chatId: persisted.chatId, historyFile: session.historyFile, sessionId: session.sessionId,
      lastMessageId: session.messages.at(-1)?.id, turnEndedAt: session.turnEndedAt, unfinished: persisted.unfinished });
  }

  // 꺼진 채팅 가운데 다른 앱이 답변을 만드는 중인 것을 표시한다. busy와 달리 화면에만 쓴다(#151).
  private refreshExternalBusy(): void {
    const now = Date.now();
    const managed = this.database.prepare("SELECT id FROM chats WHERE status NOT IN ('stopped', 'error')").all() as Array<{ id: number }>;
    for (const { id } of managed) { this.lastManagedAt.set(id, now); this.openTurns.delete(id); }
    this.database.prepare("UPDATE chats SET external_done_at = NULL WHERE external_done_at IS NOT NULL AND status NOT IN ('stopped', 'error')").run();
    const working = new Set<number>();
    for (const [chatId, { adapter, file, sessionId }] of this.openTurns) {
      const reported = adapter.isWorkingElsewhere?.(file, sessionId) ?? null;
      if (reported === true || (reported === null && this.grewElsewhere(chatId, file, now))) working.add(chatId);
    }
    const shown = this.database.prepare("SELECT id FROM chats WHERE external_busy = 1").all() as Array<{ id: number }>;
    const changed = [...shown.filter(({ id }) => !working.has(id)).map(({ id }) => [id, 0] as const), ...[...working].filter((id) => !shown.some((row) => row.id === id)).map((id) => [id, 1] as const)];
    for (const [chatId, value] of changed) {
      if (!this.database.prepare("UPDATE chats SET external_busy = ? WHERE id = ?").run(value, chatId).changes) { this.openTurns.delete(chatId); continue; }
      this.realtime.broadcast("chat_external_busy", { chatId, busy: value === 1 });
    }
  }

  // WAM이 끈 뒤에 다른 프로그램이 기록을 이어 쓰고 있는지 본다. 끄면서 끊긴 답변을 작업 중으로 착각하지 않게 한다.
  private grewElsewhere(chatId: number, file: string, now: number): boolean {
    try {
      // Grok은 답변하는 동안 본문이 아니라 옆 파일에 계속 기록하므로 한 세션의 파일을 모두 본다.
      const written = Math.max(...[...this.sourceFilesByHistoryFile.get(file) ?? [file]].map((source) => rolloutWrittenAt(currentRolloutFile(source))));
      return now - written < EXTERNAL_SILENCE_MS && written > Math.max(this.createdAt, (this.lastManagedAt.get(chatId) ?? 0) + EXTERNAL_STOP_GRACE_MS);
    } catch {
      return false;
    }
  }

  // 새로 읽은 `codex exec` 실행을 시킨 채팅에 묶는다(#201). 시킨 쪽 기록이 뒤에 읽힐 수 있어 한 바퀴를 다 읽은 뒤에 찾는다.
  private linkCommandRuns(): void {
    for (const [chatId, run] of this.commandRuns) {
      const source = linkCommandRun(this.database, chatId, run, (provider, file) => {
        const adapter = this.adapters.find((item) => item.id === provider);
        return adapter ? this.historyCache.get(adapter, file)?.messages ?? [] : [];
      });
      // 목록에서 빠지고 서브에이전트로 옮겨진 것을 화면이 바로 다시 읽게 한다.
      if (source !== null) this.realtime.broadcast("history_updated", { chatId });
    }
    this.commandRuns.clear();
  }

  private finishSyncCycle(notifyCompletion: boolean, recoverStuckBusy = true): void {
    this.linkCommandRuns();
    this.refreshExternalBusy();
    // 변경된 활성 파일은 persist가 busy를 바로 갱신한다. 고착 복구는 캐시를 강제로 버리고 기록 전체를
    // 다시 읽으므로 시작·30초 발견 주기에만 실행한다 — 큰 진행 중 JSONL을 2초마다 재파싱하면 전체
    // 디렉터리 탐색을 줄여도 같은 CPU 스파이크가 남는다.
    if (recoverStuckBusy) this.recoverStuckBusyChats();
    settleTurns(this.database);
    if (notifyCompletion) this.sendCompletions();
  }

  // 모든 공급자의 변경된 JSONL 파일을 발견·동기화한다. 계정마다 설정 디렉터리가 갈라지므로 등록된
  // 계정 전부를 훑되, 정상 운영에서는 30초 발견 주기와 시작 시 한 번만 이 전체 경로를 탄다.
  syncAll(notifyCompletion = false): void {
    // 켤 때 미뤄 둔 기록은 나눠 읽는 쪽에 맡긴다.
    this.eachHistoryFile((adapter, accountId, file) => { if (!this.startupFiles.size || !this.startupFiles.has(currentRolloutFile(file))) this.syncFile(adapter, accountId, file, notifyCompletion); });
    this.finishSyncCycle(notifyCompletion);
  }

  // 이미 WAM 채팅에 연결된 활성 기록과, 다른 앱에서 최근까지 쓴 기록만 2초마다 확인한다(#151). 아직 기록 파일이 없는 채팅이 실제 질문을
  // 처리 중이거나 막 만들었거나 방금 메시지를 보냈으면 새 파일을 찾을 때까지 전체 스캔으로 승격해 첫 응답·완료 반영이 30초 늦어지지 않는다.
  // 짧은 답은 파일을 찾기 전에 끝나므로 작업 중 표시만 보면 놓친다(#246).
  syncActive(notifyCompletion = false): void {
    const unbound = this.database.prepare(`
      SELECT 1 FROM chats
      WHERE history_file IS NULL
        AND (status IN ('starting', 'resuming') OR (status = 'running'
          AND (busy = 1 OR MAX(created_at, COALESCE(last_user_activity_at, '')) >= datetime('now', '-60 seconds'))))
      LIMIT 1
    `).get();
    if (unbound) {
      this.syncAll(notifyCompletion);
      return;
    }
    const rows = this.database.prepare(`
      SELECT provider, account_id AS accountId, history_file AS historyFile
      FROM chats
      WHERE history_file IS NOT NULL AND (status IN ('starting', 'running', 'resuming', 'stopping') OR external_busy = 1 OR updated_at >= ?)
    `).all(new Date(Date.now() - EXTERNAL_WATCH_MS).toISOString()) as Array<{ provider: string; accountId: number | null; historyFile: string }>;
    const checked = new Set<string>();
    for (const row of rows) this.syncSources(row, notifyCompletion, checked);
    this.finishSyncCycle(notifyCompletion, false);
  }

  // 채팅 하나의 기록을 지금 읽는다. 새 글을 넣기 직전에 불러 앞 턴의 끝을 놓치지 않게 한다(#400).
  syncChat(chatId: number): void {
    const row = this.database.prepare("SELECT provider, account_id AS accountId, history_file AS historyFile FROM chats WHERE id = ? AND history_file IS NOT NULL").get(chatId) as { provider: string; accountId: number | null; historyFile: string } | undefined;
    if (row) this.syncSources(row, true);
  }

  // 채팅의 기록이 여러 파일로 나뉘어 있으면 모두 확인한다. checked에 있는 파일은 건너뛴다.
  private syncSources(row: { provider: string; accountId: number | null; historyFile: string }, notifyCompletion: boolean, checked = new Set<string>()): void {
    const adapter = this.adapters.find((item) => item.id === row.provider);
    if (!adapter) return;
    const accountId = row.accountId ?? this.accounts.defaultAccount(adapter.id).id;
    const sources = this.sourceFilesByHistoryFile.get(row.historyFile) ?? new Set([row.historyFile]);
    for (const file of sources) {
      const key = `${adapter.id}\u0000${accountId}\u0000${file}`;
      if (checked.has(key)) continue;
      checked.add(key);
      this.syncFile(adapter, accountId, file, notifyCompletion);
    }
  }

  // 파일이 더 안 바뀌어 persist가 건너뛰어져도, 종료가 확인된 채팅의 busy 고착은 다음 전체 주기에 푼다.
  private recoverStuckBusyChats(): void {
    const rows = this.database.prepare(`
      SELECT id, provider, history_file AS historyFile, status
      FROM chats WHERE busy = 1 AND history_file IS NOT NULL
    `).all() as Array<{ id: number; provider: string; historyFile: string; status: string }>;
    for (const row of rows) {
      if (row.status === "stopped" || row.status === "error") {
        setChatBusy(this.database, this.realtime, row.id, false);
        continue;
      }
      if (!shouldHealStuckBusy(row.id)) continue;
      const adapter = this.adapters.find((item) => item.id === row.provider);
      if (!adapter) continue;
      let mtimeMs: number;
      try { mtimeMs = rolloutWrittenAt(currentRolloutFile(row.historyFile)); } catch { continue; }
      // 기록이 계속 쌓이는 채팅은 읽어 둔 내용으로 판정하고, 멈춘 기록만 한 번 전체를 다시 읽는다. 긴 대화는 한 번에 몇 초씩 서버를 멈춘다(#198).
      if (Date.now() - mtimeMs >= BUSY_QUIET_MS && this.recheckedBusy.get(row.id) !== mtimeMs) {
        this.historyCache.invalidate(row.historyFile);
        this.recheckedBusy.set(row.id, mtimeMs);
      }
      const session = this.historyCache.get(adapter, row.historyFile);
      if (!session) continue;
      const last = session.messages[session.messages.length - 1];
      const decision = adapter.evaluateHistorySync({
        session,
        last,
        newMessages: [],
        isTurnEnd: !!session.turnEndedAt,
      });
      if (decision.clearBusy && !decision.markBusy) setChatBusy(this.database, this.realtime, row.id, false);
    }
  }

  // 과거 버그로 이미 등록된 공급자 내부용 기록 채팅을 목록에서 제거한다.
  private removeHiddenChat(adapter: ProviderAdapter, file: string): void {
    const chat = this.database.prepare("SELECT id FROM chats WHERE provider = ? AND history_file = ?").get(adapter.id, file) as { id: number } | undefined;
    if (!chat) return;
    this.database.prepare("DELETE FROM chats WHERE id = ?").run(chat.id);
    this.historyCache.invalidate(file);
    this.realtime.broadcast("history_updated", { chatId: chat.id });
  }

  // 자동 등록된 프로젝트가 홈 폴더이거나 홈을 포함하는 상위 폴더인지 본다. 이런 프로젝트는 관계없는 폴더를 모두 흡수한다.
  private coversHome(project: { source: string; path: string }): boolean {
    const home = this.config.homeDir && fs.existsSync(this.config.homeDir) ? canonicalPath(this.config.homeDir) : "";
    return project.source === "discovered" && Boolean(home) && isInsideRoot(home, project.path);
  }

  // 숨김으로 등록해 둔 외부 대화를 목록에 다시 올린다(#145). WAM이 만든 채팅은 이름이 `web_agent_manager_chat_번호`라 위임 채팅은 건드리지 않는다.
  private revealExternalChats(): void {
    if (!this.config.showExternalChats) return;
    this.database.prepare(`
      UPDATE chats SET origin = 'user'
      WHERE origin = 'delegation' AND history_file IS NOT NULL AND tmux_name GLOB ?
        AND id NOT IN (SELECT target_chat_id FROM delegations)
    `).run(`web_agent_manager_${"[0-9a-f]".repeat(16)}`);
  }

  // 대화 시각을 저장하지 않던 버전의 채팅은 기록 끝에서 한 번만 읽어 채운다(#329).
  private fillConversationTimes(): void {
    const chats = this.database.prepare("SELECT id, history_file AS file FROM chats WHERE origin = 'user' AND conversation_at IS NULL AND history_file IS NOT NULL").all() as Array<{ id: number; file: string }>;
    const fill = this.database.prepare("UPDATE chats SET conversation_at = ? WHERE id = ?");
    for (const chat of chats) {
      const at = lastRecordedAt(chat.file);
      if (Number.isFinite(at)) fill.run(new Date(at).toISOString(), chat.id);
    }
  }

  // 예전 버전이 홈 폴더 프로젝트에 묶은 채팅을 원래 폴더의 프로젝트로 옮긴다(#122). 그대로 두면 이어서 작업할 때 홈에서 실행된다.
  // 기록의 마지막 cwd는 작업 중 cd로 바뀌므로 대화를 시작한 첫 cwd만 믿는다. 사용자가 정리한 프로젝트의 채팅은 다시 드러나지 않게 둔다.
  private releaseAbsorbedChats(): void {
    const projects = (this.database.prepare("SELECT id, path, source FROM projects WHERE projectless = 0 AND active = 1").all() as Array<{ id: number; path: string; source: string }>)
      .filter((project) => this.coversHome(project));
    for (const project of projects) {
      const chats = this.database.prepare(`
        SELECT id, provider, provider_session_id AS sessionId, history_file AS historyFile FROM chats
        WHERE project_id = ? AND history_file IS NOT NULL AND worktree_path IS NULL AND status IN ('stopped', 'error')
      `).all(project.id) as Array<{ id: number; provider: Provider; sessionId: string; historyFile: string }>;
      for (const chat of chats) {
        const cwd = firstHistoryCwd(chat.historyFile);
        if (!cwd || !isAllowedProject(cwd, this.config.allowedRoots)) continue;
        const actual = canonicalPath(cwd);
        if (samePath(actual, project.path)) continue;
        this.database.transaction(() => {
          const projectless = this.projectlessTarget({ provider: chat.provider, historyFile: chat.historyFile }, actual);
          const registered = this.registeredProject(actual);
          // 사용자가 정리한 프로젝트로 옮기면 채팅이 목록에서 사라지므로 그대로 둔다.
          if (registered && !registered.active) return;
          const target = projectless?.project ?? registered ?? this.discoverProject(actual);
          if (target.id === project.id) return;
          this.database.prepare("UPDATE chats SET project_id = ?, worktree_path = ? WHERE id = ?").run(target.id, projectless?.workspace ?? null, chat.id);
        })();
      }
    }
  }

  // 경로가 정확히 같은 등록 프로젝트를 찾는다. Windows는 대소문자를 구분하지 않는다.
  private registeredProject(normalizedPath: string): { id: number; active: number } | undefined {
    return process.platform === "win32"
      ? this.database.prepare("SELECT id, active FROM projects WHERE lower(path) = lower(?)").get(normalizedPath) as { id: number; active: number } | undefined
      : this.database.prepare("SELECT id, active FROM projects WHERE path = ?").get(normalizedPath) as { id: number; active: number } | undefined;
  }

  // 아직 등록되지 않은 경로의 프로젝트를 정한다. 이미 등록된 프로젝트의 하위 경로면 새로 만들지 않고
  // 가장 가까운 상위 프로젝트에 귀속시킨다 — 실험 worktree·평가 작업공간·artifacts 같은 작업 부산물이
  // 실행마다 별도 프로젝트로 등록돼 목록을 오염시켰다(2026-08-14, discovered 34건).
  // 홈 폴더에서 한 번 실행해 자동 등록된 프로젝트는 상위로 치지 않는다. 홈 아래의 다른 프로젝트를 모두 흡수한다(#104). 홈을 포함하는 드라이브 루트 등도 같다(#122).
  private discoverProject(normalizedPath: string): { id: number } {
    // Windows는 대소문자를 구분하지 않으므로 경로 비교는 isInsideRoot에 맡긴다.
    const ancestor = (this.database.prepare("SELECT id, path, source FROM projects ORDER BY length(path) DESC").all() as Array<{ id: number; path: string; source: string }>)
      .find((project) => isInsideRoot(normalizedPath, project.path) && !this.coversHome(project));
    if (ancestor) return ancestor;
    this.database.prepare(`
      INSERT INTO projects(name, path, source, updated_at)
      VALUES (?, ?, 'discovered', CURRENT_TIMESTAMP)
      ON CONFLICT(path) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
    `).run(path.basename(normalizedPath), normalizedPath);
    return this.database.prepare("SELECT id FROM projects WHERE path = ?").get(normalizedPath) as { id: number };
  }

  // 프로젝트 없는 대화면 모을 프로젝트와 실행 폴더를 돌려준다. 사용자가 직접 등록한 프로젝트 안이면 그 프로젝트가 우선이다.
  private projectlessTarget(session: Pick<HistorySession, "provider" | "historyFile">, normalizedPath: string): { project: { id: number }; workspace: string } | null {
    const managed = managedProjectlessWorkspace(this.database, normalizedPath);
    if (managed) return { project: projectlessProject(this.database, this.config), workspace: managed };
    const workspace = projectlessWorkspace(session.provider, normalizedPath, session.historyFile) ?? (isTemporaryFolder(this.config, normalizedPath) ? normalizedPath : null);
    if (!workspace) return null;
    const manual = this.database.prepare("SELECT path FROM projects WHERE source = 'manual' AND active = 1").all() as Array<{ path: string }>;
    if (manual.some((project) => isInsideRoot(normalizedPath, project.path))) return null;
    return { project: projectlessProject(this.database, this.config), workspace };
  }

  // 파싱한 세션과 메시지를 중복 없이 데이터베이스에 반영한다.
  // accountId는 이 기록 파일이 발견된 계정 슬롯으로, 채팅이 어느 계정에서 만들어졌는지의 실제 근거다.
  private persist(adapter: ProviderAdapter, session: HistorySession, notifyCompletion: boolean, accountId: number): { chatId: number; unfinished: boolean } | null {
    const transaction = this.database.transaction(() => {
      const normalizedPath = canonicalPath(session.cwd);
      // 채팅 전용 worktree에서 실행하면 세션 cwd가 worktree 경로다. 그 경로로 프로젝트를 새로 만들면
      // worktree마다 "193" 같은 별도 프로젝트가 생기고 대화 기록이 그쪽으로 흘러가, 정작 채팅이 속한
      // 원본 프로젝트 화면에서는 답변이 보이지 않았다(실사용 보고, 2026-08-07). worktree는 같은
      // 프로젝트의 다른 작업공간이므로 그 worktree를 쓰는 채팅의 프로젝트로 귀속시킨다.
      // worktree_path가 그 프로젝트의 checkout 경로와 같은 행이 과거 데이터에 있어(정상 상태에서는 NULL),
      // 그대로 두면 일반 프로젝트 세션까지 worktree로 오판한다 — 프로젝트 경로와 다른 경우만 인정한다.
      // 세션 cwd가 이미 등록된 프로젝트 경로면 그 프로젝트가 정답이므로 worktree 판정을 아예 하지 않는다.
      // 이 확인이 없으면 프로젝트가 한 번 잘못 바뀐 채팅이 자기 자신을 worktree 소유자로 찾아(자기 worktree_path가
      // 새 프로젝트 경로와 달라 위 `<> p.path` 방어를 통과한다) 잘못된 project_id를 매 동기화마다 재확인하며
      // 영구 고착됐다(실사용 보고, 2026-08-14 채팅 #257).
      const registeredProject = this.registeredProject(normalizedPath);
      // CLI가 스스로 옮긴 worktree는 아직 주인 채팅이 없어도 같은 저장소면 그 채팅의 작업 폴더로 본다(#267).
      const known = this.database.prepare(`SELECT c.id, c.project_id AS projectId, c.worktree_path AS worktree, p.path AS projectPath, m.from_path AS movedFrom FROM chats c JOIN projects p ON p.id = c.project_id
        LEFT JOIN chat_moves m ON m.chat_id = c.id AND m.status = 'done' WHERE c.provider = ? AND c.provider_session_id = ?`)
        .get(session.provider, session.sessionId) as { id: number; projectId: number; worktree: string | null; projectPath: string; movedFrom: string | null } | undefined;
      const before = known && this.sessionFolders.get(known.id);
      if (known) this.sessionFolders.set(known.id, normalizedPath);
      const followed = before !== undefined && before !== normalizedPath;
      const checkout = known && !registeredProject ? readWorktree(normalizedPath) : null;
      const ownWorktree = known && checkout && canonicalPath(known.projectPath) === checkout.main ? { id: known.id, projectId: known.projectId, branch: checkout.branch } : undefined;
      const worktreeOwner = registeredProject ? undefined : ownWorktree ?? this.database.prepare(`
        SELECT c.id, c.project_id AS projectId FROM chats c JOIN projects p ON p.id = c.project_id
        WHERE c.worktree_path = ? AND c.provider = ? AND c.worktree_path <> p.path
        ORDER BY c.id DESC LIMIT 1
      `).get(normalizedPath, session.provider) as { id: number; projectId: number; branch: string | null } | undefined;
      // 앱이 프로젝트 없는 대화용으로 만든 폴더는 한 프로젝트로 모으고 폴더는 채팅에 남긴다(#104).
      const projectless = registeredProject || worktreeOwner ? null : this.projectlessTarget(session, normalizedPath);
      const project: { id: number } = registeredProject ?? (worktreeOwner ? { id: worktreeOwner.projectId } : projectless?.project ?? this.discoverProject(normalizedPath));
      if (registeredProject) {
        this.database.prepare("UPDATE projects SET updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(registeredProject.id);
      }
      let chat = this.database.prepare("SELECT id FROM chats WHERE provider = ? AND provider_session_id = ?").get(session.provider, session.sessionId) as { id: number } | undefined;
      // 살아있는 분기 채팅의 history_base 의존 때문에 파일만 보존한 삭제 원본 세션은
      // 미귀속 빈 채팅 매칭이나 새 채팅 생성으로 부활하지 않도록 가장 먼저 차단한다.
      if (!chat) {
        const retainedDeleted = this.database.prepare(
          "SELECT 1 FROM retained_deleted_sessions WHERE provider = ? AND provider_session_id = ?",
        ).get(session.provider, session.sessionId);
        if (retainedDeleted) return null;
        // 계정을 바꾼 채팅이 되돌아올 때 이을 대화다. 다른 채팅으로 등록하면 이을 수 없다(#435).
        if (this.database.prepare("SELECT 1 FROM chat_conversations WHERE provider = ? AND provider_session_id = ?").get(session.provider, session.sessionId)) return null;
      }
      // worktree 채팅은 프로젝트 경로가 아니라 worktree 경로로 찾아야 아래 경로 매칭에서 놓치지 않는다.
      // 밖에서 만든 대화가 같은 폴더에 먼저 등록됐을 수 있어, 그 폴더의 마지막 채팅이 아니라 비어 있는 채팅을 찾는다.
      if (!chat && worktreeOwner) {
        chat = this.database.prepare(`SELECT c.id FROM chats c WHERE ${BLANK_CHAT} AND c.worktree_path = ? ORDER BY c.id DESC LIMIT 1`).get(session.provider, accountId, normalizedPath) as { id: number } | undefined;
      }
      if (!chat) {
        // 일반 웹 채팅도 실제로 전달한 첫 프롬프트를 짧게 영속 보존한다. Codex처럼 새 session ID를
        // 미리 지정할 수 없어도 JSONL의 첫 user 메시지와 정확히 같은 채팅을 찾을 수 있다. 같은 문구가
        // 동시에 전송된 경우에는 기록 시각과 가장 가까운 claim을 고른다.
        const firstUserMessage = session.messages.find((message) => message.role === "user");
        const firstUserPrompt = normalizePrompt(firstUserMessage?.content ?? "");
        if (firstUserMessage && firstUserPrompt) {
          this.database.prepare("DELETE FROM chat_history_claims WHERE datetime(created_at) < datetime('now', '-1 day')").run();
          const claims = this.database.prepare(`
            SELECT h.chat_id AS id, h.created_at AS createdAt, h.prompt
            FROM chat_history_claims h
            JOIN chats c ON c.id = h.chat_id
            JOIN projects p ON p.id = c.project_id
            WHERE ${BLANK_CHAT} AND p.path = ?
              AND c.worktree_path IS NULL
              AND c.status IN ('starting', 'running', 'resuming', 'stopped')
          `).all(session.provider, accountId, normalizedPath) as Array<{ id: number; createdAt: string; prompt: string }>;
          const firstUserAt = Date.parse(firstUserMessage.createdAt);
          const matched = claims
            .filter((candidate) => promptsMatch(firstUserMessage.content, candidate.prompt))
            .map((candidate) => ({ ...candidate, distance: Math.abs(Date.parse(candidate.createdAt) - firstUserAt) }))
            .filter((candidate) => Number.isFinite(candidate.distance) && candidate.distance <= 60 * 60 * 1_000)
            .sort((left, right) => left.distance - right.distance || left.id - right.id)[0];
          if (matched) chat = { id: matched.id };
        }
      }
      if (!chat) {
        // 새 세션 ID를 미리 지정할 수 없는 Codex 위임이 동시에 여러 개 생기거나, 앞선 제출 실패 채팅이
        // 미귀속으로 남으면 상태·생성시각 휴리스틱만으로는 다음 JSONL이 엉뚱한 채팅에 붙는다. 위임은
        // 실제 터미널에 전달한 history_prompt를 보존하므로 첫 user 메시지가 정확히 같은 대상부터 고른다.
        // 공백 차이만 정규화하고 내용 일부·제목으로 추측하지 않아 다른 작업을 가로채지 않는다.
        const firstUserPrompt = normalizePrompt(session.messages.find((message) => message.role === "user")?.content ?? "");
        if (firstUserPrompt) {
          const candidates = this.database.prepare(`
            SELECT c.id, COALESCE(d.history_prompt, d.prompt) AS deliveredPrompt
            FROM delegations d
            JOIN chats c ON c.id = d.target_chat_id
            JOIN projects p ON p.id = c.project_id
            WHERE ${BLANK_CHAT} AND p.path = ?
              AND c.worktree_path IS NULL AND d.status IN ('pending', 'sent')
            ORDER BY d.created_at DESC, d.rowid DESC
          `).all(session.provider, accountId, normalizedPath) as Array<{ id: number; deliveredPrompt: string }>;
          const firstUserRaw = session.messages.find((message) => message.role === "user")?.content ?? "";
          const matched = candidates.find((candidate) => promptsMatch(firstUserRaw, candidate.deliveredPrompt));
          if (matched) chat = { id: matched.id };
        }
      }
      // session_meta만 생기고 첫 user 메시지가 아직 없는 미예약 세션을 FIFO로 붙이면, sendPrompt의
      // busy 반영보다 스캔이 먼저 돈 순간 다른 빈 채팅을 가로챈다. 첫 메시지가 생길 때까지 보류한다.
      if (!chat && !session.messages.some((message) => message.role === "user")) return null;
      if (!chat) {
        // Codex는 새 세션 ID를 실행 전에 지정할 수 없어 첫 질문 뒤 생긴 JSONL을 미귀속 채팅에 붙인다.
        // 이때 오래전에 만들었다가 비워 둔 stopped 채팅을 단순 FIFO로 먼저 집으면, 방금 실행한 채팅의
        // 대화가 그 옛 채팅으로 들어가고 현재 채팅은 history_file 없이 남는다(실사용 보고, 2026-08-22).
        // 실행 중인 채팅을 stopped보다 먼저, 그중 실제 질문을 받아 busy인 채팅을 먼저 고른다. 같은
        // 상태끼리는 기존 FIFO를 유지해 동시에 시작된 세션을 오래된 순서로 스캔해도 회전하지 않게 한다.
        chat = this.database.prepare(`
          SELECT c.id FROM chats c JOIN projects p ON p.id = c.project_id
          WHERE ${BLANK_CHAT} AND p.path = ? AND c.worktree_path IS NULL
          ORDER BY
            CASE WHEN c.status IN ('starting', 'resuming', 'running') THEN 0 ELSE 1 END,
            c.busy DESC,
            c.created_at ASC,
            c.id ASC
          LIMIT 1
        `).get(session.provider, accountId, normalizedPath) as { id: number } | undefined;
      }
      // 공급자가 주는 더 나은 표시 제목(displayTitle: Claude는 claude --resume 화면과 같은 CLI 표시
      // 이름, 없으면 aiTitle)이 있으면 그걸, 없으면 원래대로 첫 메시지 기반 제목을 쓴다.
      const preferredTitle = session.displayTitle?.trim() || session.title;
      // 파일 수정 시각(Claude·Codex의 updatedAt)은 CLI가 켜져 있기만 해도 늦어진다. 둘 중 이른 쪽이 실제로 대화한 시각에 가깝다(#329).
      // Grok의 답에는 질문한 때가 들어 있어 턴이 끝난 때도 함께 본다(#359).
      const lastMessageAt = [session.messages.at(-1)?.createdAt, session.turnEndedAt].filter((at): at is string => Boolean(at)).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
      const conversationAt = lastMessageAt && Date.parse(lastMessageAt) < Date.parse(session.updatedAt) ? lastMessageAt : session.updatedAt;
      if (chat) {
        // worktree 세션이 별도 프로젝트에 붙어 원본 화면에서 답변이 보이지 않던 문제 때문에 기존 채팅도
        // 올바른 프로젝트로 되돌린다. 되돌리는 건 worktree 소유자가 확인된 경우뿐이다 — 일반 채팅까지
        // 세션 cwd로 매번 재귀속하면 에이전트가 Bash로 `cd`만 해도 채팅이 다른 프로젝트로 튕겨나간다
        // (실사용 보고, 2026-08-14 채팅 #257). 채팅의 프로젝트는 생성 시점에 정해지고 작업 중의 cwd
        // 이동은 귀속을 바꾸지 않는다.
        // 세션이 worktree에서 돌고 있으면 그 경로·브랜치도 함께 남긴다. 이게 없으면 목록에서
        // worktree 묶음이 아니라 프로젝트 채팅 묶음에 섞여 "워크트리 채팅이 안 보인다"가 된다.
        // 기록에는 옮기기 전 폴더가 남아 있을 수 있어, 폴더가 새로 바뀐 때나 아직 연결이 없는 채팅만 따라간다. 같은 폴더면 브랜치만 새로 읽는다(#267).
        if (worktreeOwner) {
          this.database.prepare("UPDATE chats SET project_id = ? WHERE id = ?").run(project.id, chat.id);
          if (followed || (known?.worktree ? known.worktree === normalizedPath : known?.movedFrom !== normalizedPath)) {
            this.database.prepare("UPDATE chats SET worktree_path = ?, git_branch = COALESCE(?, git_branch) WHERE id = ?")
              .run(normalizedPath, worktreeOwner.branch ?? readWorktree(normalizedPath)?.branch ?? null, chat.id);
          }
        } else if (followed && known?.worktree && registeredProject?.id === known.projectId) {
          // CLI가 worktree에서 나와 원래 checkout으로 돌아왔다.
          this.database.prepare("UPDATE chats SET worktree_path = NULL WHERE id = ?").run(chat.id);
        }
        // Codex thread/revert처럼 같은 session_id를 가진 새 롤아웃 파일이 생성됐을 때,
        // 파일시스템 스캔 순서 때문에 이전(더 오래된) 롤아웃 파일이 최신 history_file을 덮어쓰지 않게 막는다.
        const existingFileRow = this.database.prepare("SELECT history_file FROM chats WHERE id = ?").get(chat.id) as { history_file: string | null } | undefined;
        if (existingFileRow?.history_file && existingFileRow.history_file !== session.historyFile && fs.existsSync(existingFileRow.history_file)) {
          try {
            const currentMtime = rolloutWrittenAt(existingFileRow.history_file);
            const candidateMtime = rolloutWrittenAt(session.historyFile);
            if (candidateMtime < currentMtime) return null;
          } catch {
            // stat 실패 시 일반 갱신으로 진행한다.
          }
        }
        // title_source가 'manual'(SessionManager.renameSession으로 사람이 직접 이름을 바꾼 경우)이면
        // 절대 덮어쓰지 않는다. 그 외(아직 아무도 안 바꾼 채팅 전부, 기존 행 포함 — NULL도 여기 해당)는
        // 매 동기화마다 그 시점 최선의 제목으로 계속 갱신한다.
        // 기록 파일이 실제로 놓인 계정이 그 채팅의 계정이다. 계정을 옮긴 뒤 새로 만들어진 세션도
        // 이 경로로 올바른 계정에 다시 붙는다.
        this.database.prepare(`
          UPDATE chats SET provider_session_id = ?, history_file = ?, account_id = ?,
            title = CASE WHEN title_source = 'manual' THEN title ELSE ? END,
            updated_at = ?, conversation_at = ?, status = CASE WHEN status = 'starting' THEN 'running' ELSE status END
          WHERE id = ?
        `).run(session.sessionId, session.historyFile, accountId, preferredTitle, session.updatedAt, conversationAt, chat.id);
        this.database.prepare("DELETE FROM chat_history_claims WHERE chat_id = ?").run(chat.id);
      } else {
        // 사용자가 정리한(active=0) 프로젝트의 세션은 다시 채팅으로 만들지 않는다. 이게 없으면 채팅을
        // 지워도 다음 스캔에서 같은 JSONL로 곧바로 재등록돼 정리가 유지되지 않는다(#47).
        if (registeredProject && !registeredProject.active) return null;
        const tmuxSuffix = crypto.createHash("sha256").update(`${session.provider}:${session.sessionId}`).digest("hex").slice(0, 16);
        // 이 INSERT 경로에 오는 건 MyAgent가 만든 적 없는 외부 CLI 세션뿐이다(웹에서 만든 채팅은
        // 이미 행이 있어 위 UPDATE 경로를 탄다). 사용자가 웹에서 띄우지 않은 세션까지 일반 목록에
        // 쌓이면 실제 채팅이 묻히므로(실측 #61: 목록 100건 중 77건이 이 경로로 등록된 것), 목록에서
        // 빠지는 origin으로 등록한다. 사용자가 웹에서 이 채팅에 프롬프트를 보내면 SessionManager가
        // 'user'로 승격해 다시 목록에 올린다.
        // origin에 CHECK(origin IN ('user','delegation')) 제약이 있어 'external' 같은 새 값을 쓰려면
        // 테이블 재생성이 필요하다. 운영 DB 재생성은 위험 대비 실익이 적어 기존 값을 재사용한다 —
        // 사람이 터미널에서 직접 띄운 세션도 함께 묶이지만, "웹에서 명시적으로 띄우지 않은 건 목록에
        // 보일 필요가 없다"는 판단이라 동작상 차이가 없다.
        // 예외: Windows와 macOS는 그 PC의 Claude 앱·Codex 앱 대화를 관리하는 게 목적이라 일반 목록에 보인다(#142, #145).
        const origin = this.config.showExternalChats ? "user" : "delegation";
        const result = this.database.prepare(`
          INSERT INTO chats(project_id, provider, account_id, provider_session_id, tmux_name, status, title, history_file, worktree_path, git_branch, created_at, updated_at, conversation_at, origin)
          VALUES (?, ?, ?, ?, ?, 'stopped', ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(project.id, session.provider, accountId, session.sessionId, `web_agent_manager_${tmuxSuffix}`, preferredTitle, session.historyFile,
          worktreeOwner ? normalizedPath : projectless?.workspace ?? null, worktreeOwner?.branch ?? null, session.createdAt, session.updatedAt, conversationAt, origin);
        chat = { id: Number(result.lastInsertRowid) };
      }
      return { chatId: chat.id };
    });
    const persisted = transaction();
    // 정리된 프로젝트의 세션은 채팅을 만들지 않았으므로 이후 갱신·알림도 건너뛴다.
    if (!persisted) return null;
    const { chatId } = persisted;
    this.taskCommands?.observeHistoryMessages(chatId, session.messages);
    if (session.commandRun) this.commandRuns.set(chatId, session);
    const usageSnapshot = tokenUsageSnapshotForChat(this.database, chatId);
    if (usageSnapshot) this.tokenUsage?.recordSession(session, usageSnapshot);
    console.debug("[web-agent-manager:chat:server]", "history:updated", { at: new Date().toISOString(), chatId, provider: session.provider, messageCount: session.messages.length, turnEndedAt: session.turnEndedAt ?? null });
    this.realtime.broadcast("history_updated", { chatId });
    // JSONL 자체에 기록된 모델명이 있으면 그걸로 갱신한다. 터미널 시작 배너 화면 파싱은 타이밍에 의존적이라
    // 한 번 놓치면 재시도가 없었는데, 이 값은 새 메시지가 기록될 때마다 갱신되어 훨씬 안정적으로 복구된다.
    if (session.model) {
      const current = this.database.prepare("SELECT model FROM chats WHERE id = ?").get(chatId) as { model: string | null } | undefined;
      if (current?.model !== session.model) {
        this.database.prepare("UPDATE chats SET model = ? WHERE id = ?").run(session.model, chatId);
        this.realtime.broadcast("chat_model", { chatId, model: session.model });
      }
    }
    const last = session.messages[session.messages.length - 1];
    const previousLastMessageId = this.lastSeenMessageId.get(chatId);
    // 직전 동기화(2초 간격) 이후 새로 쌓인 메시지 "전부"를 본다. 마지막 메시지 하나만 보면, 그 사이에
    // tool_call과 그 결과(tool_result)가 둘 다 빠르게 기록돼버린 경우(짧은 명령 하나만 실행한 턴 등)
    // 마지막으로 남는 건 tool_result뿐이라 중간의 tool_call이 통째로 스킵되어 작업중 표시가 한 번도
    // 안 뜨는 문제가 있었다.
    const previousIndex = previousLastMessageId !== undefined ? session.messages.findIndex((message) => message.id === previousLastMessageId) : -1;
    const newMessages = previousIndex >= 0 ? session.messages.slice(previousIndex + 1) : last ? [last] : [];
    if (last) this.lastSeenMessageId.set(chatId, last.id);
    const resumed = this.resumedChats.delete(chatId) && previousIndex >= 0;
    // 사용량 한도 등으로 assistant 메시지 없이 턴이 끝날 수도 있어, 새 메시지 유무와 별개로
    // 턴 종료 자체도 감지해야 "응답 생성 중" 표시가 영영 안 풀리는 문제를 막을 수 있다.
    // isTurnEnd는 "지금 턴이 끝나 있는가"(수준)다. 같은 종료 시각을 사이드카가 한 번 더 persist해도
    // 도구 결과로 busy를 다시 올리지 않는다. 같은 시각에 끝난 새 턴도 있으므로 알릴지는 결과 줄마다 정한다.
    const currentTurnComplete = !!session.turnEndedAt;
    const seenEnd = this.lastSeenTurnEnd.get(chatId) ?? null;
    const isTurnEndEdge = currentTurnComplete && seenEnd !== session.turnEndedAt;
    if (session.turnEndedAt) this.lastSeenTurnEnd.set(chatId, session.turnEndedAt);
    const limitNotice = adapter.id === "claude" ? newMessages.length ? pendingLimitNotice(newMessages, new Date()) : null
      : isTurnEndEdge && session.limitNotice && isLimitStillPending(session.limitNotice, session.turnEndedAt!, new Date()) ? session.limitNotice : null;
    if (limitNotice) this.onLimitNotice?.(chatId, limitNotice);
    // 완료 알림·작업중 표시 정책은 공급자별 기록 형식에 강하게 묶여 있어 어댑터가 판단한다.
    // HistorySynchronizer는 새 메시지와 턴 종료 여부만 계산해 전달한다.
    const decision = adapter.evaluateHistorySync({ session, last, newMessages, isTurnEnd: currentTurnComplete });
    const chatState = this.database.prepare("SELECT status, origin, busy FROM chats WHERE id = ?").get(chatId) as
      { status: string; origin: string; busy: number } | undefined;
    // 외부 JSONL을 자동 발견한 채팅은 실제 관리 tmux가 없어 stopped로 등록된다. 완료 레코드 없이
    // user 메시지만 남은 기록이더라도 실행 중인 터미널이 없으므로 busy를 올리지 않고 옛 값도 정리한다.
    // error도 같이 내린다. setStatus는 오류 시 busy를 내리지만 곧바로 여기서 다시 올려버려
    // `status='error' + busy=1`이 남았고, 그 조합에서는 사용자가 작업중 표시를 보면서도 전송이 계속
    // 실패해 스스로 복구할 방법이 없었다(실사용 보고, 2026-08-14 채팅 #257).
    const settled = adapter.evaluateHistorySync({ session, last, newMessages: [], isTurnEnd: currentTurnComplete }).clearBusy;
    const unfinished = Boolean(last && !settled && !INTERRUPTED_BY_USER.test(last.content));
    if (chatState?.status === "stopped" || chatState?.status === "error") {
      setChatBusy(this.database, this.realtime, chatId, false);
      // 답변이 끝나지 않은 채 멈춘 기록만 다른 앱에서 작업 중인지 따로 확인한다(#151).
      if (unfinished) this.openTurns.set(chatId, { adapter, file: session.historyFile, sessionId: session.sessionId });
      else this.openTurns.delete(chatId);
    } else {
      if (decision.markBusy) setChatBusy(this.database, this.realtime, chatId, true);
      // 켤 때는 여러 턴을 한꺼번에 읽으므로, 앞 턴이 끝났다고 지금 하는 일까지 쉬는 것으로 보지 않는다.
      if (decision.clearBusy && (settled || !resumed)) setChatBusy(this.database, this.realtime, chatId, false);
    }
    // Claude가 턴을 끝냈다면 훅 요청에도 더 이상 응답을 기다리지 않으므로 유실된 HTTP 대기를 정리한다.
    if (adapter.id === "claude" && decision.notifyCompletion) {
      this.approvals.closeCompletedClaudeApprovals(chatId, "Claude 응답이 완료되어 자동으로 정리되었습니다.");
    }
    this.backgroundByChat.set(chatId, { adapter, file: session.historyFile, tasks: session.backgroundTasks ?? [], endedAt: session.backgroundEndedAt ?? null, commands: session.backgroundCommands ?? [], sessionId: session.sessionId });
    // 새로 읽은 기록에서 끝난 턴을 모두 적고, 방금 끝난 것마다 알릴지 정한다(#400). 그사이 다음 턴이 시작됐어도 앞 턴의 끝을 잃지 않는다.
    const ends = recordTurnEnds(this.database, { id: chatId, provider: adapter.id }, session, previousIndex >= 0 ? previousIndex + 1 : Math.max(0, session.messages.length - 1), previousIndex >= 0 ? seenEnd : undefined);
    const latest = ends.find((end) => end.next_asked_at === null);
    // 세션에 남은 끝이 이미 본 것이면 지난 턴의 것이다. 같은 시각에 끝난 새 턴은 새로 읽은 글이 있다.
    const turnEdge = decision.notifyCompletion && latest?.notice === null && (!session.turnEndedAt || isTurnEndEdge || newMessages.length > 0);
    // 다음 질문이 이어진 턴은 지난번에 읽은 뒤에 끝난 것만 들어 있다. 켤 때는 지난번에 읽은 자리를 찾은 채팅만 알린다.
    for (const end of ends) if (end !== latest || turnEdge) this.decideNotice(chatId, session, end, notifyCompletion || resumed, chatState?.origin ?? "user");
    // WAM이 켜지 않은 대화의 답변이 방금 끝났으면 '앱 완료'로 보여준다(#197). WAM이 막 끈 채팅은 뺀다.
    if (turnEdge && latest?.outcome === "answer" && notifyCompletion && chatState?.status === "stopped" && last
      && Date.now() > (this.lastManagedAt.get(chatId) ?? 0) + EXTERNAL_STOP_GRACE_MS) {
      const doneAt = new Date().toISOString();
      this.database.prepare("UPDATE chats SET external_busy = 0, external_done_at = ? WHERE id = ?").run(doneAt, chatId);
      this.realtime.broadcast("chat_external_busy", { chatId, busy: false, doneAt });
    }
    // 시작 스캔의 과거 턴과 종료된 외부 채팅은 훅 대조 대상이 아니므로 실시간 주기의 실행 중 채팅만 센다.
    if (turnEdge && notifyCompletion && chatState && chatState.status !== "stopped") this.hookObserver?.recordPollingTurnEnd(adapter.id, chatId);
    return { chatId, unfinished };
  }

  // 끄면 함께 사라질 서브 에이전트나 뒤에서 도는 명령이 이 채팅에 있는지 본다(#267).
  hasChatBackgroundWork(chatId: number): boolean {
    return this.activeBackgroundTasks(chatId).length > 0 || Boolean(this.backgroundCommands()[chatId]?.length);
  }

  // 답변이 끝난 뒤에도 서브 에이전트가 도는 채팅이 하나라도 있는지 알려준다. 자동 업데이트가 재시작을 미루는 데 쓴다(#118).
  hasBackgroundWork(): boolean {
    return [...this.backgroundByChat.keys()].some((chatId) => this.activeBackgroundTasks(chatId).length > 0);
  }

  // 화면에 보여줄, 채팅별로 뒤에서 도는 명령을 돌려준다. 꺼진 채팅과 CLI가 다시 켜지기 전에 띄운 명령은 뺀다(#137).
  backgroundCommands(): Record<number, HistoryBackgroundCommand[]> {
    const running = this.database.prepare("SELECT id FROM chats WHERE status = 'running'").all() as Array<{ id: number }>;
    const byChat: Record<number, HistoryBackgroundCommand[]> = {};
    for (const { id } of running) {
      const background = this.backgroundByChat.get(id);
      if (!background?.commands.length || background.adapter.hasRunningBackgroundWork?.(background.file) === false) continue;
      const cliStartedAt = background.adapter.cliStartedAt?.(background.file, background.sessionId) ?? 0;
      const commands = background.commands.filter((command) => Date.parse(command.startedAt) >= cliStartedAt);
      if (commands.length) byChat[id] = commands;
    }
    return byChat;
  }

  // 채팅이 켜져 있고 한도를 넘지 않은, 뒤에서 도는 작업만 돌려준다. CLI가 꺼지면 작업도 함께 사라진다.
  private activeBackgroundTasks(chatId: number): HistoryBackgroundTask[] {
    const background = this.backgroundByChat.get(chatId);
    if (!background?.tasks.length) return [];
    const chat = this.database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId) as { status: string } | undefined;
    if (chat?.status !== "running") return [];
    // 종료 기록을 남기지 않고 사라진 작업은 공급자가 알려주는 실시간 값으로 걸러낸다.
    if (background.adapter.hasRunningBackgroundWork?.(background.file) === false) return [];
    return background.tasks.filter((task) => Date.now() - Date.parse(task.startedAt) < BACKGROUND_HOLD_MS);
  }

  // 끝난 턴의 완료를 알릴지 정해 표에 적는다. 위임 채팅은 알리지 않고, 부모는 미완료 위임이나 뒤에서 도는 작업이 있으면 미룬다.
  // 목표 반복, 과제, 취약점 고치기를 하는 동안에는 단계마다 알리지 않고 답이 필요하거나 끝났을 때 알린다(#164, #211, #403).
  private decideNotice(chatId: number, session: HistorySession, end: TurnResult, notifyCompletion: boolean, origin: string): void {
    if (end.notice !== null) return;
    let held: HeldFor | null = null; let wanted = false;
    // 사용자가 멈춘 턴은 끝난 일이 아니고, 한도로 멈춘 턴은 한도 알림이 따로 간다.
    if (origin !== "delegation" && (end.outcome === "answer" || end.outcome === "error") && !runningLoop(this.database, chatId)) {
      const open = listOpenSourceDelegations(this.database, chatId);
      const relevant = notifyCompletion ? open : open.filter((row) => delegationBelongsToTurn(row.created_at, end.ended_at));
      const background = this.activeBackgroundTasks(chatId).length > 0;
      if (relevant.length || background) held = { delegationIds: relevant.map((row) => row.id), background };
      // 자식 채팅의 질문에 에이전트가 답하고 끝난 턴은 사용자가 할 일이 없다. 답하지 않은 질문이 남았으면 알린다(#257).
      wanted = held !== null || (notifyCompletion && !this.answeredChildQuestion(session, end));
    }
    this.database.prepare("UPDATE turn_results SET notice = ?, held_for = ? WHERE chat_id = ? AND ended_at = ? AND notice IS NULL").run(wanted ? "wanted" : "none", held && JSON.stringify(held), chatId, end.ended_at);
  }

  // 그 턴에서 받은 말이 자식 채팅의 질문이고 이미 답했으면 true다.
  private answeredChildQuestion(session: HistorySession, end: TurnResult): boolean {
    const asked = session.messages.find((message) => matchesQuestion(message, end))?.content.trim() ?? "";
    const id = /^\[WAM 위임\] .*자식 채팅 #\d+.*질문하고 답을 기다립니다/.test(asked) ? asked.match(/questionId: ([0-9a-f-]{36})/)?.[1] : undefined;
    return Boolean(id) && !this.database.prepare("SELECT 1 FROM delegation_questions WHERE id = ? AND status = 'open' UNION ALL SELECT 1 FROM remote_delegations WHERE question_id = ?").get(id, id);
  }

  // 무엇으로 끝났는지 확정된 턴의 완료를 턴마다 한 번 알린다. 미뤄 둔 것은 위임과 뒤에서 돌던 작업이 모두 끝나고 부모도 한가할 때 보낸다.
  private sendCompletions(): void {
    const rows = this.database.prepare("SELECT * FROM turn_results WHERE notice = 'wanted' AND state <> 'checking' ORDER BY ended_at").all() as TurnResult[];
    for (const row of rows) {
      const held = row.held_for ? JSON.parse(row.held_for) as HeldFor : null;
      let notice: "sent" | "none" = row.state === "answer" || row.state === "error" ? "sent" : "none";
      if (held && notice === "sent") {
        // 미루는 사이 다음 턴이 끝났으면 그 턴이 대신 알리고, 다음 턴이 멈췄으면 보내지 않는다.
        const newer = this.database.prepare("SELECT state, notice FROM turn_results WHERE chat_id = ? AND ended_at > ? ORDER BY ended_at DESC LIMIT 1").get(row.chat_id, row.ended_at) as Pick<TurnResult, "state" | "notice"> | undefined;
        if (newer?.state === "limit" || newer?.state === "stopped" || newer?.notice === "sent" || (newer?.notice === "wanted" && newer.state !== "checking")) notice = "none";
        else if (newer?.state === "checking" || this.stillWorking(row.chat_id, held)) continue;
      }
      // 보내는 사이 서버가 꺼져도 두 번 알리지 않게 먼저 적는다.
      if (!this.database.prepare("UPDATE turn_results SET notice = ? WHERE chat_id = ? AND ended_at = ? AND notice = 'wanted'").run(notice, row.chat_id, row.ended_at).changes) continue;
      if (notice === "sent") this.emitCompletion(row, held);
    }
  }

  // 미뤄 둔 완료 알림을 아직 보내면 안 되는지 본다.
  private stillWorking(chatId: number, held: HeldFor): boolean {
    if (listOpenSourceDelegations(this.database, chatId).length) return true;
    if ((this.database.prepare("SELECT busy FROM chats WHERE id = ?").get(chatId) as { busy: number }).busy === 1) return true;
    if (this.activeBackgroundTasks(chatId).length) return true;
    const endedAt = this.backgroundByChat.get(chatId)?.endedAt;
    return Boolean(held.background && endedAt && Date.now() - Date.parse(endedAt) < BACKGROUND_FOLLOW_UP_MS);
  }

  // 보류했던 위임 ID 가운데 실패로 끝난 건수를 센다.
  private failureSummary(delegationIds: string[]): { total: number; failed: number } {
    if (!delegationIds.length) return { total: 0, failed: 0 };
    const placeholders = delegationIds.map(() => "?").join(",");
    const row = this.database.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM delegations WHERE id IN (${placeholders})
    `).get(...delegationIds) as { total: number; failed: number | null };
    return { total: row.total, failed: row.failed ?? 0 };
  }

  // 푸시·ntfy와 브라우저용 task_completed 이벤트를 함께 보낸다. 오류로 끝난 턴이면 답 대신 그 이유를 넣는다(#400).
  private emitCompletion(end: TurnResult, held: HeldFor | null): void {
    const chatId = end.chat_id; const failed = end.state === "error";
    // 사용자가 바꾼 채팅 제목이 있으면 그것을 쓴다.
    const chat = this.database.prepare("SELECT c.provider, c.provider_session_id AS sessionId, c.title, c.history_file AS historyFile, COALESCE(c.worktree_path, p.path) AS cwd FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?")
      .get(chatId) as { provider: Provider; sessionId: string | null; title: string | null; historyFile: string | null; cwd: string };
    const excerpt = failed ? shorten(end.detail ?? "") : completionExcerpt(this.turnMessages(chat, end));
    const lines = [
      failed ? `AI 작업이 오류로 끝났습니다. ${excerpt}` : "AI 작업이 완료되었습니다.",
      `공급자: ${chat.provider}`,
      `프로젝트: ${path.basename(chat.cwd)}`,
    ];
    const summary = this.failureSummary(held?.delegationIds ?? []);
    if (summary.failed > 0) {
      lines.push(`위임 작업 ${summary.total}건 중 ${summary.failed}건이 실패했습니다.`);
    }
    const running = held?.background ? this.backgroundByChat.get(chatId)?.tasks.length ?? 0 : 0;
    if (running) lines.push(`뒤에서 ${running}개 작업이 계속 돌고 있습니다.`);
    lines.push(`${this.config.publicUrl}/?chat=${chatId}`);
    const provider = PROVIDER_LABELS[chat.provider] ?? chat.provider;
    const push = {
      title: `#${chatId} · ${chat.title || "제목 없음"}`,
      body: `${provider}${summary.failed > 0 ? ` · 위임 ${summary.failed}건 실패` : ""} · ${failed ? "오류로 끝남: " : ""}${excerpt || "작업이 완료되었습니다."}`,
      chatId,
    };
    void this.notifications.notify(`completed:${chat.provider}:${chat.sessionId}:${end.ended_at}`, failed ? "task_failed" : "task_completed", lines.join("\n"), { push });
    // chat_busy:false는 도구 호출 사이 턴 종료 등 완료가 아닌 경우에도 뜨므로, 브라우저 알림은 실제
    // 완료(decision.notifyCompletion)에만 반응하도록 별도 이벤트로 분리해 보낸다.
    this.realtime.broadcast(failed ? "task_failed" : "task_completed", { chatId, provider: chat.provider, title: chat.title });
  }

  // 되감기로 사라진 질문에는 다른 턴의 답을 붙이지 않는다.
  private turnMessages(chat: { provider: Provider; historyFile: string | null }, end: TurnResult): HistorySession["messages"] {
    const adapter = this.adapters.find((item) => item.id === chat.provider);
    const messages = adapter && chat.historyFile ? this.historyCache.get(adapter, chat.historyFile)?.messages ?? [] : [];
    const asked = messages.findIndex((message) => matchesQuestion(message, end));
    if (asked < 0 && end.question_id !== null) return [];
    const next = messages.findIndex((message, index) => index > asked && isUserTurn(message));
    return asked < 0 ? messages : messages.slice(asked + 1, next < 0 ? undefined : next);
  }
}
