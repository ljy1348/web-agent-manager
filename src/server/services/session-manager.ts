import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as pty from "node-pty";
import type { IPty } from "node-pty";
import { configuredExecutable } from "../core/windows-command";
import { chatConversations, type AppDatabase } from "../core/database";
import type { GitWorkspaceService } from "./git-workspaces";
import { canResumeSession } from "./session-companions";
import type { ApprovalHint, ProviderAdapter, ProviderLaunch, QuestionStep, TmuxIO } from "../providers/provider";
import { currentRolloutFile } from "../providers/codex-rollout-file";
import type { AuthUser, ChatRecord, CliQueueState, Provider } from "../../shared/types";
import type { CliPromptAutomation } from "./cli-prompt-automation";
import { startupBlockerMessage } from "../providers/startup-screen";
import type { RealtimeHub } from "./realtime";
import type { ApprovalService, PlanReview, TerminalPrompt } from "./approval";
import type { Notifier } from "./notifier";
import type { AgentAccountService } from "./agent-accounts";
import type { CredentialVault } from "./credential-vault";
import { writeAudit } from "../core/audit";
import type { OpenElsewhere } from "../../shared/cross-session";
import { canonicalPath, stripAnsi } from "../core/security";
import { setChatBusy } from "../core/chat-busy";
import { createLogger } from "../core/logger";
import { promptsMatch } from "../core/prompt-match";
import { AGY_QUEUE_SENDING } from "../providers/cli-queue";
import { pastePromptToTmux, sendTmuxDown, sendTmuxEnter, sendTmuxEscape, sendTmuxKey, sendTmuxBackspace, sendTmuxAgySendNow, sendTmuxClaudeSendNow, sendTmuxLeft, sendTmuxRight, sendTmuxShiftTab, sendTmuxText, scrollTmuxHistory, exitTmuxCopyMode, resizeTmuxWindow, startTmuxSession, exactTmuxTarget as exactTmuxWindowTarget } from "./tmux-input";
import { isResumeCancelled, parseLimitResetTime } from "./rate-limit-resume";
import { noteLimitSeen } from "./turn-results";
import { maskSecrets } from "./shared-memory";
import { TerminalScreen } from "./terminal-screen";
import { prepareChatPrompt } from "./chat-prompt";
import { chatCallerArgs, type ChatCallerRegistry } from "./chat-caller";
import { isWriteInOption, promptCommandKind } from "../../shared/prompt-input";
import { promptCharacterCount } from "../../shared/chat-prompt";
import { PromptDeliveryUnknownError } from "./prompt-delivery";
import { CodexStructuredPreDeliveryError, type CodexStructuredTransportService } from "./codex-structured-transport";
import { projectProfileLaunch } from "./project-profile-launch";
import { directTerminalExists, getDirectTerminal, killDirectTerminal, spawnDirectTerminal, usesDirectTerminals } from "./direct-terminal";
import { launchModelLabel, modelLaunchArgs, resolveLaunchModel, type LaunchModel } from "./launch-model";
import { TextError, errorValue } from "../core/text-error";
import { phrase, plainText, type LocalizedText, type Message } from "../../shared/i18n";

// 가로 열 수를 바꾸면 이미 찍힌 tmux 스크롤백이 새 폭으로 다시 감기지 않아 한글·긴 줄이 깨질 수 있다.
// 따라서 256열은 고정하고, 줄바꿈에 영향을 주지 않는 세로 행 수만 웹 패널 높이에 맞춰 동기화한다.
const DEFAULT_COLS = 256;
const DEFAULT_ROWS = 36;
const MIN_ROWS = 12;
const MAX_ROWS = 120;

interface ManagedTerminal {
  pty: IPty;
  screen?: TerminalScreen;
  buffer: string;
  approvalFingerprint: string | null;
  approvalCandidateFingerprint: string | null;
  approvalVerifyTimer?: NodeJS.Timeout;
  autoApprovedFingerprint?: string | null;
  autoApprovedAt?: number;
  autoApproveRetryCount?: number;
  autoApproveRecheckTimer?: NodeJS.Timeout;
  tmuxName: string;
  rows: number;
  busyPollTimer?: NodeJS.Timeout;
  stateScanTimer?: NodeJS.Timeout;
  lastStateScanAt?: number;
  readySince?: number;
  copyMode?: boolean;
  promptSuggestion?: string | null;
}

const TERMINAL_SCROLL_MAX_LINES = 200;
const TERMINAL_STATE_SCAN_THROTTLE_MS = 500;
const TERMINAL_STATE_IDLE_POLL_MS = 5_000;
// 기록 보기를 끝낸 뒤 tmux가 현재 화면을 다시 그려 서버 화면에 반영될 때까지 기다리는 시간.
const COPY_MODE_REDRAW_MS = 200;
// 자동 승인 키 전송 뒤에도 동일한 실행 권한 프롬프트가 화면에 남아 있으면(직전과 같은 명령이 연속
// 등장해 !hint 프레임을 놓쳤거나 TUI 전환 중 키가 씹힌 경우) 이 시간 뒤 제한 횟수 안에서 재시도한다.
const AUTO_APPROVE_STALE_RETRY_MS = 3_000;
const AUTO_APPROVE_MAX_RETRIES = 3;
// 웹 질문을 막 제출한 직후 CLI가 끝나면 history-sync의 다음 전체 발견(30초)보다 종료 이벤트가 먼저
// 올 수 있다. 그 채팅만 한 주기 기다렸다가 실제 기록이 붙었는지 재확인한다.
const EMPTY_CHAT_ACTIVITY_GRACE_MS = 35_000;
// 화면에서 분기하는 동안만 쓰는 임시 세션 ID 머리말과, 새 대화를 기다리는 시간(실측 0.5초 안, #231).
const FORK_PENDING = "fork-pending:";
const FORK_CONFIRM_MS = 10_000;
// 같은 판정 결과에서 스피너·경과 시간만 바뀌는 화면은 이 간격보다 자주 상세 로그를 남기지 않는다.
// debug 운영에서 0.5초마다 화면 전체가 직렬화되어 서버 힙과 로그 파일이 함께 커진 실측을 막는다.
const TERMINAL_STATE_LOG_INTERVAL_MS = 30_000;

interface ChatWithProject extends ChatRecord {
  project_path: string;
  workspace_path: string;
  preset_config_json: string | null;
}

interface PromptHistoryBaseline {
  file: string;
  userMessageIds: Set<string>;
  observedMtimeMs: number;
  observedSize: number;
}

export interface PromptDispatchOptions {
  // 원장에 접수된 명령은 확인 실패 시 초안을 지우거나 Enter를 반복하지 않는다. 외부 CLI가 멱등 키를
  // 받지 않으므로 불확실한 전달을 재시도하는 대신 상위 서비스가 delivery_unknown으로 보존한다.
  trackedDelivery?: boolean;
  // 사용자가 직접 쓴 글을 나중에 보내는 경우(예약)다. 에이전트가 만든 글과 달리 셸 명령도 허용한다.
  userAuthored?: boolean;
  // task ledger command ID를 app-server clientUserMessageId와 영속 ACK에 그대로 결합한다.
  commandId?: string;
  // 앞선 입력과 CLI가 준비되기를 기다린 뒤, 넣기 직전에 아직 보내도 되는지 본다. 그사이 취소한 일의 글은 넣지 않는다.
  allowed?: () => boolean;
  // 사용자가 직접 쓴 글이면 쓴 때(밀리초). PR 의견이나 이어받기처럼 WAM이 사용자 이름으로 대신 넣은 글에는 주지 않는다.
  writtenAt?: number;
}
// 기다리는 사이 취소돼 넣지 않은 글
class PromptCancelledError extends Error { constructor() { super(phrase("그사이 멈춘 작업이라 보내지 않았습니다.")); } }

export interface PromptDeliveryContext {
  adapter: "tui" | "codex_app_server";
  evidenceType: "tui_submission_confirmation" | "provider_turn_ack";
  supportsQueue: boolean;
}

// 사용자가 터미널 모드에서 수동 보존하는 단일 시점의 화면·판정 증거다. 화면과 판정을 따로 읽으면
// 그 사이 TUI가 바뀌어 다시 모순이 생길 수 있으므로 같은 snapshot 문자열에서 모두 계산한다.
export interface TerminalDiagnosticSnapshot {
  schemaVersion: 1;
  capturedAt: string;
  serverPid: number;
  chat: {
    id: number;
    projectId: number;
    provider: Provider;
    title: string;
    status: ChatRecord["status"];
    busy: boolean;
    lastError: string | null;
    tmuxName: string;
    providerSessionId: string | null;
    historyFile: string | null;
  };
  terminal: { attached: true; rows: number; copyMode: boolean };
  classification: {
    isBusy: boolean;
    isReady: boolean;
    promptDraft: string | null;
    approval: { requestType: string; summary: string } | null;
    permissionMode: string | null;
  };
  pendingApprovals: Array<{ id: string; requestType: string; status: string; createdAt: string }>;
  screen: string;
}

// 실행 권한은 선택지 앞의 명령까지 비교해 긴 요청도 서로 구분한다.
function approvalFingerprint(hint: ApprovalHint): string {
  // 제목이 같은 계획도 내용이 바뀌면 새 요청으로 본다(#116).
  if (hint.requestType === "plan_sidebar_review") return `${hint.requestType}:${hint.plan ?? hint.summary}`;
  // 질문 카드도 선택지가 길면 뒤쪽 500자에 질문이 남지 않아 전체를 비교한다(#227).
  return hint.requestType + ":" + (hint.executionPermission || hint.options ? hint.summary : hint.summary.slice(-500));
}

// 꺼진 CLI의 마지막 화면을 오류 문구에 넣을 만큼 줄인다. tmux가 끝나며 남기는 안내는 이유가 아니라서 뺀다(#314).
export function exitReason(screen: string): string {
  const lines = maskSecrets(screen).split("\n").map((line) => line.trim());
  return lines.filter((line) => line && !/^\[(?:exited|lost server|server exited).*\]$|^(?:can't find session|no server running|no sessions)/.test(line)).slice(-8).join(" / ").slice(0, 500);
}

// 스스로 꺼진 CLI를 사용자에게 알리는 문구.
function exitMessage(label: string, reason: string): LocalizedText {
  return reason ? phrase("{name}가 꺼졌습니다. 마지막 화면: {reason}", { name: label, reason }) : phrase("{name}가 꺼졌습니다. 화면에 남긴 글이 없습니다.", { name: label });
}

type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

// 남은 초안을 지우는 최대 반복 횟수. 두 번째부터 200·400·800…자를 지워 6,000자가 넘는 초안까지 비운다.
// 사용자가 기다리는 동안 CLI 대기열이 바뀌었는지 보는 간격(#191).
const CLI_QUEUE_POLL_MS = 60;
const DRAFT_CLEAR_PASSES = 6;
// 붙여 넣은 글이 입력창에 보이기를 기다리는 시간. 막 켜진 CLI는 1초 가까이 늦게 그리기도 해 더 오래 기다린다(#194).
const PASTE_VISIBLE_MS = 800;
const PASTE_VISIBLE_AFTER_OPEN_MS = 10_000;

// 선택 창이 이만큼 계속 떠 있으면 사용자가 골라야 하는 창으로 본다. 잠깐 스치는 화면은 넘긴다.
const CLI_MENU_NOTICE_MS = 1_500;

// 화면이 사용자의 선택을 기다리면 그 내용을 준다. 고를 것 없이 남아 있는 한도 안내는 입력을 막지 않는다(#362).
function waitingMenu(adapter: ProviderAdapter, screen: string): ApprovalHint | null {
  const hint = adapter.detectApproval(screen);
  return hint?.requestType === "session_limit_notice" ? null : hint;
}

// 화면에 입력창이 있는지(초안이 남아 있어도 포함) 확인한다. 판정을 제공하지 않는 공급자는 false를 돌려
// 기존 isReady 경로만 쓰게 한다.
function hasPromptBox(adapter: ProviderAdapter, screen: string): boolean {
  return adapter.readPromptDraft ? adapter.readPromptDraft(screen) !== null : false;
}

// 기록 파일의 변경 여부를 비교할 수 있게 수정 시각·크기를 한 문자열로 돌려준다. 파일이 없으면 null.
function historyFileState(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

// tmux는 기본이 prefix 매칭이라 chat_1이 chat_10을 칠 수 있어, 정확 이름만 고른다.
function exactTmuxTarget(name: string): string {
  return `=${name}`;
}

// tmux가 지정 세션을 보유하고 있는지 확인한다. prefix 매칭으로 다른 채팅을 건드리지 않게 정확 이름을 쓴다.
function tmuxExists(name: string): boolean {
  // 직접 PTY 모드(Windows 노드, #144)는 tmux가 없으므로 등록부만 본다.
  if (directTerminalExists(name)) return true;
  if (usesDirectTerminals()) return false;
  return spawnSync("tmux", ["has-session", "-t", exactTmuxTarget(name)], { stdio: "ignore" }).status === 0;
}

// 채팅별 tmux와 PTY 연결을 생성·복구·종료한다.
// TODO(임시 상세 로그): 상태 판정 오류 추적용. 문제가 안정화되면 호출부와 함께 제거하거나 레벨을 낮춘다.
const stateLog = createLogger("state-check");
// tmux 클라이언트 연결·창 크기 조정 실패 경고용(상시 로그).
const terminalLog = createLogger("terminal");

export class SessionManager {
  private cliPrompts?: Pick<CliPromptAutomation, "shouldAutoResolve" | "autoDecision" | "requestUpdate">;
  // 원문 화면을 보관하면 채팅 수·화면 크기만큼 힙을 계속 붙드므로 짧은 해시와 판정만 기억한다.
  private lastStateLog = new Map<string, { fingerprint: string; result: string; loggedAt: number }>();

  // 상태 판정의 실제 입력(터미널 스냅샷)과 출력(판정 결과)을 그대로 로그에 남긴다.
  private logStateCheck(kind: string, chatId: number, snapshot: string, result: unknown): void {
    const key = `${kind}:${chatId}`;
    const resultText = JSON.stringify(result) ?? "";
    const fingerprint = crypto.createHash("sha256").update(snapshot).update("\u0000").update(resultText).digest("base64url");
    const previous = this.lastStateLog.get(key);
    if (previous?.fingerprint === fingerprint) return;
    const now = Date.now();
    if (previous?.result === resultText && now - previous.loggedAt < TERMINAL_STATE_LOG_INTERVAL_MS) return;
    this.lastStateLog.set(key, { fingerprint, result: resultText, loggedAt: now });
    stateLog.debug(kind, { chatId, out: result, in: snapshot });
  }

  // 종료된 채팅의 판정·프롬프트 캐시를 남기지 않는다. 서버가 오래 떠 있어도 과거 채팅 수에 비례해
  // 메모리가 늘어나지 않아야 한다.
  private clearChatCaches(chatId: number): void {
    for (const key of this.lastStateLog.keys()) if (key.endsWith(`:${chatId}`)) this.lastStateLog.delete(key);
    this.inputQueues.delete(chatId);
    this.lastPromptText.delete(chatId);
    this.slashCommands.delete(chatId);
    this.promptSubmittedAt.delete(chatId);
    this.promptPastingChats.delete(chatId);
    this.exits.delete(chatId);
  }

  private readonly launchModels = new Map<number, LaunchModel>();
  private readonly terminals = new Map<number, ManagedTerminal>();
  private closed = false;
  // 스스로 꺼진 CLI가 남긴 이유. 마지막 출력까지 읽으면 채워진다. 빈 채팅은 바로 지워지므로 채팅 상태와 따로 둔다(#314).
  private readonly exits = new Map<number, Promise<string>>();
  private readonly adapters: Map<Provider, ProviderAdapter>;
  private readonly inputQueues = new Map<number, Promise<unknown>>();
  private readonly cliQueueHolds = new Map<number, number>();
  private readonly openedElsewhere = new WeakMap<object, OpenElsewhere>();
  private readonly emptyExitCleanupTimers = new Map<number, NodeJS.Timeout>();
  // 중단 시 Claude가 자기 입력창에 복구해두는 텍스트를 정확한 길이만큼 Backspace로 지우기 위해 기억해둔다.
  private readonly lastPromptText = new Map<number, string>();
  // 채팅별 마지막 UserPromptSubmit 훅 도착 시각. 전송 확인의 제출 증거다(#98).
  private readonly promptSubmittedAt = new Map<number, number>();
  // 마지막으로 보낸 입력이 슬래시 명령인 채팅. `/status`처럼 창이 열리는 명령은 작업도 대기도 아닌 화면이 남아
  // busy가 풀리지 않고 다음 입력도 막히므로, 창으로 볼 근거로 쓴다. clearBusy는 이 명령이
  // busy를 켠 경우만 true이고, worked는 명령 뒤 작업 화면을 본 적이 있다는 뜻이다(#107).
  private readonly slashCommands = new Map<number, { sentAt: number; clearBusy: boolean; worked: boolean }>();
  // 붙여넣기~Enter 직전 구간에 자동 승인 키("1" 등)가 끼어들지 않도록 보호하는 채팅 집합.
  private readonly promptPastingChats = new Set<number>();
  // 보고 있는 화면이 원하는 줄 수. 터미널이 나중에 붙거나 CLI를 다시 켜도 이 크기로 시작한다(#358).
  private readonly viewRows = new Map<number, number>();

  private sharedMemory?: { launchArgs(provider: Provider, projectId: number, chatId: number): string[] };
  private interruptListener?: (chatId: number) => void;
  private beforePrompt?: (chatId: number) => void;
  private callers?: Pick<ChatCallerRegistry, "environment">;
  private taskFolders?: Pick<GitWorkspaceService, "ownsTaskFolder">;

  constructor(
    private readonly database: AppDatabase,
    adapters: ProviderAdapter[],
    private readonly realtime: RealtimeHub,
    private readonly approvals: ApprovalService,
    private readonly notifications: Notifier,
    private readonly accounts: AgentAccountService,
    private readonly credentialVault?: Pick<CredentialVault, "withMcpEnvironment">,
    private readonly structuredTransport?: Pick<CodexStructuredTransportService, "claimOrOwn" | "owns" | "ownsForSend" | "start" | "send" | "interrupt" | "stop" | "close" | "state" | "acknowledge">,
  ) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    approvals.setTerminalDecisionHandler((chatId, decision, requestType, answer) => this.applyTerminalApproval(chatId, decision, requestType, answer));
    approvals.setTerminalLiveCheckHandler((chatId, requestType) => this.isTerminalApprovalLive(chatId, requestType), (chatId) => this.readPlanReview(chatId),
      (chatId) => this.readTerminalPrompt(chatId));
    realtime.setTerminalHandlers(
      (chatId, data, user) => this.writeTerminal(chatId, data, user),
      (chatId, _user, rows) => rows === undefined ? this.refreshTerminal(chatId) : this.resizeTerminal(chatId, rows),
      (chatId, lines) => this.scrollTerminal(chatId, lines),
      (chatId, rows) => this.resizeTerminal(chatId, rows),
      (chatId) => this.releaseTerminalView(chatId),
    );
  }

  // 시작 훅으로 공용 기억을 받지 못하는 공급자에 넘길 실행 인자를 연결한다(#165).
  // 하던 일을 멈춘 뒤 알릴 곳을 등록한다.
  setInterruptListener(listener: (chatId: number) => void): void { this.interruptListener = listener; }
  // 새 글을 넣기 직전에 부를 곳을 등록한다. 넣고 나면 세션에서 앞 턴의 끝을 읽을 수 없는 공급자가 있어 먼저 적어 둔다(#400).
  setBeforePrompt(listener: (chatId: number) => void): void { this.beforePrompt = listener; }

  setCallers(callers: Pick<ChatCallerRegistry, "environment">): void { this.callers = callers; }
  setSharedMemory(memory: { launchArgs(provider: Provider, projectId: number, chatId: number): string[] }): void { this.sharedMemory = memory; }

  // 권한 요청과 CLI 시작 화면에 관리자 자동 처리 정책을 연결한다.
  setCliPromptAutomation(automation: Pick<CliPromptAutomation, "shouldAutoResolve" | "autoDecision" | "requestUpdate">): void {
    this.cliPrompts = automation;
  }

  // WAM이 만들어 준 작업 폴더인지 알려 줄 곳을 연결한다. 없으면 폴더 신뢰는 늘 사람에게 묻는다(#170).
  setTaskFolders(folders: Pick<GitWorkspaceService, "ownsTaskFolder">): void { this.taskFolders = folders; }

  // 이 화면을 사람에게 묻지 않고 넘겨도 되는지 본다. WAM이 나눈 작업용으로 직접 만든 폴더는 원본과 같은 저장소라 신뢰 질문을 넘긴다(#170).
  private autoResolves(chatId: number, hint: { requestType: string; executionPermission?: boolean }): boolean {
    if (this.cliPrompts?.shouldAutoResolve(hint.requestType, hint.executionPermission)) return true;
    return hint.requestType === "trust_directory" && this.taskFolders?.ownsTaskFolder(chatId) === true;
  }

  // DB에 실행 중으로 남은 tmux 세션을 서버 시작 시 다시 연결한다.
  restore(): void {
    const chats = this.database.prepare(`
      SELECT c.*, p.path AS project_path, COALESCE(c.worktree_path, p.path) AS workspace_path
      FROM chats c JOIN projects p ON p.id = c.project_id
      WHERE c.status IN ('starting', 'running', 'resuming', 'error') AND c.delete_requested_at IS NULL
    `).all() as ChatWithProject[];
    for (const chat of chats) {
      // 오류로 남았어도 CLI가 살아 있으면 다시 연결한다. 꺼졌으면 이유를 볼 수 있게 그대로 둔다(#365).
      if (chat.status === "error") { if (tmuxExists(chat.tmux_name)) this.attach(chat); continue; }
      if (this.structuredTransport?.claimOrOwn(chat.id)) {
        void this.structuredTransport.start(chat.id).catch((error) => {
          if (error instanceof CodexStructuredPreDeliveryError) this.start(chat.id, Boolean(chat.provider_session_id));
        });
        continue;
      }
      if (tmuxExists(chat.tmux_name)) this.attach(chat);
      else this.setStatus(chat.id, "stopped", null);
    }
  }

  // 위임으로 만든 새 채팅의 실행 모델을 기억한다(#169). 서버가 살아 있는 동안 재시작해도 같은 모델로 띄운다.
  setLaunchModel(chatId: number, launch: LaunchModel): void {
    this.launchModels.set(chatId, launch);
  }

  // 새 채팅 또는 저장된 공급자 세션을 tmux에서 시작한다. 예약 ID만 있고 실제 기록이 없는 빈 채팅은
  // resume하면 CLI가 즉시 종료되므로, 기록을 검증한 뒤 새 세션으로 안전하게 되돌린다.
  // userConfirmed는 사용자가 화면에서 직접 시작했다는 뜻으로, 확인 필요로 잠긴 app-server 채팅을 이어서 쓰게 한다(#110).
  start(chatId: number, resume = false, userConfirmed = false): void {
    this.assertNotDeleting(chatId);
    let chat = this.getChat(chatId);
    // Claude 앱은 세션을 지우면 폴더도 지운다. 없는 폴더로 띄우면 엉뚱한 위치에서 새 대화가 시작되므로 먼저 알린다(#104).
    if (chat.workspace_path !== chat.project_path && !fs.existsSync(chat.workspace_path) && !this.terminals.has(chatId) && !tmuxExists(chat.tmux_name)) {
      throw new TextError("이 채팅의 작업 폴더가 없어 이어서 실행할 수 없습니다: {path}", { path: chat.workspace_path });
    }
    if (this.structuredTransport?.claimOrOwn(chatId)) {
      if (userConfirmed) this.structuredTransport.acknowledge(chatId);
      const structuredState = this.structuredTransport.state(chatId).state;
      if (["delivery_unknown", "error"].includes(structuredState)) {
        throw new TextError("Codex 구조화 전달 상태를 먼저 확인해야 세션을 시작할 수 있습니다.");
      }
      void this.structuredTransport.start(chatId).catch((error) => {
        // thread 연결 전 실패는 prompt가 전달될 수 없는 구간이라 TUI로 한 번 안전하게 되돌린다.
        if (error instanceof CodexStructuredPreDeliveryError) this.start(chatId, Boolean(this.getChat(chatId).provider_session_id));
      });
      return;
    }
    if (this.terminals.has(chatId)) return;
    if (tmuxExists(chat.tmux_name)) {
      this.attach(chat);
      return;
    }
    const adapter = this.adapters.get(chat.provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    let shouldResume = resume;
    if (shouldResume && !this.hasResumableHistory(chat, adapter)) {
      // history_file이 없거나 사라졌거나 내부 session ID가 다르면 이 ID로 resume할 근거가 없다.
      // 파일 자체는 삭제하지 않고 DB 연결만 끊어, 빈 채팅을 새 세션으로 다시 사용할 수 있게 한다.
      this.database.prepare("UPDATE chats SET provider_session_id = NULL, history_file = NULL, orchestration_notified_at = NULL WHERE id = ?").run(chatId);
      chat = this.getChat(chatId);
      shouldResume = false;
    }
    if (shouldResume && !chat.provider_session_id) throw new TextError("재개할 공급자 세션 ID가 없습니다.");
    const newSessionId = this.reserveNewSessionId(chat, adapter, shouldResume);
    let launch: ProviderLaunch;
    try {
      const profile = projectProfileLaunch(chat.preset_config_json, chat.workspace_path);
      const createdLaunch = adapter.createLaunch(chat.workspace_path, shouldResume ? chat.provider_session_id! : undefined, newSessionId, profile);
      // 위임으로 모델을 지정한 채팅은 그 모델·추론 강도 인자를 붙인다(#169). profile이 정한 모델이 있으면 그것이 우선이다.
      const launchModel = profile?.model || profile?.reasoningEffort ? undefined : this.launchModels.get(chatId);
      launch = launchModel ? { ...createdLaunch, args: [...createdLaunch.args, ...modelLaunchArgs(chat.provider, launchModel)] } : createdLaunch;
    } catch (error) {
      if (newSessionId) this.releaseUnusedSessionId(chatId, newSessionId);
      const message = error instanceof Error ? errorValue(error) : phrase("CLI 실행 정보를 만들지 못했습니다.");
      this.setStatus(chatId, "error", message);
      throw error;
    }
    // -x/-y를 안 주면 tmux가 클라이언트 없는 세션을 자체 기본 크기(보통 80x24)로 만든다. Claude는
    // --ax-screen-reader 모드에서 시작 시점의 폭으로 이미 그려둔 과거 스크롤백을 나중에 attach()가
    // 120x36으로 리사이즈해도 다시 그리지 않아, 그 사이에 출력된 내용(특히 폭 계산이 더 예민한 한글
    // 같은 wide 문자가 많은 줄)이 원본 터미널(xterm.js)에서 계단식으로 밀려 보이는 문제가 있었다.
    // attach()의 pty.spawn과 같은 크기로 처음부터 만들어 이 불일치 자체를 없앤다.
    // 채팅에 할당된 계정의 설정 디렉터리를 환경변수로 실어 보낸다. 환경변수는 tmux 세션을 만드는
    // 이 시점에만 적용되므로, 이미 떠 있는 세션의 계정을 바꾸려면 세션을 종료하고 다시 시작해야 한다.
    const account = this.accounts.resolveForChat(chat.provider, chat.account_id);
    this.launchTerminal(chat, launch, account, shouldResume ? "resuming" : "starting", newSessionId);
  }

  // 실행 중인 터미널이 연결돼 있는지 확인한다.
  isAttached(chatId: number): boolean {
    return this.terminals.has(chatId) || Boolean(this.structuredTransport?.owns(chatId));
  }

  // 기존 세션을 공급자 네이티브 분기 플래그(`--fork-session` / `codex fork`)로 새 tmux/PTY 세션에서 연다.
  startForked(chatId: number, sourceSessionId: string, newSessionId?: string): void | Promise<void> {
    const chat = this.getChat(chatId);
    if (this.terminals.has(chatId)) return;
    if (this.adapters.get(chat.provider)?.forkInTerminal) {
      const forked = this.forkInsideTerminal(chat, sourceSessionId);
      // 분기하는 동안 온 메시지는 끝난 뒤 새 대화에 보낸다.
      this.inputQueues.set(chatId, forked.catch(() => undefined));
      return forked;
    }
    if (tmuxExists(chat.tmux_name)) {
      this.attach(chat);
      return;
    }
    const adapter = this.adapters.get(chat.provider);
    if (!adapter?.createForkLaunch) throw new TextError("이 공급자는 CLI 대화 분기 실행을 지원하지 않습니다.");
    let launch: ProviderLaunch;
    try {
      const profile = projectProfileLaunch(chat.preset_config_json, chat.workspace_path);
      launch = adapter.createForkLaunch(chat.workspace_path, sourceSessionId, newSessionId, profile);
    } catch (error) {
      if (newSessionId) this.releaseUnusedSessionId(chatId, newSessionId);
      const message = error instanceof Error ? errorValue(error) : phrase("분기 CLI 실행 정보를 만들지 못했습니다.");
      this.setStatus(chatId, "error", message);
      throw error;
    }
    const account = this.accounts.resolveForChat(chat.provider, chat.account_id);
    this.launchTerminal(chat, launch, account, "starting", newSessionId);
  }

  // 원래 대화를 열어 CLI 분기 명령을 넣고, 새 대화가 확인된 뒤에만 채팅에 연결한다(#231).
  // 확인 전에는 화면이 아직 원래 대화이므로, 그동안 온 메시지가 원래 대화에 들어가지 않게 표시해 둔다.
  private async forkInsideTerminal(chat: ChatWithProject, sourceSessionId: string): Promise<void> {
    const adapter = this.getAdapter(chat.provider);
    const fork = adapter.forkInTerminal!;
    this.database.prepare("UPDATE chats SET provider_session_id = ? WHERE id = ?").run(`${FORK_PENDING}${chat.id}`, chat.id);
    try {
      const profile = projectProfileLaunch(chat.preset_config_json, chat.workspace_path);
      this.launchTerminal(chat, adapter.createLaunch(chat.workspace_path, sourceSessionId, undefined, profile), this.accounts.resolveForChat(chat.provider, chat.account_id), "starting");
      const terminal = await this.waitUntilReady(chat.id, chat.provider);
      const since = Date.now() - 1_000;
      pastePromptToTmux(terminal.tmuxName, fork.command);
      await new Promise((resolve) => setTimeout(resolve, adapter.promptQuirks?.pasteSubmitDelayMs ?? 120));
      sendTmuxEnter(terminal.tmuxName);
      const deadline = Date.now() + FORK_CONFIRM_MS;
      let created = fork.find(sourceSessionId, since);
      while (!created && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        created = fork.find(sourceSessionId, since);
      }
      if (!created) throw new TextError("{provider} CLI가 대화를 분기하지 않았습니다. 잠시 뒤 다시 시도해주세요.", { provider: adapter.displayLabel });
      this.database.prepare("UPDATE chats SET provider_session_id = ?, history_file = ? WHERE id = ?").run(created.sessionId, created.historyFile, chat.id);
      this.realtime.broadcast("history_updated", { chatId: chat.id });
    } catch (error) {
      if (this.terminals.has(chat.id) || tmuxExists(chat.tmux_name)) await this.stop(chat.id, null).catch(() => undefined);
      throw error;
    }
  }

  // Claude `/rewind` 또는 Antigravity `Esc×2` 네이티브 TUI 되감기 피커를 연다.
  async triggerRewindTui(chatId: number): Promise<"slash_rewind" | "double_escape"> {
    const chat = this.getChat(chatId);
    const adapter = this.getAdapter(chat.provider);
    if (!adapter.rewindTuiTrigger) throw new TextError("{provider}는 TUI 되감기 피커를 지원하지 않습니다.", { provider: adapter.displayLabel });
    if (chat.busy) throw new TextError("작업 중인 채팅은 완료되거나 중지한 뒤 되감을 수 있습니다.");
    if (!this.terminals.has(chatId)) {
      this.start(chatId, Boolean(chat.provider_session_id));
    }
    const terminal = await this.waitUntilReady(chatId, chat.provider);
    this.leaveCopyMode(terminal);
    await this.clearPromptDraft(chatId, adapter, terminal.tmuxName);
    if (adapter.rewindTuiTrigger === "slash_rewind") {
      pastePromptToTmux(terminal.tmuxName, "/rewind");
      await new Promise((resolve) => setTimeout(resolve, 120));
      sendTmuxEnter(terminal.tmuxName);
    } else {
      sendTmuxEscape(terminal.tmuxName);
      await new Promise((resolve) => setTimeout(resolve, 140));
      sendTmuxEscape(terminal.tmuxName);
    }
    return adapter.rewindTuiTrigger;
  }

  private launchTerminal(
    chat: ChatWithProject,
    launch: ProviderLaunch,
    account: ReturnType<AgentAccountService["resolveForChat"]>,
    initialStatus: "starting" | "resuming",
    newSessionId?: string,
  ): void {
    this.cancelEmptyChatCleanup(chat.id);
    this.setStatus(chat.id, initialStatus, null);
    // 규칙을 넘기지 못해도 채팅은 시작한다.
    try { launch = { ...launch, args: [...launch.args, ...this.sharedMemory?.launchArgs(chat.provider, chat.project_id, chat.id) ?? []] }; } catch (error) { terminalLog.warn("shared_memory_failed", { chatId: chat.id, error: String(error) }); }
    const spawnTerminal = (mcpEnvironment: Record<string, string>) => {
      if (account.config_dir) this.getAdapter(chat.provider).prepareAccountConfig?.(account.config_dir);
      const accountEnvironment = this.accounts.environment(account);
      const launchEnv = {
        ...(launch.env ?? {}),
        ...accountEnvironment,
        ...mcpEnvironment,
        // MCP/CLI가 위임 시 부모 채팅을 알 수 있게 채팅 번호와 확인 값을 상속한다.
        WEB_AGENT_MANAGER_CHAT_ID: String(chat.id),
        // 작업 폴더 밖 확인(#268)의 기준. CLI가 스스로 옮겨 다녀도 바뀌지 않는다.
        WEB_AGENT_MANAGER_WORKSPACE: chat.workspace_path,
        ...this.callers?.environment(chat.id),
      };
      if (this.callers) launch = { ...launch, args: [...launch.args, ...chatCallerArgs(chat.provider, accountEnvironment)] };
      if (usesDirectTerminals()) {
        // tmux 없이 CLI를 PTY로 직접 띄운다. 이어지는 attach()가 같은 PTY를 터미널로 쓴다.
        try {
          spawnDirectTerminal(chat.tmux_name, launch.command, launch.args, { cwd: chat.workspace_path, env: launchEnv, cols: DEFAULT_COLS, rows: this.viewRows.get(chat.id) ?? DEFAULT_ROWS, newlineKey: launch.newlineKey });
          return { status: 0, stderr: "" };
        } catch (error) {
          return { status: 1, stderr: error instanceof Error ? error.message : String(error) };
        }
      }
      return startTmuxSession(chat.tmux_name, { cwd: chat.workspace_path, env: launchEnv, cols: DEFAULT_COLS, rows: this.viewRows.get(chat.id) ?? DEFAULT_ROWS, command: configuredExecutable(launch.command) ?? launch.command, args: launch.args });
    };
    const result = this.credentialVault
      ? this.credentialVault.withMcpEnvironment(chat.provider, chat.project_id, `chat:${chat.id}:launch`, spawnTerminal)
      : spawnTerminal({});
    if (result.status !== 0) {
      if (newSessionId) this.releaseUnusedSessionId(chat.id, newSessionId);
      const message = result.stderr?.trim() || "tmux 세션을 시작하지 못했습니다.";
      this.setStatus(chat.id, "error", message);
      throw new Error(message);
    }
    // tmux 상태줄 끄기·창 크기 맞춤은 재연결과 같은 경로가 되도록 attach()에서 처리한다(#235).
    this.attach(this.getChat(chat.id));
  }

  // 공급자 ID 문자열만 남은 상태를 실제 대화로 오인하지 않도록 파일과 내부 session ID까지 확인한다.
  private hasResumableHistory(chat: Pick<ChatWithProject, "provider" | "provider_session_id" | "history_file">, adapter: ProviderAdapter): boolean {
    if (!chat.provider_session_id || !chat.history_file) return false;
    try {
      const historyFile = currentRolloutFile(chat.history_file);
      if (!fs.existsSync(historyFile)) return adapter.readUnwrittenHistory?.(historyFile)?.sessionId === chat.provider_session_id;
      if (!fs.statSync(historyFile).isFile()) return false;
      return adapter.parseHistoryFile(historyFile)?.sessionId === chat.provider_session_id;
    } catch {
      return false;
    }
  }

  // 새 대화에 `--session-id`를 쓸 수 있으면 UUID를 미리 정해 기록 동기화가 같은 채팅에 붙게 한다.
  private reserveNewSessionId(chat: ChatWithProject, adapter: ProviderAdapter, resume: boolean): string | undefined {
    if (resume || !adapter.supportsNewSessionId) return undefined;
    if (chat.provider_session_id) return chat.provider_session_id;
    const sessionId = crypto.randomUUID();
    this.database.prepare("UPDATE chats SET provider_session_id = ? WHERE id = ? AND provider_session_id IS NULL").run(sessionId, chat.id);
    return sessionId;
  }

  // tmux 생성에 실패하면 아직 기록이 없는 예약 ID를 지워 다음 시작이 새 대화로 가게 한다.
  private releaseUnusedSessionId(chatId: number, sessionId: string): void {
    this.database.prepare("UPDATE chats SET provider_session_id = NULL WHERE id = ? AND provider_session_id = ? AND history_file IS NULL").run(chatId, sessionId);
  }

  // 신규 session ID를 미리 정할 수 없는 채팅의 첫 프롬프트를 기록 동기화기와 공유한다. 제출 실패 시
  // 이 행만 지우고, 성공하면 HistorySynchronizer가 실제 첫 user 메시지와 맞춘 뒤 모두 소비한다.
  private createHistoryClaim(chatId: number, prompt: string): number | null {
    const chat = this.getChat(chatId);
    if (chat.history_file) return null;
    const result = this.database.prepare(`
      INSERT INTO chat_history_claims(chat_id, prompt, created_at) VALUES (?, ?, ?)
    `).run(chatId, prompt.replace(/\r\n/g, "\n").trim(), new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  private releaseHistoryClaim(claimId: number | null): void {
    if (claimId !== null) this.database.prepare("DELETE FROM chat_history_claims WHERE id = ?").run(claimId);
  }

  // 다시 시작한 채팅을 지우지 않도록 예약해 둔 빈 채팅 정리를 취소한다(#110).
  private cancelEmptyChatCleanup(chatId: number): void {
    const timer = this.emptyExitCleanupTimers.get(chatId);
    if (timer) clearTimeout(timer);
    this.emptyExitCleanupTimers.delete(chatId);
  }

  // 터미널이 사라진 뒤에도 실제 사용자·assistant 메시지가 하나라도 있으면 채팅을 보존한다. 공급자가
  // 예약 UUID나 /exit 같은 로컬 명령만 기록한 경우는 대화가 아니므로 목록 row만 제거한다. JSONL은
  // 사용자가 명시적으로 삭제한 것이 아니므로 건드리지 않고 history-sync의 숨김 기록 정책에 맡긴다.
  private removeEmptyChatAfterTerminalExit(chatId: number, allowActivityGrace = true): boolean {
    const row = this.database.prepare(`
      SELECT provider, provider_session_id AS providerSessionId, history_file AS historyFile,
        last_user_activity_at AS lastUserActivityAt
      FROM chats WHERE id = ? AND delete_requested_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM chat_conversations s WHERE s.chat_id = chats.id AND s.active = 0)
    `).get(chatId) as {
      provider: Provider;
      providerSessionId: string | null;
      historyFile: string | null;
      lastUserActivityAt: string | null;
    } | undefined;
    if (!row) return false;

    if (row.historyFile) {
      try {
        const session = this.getAdapter(row.provider).parseHistoryFile(currentRolloutFile(row.historyFile));
        // 해석할 수 없는 파일은 데이터 유실 가능성이 있으므로 자동 삭제하지 않는다.
        if (!session) return false;
        if (session.messages.some((message) => message.role === "user" || message.role === "assistant")) return false;
      } catch {
        return false;
      }
    } else if (allowActivityGrace) {
      const hasClaim = !!this.database.prepare("SELECT 1 FROM chat_history_claims WHERE chat_id = ? LIMIT 1").get(chatId);
      if (hasClaim || row.lastUserActivityAt) {
        if (!this.emptyExitCleanupTimers.has(chatId)) {
          const timer = setTimeout(() => {
            this.emptyExitCleanupTimers.delete(chatId);
            const current = this.database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId) as { status: string } | undefined;
            if (this.terminals.has(chatId) || (current && !["stopped", "error"].includes(current.status))) return;
            this.removeEmptyChatAfterTerminalExit(chatId, false);
          }, EMPTY_CHAT_ACTIVITY_GRACE_MS);
          timer.unref();
          this.emptyExitCleanupTimers.set(chatId, timer);
        }
        return false;
      }
    }

    const removed = this.database.prepare("DELETE FROM chats WHERE id = ?").run(chatId).changes > 0;
    if (!removed) return false;
    this.cancelEmptyChatCleanup(chatId);
    writeAudit(this.database, null, "terminal.empty_chat_delete", "chat", chatId, {
      provider: row.provider,
      providerSessionId: row.providerSessionId,
    });
    this.realtime.broadcast("chat_deleted", { chatId, reason: "empty_terminal_exit" });
    return true;
  }

  // 한 채팅의 질문을 직렬화해 실행 중 또는 재개된 PTY에 전달한다. user가 null이면 rate-limit-resume
  // 같은 시스템 자동화가 보낸 것으로 보고 감사 로그의 행위자를 비워둔다.
  async sendPrompt(chatId: number, text: string, user: AuthUser | null, options: PromptDispatchOptions = {}): Promise<string> {
    this.assertNotDeleting(chatId);
    // CLI 시작·큐 대기·실제 제출 성공과 무관하게, 사람이 웹에서 보내기를 누른 순간부터 새 유휴
    // 시간으로 센다. 시스템의 rate-limit 재개 입력은 사용자 활동으로 위장하지 않는다.
    if (user) {
      this.database.prepare("UPDATE chats SET last_user_activity_at = CURRENT_TIMESTAMP, user_wrote_at = MAX(user_wrote_at, ?), delete_error = NULL WHERE id = ?").run(options.writtenAt ?? 0, chatId);
    }
    const previous = this.inputQueues.get(chatId) ?? Promise.resolve();
    const queued = previous.then(() => this.sendPromptNow(chatId, text, user, options));
    this.inputQueues.set(chatId, queued.catch(() => undefined));
    return await queued;
  }

  // 삭제를 요청한 채팅은 뒤에서 정리하는 동안 다시 켜지거나 새 입력을 받지 않게 한다(#112).
  private assertNotDeleting(chatId: number): void {
    if (this.database.prepare("SELECT 1 FROM chats WHERE id = ? AND delete_requested_at IS NOT NULL").get(chatId)) throw new TextError("삭제 중인 채팅입니다.");
  }

  deliveryContext(chatId: number): PromptDeliveryContext {
    return this.structuredTransport?.owns(chatId)
      ? { adapter: "codex_app_server", evidenceType: "provider_turn_ack", supportsQueue: false }
      : { adapter: "tui", evidenceType: "tui_submission_confirmation", supportsQueue: true };
  }

  // 시스템 자동 입력은 종료된 세션을 되살리지 않고, 실행 중인 실제 터미널이 있을 때만 직렬 전송한다.
  // 그사이 취소돼 allowed가 false면 넣지 않는다.
  async sendPromptIfRunning(chatId: number, text: string, user: AuthUser | null, allowed?: () => boolean): Promise<boolean> {
    return await this.deliverPromptIfRunning(chatId, text, user, allowed) !== null;
  }

  // 위와 같되 채팅에 실제로 들어간 글을 돌려준다. 긴 글은 첨부 안내문으로 바뀌므로, 답을 찾으려면 이 글로 대조해야 한다(#212).
  async deliverPromptIfRunning(chatId: number, text: string, user: AuthUser | null, allowed?: () => boolean): Promise<string | null> {
    let sent: string | null = null;
    const previous = this.inputQueues.get(chatId) ?? Promise.resolve();
    const queued = previous.then(async () => {
      // 빈 터미널 종료 정리와 시스템 재개 타이머가 겹치면 대상 row가 이미 사라질 수 있다.
      if (!this.database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) return;
      const chat = this.getChat(chatId);
      const structured = this.structuredTransport?.owns(chatId) ?? false;
      if (chat.status !== "running" || chat.busy || (!structured && !this.terminals.has(chatId))) return;
      sent = await this.sendPromptNow(chatId, text, user, { allowed }).catch((error: unknown) => { if (error instanceof PromptCancelledError) return null; throw error; });
    });
    this.inputQueues.set(chatId, queued.catch(() => undefined));
    await queued;
    return sent;
  }

  // 서버 상태 판정이 실제로 본 현재 화면을 상태·승인 판정과 함께 한 번에 캡처한다. 터미널 입력,
  // copy-mode, DB busy 값은 변경하지 않는 읽기 전용 진단 동작이며 파일 저장은 HTTP 라우터가 담당한다.
  captureTerminalDiagnostic(chatId: number): TerminalDiagnosticSnapshot {
    const chat = this.getChat(chatId);
    const terminal = this.terminals.get(chatId);
    if (!terminal) throw new TextError("실행 중인 터미널이 없어 스냅샷을 찍을 수 없습니다.");
    const adapter = this.getAdapter(chat.provider);
    const screen = this.captureSnapshot(chatId);
    return {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      serverPid: process.pid,
      chat: {
        id: chat.id,
        projectId: chat.project_id,
        provider: chat.provider,
        title: chat.title,
        status: chat.status,
        busy: Boolean(chat.busy),
        lastError: chat.last_error,
        tmuxName: chat.tmux_name,
        providerSessionId: chat.provider_session_id,
        historyFile: chat.history_file,
      },
      terminal: { attached: true, rows: terminal.rows, copyMode: Boolean(terminal.copyMode) },
      classification: {
        isBusy: adapter.isBusy(screen),
        isReady: adapter.isReady(screen),
        promptDraft: adapter.readPromptDraft?.(screen) ?? null,
        approval: adapter.detectApproval(screen),
        permissionMode: adapter.detectPermissionMode?.(screen) ?? null,
      },
      pendingApprovals: this.database.prepare(`
        SELECT id, request_type AS requestType, status, created_at AS createdAt
        FROM approvals WHERE chat_id = ? AND status = 'pending' ORDER BY created_at ASC
      `).all(chatId) as TerminalDiagnosticSnapshot["pendingApprovals"],
      screen,
    };
  }

  // TUI 조작이 필요한 관리 작업(모델·이름 변경 등) 전에 이미 busy인 채팅은 시작부터 막는다. 안 그러면
  // waitUntilReady가 15초 내내 기다리다 "CLI가 입력 가능한 상태가 아닙니다"라는, 원인을 알 수 없는
  // 오류로 실패했다 — 실제로 정확히 이 채팅이 한창 응답을 생성 중일 때 모델 변경을 시도해 재현됨(대화가
  // 길게 이어지는 채팅일수록 반복적으로 겪게 됨). 처음부터 명확한 이유로 즉시 실패시킨다.
  private assertChatNotBusy(chat: ChatWithProject, action: string): void {
    if (chat.busy) throw new TextError("지금 응답을 생성 중이라 {action}을 할 수 없습니다. 완료된 뒤 다시 시도해주세요.", { action: { text: action } });
  }

  // 선택한 모델 ID·번호와, 공급자가 지원하면 별도 추론 강도 명령까지 해당 채팅 TUI에 적용한다.
  // modelLabel은 목록 항목의 실제 이름으로, 메뉴 표기가 바뀌어 ID로 못 찾을 때 어댑터가 쓰는 보조 단서다(#236).
  async changeModel(chatId: number, modelIndex: number, modelId: string | null, effortId: string | null, user: AuthUser, modelLabel: string | null = null): Promise<void> {
    // 공급자 카탈로그가 늘어나도 배포 없이 선택할 수 있어야 하므로 임의의 개수 상한을 두지 않는다.
    // 실제 선택 유효성은 adapter가 방금 연 최신 메뉴/카탈로그의 안정 modelId로 다시 확인한다.
    if (!Number.isSafeInteger(modelIndex) || modelIndex < 1) throw new TextError("유효하지 않은 모델 선택입니다.");
    const chat = this.getChat(chatId);
    this.assertChatNotBusy(chat, phrase("모델 변경"));
    if (this.structuredTransport?.ownsForSend(chatId)) {
      const profile = projectProfileLaunch(chat.preset_config_json, chat.workspace_path);
      if (profile?.model) {
        throw new TextError("고정 project profile 모델({model})이 설정된 Codex app-server 채팅은 모델을 변경할 수 없습니다.", { model: profile.model });
      }
      const validated = resolveLaunchModel(chat.provider, modelId, effortId, null);
      if (!validated) throw new TextError("Codex app-server 채팅의 모델 ID가 필요합니다.");
      const nextModel = launchModelLabel(validated);
      this.database.prepare("UPDATE chats SET model = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(nextModel, chatId);
      this.realtime.broadcast("chat_model", { chatId, model: nextModel });
      writeAudit(this.database, user.id, "chat.model_change", "chat", chatId, { modelIndex, modelId: validated.model, effortId: validated.effort, transport: "app_server" });
      return;
    }
    const terminal = await this.waitUntilReady(chatId, chat.provider);
    const adapter = this.getAdapter(chat.provider);
    if (!adapter.applyModelSelection) throw new TextError("이 공급자는 모델 변경을 지원하지 않습니다.");
    pastePromptToTmux(terminal.tmuxName, "/model");
    sendTmuxEnter(terminal.tmuxName);
    try {
      await adapter.applyModelSelection(this.tmuxIO(chatId, terminal.tmuxName, adapter), modelIndex, effortId, modelId, modelLabel);
    } catch (error) {
      // 선택에 실패해 /model 메뉴가 열린 채 남으면 다음 전송·적용이 메뉴 키로 먹히고 준비 대기 15초 뒤 실패한다(#236).
      // 메뉴가 아닌 화면에 Esc를 보내면 입력창·되감기에 영향을 줄 수 있어, 아직 모델 메뉴일 때만 닫는다.
      // Codex는 추론 강도 창에서 Esc를 누르면 모델 창으로 돌아가므로, 창이 남지 않을 때까지 닫는다. 창이 한 단계인 CLI는 한 번만 보낸다.
      for (let step = 0; step < (adapter.hasOpenModelMenu ? 3 : 1); step += 1) {
        const screen = this.captureSnapshot(chatId);
        if (!(adapter.hasOpenModelMenu?.(screen) ?? adapter.isModelMenu?.(screen, "models"))) break;
        sendTmuxEscape(terminal.tmuxName);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      throw error;
    }
    const effortCommand = effortId ? adapter.effortCommand?.(effortId) : null;
    if (effortId && adapter.effortCommand && !effortCommand) throw new TextError("유효하지 않은 추론 강도 선택입니다.");
    if (effortCommand) {
      const effortTerminal = await this.waitUntilReady(chatId, chat.provider);
      pastePromptToTmux(effortTerminal.tmuxName, effortCommand);
      sendTmuxEnter(effortTerminal.tmuxName);
    }
    writeAudit(this.database, user.id, "chat.model_change", "chat", chatId, { modelIndex, modelId, effortId });
    void this.detectAndStoreModel(chatId, chat.provider, 8_000);
  }

  // 채팅 이름을 CLI의 /rename 명령으로 실제 세션(터미널에서 claude --resume·codex resume으로 찾을 때
  // 쓰는 이름)에도 반영하고, web-agent-manager 자체 title도 같은 값으로 즉시 갱신한다. Claude·Codex 둘 다
  // "/rename <이름>"을 인자와 함께 한 줄로 바로 실행하는 동일한 문법이라(공급자별 메뉴 탐색이 필요한
  // /model과 달리) 어댑터 분기 없이 공통으로 처리한다. 화면에서 확인 문구를 다시 파싱하는 대신, 사용자가
  // 입력한 값을 그대로 즉시 반영해 화면이 곧바로 갱신되게 한다(확인 문구 형식이 버전마다 달라질 수 있음).
  async renameSession(chatId: number, name: string, user: AuthUser): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 200) throw new TextError("이름은 1자 이상 200자 이하여야 합니다.");
    const chat = this.getChat(chatId);
    const adapter = this.getAdapter(chat.provider);
    if (!adapter.supportsSessionRename) throw new TextError("{provider} CLI는 세션 이름 변경을 지원하지 않습니다.", { provider: adapter.displayLabel });
    this.assertChatNotBusy(chat, phrase("이름 변경"));
    const terminal = await this.waitUntilReady(chatId, chat.provider);
    pastePromptToTmux(terminal.tmuxName, `/rename ${trimmed}`);
    sendTmuxEnter(terminal.tmuxName);
    // title_source='manual'로 표시해야 history-sync가 이후 자동 파생 제목으로 다시 덮어쓰지 않는다.
    this.database.prepare("UPDATE chats SET title = ?, title_source = 'manual' WHERE id = ?").run(trimmed, chatId);
    this.realtime.broadcast("chat_title", { chatId, title: trimmed });
    writeAudit(this.database, user.id, "chat.rename", "chat", chatId, { title: trimmed });
  }

  // 채팅이 쓸 인증 계정을 바꾼다. 환경변수는 tmux 세션 생성 시점에만 적용되므로 실행 중에는 바꿀 수 없고,
  // 이미 다른 계정에서 만들어진 공급자 세션은 그 계정 폴더에만 기록이 있어 재개도 불가능하다.
  // 그래서 계정을 옮기면 쓰던 대화를 계정별로 적어 두고 새 대화로 시작하며, 되돌아오면 적어 둔 대화를 잇는다(#435).
  // 적어 둔 대화의 기록 파일이 없어졌으면 lost가 참이고 새 대화로 시작한다.
  assignAccount(chatId: number, accountId: number | null, user: AuthUser): { resumed: boolean; lost: boolean } {
    this.assertNotDeleting(chatId);
    const chat = this.getChat(chatId);
    if (this.structuredTransport?.owns(chatId)) {
      throw new TextError("Codex app-server 후보 채팅은 인증 계정을 바꿀 수 없습니다.");
    }
    if (this.terminals.has(chatId) || tmuxExists(chat.tmux_name)) {
      throw new TextError("실행 중인 채팅은 계정을 바꿀 수 없습니다. 먼저 채팅을 종료해주세요.");
    }
    const account = this.accounts.requireForProvider(chat.provider, accountId);
    const conversations = chatConversations(this.database, { chatId });
    const current = conversations.at(-1)!;
    if (account.id === current.account_id) return { resumed: false, lost: false };
    const result = this.database.transaction(() => {
      const adapter = this.getAdapter(chat.provider);
      const kept = conversations.filter((row) => !row.active && row.account_id === account.id).at(-1);
      // 글만 남고 이어 갈 파일이 없는 대화는 다시 쓸 수 없으므로 새 대화로 시작한다. 안내를 들었는지는 대화를 따라간다.
      const usable = kept && this.hasResumableHistory(kept, adapter)
        && canResumeSession(chat.provider, currentRolloutFile(kept.history_file!), kept.provider_session_id!) ? kept : null;
      this.database.prepare(`UPDATE chats SET account_id = ?, provider_session_id = ?, history_file = ?, orchestration_notified_at = ?
        WHERE id = ?`).run(account.id, usable?.provider_session_id ?? null, usable ? this.followWorkspace(adapter, usable.provider_session_id!, currentRolloutFile(usable.history_file!), chat.workspace_path) : null,
          usable?.orchestration_notified_at ?? null, chatId);
      // 잠시 읽지 못한 대화는 이 채팅의 것으로 남긴다. 파일이 없어진 것만 잊는다.
      if (kept && !usable && !fs.existsSync(currentRolloutFile(kept.history_file!))) this.database.prepare("DELETE FROM chat_account_sessions WHERE provider = ? AND provider_session_id = ?").run(chat.provider, kept.provider_session_id);
      if (current.provider_session_id && current.history_file) {
        this.database.prepare(`INSERT INTO chat_account_sessions(chat_id, account_id, provider, provider_session_id, history_file, orchestration_notified_at)
          VALUES (?, ?, ?, ?, ?, ?)`).run(chatId, current.account_id, chat.provider, current.provider_session_id, current.history_file, current.orchestration_notified_at);
      }
      return { resumed: Boolean(usable), lost: Boolean(kept) && !usable };
    })();
    this.realtime.broadcast("chat_account", { chatId, accountId: account.id });
    writeAudit(this.database, user.id, "chat.assign_account", "chat", chatId, { accountId: account.id, label: account.label, ...result });
    return result;
  }

  // 적어 둔 사이 채팅의 작업 폴더가 바뀌었으면 대화가 기억하는 폴더도 맞추고, 기록 파일의 지금 위치를 돌려준다(#267, #435).
  private followWorkspace(adapter: ProviderAdapter, sessionId: string, historyFile: string, workspace: string): string {
    const cwd = adapter.relocateSession && adapter.parseHistoryFile(historyFile)?.cwd;
    if (!cwd || path.resolve(cwd) === path.resolve(workspace) || fs.existsSync(cwd) && canonicalPath(cwd) === canonicalPath(workspace)) return historyFile;
    return adapter.relocateSession!({ sessionId, historyFile }, cwd, workspace) ?? historyFile;
  }

  // /model 화면이 실제로 열린 뒤에만 다음 번호 키를 보내도록 대기한다.
  private async waitForModelMenu(chatId: number, adapter: ProviderAdapter, part: "models" | "efforts", timeoutMs: number): Promise<boolean> {
    if (!adapter.parseModelOptions) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const snapshot = this.captureSnapshot(chatId);
      const hasMenu = adapter.isModelMenu?.(snapshot, part) ?? (part === "models" && adapter.parseModelOptions(snapshot).models.length > 0);
      if (hasMenu) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  // 종료 상태면 정확한 세션을 재개하고 입력 가능 프롬프트 뒤 질문을 전송한다.
  private async sendPromptNow(chatId: number, text: string, user: AuthUser | null, options: PromptDispatchOptions = {}): Promise<string> {
    const assertAllowed = (): void => { if (options.allowed?.() === false) throw new PromptCancelledError(); };
    assertAllowed();
    try { this.beforePrompt?.(chatId); } catch (error) { console.warn("[web-agent-manager:chat:server]", "before-prompt-failed", { chatId, error: error instanceof Error ? error.message : String(error) }); }
    let chat = this.getChat(chatId);
    let adapter = this.getAdapter(chat.provider);
    // 분기 중에 서버가 꺼졌던 채팅이다. 화면이 원래 대화일 수 있어 보내지 않는다(#231).
    if (chat.provider_session_id?.startsWith(FORK_PENDING)) throw new TextError("분기를 마치지 못한 채팅입니다. 이 채팅을 지우고 원래 채팅에서 다시 분기해주세요.");
    // 대기 요청처럼 나중에 나가는 글도 관리자의 것만 넣는다.
    if (user && user.role !== "admin") throw new TextError("관리자만 채팅을 보낼 수 있습니다.", {}, 403);
    // '!'는 승인 없이 셸 명령을 실행하므로 사용자가 쓴 글이 아니면 넣지 않는다.
    if (!user && !options.userAuthored && promptCommandKind(text) === "shell") throw new TextError("에이전트가 보내는 글은 !로 시작할 수 없습니다.");
    if (this.structuredTransport?.ownsForSend(chatId)) {
      const prepared = prepareChatPrompt(chatId, chat.project_path, chat.workspace_path, text);
      try {
        const delivered = await this.structuredTransport.send(chatId, options.commandId ?? crypto.randomUUID(), prepared.terminalText);
        setChatBusy(this.database, this.realtime, chatId, true);
        writeAudit(this.database, user?.id ?? null, "chat.prompt", "chat", chatId, {
          length: text.length,
          deliveredLength: delivered.length,
          attachmentPath: prepared.attachmentPath,
          transport: "app_server",
        });
        if (user) this.database.prepare("UPDATE chats SET origin = 'user' WHERE id = ? AND origin = 'delegation'").run(chatId);
        return delivered;
      } catch (error) {
        if (!(error instanceof CodexStructuredPreDeliveryError)) throw error;
        // app-server thread가 생기기 전 실패만 안전하다. 임시 장문 첨부를 정리하고 같은 원문을 TUI
        // 준비 경로에서 다시 만들며, turn/start 이후 오류는 위에서 절대 이 분기로 들어오지 않는다.
        prepared.cleanup();
        if (!this.terminals.has(chatId)) this.start(chatId, Boolean(this.getChat(chatId).provider_session_id));
        chat = this.getChat(chatId);
        adapter = this.getAdapter(chat.provider);
      }
    }
    // resume 세션은 화면 busy 신호보다 실제 JSONL user turn을 제출 증거로 삼는다. 시작 이벤트나 과거
    // 화면 재생만으로 파일이 바뀌어도 기존 user ID 집합과 구분할 수 있게 전송 전에 기준선을 잡는다.
    const historyBaseline = chat.provider === "codex" ? this.capturePromptHistoryBaseline(chat, adapter) : null;
    const alreadyRunning = this.terminals.has(chatId);
    if (!alreadyRunning) {
      this.start(chatId, Boolean(chat.provider_session_id));
    }
    // 세션이 이미 떠 있으면 터미널에 직접 타이핑하는 것과 마찬가지로, CLI가 응답을 생성 중이어도
    // 그 입력창에 그대로 큐잉된다(Claude·Codex TUI 둘 다 지원). 여기서까지 idle 프롬프트를
    // 기다리면, 작업이 15초 넘게 걸리는 정상적인 경우에도 "CLI가 입력 가능한 상태가 되지
    // 않았습니다" 오류로 전송 자체가 씹혀버린다. 다만 start()는 TUI 준비 전에 terminal map과
    // running 상태를 먼저 만들므로, busy도 ready도 아닌 화면은 새 세션 초기화 중으로 보고 기다린다.
    const existingTerminal = this.terminals.get(chatId);
    // 앞서 보낸 슬래시 명령의 창이 열려 있으면 닫는다. 그대로 두면 입력창이 없어 준비 시간 초과로 실패한다(#107).
    // 명령이 작업을 시작했다면 낯선 화면이 그 작업의 질문일 수 있고 Escape가 작업을 중단시키므로 닫지 않는다.
    if (existingTerminal && this.slashCommands.get(chatId)?.worked === false) await this.closeSlashPanel(chatId, adapter, existingTerminal);
    this.slashCommands.delete(chatId);
    // 기록 보기 중이면 화면이 과거 내용이라 입력 가능 여부를 잘못 판단한다. 먼저 현재 화면으로 돌린다(#172).
    if (existingTerminal?.copyMode) {
      this.leaveCopyMode(existingTerminal);
      await new Promise((resolve) => setTimeout(resolve, COPY_MODE_REDRAW_MS));
    }
    const currentSnapshot = alreadyRunning ? this.captureSnapshot(chatId) : "";
    // 이미 오류로 남은 채팅에서 또 idle 프롬프트를 기다리면, 매 전송이 15초를 기다렸다 실패하고 다시
    // 오류로 덮어써 사용자가 스스로 복구할 방법이 없는 교착이 된다. 실행 중인 터미널이 있으면 터미널에
    // 직접 타이핑하는 것과 같으므로 그대로 전송하고, 성공하면 바로 아래에서 상태를 되돌린다.
    // 승인·선택 메뉴가 떠 있으면 직접 입력하지 않는다. 오류 상태 채팅에서 바로 입력하다가 Claude 폴더 신뢰 메뉴에
    // Enter가 들어가 "No, exit"로 종료된 적이 있다 — 아래 waitUntilReady가 이유를 알려주고 막는다.
    const menuOpen = alreadyRunning && !!waitingMenu(adapter, currentSnapshot);
    // 입력창 판독을 지원하는 공급자(Antigravity 등)는 승인 메뉴 전환 중 입력창이 사라진(readPromptDraft === null)
    // 상태일 수 있으므로, chat.busy만 보고 바로 붙여넣지 않고 입력창이 보일 때만 즉시 입력한다.
    const promptBoxVisible = !adapter.readPromptDraft || hasPromptBox(adapter, currentSnapshot);
    const canTypeDirectly = !menuOpen && promptBoxVisible && (chat.busy || chat.status === "error" || adapter.isBusy(currentSnapshot) || adapter.isReady(currentSnapshot));
    const readyTerminal = alreadyRunning && existingTerminal && canTypeDirectly ? existingTerminal : null;
    let terminal = readyTerminal ?? await this.waitUntilReady(chatId, chat.provider);
    // waitUntilReady를 건너뛴 경우에도, 이전에 타임아웃으로 남은 오류 상태는 여기서 정상으로 되돌린다
    // (실제 전송이 되고 있다는 뜻이므로 더 이상 오류가 아니다).
    if (alreadyRunning && chat.status === "error") this.setStatus(chatId, "running", null);
    const prepared = prepareChatPrompt(chatId, chat.project_path, chat.workspace_path, text);
    const terminalText = prepared.terminalText;
    const slashCommand = terminalText.trim().startsWith("/");
    const historyClaimId = slashCommand ? null : this.createHistoryClaim(chatId, terminalText);
    // 작업 중 추가 입력은 TUI 큐에 들어가므로, 중지 후 복구·정리할 원래 실행 질문을 후속 입력으로
    // 덮어쓰지 않는다.
    if (!chat.busy) this.lastPromptText.set(chatId, terminalText);
    // 누군가 웹에서 기록을 위로 올려둔 상태면 붙여넣기·Enter가 copy-mode에 먹히므로 먼저 되돌린다.
    this.leaveCopyMode(terminal);
    if (slashCommand) await this.runSlashPrelude(chatId, adapter, terminal, terminalText);
    const sentAt = Date.now();
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        this.promptPastingChats.add(chatId);
        let interruptedByMenu = false;
        let pasteLost = false;
        try {
          await this.clearPromptDraft(chatId, adapter, terminal.tmuxName);
          assertAllowed();
          pastePromptToTmux(terminal.tmuxName, terminalText);
          // 붙여넣기가 입력창에 반영되기 전에 Enter가 가면 TUI가 빠른 입력 중의 Enter로 보고 줄바꿈으로
          // 처리할 수 있다(#98). 초안이 보일 때까지 짧게 기다리되, 그 사이에 승인 메뉴가 뜨거나 입력창이
          // 사라지면 즉시 중단하고 자동 승인 완료 뒤 다시 붙여넣는다.
          const pasteCheck = !slashCommand
            ? await this.waitForPastedDraft(chatId, adapter, readyTerminal ? PASTE_VISIBLE_MS : PASTE_VISIBLE_AFTER_OPEN_MS)
            : { sawDraft: true, interruptedByMenu: false };
          if (pasteCheck.interruptedByMenu) {
            interruptedByMenu = true;
          } else if (!readyTerminal && adapter.readPromptDraft && !pasteCheck.sawDraft && !/^\s*Try\s+"/i.test(terminalText)) {
            // 막 켜진 CLI가 글을 받지 못했다. 여기서 Enter를 누르면 빈 입력창을 전송 성공으로 잘못 본다(#194).
            // 'Try "'로 시작하는 글은 입력창에 있어도 안내 문구로 읽히므로 제외한다.
            pasteLost = true;
          } else {
            const pasteDelay = adapter.promptQuirks?.pasteSubmitDelayMs;
            if (pasteDelay) await new Promise((resolve) => setTimeout(resolve, pasteDelay));
            const beforeEnter = this.captureSnapshot(chatId);
            const promptLostToMenu = !slashCommand
              && (this.promptSubmittedAt.get(chatId) ?? 0) < sentAt
              && (Boolean(waitingMenu(adapter, beforeEnter)) || (typeof adapter.readPromptDraft === "function" && adapter.readPromptDraft(beforeEnter) === null));
            if (promptLostToMenu) {
              interruptedByMenu = true;
            } else {
              // 글이 보이기를 기다리는 사이 멈췄으면 넣어 둔 글을 지우고 보내지 않는다.
              if (options.allowed?.() === false) await this.clearPromptDraft(chatId, adapter, terminal.tmuxName);
              assertAllowed();
              sendTmuxEnter(terminal.tmuxName);
              // 예전 Codex는 첫 Enter가 자동완성 확정이라 한 번 더 필요했지만, 새 버전은 한 번에 실행된다. 무조건 두 번
              // 보내면 방금 열린 메뉴의 첫 항목이 선택되므로(`/permissions`) 명령이 입력창에 남아 있을 때만 보낸다(#107).
              const slashDelay = adapter.promptQuirks?.slashCommandConfirmDelayMs;
              if (slashDelay && slashCommand && await this.slashCommandStillTyped(chatId, adapter, slashDelay)) sendTmuxEnter(terminal.tmuxName);
            }
          }
        } finally {
          this.promptPastingChats.delete(chatId);
        }
        if (!interruptedByMenu && !pasteLost) break;
        if (attempt === 1) {
          if (pasteLost) throw new TextError("{provider}가 아직 켜지는 중이라 메시지를 보내지 못했습니다. 잠시 뒤 다시 보내주세요.", { provider: adapter.displayLabel });
          throw new TextError("{provider} 승인 화면과 입력이 겹쳐 메시지를 보내지 못했습니다. 다시 시도해주세요.", { provider: adapter.displayLabel });
        }
        terminal = await this.waitUntilReady(chatId, chat.provider);
        this.leaveCopyMode(terminal);
      }
      // 일반 프롬프트는 유휴·작업 중 모두 실제 제출을 확인한다(#98). 작업 중 입력은 TUI 대기열로 들어가
      // 입력창이 비워지는 것으로 확인한다. 실패는 글이 입력창에 계속 남아 있을 때만 판정한다.
      if (!slashCommand && adapter.promptQuirks?.verifyPromptSubmission) {
        const submitted = await this.confirmPromptSubmission(
          chatId,
          adapter,
          terminal.tmuxName,
          historyBaseline,
          terminalText,
          sentAt,
          chat.history_file ?? null,
          !options.trackedDelivery,
        );
        if (!submitted) {
          if (options.trackedDelivery) {
            throw new PromptDeliveryUnknownError(
              "{provider}에 메시지 입력을 시도했지만 제출 여부를 확인하지 못했습니다. 자동 재전송하지 않고 확인 필요 상태로 보존했습니다.",
              crypto.createHash("sha256").update(terminalText.replace(/\r\n/g, "\n").trim()).digest("hex"),
              { provider: adapter.displayLabel },
            );
          }
          sendTmuxBackspace(terminal.tmuxName, promptCharacterCount(terminalText));
          await this.clearPromptDraft(chatId, adapter, terminal.tmuxName);
          throw new TextError("{provider}가 메시지 제출을 확인하지 못했습니다. 입력 내용을 복구했으니 다시 시도해주세요.", { provider: adapter.displayLabel });
        }
      }
    } catch (error) {
      const deliveryUnknown = error instanceof PromptDeliveryUnknownError;
      // 불확실 전달은 뒤늦은 JSONL·훅과 대조할 기준선과 장문 첨부를 보존한다. 일반적인 전송 전
      // 거부·실패만 이전처럼 임시 claim/첨부를 정리한다.
      if (!deliveryUnknown) {
        this.releaseHistoryClaim(historyClaimId);
        prepared.cleanup();
      }
      // 전송 전부터 작업 중이던 채팅은 후속 입력 하나가 실패해도 진행 중인 턴은 그대로다. 예전에는 무조건
      // busy를 꺼서 작업 중인 채팅이 "대기중"으로 보였다(#103).
      if (!deliveryUnknown && !chat.busy) setChatBusy(this.database, this.realtime, chatId, false);
      throw error;
    }
    if (!slashCommand) this.forgetLimitNotice(terminal);
    else {
      const slash = { sentAt: Date.now(), clearBusy: !chat.busy, worked: false };
      this.slashCommands.set(chatId, slash);
      // 창이 열린 화면은 더 바뀌지 않아 5초 주기 검사만 기다리면 작업 중이 10초 가까이 남는다. 창이 뜰 시간 뒤 한 번 바로 본다.
      const sentTo = terminal;
      setTimeout(() => {
        if (this.slashCommands.get(chatId) === slash && this.terminals.get(chatId) === sentTo) this.scanTerminalState(chat, sentTo);
      }, 1_600).unref();
    }
    // 새 assistant 메시지가 JSONL에 나타나면 history-sync가 chat_busy:false로 정리한다.
    setChatBusy(this.database, this.realtime, chatId, true);
    writeAudit(this.database, user?.id ?? null, "chat.prompt", "chat", chatId, {
      length: text.length,
      deliveredLength: terminalText.length,
      attachmentPath: prepared.attachmentPath,
    });
    // 사람이 직접 쓰기 시작한 위임 채팅은 일반 목록에서 다시 찾을 수 있게 한다.
    if (user) this.database.prepare("UPDATE chats SET origin = 'user' WHERE id = ? AND origin = 'delegation'").run(chatId);
    // /model 명령 뒤에는 배너가 다시 그려지므로 잠시 후 재감지해 캐시된 모델명을 갱신한다.
    if (terminalText.trim().startsWith("/model")) void this.detectAndStoreModel(chatId, chat.provider, 8_000);
    return terminalText;
  }

  // Enter를 보낸 슬래시 명령이 아직 입력창에 남아 있는지 본다. 화면 갱신이 늦을 수 있어 잠시 지켜본 뒤 판정한다.
  private async slashCommandStillTyped(chatId: number, adapter: ProviderAdapter, delayMs: number): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (!adapter.readPromptDraft) return true;
    const deadline = Date.now() + 1_000;
    while (adapter.readPromptDraft(this.captureSnapshot(chatId))?.trim().startsWith("/")) {
      if (Date.now() >= deadline) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  // 작업·대기·승인·입력창 어느 것도 아닌 화면인지 판정한다. 슬래시 명령을 보낸 뒤라면 명령이 연 창으로 본다.
  private isSlashPanel(adapter: ProviderAdapter, screen: string): boolean {
    return !!adapter.readPromptDraft && !!screen.trim() && adapter.readPromptDraft(screen) === null
      && !adapter.isBusy(screen) && !adapter.isReady(screen) && !adapter.detectApproval(screen) && !(adapter.isInitializing?.(screen) ?? false);
  }

  // 슬래시 명령이 연 창을 Escape로 닫는다. 입력창에 Escape가 겹쳐 들어가면 되감기가 열릴 수 있어, 매번 화면이 바뀌기를
  // 기다렸다가 창이 남아 있을 때만 다시 누른다.
  private async closeSlashPanel(chatId: number, adapter: ProviderAdapter, terminal: ManagedTerminal): Promise<void> {
    this.leaveCopyMode(terminal);
    for (let pass = 0; pass < 4; pass += 1) {
      const before = this.captureSnapshot(chatId);
      if (!this.isSlashPanel(adapter, before)) return;
      sendTmuxEscape(terminal.tmuxName);
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && this.captureSnapshot(chatId) === before) await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  // 공급자가 요구하는 준비 명령을 먼저 보내고 화면에 반영되기를 기다린다. 반영되지 않으면 열린 창만 닫고 원래 명령으로 넘어간다.
  private async runSlashPrelude(chatId: number, adapter: ProviderAdapter, terminal: ManagedTerminal, text: string): Promise<void> {
    const prelude = adapter.slashCommandPrelude?.(text, this.captureSnapshot(chatId));
    if (!prelude) return;
    await this.clearPromptDraft(chatId, adapter, terminal.tmuxName);
    pastePromptToTmux(terminal.tmuxName, prelude.command);
    await new Promise((resolve) => setTimeout(resolve, adapter.promptQuirks?.pasteSubmitDelayMs ?? 160));
    sendTmuxEnter(terminal.tmuxName);
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      if (prelude.applied(this.captureSnapshot(chatId))) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await this.closeSlashPanel(chatId, adapter, terminal);
  }

  // 입력창에 남아 있던 미전송 초안을 지운다. 취소된 질문이 CLI에 복구되어 있거나 앞선 전송의 Enter가
  // 먹지 않아 글자가 남은 상태에서 그대로 붙여넣으면 두 입력이 한 줄로 이어붙어 엉뚱한 질문이 전송된다.
  // 웹 채팅 입력은 "지금 보낸 것"이 그대로 전송돼야 하므로 남은 초안은 새 입력으로 덮어쓴다.
  // Codex·Claude·Grok은 화면에서 초안의 첫 줄만 읽으므로 그 글자 수만 지우면 여러 줄 초안의 앞부분이 남는다(#100:
  // 남은 앞부분 뒤에 새 글이 붙어 위임 완료를 알아채지 못했다). 빈 입력창이 될 때까지 지우는 수를 늘려 반복한다.
  private async clearPromptDraft(chatId: number, adapter: ProviderAdapter, tmuxName: string): Promise<void> {
    for (let pass = 0; pass < DRAFT_CLEAR_PASSES; pass += 1) {
      const draft = adapter.readPromptDraft?.(this.captureSnapshot(chatId));
      if (!draft) return;
      sendTmuxBackspace(tmuxName, pass === 0 ? promptCharacterCount(draft) : 200 * 2 ** (pass - 1));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private capturePromptHistoryBaseline(chat: ChatWithProject, adapter: ProviderAdapter): PromptHistoryBaseline | null {
    if (!chat.history_file) return null;
    try {
      const file = currentRolloutFile(chat.history_file);
      const stat = fs.statSync(file);
      const session = adapter.parseHistoryFile(file);
      if (!session) return null;
      return {
        file,
        userMessageIds: new Set(session.messages.filter((message) => message.role === "user").map((message) => message.id)),
        observedMtimeMs: stat.mtimeMs,
        observedSize: stat.size,
      };
    } catch {
      return null;
    }
  }

  private hasNewRecordedUserMessage(adapter: ProviderAdapter, baseline: PromptHistoryBaseline, expectedPrompt: string): boolean {
    try {
      // 압축된 기록은 Codex가 이어서 쓸 때 풀면서 이름이 바뀐다(#146).
      baseline.file = currentRolloutFile(baseline.file);
      const stat = fs.statSync(baseline.file);
      if (stat.mtimeMs === baseline.observedMtimeMs && stat.size === baseline.observedSize) return false;
      const session = adapter.parseHistoryFile(baseline.file);
      if (!session) return false;
      baseline.observedMtimeMs = stat.mtimeMs;
      baseline.observedSize = stat.size;
      return session.messages.some((message) => message.role === "user"
        && !baseline.userMessageIds.has(message.id)
        && promptsMatch(message.content, expectedPrompt));
    } catch {
      return false;
    }
  }

  // UserPromptSubmit 훅이 온 시각을 기록한다(#98). 전송 확인에서 가장 확실한 제출 증거로 쓴다.
  notePromptSubmitted(chatId: number): void {
    this.promptSubmittedAt.set(chatId, Date.now());
  }

  // 붙여넣은 글이 입력창에 보일 때까지 기다린다. 대기 중 승인 메뉴가 뜨거나 입력창이 사라지면
  // 붙여넣기가 메뉴에 먹힌 것이므로 즉시 interruptedByMenu로 보고해 재전송할 수 있게 한다.
  private async waitForPastedDraft(chatId: number, adapter: ProviderAdapter, timeoutMs: number): Promise<{ sawDraft: boolean; interruptedByMenu: boolean }> {
    if (!adapter.readPromptDraft) return { sawDraft: false, interruptedByMenu: false };
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const snapshot = this.captureSnapshot(chatId);
      const draft = adapter.readPromptDraft(snapshot);
      if (draft) return { sawDraft: true, interruptedByMenu: false };
      if (waitingMenu(adapter, snapshot) || draft === null) {
        return { sawDraft: false, interruptedByMenu: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { sawDraft: false, interruptedByMenu: false };
  }

  // Enter 뒤 실제 제출(또는 작업 중 대기열 진입)을 확인하고, 글이 입력창에 남아 있으면 Enter를 재시도한다(#98).
  // 성공 증거: UserPromptSubmit 훅, 새 JSONL user 기록, JSONL 대기열 기록(Claude 작업 중 입력, #103), 입력창이
  // 비워짐, 입력창 없이 작업중. 실패는 글이 입력창에 계속 남아 있을 때만 판정한다 — Codex는 대기열·기록 지연으로
  // JSONL user 레코드를 수 초~수십 초 늦게 쓰는데, 예전에는 1.8초 안에 그 레코드만 찾다가 실제로 전송된 입력을
  // 지우고 실패를 알렸다.
  private async confirmPromptSubmission(
    chatId: number,
    adapter: ProviderAdapter,
    tmuxName: string,
    historyBaseline: PromptHistoryBaseline | null,
    expectedPrompt: string,
    sentAt: number,
    historyFile: string | null = null,
    retrySubmission = true,
  ): Promise<boolean> {
    const readsDraft = typeof adapter.readPromptDraft === "function";
    const deadline = Date.now() + 6_000;
    let nextRetryAt = Date.now() + 900;
    let retries = 0;
    let lastDraft: string | null = null;
    // 대기열 기록은 파일이 바뀌었을 때만 다시 읽는다(100ms마다 끝부분을 읽지 않도록).
    let queueFileState = "";
    while (Date.now() < deadline) {
      if ((this.promptSubmittedAt.get(chatId) ?? 0) >= sentAt) return true;
      if (historyBaseline && this.hasNewRecordedUserMessage(adapter, historyBaseline, expectedPrompt)) return true;
      if (historyFile && adapter.hasQueuedPrompt) {
        const state = historyFileState(historyFile);
        if (state && state !== queueFileState) {
          queueFileState = state;
          if (adapter.hasQueuedPrompt(historyFile, expectedPrompt, sentAt)) return true;
        }
      }
      const snapshot = this.captureSnapshot(chatId);
      const initializing = adapter.isInitializing?.(snapshot) ?? false;
      const menuNow = Boolean(waitingMenu(adapter, snapshot));
      let stuck: boolean;
      if (readsDraft) {
        // 새 Codex가 MCP를 부팅하는 동안에는 붙여넣은 프롬프트가 입력창에 남아 있어도 "esc to interrupt"
        // 때문에 isBusy가 true다. 실제 초안이 남아 있으면 busy 신호보다 우선해 아직 제출되지 않은 것으로 본다.
        const draft = adapter.readPromptDraft!(snapshot);
        if (draft !== null) lastDraft = draft;
        if (!initializing && !menuNow && (draft === "" || (draft === null && adapter.isBusy(snapshot)))) return true;
        stuck = !!draft;
      } else {
        // 입력창을 읽지 못하는 공급자는 예전 규칙을 따른다: 연결된 기록이 있으면 기록만 증거로 인정한다.
        if (!historyBaseline && !initializing && !menuNow && (adapter.isBusy(snapshot) || adapter.isReady(snapshot))) return true;
        stuck = true;
      }
      if (retrySubmission && stuck && retries < 3 && Date.now() >= nextRetryAt) {
        sendTmuxEnter(tmuxName);
        retries += 1;
        nextRetryAt = Date.now() + 1_500;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // 입력창을 읽을 수 있는데 글이 남아 있지 않았다면 실패를 증명할 수 없다(승인 화면 등). 지우지 않는다.
    return readsDraft && !lastDraft;
  }

  // 시작·모델 변경 배너가 나타날 때까지 기다렸다가 감지된 모델명을 저장하고 웹에 알린다.
  // terminal.buffer는 스피너 등 과거 프레임까지 누적된 원시 로그라 오검출될 수 있어, tmux가 그려주는
  // 현재 화면 스냅샷(captureSnapshot)만 본다.
  private async detectAndStoreModel(chatId: number, provider: Provider, timeoutMs: number): Promise<void> {
    const adapter = this.adapters.get(provider);
    if (!adapter) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const snapshot = this.terminals.has(chatId) ? this.captureSnapshot(chatId) : "";
      const model = snapshot ? adapter.detectModel(snapshot) : null;
      this.logStateCheck("model", chatId, snapshot, model);
      if (model) {
        const current = this.database.prepare("SELECT model FROM chats WHERE id = ?").get(chatId) as { model: string | null } | undefined;
        if (current?.model !== model) {
          this.database.prepare("UPDATE chats SET model = ? WHERE id = ?").run(model, chatId);
          this.realtime.broadcast("chat_model", { chatId, model });
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  // Claude 하단 상태줄이 렌더링될 때까지 기다렸다가 감지된 권한 모드를 저장하고 웹에 알린다.
  // 터미널 부착 직후(아직 onData가 안 왔을 수 있음) 초기값을 채우는 용도.
  private async detectAndStorePermissionMode(chatId: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    // 기다리는 동안 터미널이 닫히고 빈 채팅이 지워질 수 있다. 그 뒤로는 읽을 화면도 채팅도 없다(#246).
    while (Date.now() < deadline && this.terminals.has(chatId)) {
      if (this.storePermissionModeIfChanged(chatId, this.captureSnapshot(chatId))) return;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  // onData가 올 때마다 현재 tmux 스냅샷에서 권한 모드를 다시 읽어 변경분만 저장·알림한다(Shift+Tab
  // 전환 직후 다음 화면 갱신에서 곧바로 반영됨).
  private detectPermissionModeChange(chatId: number, snapshot?: string): void {
    this.storePermissionModeIfChanged(chatId, snapshot ?? this.captureSnapshot(chatId));
  }

  // 스냅샷에서 권한 모드를 감지해 이전과 다르면 DB에 저장하고 브로드캐스트한다. 감지·갱신했으면 true.
  private storePermissionModeIfChanged(chatId: number, snapshot: string): boolean {
    const chat = this.getChat(chatId);
    const mode = snapshot ? this.getAdapter(chat.provider).detectPermissionMode?.(snapshot) ?? null : null;
    this.logStateCheck("permission-mode", chatId, snapshot, mode);
    if (!mode) return false;
    const current = this.database.prepare("SELECT permission_mode FROM chats WHERE id = ?").get(chatId) as { permission_mode: string | null } | undefined;
    if (current?.permission_mode !== mode) {
      this.database.prepare("UPDATE chats SET permission_mode = ? WHERE id = ?").run(mode, chatId);
      this.realtime.broadcast("chat_permission_mode", { chatId, mode });
    }
    return true;
  }

  // TUI 프롬프트가 화면에 나타날 때까지 제한 시간 동안 기다린다. 입력창에 미전송 초안이 남아 있어도
  // 입력 자체는 가능하므로 준비된 것으로 본다 — isReady는 빈 입력창만 인정해서(제출 확인이 그 성질에
  // 의존한다) 초안이 남으면 isReady·isBusy가 동시에 false가 되고, 매 전송이 15초 뒤 실패하며 상태를
  // 다시 error로 덮어써 사용자가 스스로 복구할 수 없는 교착이 됐다(채팅 #257에서 실제로 겪음).
  private async waitUntilReady(chatId: number, provider: Provider): Promise<ManagedTerminal> {
    const existing = this.terminals.get(chatId);
    if (existing) this.leaveCopyMode(existing);
    const deadline = Date.now() + 15_000;
    let lastAutoApprovalKickAt = 0;
    let menuSince = 0;
    let startupSince = 0;
    while (Date.now() < deadline) {
      const terminal = this.terminals.get(chatId);
      const exit = terminal ? undefined : this.exits.get(chatId);
      if (exit) throw TextError.from(exitMessage(this.getAdapter(provider).displayLabel, await exit));
      const buffered = terminal ? stripAnsi(terminal.buffer).slice(-4_000) : "";
      const snapshot = terminal ? this.captureSnapshot(chatId) : "";
      const adapter = this.getAdapter(provider);
      // 승인·선택 메뉴에는 입력창이 없어, 붙여넣은 글자가 그대로 메뉴 키 입력으로 새어 들어간다.
      // 15초를 기다렸다 원인을 알 수 없는 타임아웃을 내는 대신 곧바로 이유를 알려주고 막는다.
      const pendingMenu = terminal ? waitingMenu(adapter, snapshot) : null;
      // 자동 처리가 켜진 화면은 상태 스캔이 곧 넘기므로 실패시키지 않고 기다린다(#173·#174).
      // 정적 화면에서 idle poll(5초)만 기다리거나 stale fingerprint로 교착되지 않게 주기적으로 감지를 깨운다.
      if (terminal && pendingMenu && this.autoResolves(chatId, pendingMenu)) {
        const now = Date.now();
        if (now - lastAutoApprovalKickAt >= 500) {
          lastAutoApprovalKickAt = now;
          this.detectTerminalApproval(this.getChat(chatId), terminal, snapshot);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      if (pendingMenu?.requestType === "cli_update") {
        throw new TextError("CLI가 업데이트 안내를 띄우고 있어 메시지를 보내지 않았습니다. 권한 요청 카드에서 '업데이트' 또는 '건너뛰기'를 고른 뒤 다시 보내주세요.");
      }
      if (pendingMenu?.requestType === "trust_directory") {
        throw new TextError("CLI가 이 작업 폴더를 신뢰할지 묻고 있어 메시지를 보내지 않았습니다. 권한 요청 카드에서 '신뢰함'을 누르거나 터미널 탭에서 신뢰를 고른 뒤 다시 보내주세요.");
      }
      if (pendingMenu) {
        throw new TextError("지금은 승인 요청이 떠 있어 입력을 보낼 수 없습니다. 승인 카드에서 먼저 처리해주세요.");
      }
      // 로그인·약관·첫 설정 화면도 저절로 닫히지 않는다. 켜지면서 잠깐 스치는 화면은 넘긴다(#258).
      const blocker = terminal ? adapter.readStartupBlocker?.(snapshot) ?? null : null;
      if (!blocker) startupSince = 0;
      else if (!startupSince) startupSince = Date.now();
      else if (Date.now() - startupSince >= CLI_MENU_NOTICE_MS) throw TextError.from(startupBlockerMessage(adapter.displayLabel, blocker));
      // 승인 카드가 없는 선택 창은 저절로 닫히지 않는다. 15초를 기다리지 않고 바로 알린다(#205).
      if (!terminal || !adapter.isMenuOpen?.(snapshot)) menuSince = 0;
      else if (!menuSince) menuSince = Date.now();
      else if (Date.now() - menuSince >= CLI_MENU_NOTICE_MS) {
        throw new TextError("{provider}가 선택 창을 띄우고 있어 메시지를 보내지 않았습니다. 터미널 탭에서 고르거나 Esc로 닫은 뒤 다시 보내주세요.", { provider: adapter.displayLabel });
      }
      const initializing = adapter.isInitializing?.(snapshot) ?? false;
      if (terminal && !initializing && !blocker && (adapter.isReady(`${buffered}\n${snapshot}`) || hasPromptBox(adapter, snapshot))) {
        const current = this.database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId) as { status: string } | undefined;
        if (current?.status === "error") this.setStatus(chatId, "running", null);
        return terminal;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // CLI가 살아 있으면 이 글만 보내지 못한 것이다. 채팅을 오류로 바꾸면 하던 일이 목록과 작업 중 표시에서 사라진다(#365).
    if (!this.terminals.has(chatId)) this.setStatus(chatId, "error", phrase("CLI 입력 준비 시간을 초과했습니다."));
    else if (this.getChat(chatId).status === "error") this.setStatus(chatId, "running", null);
    throw new TextError("CLI가 입력 가능한 상태가 되지 않았습니다.");
  }

  // 브라우저 터미널의 원시 키 입력을 연결된 PTY에 전달한다.
  writeTerminal(chatId: number, data: string, user: AuthUser): void {
    const terminal = this.terminals.get(chatId);
    if (!terminal) throw new TextError("실행 중인 터미널이 없습니다.");
    this.leaveCopyMode(terminal);
    // tmux는 Esc 바이트 뒤에 다른 키가 이어지는지 0.5초 기다린다. 이름 있는 키로 보내면 바로 전달된다(#286).
    if (data === "\u001b") sendTmuxEscape(terminal.tmuxName);
    else terminal.pty.write(data);
    writeAudit(this.database, user.id, "terminal.input", "chat", chatId, { bytes: Buffer.byteLength(data) });
  }

  // 브라우저 터미널의 휠·스와이프를 tmux 기록(copy-mode) 이동으로 옮긴다. 양수는 과거, 음수는
  // 현재 방향이다. 웹 터미널은 tmux attach 클라이언트라 xterm 자체 스크롤백이 항상 비어 있어,
  // 이 경로가 없으면 실제 CLI처럼 이전 내역을 되짚어 볼 방법이 없다.
  scrollTerminal(chatId: number, lines: number): void {
    const terminal = this.terminals.get(chatId);
    if (!terminal) return;
    const amount = Math.trunc(Math.max(-TERMINAL_SCROLL_MAX_LINES, Math.min(TERMINAL_SCROLL_MAX_LINES, lines)));
    if (!amount) return;
    terminal.copyMode = scrollTmuxHistory(terminal.tmuxName, amount);
  }

  // 터미널 화면을 보는 사람이 없어지면 기록 보기를 끝낸다. 그대로 두면 한도·승인·작업중 판정이 멈춘다(#172).
  private releaseTerminalView(chatId: number): void {
    this.viewRows.delete(chatId);
    const terminal = this.terminals.get(chatId);
    if (terminal) this.leaveCopyMode(terminal);
  }

  // 데스크톱 패널 높이에 맞춰 PTY·tmux·서버 화면의 세로 행 수를 함께 바꾼다.
  resizeTerminal(chatId: number, rows: number): void {
    const nextRows = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.trunc(rows)));
    this.viewRows.set(chatId, nextRows);
    const terminal = this.terminals.get(chatId);
    if (!terminal) return;
    if (nextRows !== terminal.rows) {
      this.leaveCopyMode(terminal);
      // 줄 수가 바뀐 직후에는 CLI가 화면을 다시 그리는 중이라, 예약된 상태 판정을 미뤄 잘린 승인 화면을 읽지 않게 한다.
      if (terminal.stateScanTimer) clearTimeout(terminal.stateScanTimer);
      terminal.stateScanTimer = undefined;
      terminal.lastStateScanAt = Date.now();
      terminal.rows = nextRows;
      terminal.screen?.resize(DEFAULT_COLS, nextRows);
      terminal.pty.resize(DEFAULT_COLS, nextRows);
      resizeTmuxWindow(terminal.tmuxName, DEFAULT_COLS, nextRows);
    }
    this.refreshTerminal(chatId);
  }

  // 기록 보기 중에는 키 입력이 copy-mode 키 테이블에 먹히고 화면 스냅샷도 과거 내용이라, 입력·상태
  // 판정 전에 실시간 화면으로 되돌린다(실제 터미널에서 스크롤 중 타이핑하면 맨 아래로 돌아오는 것과 같다).
  private leaveCopyMode(terminal: ManagedTerminal): void {
    if (!terminal.copyMode) return;
    terminal.copyMode = false;
    exitTmuxCopyMode(terminal.tmuxName);
  }

  // 새 웹 클라이언트가 구독할 때 누적된 원시 바이트를 재생하는 대신 tmux가 그려주는 현재 화면 스냅샷을 전달한다.
  // 원시 바이트 재생은 120,000자 절단 시 ANSI 이스케이프 시퀀스 중간이 잘려 깨진 글자·중복 줄로 보이는 문제가 있었다.
  private captureSnapshot(chatId: number): string {
    const terminal = this.terminals.get(chatId);
    return terminal?.screen?.visibleText() ?? "";
  }

  // CLI가 빈 입력창에 미리 제안한 다음 말. 채팅 입력창에 옅게 보여준다(#228).
  promptSuggestion(chatId: number): string | null {
    const terminal = this.terminals.get(chatId);
    if (!terminal?.screen || terminal.copyMode) return null;
    const chat = this.database.prepare("SELECT provider FROM chats WHERE id = ?").get(chatId) as { provider: Provider } | undefined;
    const adapter = chat && this.adapters.get(chat.provider);
    return adapter?.readPromptSuggestion?.(this.captureSnapshot(chatId), terminal.screen.promptSuggestion())?.slice(0, 1_000) ?? null;
  }

  // 새 웹 클라이언트에 현재 화면·커서 초기 프레임을 즉시 보내고 서버가 소유한 tmux 클라이언트도 다시 그린다.
  private refreshTerminal(chatId: number): void {
    const terminal = this.terminals.get(chatId);
    if (!terminal) return;
    const snapshot = terminal.screen?.ansiSnapshot();
    if (snapshot) this.realtime.terminal(chatId, snapshot, terminal.rows);
    if (usesDirectTerminals()) return;
    const clients = spawnSync("tmux", ["list-clients", "-t", exactTmuxTarget(terminal.tmuxName), "-F", "#{client_pid} #{client_tty}"], { encoding: "utf8" });
    const ownClient = clients.status === 0
      ? clients.stdout.split("\n").find((line) => line.startsWith(`${terminal.pty.pid} `))
      : undefined;
    const tty = ownClient?.slice(ownClient.indexOf(" ") + 1);
    if (tty) spawnSync("tmux", ["refresh-client", "-t", tty]);
  }

  // 진행 중인 응답을 ESC로 중단시키고, 잠시 후 실제로 입력 가능한 상태로 돌아왔는지 확인해
  // 맞다면 "작업중" 표시를 바로 정리한다(놓쳐도 history-sync의 턴 종료 감지가 뒤따라 정리한다).
  async interrupt(chatId: number, user: AuthUser): Promise<void> {
    await this.interruptTurn(chatId, user);
    this.interruptListener?.(chatId);
  }

  private async interruptTurn(chatId: number, user: AuthUser): Promise<void> {
    const chat = this.getChat(chatId);
    if (this.structuredTransport?.owns(chatId)) {
      await this.structuredTransport.interrupt(chatId);
      writeAudit(this.database, user.id, "chat.interrupt", "chat", chatId, { transport: "app_server" });
      return;
    }
    const terminal = this.terminals.get(chatId);
    if (!terminal) throw new TextError("실행 중인 터미널이 없습니다.");
    // attach된 클라이언트 pty에 raw 0x1b 바이트를 직접 쓰면 클라이언트 쪽 이스케이프 시퀀스 파서에
    // 걸려 응답 생성이나 실행 중인 도구를 실제로는 중단시키지 못하는 경우가 있었다(Bash 도구 실행
    // 중 raw ESC로는 sleep이 끝까지 실행됐지만, tmux의 이름 있는 키 전송으로는 실제로 중단됨을 확인).
    // 기록 보기 중이면 Escape가 copy-mode 종료로만 소비되므로 먼저 실시간 화면으로 되돌린다.
    this.leaveCopyMode(terminal);
    sendTmuxKey(terminal.tmuxName, this.getAdapter(chat.provider).interruptKey?.(this.captureSnapshot(chatId)) ?? "Escape");
    writeAudit(this.database, user.id, "chat.interrupt", "chat", chatId);
    // Claude는 취소된 질문을 자기 입력창에 그대로 복구해두는데(웹 입력창 복구는 별개로 처리한다),
    // 그 복구된 글자가 실제 터미널 프롬프트에 남아있으면 어댑터 준비 판정이 "입력 중"으로 보아 다음
    // 전송이 15초 뒤 타임아웃된다. 복구가 반영될 시간을 준 뒤 방금 보낸 텍스트와 정확히 같은
    // 길이만큼만 Backspace를 보내 지운다.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const lastText = this.lastPromptText.get(chatId);
    if (lastText) sendTmuxBackspace(terminal.tmuxName, promptCharacterCount(lastText));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (this.getAdapter(chat.provider).isReady(this.captureSnapshot(chatId))) {
        setChatBusy(this.database, this.realtime, chatId, false);
        return;
      }
    }
  }

  // CLI가 받아 두고 아직 시작하지 않은 글을 읽는다. 쉬는 중에는 CLI 대기열이 남지 않으므로 작업 중일 때만 본다(#133).
  // 바로 보내는 중에는 곧 사라질 중간 상태라 비어 있다고 알린다(#184).
  cliQueue(chatId: number): CliQueueState {
    return this.cliQueueHolds.has(chatId) ? { items: [], canSendNow: false } : this.readCliQueue(chatId);
  }

  // 요청을 CLI에 넣고 바로 실행시키는 동안, 화면이 잠깐 거치는 CLI 대기열을 보여주지 않게 한다(#184).
  async withCliQueueHidden<T>(chatId: number, action: () => Promise<T>): Promise<T> {
    this.cliQueueHolds.set(chatId, (this.cliQueueHolds.get(chatId) ?? 0) + 1);
    try {
      return await action();
    } finally {
      const left = this.cliQueueHolds.get(chatId)! - 1;
      if (left) this.cliQueueHolds.set(chatId, left);
      else this.cliQueueHolds.delete(chatId);
    }
  }

  // 켜 둔 대화가 다른 앱이나 터미널에도 열려 있는지 본다. agy는 켤 때 한 번만 알려 주므로 그 터미널이 끝날 때까지 기억한다(#296).
  openElsewhere(chatId: number): OpenElsewhere | null {
    const chat = this.getChat(chatId);
    const terminal = this.terminals.get(chatId);
    if (!terminal) return null;
    const found = this.adapters.get(chat.provider)?.openElsewhere?.({ screen: this.captureSnapshot(chatId), historyFile: chat.history_file, sessionId: chat.provider_session_id }) ?? null;
    if (found && chat.provider === "antigravity") this.openedElsewhere.set(terminal, found);
    return found ?? this.openedElsewhere.get(terminal) ?? null;
  }

  // CLI 대기열을 실제로 읽는다. 바로 보내기의 진행 확인은 숨긴 동안에도 이 값을 쓴다.
  private readCliQueue(chatId: number): CliQueueState {
    const empty = { items: [], canSendNow: false };
    const chat = this.database.prepare("SELECT provider, busy, history_file FROM chats WHERE id = ?").get(chatId) as { provider: Provider; busy: number; history_file: string | null } | undefined;
    const adapter = chat && this.adapters.get(chat.provider);
    if (!chat?.busy || !adapter?.readCliQueue || !this.terminals.has(chatId)) return empty;
    const screen = this.captureSnapshot(chatId);
    const items = adapter.readCliQueue({ screen, historyFile: chat.history_file });
    return { items, canSendNow: items.length > 0 && Boolean(adapter.cliSendNowKey?.(screen)) };
  }

  // 이 채팅의 CLI가 대기열을 바로 보내는 키를 갖고 있는지 본다. 없으면 작업을 멈춘 뒤 보내야 한다(#157).
  supportsCliSendNow(chatId: number): boolean {
    return this.terminals.has(chatId) && Boolean(this.getAdapter(this.getChat(chatId).provider).cliSendNowKey);
  }

  // 방금 CLI에 넣은 요청이 대기열에 보일 때까지 기다렸다가 바로 보낸다. 그 사이 CLI가 스스로 시작했으면 할 일이 없다(#157).
  async sendCliQueueNowWhenListed(chatId: number, user: AuthUser, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.readCliQueue(chatId).canSendNow) {
      if (Date.now() >= deadline) {
        if (!this.readCliQueue(chatId).items.length) return;
        throw new TextError("요청은 CLI 대기열에 넣었지만 하던 작업을 멈추지 못했습니다. 지금 작업이 끝나면 실행됩니다.");
      }
      await new Promise((resolve) => setTimeout(resolve, CLI_QUEUE_POLL_MS));
    }
    await this.sendCliQueueNow(chatId, user);
  }

  // 하던 작업을 멈추고 CLI 대기열을 바로 보낸다. CLI가 단축키를 안내하는 화면에서만 누르고, 실제로 비워졌는지 확인한다(#133).
  async sendCliQueueNow(chatId: number, user: AuthUser): Promise<void> {
    const terminal = this.terminals.get(chatId);
    if (!terminal) throw new TextError("실행 중인 터미널이 없습니다.");
    this.leaveCopyMode(terminal);
    const key = this.getAdapter(this.getChat(chatId).provider).cliSendNowKey?.(this.captureSnapshot(chatId));
    const before = this.readCliQueue(chatId).items;
    if (!key || !before.length) throw new TextError("지금은 CLI 대기열을 바로 보낼 수 없습니다. 이미 실행을 시작했을 수 있습니다.");
    if (key === "escape") sendTmuxEscape(terminal.tmuxName);
    else if (key === "agy_send_now") sendTmuxAgySendNow(terminal.tmuxName);
    else if (key === "grok_send_now") sendTmuxEnter(terminal.tmuxName);
    else sendTmuxClaudeSendNow(terminal.tmuxName);
    writeAudit(this.database, user.id, "chat.cli_queue_send_now", "chat", chatId);
    for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, CLI_QUEUE_POLL_MS));
      // 누른 뒤에 새로 들어온 글은 남아 있어도 된다. 누를 때 있던 글이 모두 나갔으면 보낸 것이다(#294).
      if (!this.readCliQueue(chatId).items.some((item) => before.includes(item)) || (key === "agy_send_now" && AGY_QUEUE_SENDING.test(this.captureSnapshot(chatId)))) return;
    }
    throw new TextError("CLI가 바로 보내기에 반응하지 않았습니다. 터미널 모드에서 확인해 주세요.");
  }

  // Shift+Tab을 보내 Claude Code CLI의 기본(권한 요청)·auto-accept edits·plan mode를 다음 순서로 전환한다.
  cycleMode(chatId: number, user: AuthUser): void {
    const chat = this.getChat(chatId);
    if (!this.getAdapter(chat.provider).detectPermissionMode) throw new TextError("이 공급자는 모드 전환을 지원하지 않습니다.");
    const terminal = this.terminals.get(chatId);
    if (!terminal) throw new TextError("실행 중인 터미널이 없습니다.");
    sendTmuxShiftTab(terminal.tmuxName);
    writeAudit(this.database, user.id, "chat.mode_cycle", "chat", chatId);
  }

  // 채팅의 CLI 터미널(tmux 또는 직접 PTY)이 실제로 살아 있는지 확인한다.
  // 재시작 뒤 restore()는 error 채팅을 다시 붙이지 않아 메모리상 PTY만으로는 판단할 수 없다(#172).
  hasLiveTerminal(chatId: number): boolean {
    if (this.terminals.has(chatId)) return true;
    const row = this.database.prepare("SELECT tmux_name FROM chats WHERE id = ?").get(chatId) as { tmux_name: string } | undefined;
    return !!row && tmuxExists(row.tmux_name);
  }

  // CLI에 정상 종료를 요청하고 제한 시간 뒤 남은 tmux 세션을 강제 종료한다.
  // user가 null이면 유휴 자동 종료처럼 시스템이 스스로 실행한 종료라 감사 로그에 사용자를 남기지 않는다.
  async stop(chatId: number, user: AuthUser | null, keepEmpty = false): Promise<void> {
    const chat = this.getChat(chatId);
    if (this.structuredTransport?.owns(chatId)) {
      this.setStatus(chatId, "stopping", null);
      this.database.prepare("DELETE FROM rate_limit_waits WHERE chat_id = ?").run(chatId);
      this.structuredTransport.stop(chatId);
      this.clearChatCaches(chatId);
      writeAudit(this.database, user?.id ?? null, "terminal.stop", "chat", chatId, { transport: "app_server" });
      if (!keepEmpty) this.removeEmptyChatAfterTerminalExit(chatId);
      return;
    }
    this.setStatus(chatId, "stopping", null);
    // 사용자가 종료를 선택한 세션은 리밋이 풀린 뒤 시스템 입력으로 다시 시작하지 않는다.
    this.database.prepare("DELETE FROM rate_limit_waits WHERE chat_id = ?").run(chatId);
    const terminal = this.terminals.get(chatId);
    if (terminal) {
      terminal.pty.write("/exit\r");
      const slashDelay = this.getAdapter(chat.provider).promptQuirks?.slashCommandConfirmDelayMs;
      if (slashDelay) {
        await new Promise((resolve) => setTimeout(resolve, slashDelay));
        terminal.pty.write("\r");
      }
    }
    const deadline = Date.now() + 3_000;
    while (tmuxExists(chat.tmux_name) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    if (usesDirectTerminals()) killDirectTerminal(chat.tmux_name);
    else if (tmuxExists(chat.tmux_name)) spawnSync("tmux", ["kill-session", "-t", exactTmuxTarget(chat.tmux_name)], { stdio: "ignore" });
    const managed = this.terminals.get(chatId);
    if (managed?.busyPollTimer) clearInterval(managed.busyPollTimer);
    if (managed?.stateScanTimer) clearTimeout(managed.stateScanTimer);
    if (managed?.approvalVerifyTimer) clearTimeout(managed.approvalVerifyTimer);
    if (managed?.autoApproveRecheckTimer) clearTimeout(managed.autoApproveRecheckTimer);
    this.disposeTerminalScreen(managed);
    managed?.pty.kill();
    this.terminals.delete(chatId);
    this.clearChatCaches(chatId);
    this.setStatus(chatId, "stopped", null);
    writeAudit(this.database, user?.id ?? null, "terminal.stop", "chat", chatId);
    // 곧바로 다시 켤 채팅(#267)은 대화가 비어 있어도 지우지 않는다.
    if (!keepEmpty) this.removeEmptyChatAfterTerminalExit(chatId);
  }

  // 서버 종료 시 tmux는 유지하고 연결된 PTY 클라이언트만 정리한다.
  close(): void {
    this.closed = true;
    this.structuredTransport?.close();
    for (const terminal of this.terminals.values()) {
      if (terminal.busyPollTimer) clearInterval(terminal.busyPollTimer);
      if (terminal.stateScanTimer) clearTimeout(terminal.stateScanTimer);
      if (terminal.approvalVerifyTimer) clearTimeout(terminal.approvalVerifyTimer);
      if (terminal.autoApproveRecheckTimer) clearTimeout(terminal.autoApproveRecheckTimer);
      this.disposeTerminalScreen(terminal);
      terminal.pty.kill();
    }
    this.terminals.clear();
    this.lastStateLog.clear();
    this.inputQueues.clear();
    this.lastPromptText.clear();
    this.promptSubmittedAt.clear();
    for (const timer of this.emptyExitCleanupTimers.values()) clearTimeout(timer);
    this.emptyExitCleanupTimers.clear();
  }

  // tmux 세션에 PTY 클라이언트를 붙이고 출력을 실시간으로 중계한다.
  private attach(chat: ChatWithProject): void {
    if (this.terminals.has(chat.id)) return;
    // 직접 PTY 모드에서는 start()가 띄운 CLI 프로세스의 PTY를 그대로 쓴다(tmux attach 클라이언트가 없다).
    const direct = usesDirectTerminals() ? getDirectTerminal(chat.tmux_name) : undefined;
    if (usesDirectTerminals() && !direct) {
      this.setStatus(chat.id, "stopped", null);
      return;
    }
    const rows = direct?.rows ?? this.viewRows.get(chat.id) ?? DEFAULT_ROWS;
    // 서버 클라이언트에 보이는 영역이 tmux 창과 정확히 같아야 화면 하단(승인 메뉴·상태줄)이 판정·웹 터미널에서
    // 잘리지 않는다(#235). 이전 서버가 데스크톱 패널 높이로 고정한 창이 남아 있거나 tmux 상태줄이 켜져 있으면,
    // 커서를 숨긴 CLI는 tmux가 창 위쪽만 보여준다. 그래서 붙기 전에 상태줄을 끄고 창을 보고 있는 화면의 줄 수(없으면 기본)로 맞춘다.
    if (!direct) {
      // set-option의 -t는 창 대상이라 세션 형식(`=이름`)은 tmux 3.4에서 "no such session"으로 실패한다(`=이름:`을 쓴다).
      const status = spawnSync("tmux", ["set-option", "-t", exactTmuxWindowTarget(chat.tmux_name), "status", "off"], { encoding: "utf8" });
      if (status.status !== 0) terminalLog.warn("tmux 상태줄을 끄지 못했습니다", { chatId: chat.id, error: status.stderr?.trim() || status.error?.message });
      try {
        resizeTmuxWindow(chat.tmux_name, DEFAULT_COLS, rows);
      } catch (error) {
        terminalLog.warn("tmux 창 크기를 서버 터미널에 맞추지 못했습니다", { chatId: chat.id, error: error instanceof Error ? error.message : String(error) });
      }
      // 이전 서버에서 위로 스크롤해 둔 상태가 남아 있으면 과거 화면을 현재로 읽고 보낸 글도 먹힌다(#172).
      exitTmuxCopyMode(chat.tmux_name);
    }
    const child = direct ?? pty.spawn("tmux", ["attach-session", "-t", exactTmuxTarget(chat.tmux_name)], {
      name: "xterm-256color",
      cols: DEFAULT_COLS,
      rows,
      cwd: chat.workspace_path,
      env: { ...process.env, TERM: "xterm-256color" } as Record<string, string>,
    });
    const terminal: ManagedTerminal = {
      pty: child,
      screen: new TerminalScreen({ cols: DEFAULT_COLS, rows, scrollback: 0 }),
      buffer: "",
      approvalFingerprint: null,
      approvalCandidateFingerprint: null,
      tmuxName: chat.tmux_name,
      rows,
    };
    this.terminals.set(chat.id, terminal);
    this.exits.delete(chat.id);
    // detectTerminalApproval은 원래 onData(새 출력 도착)에서만 돌았는데, 서버 재시작 등으로 이미
    // "한도 초과 → 대기 프롬프트로 복귀"까지 끝나 화면이 정적으로 멈춘 채팅을 재attach하면 그 뒤로
    // 새 출력이 전혀 없어 감지가 한 번도 안 돌아 rate_limit_waits에 영영 안 올라갔다(실사용 재현:
    // Codex 한도 초과 채팅이 계속 "대기중"으로만 보임). syncTerminalBusy처럼 정적 화면도 주기적으로
    // 화면이 안 바뀌어도 현재 상태를 계속 재확인하게 한다.
    // 매 틱마다 스냅샷을 한 번만 찍어(spawnSync라 블로킹 호출임) detectTerminalApproval·syncTerminalBusy
    // 둘 다에 넘긴다 — 각자 따로 찍으면 매초 채팅당 tmux capture-pane을 두 번씩 부르게 된다.
    terminal.busyPollTimer = setInterval(() => {
      if (Date.now() - (terminal.lastStateScanAt ?? 0) >= TERMINAL_STATE_IDLE_POLL_MS) this.scanTerminalState(chat, terminal);
    }, TERMINAL_STATE_IDLE_POLL_MS);
    terminal.busyPollTimer.unref();
    void this.detectAndStoreModel(chat.id, chat.provider, 8_000);
    if (this.getAdapter(chat.provider).detectPermissionMode) void this.detectAndStorePermissionMode(chat.id, 8_000);
    this.setStatus(chat.id, "running", null);
    child.onData((data) => {
      terminal.buffer = `${terminal.buffer}${data}`.slice(-120_000);
      this.realtime.terminal(chat.id, data, terminal.rows);
      terminal.screen?.write(data, () => this.scheduleTerminalStateScan(chat, terminal));
    });
    child.onExit((event) => {
      if (terminal.busyPollTimer) clearInterval(terminal.busyPollTimer);
      if (terminal.stateScanTimer) clearTimeout(terminal.stateScanTimer);
      if (terminal.approvalVerifyTimer) clearTimeout(terminal.approvalVerifyTimer);
      if (terminal.autoApproveRecheckTimer) clearTimeout(terminal.autoApproveRecheckTimer);
      const { screen } = terminal;
      terminal.screen = undefined;
      // 껐다가 바로 켜면 옛 터미널의 종료가 새 터미널이 붙은 뒤에 온다. 새 터미널의 연결을 지우지 않는다(#246).
      const current = this.terminals.get(chat.id);
      // 서버를 끄며 끊은 연결도 채팅의 종료가 아니다.
      if (this.closed || current && current !== terminal) { screen?.dispose(); return; }
      this.terminals.delete(chat.id);
      this.clearChatCaches(chat.id);
      const alive = tmuxExists(chat.tmux_name);
      const wasStopping = (this.database.prepare("SELECT status FROM chats WHERE id = ?").get(chat.id) as { status: string } | undefined)?.status === "stopping";
      // CLI가 오류로 끝났는지는 종료 값으로만 정한다. tmux는 CLI의 종료 값을 알려 주지 않는다.
      const failed = !alive && !wasStopping && Boolean(direct && event?.exitCode);
      const { displayLabel } = this.getAdapter(chat.provider);
      this.setStatus(chat.id, alive ? "running" : failed ? "error" : "stopped", failed ? phrase("{name}가 꺼졌습니다.", { name: displayLabel }) : null);
      // 마지막 출력까지 화면에 반영된 뒤에 꺼진 이유를 읽는다.
      const exit = new Promise<string>((resolve) => {
        const read = (): void => { resolve(exitReason(screen?.visibleText() ?? "")); screen?.dispose(); };
        if (screen) screen.write("", read); else read();
      });
      if (!alive && !wasStopping) this.exits.set(chat.id, exit);
      if (failed) void exit.then((reason) => { if (!this.closed && this.exits.get(chat.id) === exit) this.setStatus(chat.id, "error", exitMessage(displayLabel, reason)); });
      // 프로세스가 사라지면 그 승인 요청에 응답해도 더 이상 전달할 대상이 없으므로, 승인 목록에
      // 방치되지 않게 자동으로 정리한다.
      if (!alive) {
        this.approvals.closeChatApprovals(chat.id, "터미널 세션이 종료되어 자동으로 정리되었습니다.");
        // stop()이 진행 중이면 그 함수가 terminal.stop 감사 기록을 남긴 뒤 삭제한다. 예기치 않은 종료만
        // 여기서 즉시 수명주기를 마감해 두 경로가 서로 상태/삭제 이벤트 순서를 뒤집지 않게 한다.
        // 오류로 꺼진 채팅은 이유를 볼 수 있게 남긴다.
        if (!wasStopping && !failed) this.removeEmptyChatAfterTerminalExit(chat.id);
      }
      // 사용자의 결정으로 터미널 종료 자체는 외부 알림을 보내지 않는다. 완료·승인·한도 알림은
      // 각각의 의미 있는 이벤트 경로에서 계속 발송한다.
    });
  }

  // 종료 경로가 겹쳐도 headless 터미널 화면을 한 번만 해제한다.
  private disposeTerminalScreen(terminal?: ManagedTerminal): void {
    terminal?.screen?.dispose();
    if (terminal) terminal.screen = undefined;
  }

  // PTY 출력이 몰릴 때 상태 판정을 짧은 주기로 합쳐 동기식 tmux 프로세스 생성을 제한한다.
  private scheduleTerminalStateScan(chat: ChatWithProject, terminal: ManagedTerminal): void {
    if (terminal.stateScanTimer) return;
    const elapsed = Date.now() - (terminal.lastStateScanAt ?? 0);
    const delay = Math.max(0, TERMINAL_STATE_SCAN_THROTTLE_MS - elapsed);
    terminal.stateScanTimer = setTimeout(() => {
      terminal.stateScanTimer = undefined;
      this.scanTerminalState(chat, terminal);
    }, delay);
    terminal.stateScanTimer.unref();
  }

  // 현재 화면을 한 번만 캡처해 승인·작업·권한 모드 판정에 함께 사용한다.
  private scanTerminalState(chat: ChatWithProject, terminal: ManagedTerminal): void {
    if (this.terminals.get(chat.id) !== terminal) return;
    // 기록 보기 중에는 화면이 과거 내용이라 승인·작업중 판정이 어긋난다. 실시간 화면으로 돌아온 뒤 다시 판정한다.
    if (terminal.copyMode) return;
    if (terminal.stateScanTimer) {
      clearTimeout(terminal.stateScanTimer);
      terminal.stateScanTimer = undefined;
    }
    terminal.lastStateScanAt = Date.now();
    const snapshot = this.captureSnapshot(chat.id);
    this.detectTerminalApproval(chat, terminal, snapshot);
    this.syncTerminalBusy(chat, snapshot);
    const suggestion = this.promptSuggestion(chat.id);
    if (suggestion !== (terminal.promptSuggestion ?? null)) {
      terminal.promptSuggestion = suggestion;
      this.realtime.broadcast("chat_prompt_suggestion", { chatId: chat.id, suggestion }, { skipTemporary: true });
    }
    if (this.getAdapter(chat.provider).detectPermissionMode) this.detectPermissionModeChange(chat.id, snapshot);
  }

  // tmux 현재 화면을 보조 신호로 삼아 JSONL 기록이 아직 안 따라온 틈을 메운다. busy는 켜진 뒤
  // history-sync가 놓치면 DB에 계속 남을 수 있으므로, 현재 화면이 명확히 입력 가능할 때만 내린다.
  private syncTerminalBusy(chat: ChatWithProject, snapshot?: string): void {
    const terminal = this.terminals.get(chat.id);
    if (!terminal) return;
    snapshot ??= this.captureSnapshot(chat.id);
    const adapter = this.getAdapter(chat.provider);
    this.logStateCheck("busy", chat.id, snapshot, { isBusy: adapter.isBusy(snapshot), isReady: adapter.isReady(snapshot) });
    const slash = this.slashCommands.get(chat.id);
    if (adapter.isBusy(snapshot)) {
      // 명령이 실제 작업을 시작했으면 도중에 낯선 화면이 나와도 작업 중을 끄지 않는다.
      if (slash) slash.worked = true;
      terminal.readySince = undefined;
      setChatBusy(this.database, this.realtime, chat.id, true);
      return;
    }
    if (adapter.isReady(snapshot)) {
      const current = this.database.prepare("SELECT busy FROM chats WHERE id = ?").get(chat.id) as { busy: number } | undefined;
      if (chat.provider === "claude" && current?.busy) {
        terminal.readySince ??= Date.now();
        if (Date.now() - terminal.readySince < 3_000) return;
      }
      setChatBusy(this.database, this.realtime, chat.id, false);
      return;
    }
    // composer가 실제로 보이는데 실행 표식이 없다면 작업 중이 아니라 미전송 초안 또는 빈 대기
    // 화면이다. isReady는 의도적으로 빈 composer만 인정하므로 이 상태를 별도로 내리지 않으면
    // 제출 성공 오판 뒤 DB busy=1이 영구 고착된다.
    const promptDraft = adapter.readPromptDraft?.(snapshot);
    if (promptDraft) {
      setChatBusy(this.database, this.realtime, chat.id, false);
      return;
    }
    terminal.readySince = undefined;
    // `/status`처럼 창만 연 명령은 작업이 아니므로 작업 중 표시를 푼다(#107).
    if (slash?.clearBusy && !slash.worked && Date.now() - slash.sentAt >= 1_500 && this.isSlashPanel(adapter, snapshot)) {
      setChatBusy(this.database, this.realtime, chat.id, false);
    }
  }

  // 공급자 TUI 출력에서 새 승인·선택 프롬프트를 감지해 웹 요청으로 전환한다.
  // terminal.buffer(120,000자 원시 누적 로그)를 같이 넘기면, 화면이 이미 넘어간 옛 y/n·선택 화면
  // 문구가 다음 onData 때 다시 감지 대상에 섞여 들어와 이미 해결된 요청을 새로 또 만들어냈다
  // (실제로 디렉터리 신뢰 확인을 답한 뒤에도 confirm_yn이 다시 뜨는 것으로 확인됨). detectAndStoreModel과
  // 같은 이유로, "지금 화면에 실제로 떠 있는가"만 봐야 하므로 tmux가 그려주는 현재 스냅샷만 사용한다.
  private detectTerminalApproval(chat: ChatWithProject, terminal: ManagedTerminal, snapshot?: string): void {
    const approvalSnapshot = snapshot ?? this.captureSnapshot(chat.id);
    const adapter = this.adapters.get(chat.provider);
    const hint = adapter?.detectApproval(approvalSnapshot);
    this.logStateCheck("approval", chat.id, approvalSnapshot, hint ?? null);
    if (!hint) {
      // 화면이 사라진 뒤 같은 명령·플랜 검토가 다시 요청되면 별도 승인으로 처리한다.
      if (/^(tool_permission_prompt|terminal_approval|generic_permission_prompt|plan_sidebar_review):/.test(terminal.approvalFingerprint ?? "")) {
        terminal.approvalFingerprint = null;
      }
      // 시각이 없는 안내는 다음에 다시 걸려도 문구가 같아, 사라지기만 해도 잊는다(#362).
      if (adapter?.isBusy(approvalSnapshot) || /try again later/i.test(terminal.approvalFingerprint ?? "")) this.forgetLimitNotice(terminal);
      terminal.autoApprovedFingerprint = null;
      terminal.autoApprovedAt = undefined;
      terminal.autoApproveRetryCount = 0;
      if (terminal.autoApproveRecheckTimer) {
        clearTimeout(terminal.autoApproveRecheckTimer);
        terminal.autoApproveRecheckTimer = undefined;
      }
      return;
    }
    const fingerprint = approvalFingerprint(hint);
    // 자동 승인 키를 보냈는데도 같은 실행 권한 프롬프트가 일정 시간 이상 남아 있으면(직전과 같은
    // 명령이 연속 요청돼 !hint 프레임을 놓쳤거나 TUI 전환 중 키가 씹힌 경우) 제한 횟수 안에서 재시도한다.
    if (
      terminal.approvalFingerprint === fingerprint
      && hint.executionPermission
      && this.autoResolves(chat.id, hint)
      && terminal.autoApprovedFingerprint === fingerprint
      && typeof terminal.autoApprovedAt === "number"
      && Date.now() - terminal.autoApprovedAt >= AUTO_APPROVE_STALE_RETRY_MS
      && (terminal.autoApproveRetryCount ?? 0) < AUTO_APPROVE_MAX_RETRIES
    ) {
      terminal.approvalFingerprint = null;
    }
    if (terminal.approvalFingerprint === fingerprint || terminal.approvalCandidateFingerprint === fingerprint) return;
    terminal.approvalCandidateFingerprint = fingerprint;
    if (terminal.approvalVerifyTimer) clearTimeout(terminal.approvalVerifyTimer);
    // TUI 화면은 assistant 답변·도구 출력에도 권한 프롬프트와 같은 문구가 잠깐 찍힐 수 있으므로,
    // 짧게 기다린 뒤 같은 프롬프트가 여전히 현재 화면 하단에 있는 경우에만 승인 카드로 만든다.
    terminal.approvalVerifyTimer = setTimeout(() => this.confirmTerminalApproval(chat.id, fingerprint), 900);
    terminal.approvalVerifyTimer.unref();
  }

  // 새 턴이 시작됐으면 지난 한도 안내를 잊는다. 그 뒤에 같은 문구가 뜨면 새로 걸린 것이다(#362, #400).
  // 시각이 적힌 안내는 화면이 잠깐 가려졌다 다시 보인 것일 수 있어, 사라진 것만으로는 잊지 않는다.
  private forgetLimitNotice(terminal: ManagedTerminal): void {
    if (/^(rate_limit_options|session_limit_notice):/.test(terminal.approvalFingerprint ?? "")) terminal.approvalFingerprint = null;
  }

  // 같은 승인 화면이 계속 보일 때만 웹 요청을 생성하고 관리자 정책을 적용한다.
  private confirmTerminalApproval(chatId: number, expectedFingerprint: string): void {
    const terminal = this.terminals.get(chatId);
    if (!terminal || terminal.approvalCandidateFingerprint !== expectedFingerprint) return;
    terminal.approvalCandidateFingerprint = null;
    terminal.approvalVerifyTimer = undefined;
    if (terminal.copyMode) return;
    const chat = this.getChat(chatId);
    const approvalSnapshot = this.captureSnapshot(chatId);
    const hint = this.adapters.get(chat.provider)?.detectApproval(approvalSnapshot);
    this.logStateCheck("approval-confirm", chat.id, approvalSnapshot, hint ?? null);
    if (!hint) return;
    const fingerprint = approvalFingerprint(hint);
    if (fingerprint !== expectedFingerprint || terminal.approvalFingerprint === fingerprint) return;
    terminal.approvalFingerprint = fingerprint;
    const isRateLimit = hint.requestType === "rate_limit_options";
    // 창을 닫는 키를 보내지 못해도 한도를 본 사실은 남는다.
    if (isRateLimit || hint.requestType === "session_limit_notice") noteLimitSeen(this.database, chat.id, hint.summary);
    // 선택 메뉴 없이 "한도에 걸렸다" 배너만 지나가고 곧바로 idle로 돌아간 경우엔 사람이 누를 키 자체가
    // 없다. 승인 카드로 만들어 autoResolve를 태우면, 이 requestType엔 맞는 키 매핑이 없어
    // approvalInput()의 기본값("1\r")이 그대로 idle 프롬프트에 "1"을 타이핑해 새 메시지로 보내버리는
    // 사고가 난다 — 그래서 승인 카드를 거치지 않고 대기 목록에만 바로 올린다.
    if (hint.requestType === "session_limit_notice") {
      this.registerRateLimitWait(chat, hint.summary);
      return;
    }
    // 한도 선택 화면은 사람이 누를 때까지 기다리지 않고 "재설정까지 대기"를 바로 자동 선택하므로, 볼
    // 새도 없이 곧바로 처리될 "승인 필요" 알림은 굳이 띄우지 않는다(notify=false).
    const autoResolve = !isRateLimit && this.autoResolves(chat.id, hint);
    if (autoResolve && hint.executionPermission) {
      // 사용자가 방금 프롬프트를 붙여넣는 중이면 자동 승인 키("1" 등)를 끼워 넣지 않고 다음 스캔으로 넘긴다.
      if (this.promptPastingChats.has(chatId)) {
        terminal.approvalFingerprint = null;
        return;
      }
      // 기존 대기 카드에는 소급 적용하지 않는다. 질문으로 바뀌었으면 키를 보내지 않고 다음 감지를 기다린다.
      if (this.database.prepare("SELECT 1 FROM approvals WHERE chat_id = ? AND status = 'pending'").get(chat.id)) {
        terminal.approvalFingerprint = null;
        return;
      }
      const adapter = this.getAdapter(chat.provider);
      const live = this.captureSnapshot(chatId);
      const current = adapter.detectApproval(live);
      if (!current?.executionPermission || current.requestType !== hint.requestType || current.summary !== hint.summary) {
        terminal.approvalFingerprint = null;
        return;
      }
      const input = adapter.resolveApprovalInput?.("accept", hint.requestType, live);
      if (input) {
        const id = this.approvals.createTerminalApproval(chat.id, chat.provider, hint.summary, hint.requestType, false);
        this.sendApprovalInput(terminal, input);
        this.approvals.autoResolve(id, "accept", false);
        const retries = terminal.autoApprovedFingerprint === fingerprint ? (terminal.autoApproveRetryCount ?? 0) + 1 : 1;
        terminal.autoApprovedFingerprint = fingerprint;
        terminal.autoApprovedAt = Date.now();
        terminal.autoApproveRetryCount = retries;
        if (terminal.autoApproveRecheckTimer) clearTimeout(terminal.autoApproveRecheckTimer);
        if (retries < AUTO_APPROVE_MAX_RETRIES) {
          terminal.autoApproveRecheckTimer = setTimeout(() => {
            terminal.autoApproveRecheckTimer = undefined;
            this.scanTerminalState(chat, terminal);
          }, AUTO_APPROVE_STALE_RETRY_MS + 100);
          terminal.autoApproveRecheckTimer.unref();
        }
      } else {
        this.approvals.createTerminalApproval(chat.id, chat.provider, hint.summary, hint.requestType, true, this.promptPayload(chat, hint));
      }
      return;
    }
    const extraPayload = this.promptPayload(chat, hint);
    const approvalId = this.approvals.createTerminalApproval(chat.id, chat.provider, hint.summary, hint.requestType, !isRateLimit && !autoResolve, extraPayload);
    if (autoResolve) {
      // 같은 채팅에 다른 종류의 대기 카드가 이미 있으면 그 ID가 돌아오므로, 이번 화면의 카드일 때만 확정한다.
      const created = this.database.prepare("SELECT request_type FROM approvals WHERE id = ?").get(approvalId) as { request_type: string } | undefined;
      if (created?.request_type === hint.requestType) this.approvals.autoResolve(approvalId, this.cliPrompts?.autoDecision(hint.requestType) ?? "accept");
      return;
    }
    if (isRateLimit) {
      // rate_limit_options 승인을 사람 개입 없이 즉시 "재설정까지 대기"로 확정한다(decided_by는
      // 시스템이 자동 처리했다는 뜻으로 비워둔다).
      this.approvals.autoResolve(approvalId, "accept");
      this.registerRateLimitWait(chat, hint.summary);
    }
  }

  // Claude StopFailure(rate_limit) 훅의 보완 경로(#94). 화면 감지가 이미 대기를 등록했으면 그 값(화면의
  // 리셋 시각)을 덮지 않고 아무것도 하지 않는다. 훅 세부 문구에서 리셋 시각을 못 읽으면 resume_after가
  // 비어 재개 서비스가 그 계정 사용량의 실제 회복을 보고 이어 준다. 비어 있던 시각은 나중에 알게 되면 채운다(#316).
  registerRateLimitWaitFromHook(chatId: number, details: string | null): boolean {
    if (this.database.prepare("SELECT 1 FROM rate_limit_waits WHERE chat_id = ?").get(chatId)) {
      const resumeAfter = parseLimitResetTime(details ?? "", new Date())?.toISOString() ?? null;
      this.database.prepare("UPDATE rate_limit_waits SET resume_after = ? WHERE chat_id = ? AND resume_after IS NULL").run(resumeAfter, chatId);
      return false;
    }
    const chat = this.database.prepare("SELECT 1 FROM chats WHERE id = ? AND status IN ('starting', 'running', 'resuming')").get(chatId);
    if (!chat) return false;
    this.registerRateLimitWait(this.getChat(chatId), details ?? "");
    return true;
  }

  // 이 채팅을 rate_limit_waits에 올려두면, 실제 리셋 시각이 됐을 때 rate-limit-resume 서비스가 "계속"을
  // 보내 하던 작업을 이어가게 한다. 선택 메뉴가 있는 rate_limit_options·선택 메뉴 없이 배너만 뜬
  // session_limit_notice 둘 다 여기서 공통으로 처리한다. "한도에 걸렸다" 자체는 사람이 알아야 하는
  // 이벤트라(rate_limit_options는 승인 카드가 notify=false로 안 뜨므로 더더욱) 여기서 별도로 알린다.
  private registerRateLimitWait(chat: ChatWithProject, summary: string): void {
    // 한도로 멈춘 리뷰는 다른 모델이 이어받았으므로 기다렸다가 다시 시작하지 않는다. 사용자가 그 채팅을 직접 쓰면 기다린다(#316).
    if (isResumeCancelled(this.database, chat.id)) return;
    const resumeAfter = parseLimitResetTime(summary, new Date())?.toISOString() ?? null;
    this.database.prepare(`
      INSERT INTO rate_limit_waits(chat_id, provider, resume_after, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(chat_id) DO UPDATE SET provider = excluded.provider, resume_after = excluded.resume_after, created_at = CURRENT_TIMESTAMP
    `).run(chat.id, chat.provider, resumeAfter);
    const label = this.getAdapter(chat.provider).displayLabel;
    // 알림 채널의 중복 전송 방지는 event_id가 완전히 같을 때만 걸린다(ntfy.ts 등이 DB에서 event_id로
    // 조회). 예전엔 Date.now()를 넣어 호출마다 매번 새 ID가 됐는데, 그러면 in-memory
    // approvalFingerprint가 리셋되는 서버 재시작 직후 tmux 화면에 남아있는 "같은" 한도 배너를 다시
    // 감지했을 때(실제 새 이벤트가 아닌데도) 중복 알림이 그대로 나갔다(실사용 보고로 확인, 재시작
    // 시점과 겹치는 두 번 연속 발송을 DB에서도 확인함). 리셋 시각(resumeAfter)까지 같으면 같은 한도
    // 에피소드로 보고 같은 ID를 써서 중복을 막는다 — 리셋 시각을 못 읽은 경우에만 배너 문구로 대체한다.
    void this.notifications.notify(
      `rate-limit-hit:${chat.id}:${resumeAfter ?? summary}`,
      "rate_limit_hit",
      `${label} 사용량 한도에 걸려 재설정까지 대기합니다.\n채팅 ID: ${chat.id}`,
    );
  }

  // 터미널 스크래핑 기반 승인이 지금도 실제로 화면에 떠 있는지 재확인한다("닫기"가 안전한지 판단하는
  // 용도로만 쓰며, 여기서는 절대 키 입력을 보내지 않는다). 프로세스가 사라졌거나 화면이 이미 다른
  // 상태로 넘어갔으면 더 이상 응답을 기다리는 게 아니므로 false를 반환해 web 쪽 정리를 허용한다.
  private isTerminalApprovalLive(chatId: number, requestType: string): boolean {
    if (!this.terminals.has(chatId)) return false;
    const chat = this.getChat(chatId);
    const hint = this.adapters.get(chat.provider)?.detectApproval(this.captureSnapshot(chatId));
    return hint?.requestType === requestType;
  }

  // 지금 터미널에 떠 있는 요청을 카드와 비교할 수 있게 읽는다. 없으면 null이다.
  private readTerminalPrompt(chatId: number): TerminalPrompt | null {
    if (!this.terminals.has(chatId)) return null;
    const chat = this.getChat(chatId);
    const hint = this.adapters.get(chat.provider)?.detectApproval(this.captureSnapshot(chatId));
    return hint ? { requestType: hint.requestType, summary: hint.summary, payload: this.promptPayload(chat, hint) } : null;
  }

  // 승인 카드에 설명과 함께 저장할 질문 선택지나 계획 본문을 만든다.
  private promptPayload(chat: ChatWithProject, hint: ApprovalHint): Record<string, unknown> | undefined {
    // 일부만 읽은 권한 요청은 선택지를 고르게 하지 않고 거부만 받는다.
    if (!hint.executionPermission && hint.options && !hint.incomplete) {
      return { interactiveQuestion: true, ...(hint.question ? { question: hint.question } : {}), options: hint.options, ...(hint.multiSelect ? { multiSelect: true } : {}) };
    }
    if (hint.requestType !== "plan_sidebar_review") return hint.incomplete ? { incomplete: true } : undefined;
    const { plan, title } = this.planReviewOf(chat, hint);
    return { plan, title };
  }

  // 계획 원문은 초안 파일을 우선하고, 없으면 화면에 보이는 글을 쓴다.
  private planReviewOf(chat: ChatWithProject, hint: ApprovalHint): PlanReview {
    const draft = this.adapters.get(chat.provider)?.readPlanReviewDraft?.(chat.history_file, chat.provider_session_id);
    return { plan: draft || hint.plan || hint.summary, summary: hint.summary, title: phrase("계획 검토 · 실행 승인") };
  }

  // 지금 터미널에 떠 있는 계획을 읽는다. 계획 창이 없으면 null이다.
  private readPlanReview(chatId: number): PlanReview | null {
    if (!this.terminals.has(chatId)) return null;
    const chat = this.getChat(chatId);
    const hint = this.adapters.get(chat.provider)?.detectApproval(this.captureSnapshot(chatId));
    return hint?.requestType === "plan_sidebar_review" ? this.planReviewOf(chat, hint) : null;
  }

  // 웹에서 선택한 터미널 승인 결정을 현재 화면에 맞는 키 입력으로 변환한다.
  // rate_limit_options는 "대기"가 항상 몇 번인지(혹은 애초에 선택 메뉴가 뜨는지)를 고정 가정하지 않고,
  // 지금 화면을 실제로 봐서 판단한다(resolveRateLimitInput). 확신 못 하면 아무 키도 보내지 않는다 —
  // 예전엔 무조건 "1\r"을 보내서, Codex처럼 선택 메뉴 없이 안내 문구만 뜨는 화면에서 "1"이 그대로
  // 채팅 메시지로 전송돼버리는 문제가 있었다.
  private applyTerminalApproval(chatId: number, decision: ApprovalDecision, requestType: string, answer?: string): void {
    const terminal = this.terminals.get(chatId);
    const chat = this.getChat(chatId);
    const adapter = this.adapters.get(chat.provider);
    // Claude 2.1.353 auto mode 우측 플랜 사이드바: 현재 화면에 여전히 [ Start ] 대기 중인지 재검증한 뒤,
    // - 승인(accept): 기본 대기 상태면 Enter, 코멘트 포커스 상태면 Esc(복귀)→Enter로 [ Start ] 실행
    // - 수정 요청(decline + feedback): 네이티브 `→ to comment` 경로로 포커스해 피드백을 전송(사이드바 유지·자동 갱신)
    // - 취소(cancel)·닫기(dismiss): Esc(코멘트 포커스 상태면 Esc 2회)로 사이드바 닫기
    if (terminal && requestType === "plan_sidebar_review") {
      const planScreen = this.captureSnapshot(chatId);
      const liveHint = adapter?.detectApproval(planScreen);
      if (!liveHint || liveHint.requestType !== "plan_sidebar_review") return;
      if (adapter?.answerPlan) {
        const steps = adapter.answerPlan(planScreen, decision === "acceptForSession" ? "accept" : decision, decision === "decline" ? (answer ?? "").trim() : "");
        if (steps) this.runQuestionSteps(chatId, terminal, steps);
        return;
      }
      const focused = Boolean(liveHint.planSidebarFocused);
      this.leaveCopyMode(terminal);
      if (decision === "accept" || decision === "acceptForSession") {
        if (focused) {
          sendTmuxEscape(terminal.tmuxName);
          setTimeout(() => { try { if (this.terminals.has(chatId)) sendTmuxEnter(terminal.tmuxName); } catch { /* ignore */ } }, 180).unref();
        } else {
          sendTmuxEnter(terminal.tmuxName);
        }
        return;
      }
      const feedback = decision === "decline" ? (answer ?? "").trim() : "";
      if (feedback) {
        const submitComment = (): void => {
          try {
            if (!this.terminals.has(chatId)) return;
            pastePromptToTmux(terminal.tmuxName, feedback);
            setTimeout(() => { try { sendTmuxEnter(terminal.tmuxName); } catch { /* ignore */ } }, 150).unref();
          } catch { /* ignore */ }
        };
        if (focused) {
          submitComment();
        } else {
          sendTmuxRight(terminal.tmuxName);
          setTimeout(submitComment, 220).unref();
        }
        return;
      }
      sendTmuxEscape(terminal.tmuxName);
      if (focused) {
        setTimeout(() => { try { if (this.terminals.has(chatId)) sendTmuxEscape(terminal.tmuxName); } catch { /* ignore */ } }, 180).unref();
      }
      return;
    }
    // 터미널 번호 선택형 질문 카드(Antigravity ask_question 등)에서 고른 선택지 번호·직접 입력을 그대로 전달한다.
    if (terminal && answer && requestType === "tool_permission_prompt" && (decision === "accept" || decision === "acceptForSession")) {
      try {
        const parsed = JSON.parse(answer) as { selectedIndex?: string; selectedIndexes?: unknown; customText?: string };
        const selectedIndex = typeof parsed.selectedIndex === "string" && /^(?:\d+|[a-z])$/.test(parsed.selectedIndex.trim())
          ? parsed.selectedIndex.trim()
          : null;
        const customText = typeof parsed.customText === "string" ? parsed.customText.trim() : "";
        const selectedIndexes = Array.isArray(parsed.selectedIndexes)
          ? parsed.selectedIndexes.filter((index): index is string => typeof index === "string" && /^(?:\d+|[a-z])$/.test(index)) : [];
        if (adapter?.answerQuestion) {
          const screen = this.captureSnapshot(chatId);
          const live = adapter.detectApproval(screen);
          // 이미 답했거나 다른 질문으로 넘어갔으면 아무 키도 보내지 않는다.
          if (live?.requestType !== requestType || !live.options || (terminal.approvalFingerprint && approvalFingerprint(live) !== terminal.approvalFingerprint)) return;
          const steps = adapter.answerQuestion(screen, selectedIndexes.length ? selectedIndexes : selectedIndex ? [selectedIndex] : [], customText);
          if (steps) this.runQuestionSteps(chatId, terminal, steps);
          return;
        }
        if (selectedIndexes.length || (Array.isArray(parsed.selectedIndexes) && customText)) {
          this.answerMultiSelect(chatId, terminal, requestType, selectedIndexes, customText);
          return;
        }
        if (selectedIndex) {
          // 터미널에서 이미 질문이 답해졌거나 닫힌 뒤 지연된 웹 응답이 일반 프롬프트로 오입력되지 않게 현재 화면을 재검증한다.
          const liveHint = adapter?.detectApproval(this.captureSnapshot(chatId));
          const optionStillActive = Boolean(
            liveHint
            && liveHint.requestType === requestType
            && liveHint.options?.some((option) => option.index === selectedIndex)
            && (!terminal.approvalFingerprint || approvalFingerprint(liveHint) === terminal.approvalFingerprint),
          );
          if (!optionStillActive) return;
          this.sendApprovalInput(terminal, selectedIndex);
          // 직접 입력 칸을 고른 때만 글을 적는다. 다른 선택지에 붙은 글은 답한 뒤 열린 대화 입력창에 들어간다.
          if (customText && liveHint!.options!.some((option) => option.index === selectedIndex && isWriteInOption(option.label))) {
            setTimeout(() => {
              try {
                if (this.terminals.get(chatId) !== terminal || adapter?.isReady(this.captureSnapshot(chatId))) return;
                pastePromptToTmux(terminal.tmuxName, customText);
                setTimeout(() => { try { sendTmuxEnter(terminal.tmuxName); } catch { /* ignore */ } }, 150).unref();
              } catch { /* ignore */ }
            }, 220).unref();
          }
          return;
        }
      } catch {
        // JSON이 아니면 일반 승인 키 경로로 이어간다.
      }
    }
    // 업데이트 안내에서 "업데이트"를 고르면 화면은 건너뛰고 WAM이 백그라운드에서 공급자 업데이트를 실행한다(#173).
    if (requestType === "cli_update" && (decision === "accept" || decision === "acceptForSession")) this.cliPrompts?.requestUpdate(chat.provider);
    // 화면을 봐야 결정할 수 있는 공급자만 스냅샷을 뜬다(캡처 자체가 tmux 호출이라 매번 할 이유가 없다).
    const resolveFromScreen = (): string | null => {
      if (requestType === "rate_limit_options" && (decision === "accept" || decision === "acceptForSession")) {
        return adapter?.resolveRateLimitInput?.(decision, this.captureSnapshot(chatId)) ?? null;
      }
      if (adapter?.resolveApprovalInput) return adapter.resolveApprovalInput(decision, requestType, this.captureSnapshot(chatId));
      return null;
    };
    const needsScreen = (requestType === "rate_limit_options" && (decision === "accept" || decision === "acceptForSession"))
      || !!adapter?.resolveApprovalInput;
    const input = needsScreen ? resolveFromScreen() : adapter?.approvalInput(decision, requestType);
    if (!terminal || !input) return;
    // 요청이 이미 사라졌으면 번호가 입력창에 글로 들어가 전송되므로 보내지 않는다.
    if (adapter?.detectApproval(this.captureSnapshot(chatId))?.requestType !== requestType) return;
    this.sendApprovalInput(terminal, input);
  }

  // 공급자가 정한 키를 차례로 보낸다. 화면이 따라올 시간을 두고, 세션이 바뀌면 남은 키는 버린다(#227).
  private runQuestionSteps(chatId: number, terminal: ManagedTerminal, steps: QuestionStep[]): void {
    this.leaveCopyMode(terminal);
    steps.forEach((step, index) => {
      setTimeout(() => {
        try {
          if (this.terminals.get(chatId) !== terminal) return;
          if ("press" in step) sendTmuxKey(terminal.tmuxName, step.press);
          else pastePromptToTmux(terminal.tmuxName, step.paste);
        } catch { /* 세션이 이미 끝났으면 보낼 곳이 없다 */ }
      }, index * 220).unref();
    });
  }

  // 복수 선택 질문에 답한다. 번호 키는 체크를 뒤집으므로 지금 화면과 다른 항목만 누르고, 마지막에 Enter로 제출한다(#225).
  private answerMultiSelect(chatId: number, terminal: ManagedTerminal, requestType: string, selected: string[], customText: string): void {
    const hint = this.adapters.get(this.getChat(chatId).provider)?.detectApproval(this.captureSnapshot(chatId));
    // 이미 답했거나 다른 질문으로 넘어갔으면 아무 키도 보내지 않는다.
    if (!hint?.multiSelect || hint.requestType !== requestType || !hint.options) return;
    if (terminal.approvalFingerprint && approvalFingerprint(hint) !== terminal.approvalFingerprint) return;
    const boxes = hint.options.filter((option) => option.checked !== undefined);
    const writeIn = hint.options.find((option) => option.checked === undefined);
    const steps: Array<() => void> = boxes.filter((option) => option.checked !== selected.includes(option.index))
      .map((option) => () => this.sendApprovalInput(terminal, option.index));
    if (customText && writeIn) {
      steps.push(() => this.sendApprovalInput(terminal, writeIn.index), () => pastePromptToTmux(terminal.tmuxName, customText));
    }
    steps.push(() => sendTmuxEnter(terminal.tmuxName));
    steps.forEach((step, index) => {
      setTimeout(() => {
        try { if (this.terminals.get(chatId) === terminal) step(); } catch { /* 세션이 이미 끝났으면 보낼 곳이 없다 */ }
      }, index * 220).unref();
    });
  }

  // 수동·자동 승인 모두 현재 화면에서 검증한 입력만 같은 경로로 보낸다.
  private sendApprovalInput(terminal: ManagedTerminal, input: string): void {
    // 웹에서 기록을 위로 올려둔 상태면 승인 키가 copy-mode에 먹히므로 먼저 실시간 화면으로 되돌린다.
    this.leaveCopyMode(terminal);
    // ESC·Enter는 raw 바이트로 직접 쓰면 attach된 클라이언트의 이스케이프 시퀀스 파서에 걸려 실제로는
    // 반영되지 않는 경우가 있어(interrupt()에서 확인한 것과 같은 문제) tmux 이름 있는 키로 보낸다.
    if (input === "\u001b") { sendTmuxEscape(terminal.tmuxName); return; }
    // 번호 없는 선택 메뉴는 아래 화살표로 커서를 옮긴 뒤 Enter로 고른다(Claude 폴더 신뢰 확인).
    // 같은 순간에 보내면 메뉴가 이동을 반영하기 전에 Enter가 처리될 수 있어 잠깐 간격을 둔다.
    if (input.startsWith("\u001b[B")) {
      sendTmuxDown(terminal.tmuxName);
      if (input.endsWith("\r")) setTimeout(() => { try { sendTmuxEnter(terminal.tmuxName); } catch { /* 세션이 이미 끝났으면 보낼 곳이 없다 */ } }, 200).unref();
      return;
    }
    const digits = input.replace(/\r$/, "");
    if (digits) terminal.pty.write(digits);
    if (input.endsWith("\r")) sendTmuxEnter(terminal.tmuxName);
  }

  // 채팅과 프로젝트 경로를 함께 조회한다.
  private getChat(chatId: number): ChatWithProject {
    const chat = this.database.prepare(`
      SELECT c.*, p.path AS project_path, COALESCE(c.worktree_path, p.path) AS workspace_path
      FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?
    `).get(chatId) as ChatWithProject | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.");
    return chat;
  }

  // 공급자 ID로 어댑터를 찾아 서비스가 공급자별 분기를 직접 갖지 않게 한다.
  private getAdapter(provider: Provider): ProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    return adapter;
  }

  // 모델 변경 시 어댑터가 필요한 tmux 조작과 화면 대기를 수행할 수 있게 하는 좁은 IO 인터페이스를 만든다.
  private tmuxIO(chatId: number, tmuxName: string, adapter: ProviderAdapter): TmuxIO {
    return {
      tmuxName,
      sendText: (value) => sendTmuxText(tmuxName, value),
      sendEnter: () => sendTmuxEnter(tmuxName),
      sendLeft: () => sendTmuxLeft(tmuxName),
      sendDown: () => sendTmuxDown(tmuxName),
      sendRight: () => sendTmuxRight(tmuxName),
      wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      snapshot: () => this.captureSnapshot(chatId),
      waitForModelMenu: (part, timeoutMs) => this.waitForModelMenu(chatId, adapter, part, timeoutMs),
    };
  }

  // 채팅 상태와 오류를 갱신하고 웹에 알린다.
  private setStatus(chatId: number, status: ChatRecord["status"], message: Message | null): void {
    const error = message && plainText(message); const errorText = message && typeof message !== "string" ? message : undefined;
    this.database.prepare("UPDATE chats SET status = ?, last_error = ?, last_error_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(status, error, errorText ? JSON.stringify(errorText) : null, chatId);
    console.debug("[web-agent-manager:chat:server]", "status:update", { at: new Date().toISOString(), chatId, status, hasError: Boolean(error) });
    this.realtime.broadcast("chat_status", { chatId, status, error, errorText });
    // 터미널이 멈추거나 오류가 나면 더 이상 응답을 생성할 수 없으므로 생성 중 표시를 정리한다.
    if (status === "stopped" || status === "error") setChatBusy(this.database, this.realtime, chatId, false);
  }
}
