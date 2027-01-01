import type { ChatPhoneService } from "./chat-phones";
import type { TestAccessService } from "./test-access";
import { PROVIDER_IDS, supportsFeature } from "../../shared/providers";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ChatMoveResult } from "./chat-move";
import { chatRecentAt } from "../core/chat-recency";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import type { HistoryMessage, HistorySession, ModelOptions, ProviderAdapter } from "../providers/provider";
import type { AuthUser, Provider } from "../../shared/types";
import type { HistoryCache } from "./history-cache";
import type { SessionManager } from "./session-manager";
import { isLimitStillPending, isRateLimitRecovered, parseLimitResetTime, recoveryWindow } from "./rate-limit-resume";
import { parseUsageResetMoment } from "./usage-reset-notifier";
import { launchModelLabel, resolveLaunchModel, type LaunchModel } from "./launch-model";
import { assertProviderEnabled, isProviderEnabled } from "./provider-preferences";
import { isNamedPipe } from "../core/agent-socket";
import { createCapacityReader, type ServerCapacity } from "../core/server-capacity";
import { deliveredPromptMatches } from "../core/prompt-match";
import { DiscussionService } from "./agent-discussion";
import { askParentFooter, DelegationQuestionService } from "./delegation-questions";
import { allowsNoProject, REMOTE_SEND_TIMEOUT_MS, resolveMatchingProject, type RemoteDelegationService, projectHint } from "./remote-delegation";
import type { WorkRouter, WorkRouteResult } from "./work-router";
import type { AgentAccountService } from "./agent-accounts";
import { BundleStore, readJson, sendBundle, unpackTimeout } from "./code-bundles";
import type { FederationService } from "./federation";
import type { GitWorkspaceService } from "./git-workspaces";
import { chatAttention, OrchestrationService, WORKSPACE_TIMEOUT_MS } from "./orchestration";
import { AssignmentService } from "./assignment-runner";
import { buildAssignmentTranscript } from "./assignment-transcript";
import { writeChatAttachment } from "./chat-prompt";
import { GoalLoopService } from "./goal-loop";
import { SecurityScanService } from "./security-scan";
import { ComputerUnreachableError, isUnreachable, OUTDATED_COMPUTER, placeOptions, type TurnOutcome, type VerificationRequest } from "./verification-tasks";
import { hasUnsettledTurns, lastAnswer, recordTurnEnds, requestResult, type RequestResult } from "./turn-results";
import type { DockerState } from "../../shared/work-routing";
import { cleanDockerLeftovers, localDockerState } from "./docker";
import { createProjectlessWorkspace } from "./projectless";
import { cleanVerificationWorkspaces, createVerificationWorkspace, requireVerificationWorkspace } from "./verification-workspaces";
import type { Notifier } from "./notifier";
import type { SharedMemoryService } from "./shared-memory";
import { BACKGROUND_FOLLOW_UP_MS, BACKGROUND_HOLD_MS, listOpenSourceDelegations } from "./history-sync";
import { assertTaskBranch, ExternalTaskWorkspaces } from "./task-workspaces";
import type { ChatCallerRegistry } from "./chat-caller";
import { ChatGrants } from "./chat-grants";
import type { AgentBrowserResult, ChatBrowserService } from "./chat-browser";
import type { BrowserComputers } from "./browser-computers";
import type { ChatShellService } from "./chat-shells";
import type { ComputerAccessService, WhenSent } from "./computer-access";
import { awaitsDeviceTests, type DeviceTestService } from "./device-tests";
import { canWriteFolder, inheritedRestrictions, isReadOnlyChat, withinRestrictions } from "./project-profile-launch";
import { assertDelegablePrompt } from "../routes/tool-routes";
import { promptCommandKind } from "../../shared/prompt-input";
import { TextError } from "../core/text-error";
import { phrase, type Message } from "../../shared/i18n";

const MAX_REQUEST_BYTES = 1024 * 1024;
// 같은 프로젝트가 없는 컴퓨터에서 시작한 자식에게 알리는 글(#325).
const NO_PROJECT_NOTE = "[WAM 안내] 이 컴퓨터에는 부모 채팅과 같은 프로젝트가 등록돼 있지 않아 빈 새 폴더에서 시작했습니다. 코드가 필요하면 위 내용에 적힌 저장소를 받아 쓰고, 어느 폴더에서 작업했는지 결과에 적으세요.";
const MAX_CONTEXT_MESSAGES = 200;
const CANCELLED = "취소한 작업이라 시작하지 않았습니다.";
const MAX_DELEGATION_DEPTH = 4;
const DEFAULT_DELEGATION_TIMEOUT_SECONDS = 300;
// 초기화 시각을 모르는 리뷰 모델을 다시 고르지 않는 시간(#316)
const UNKNOWN_REVIEW_LIMIT_MS = 60 * 60_000;
// 풀릴 시각(모르면 멈춘 시각)에서 이만큼 지나도 이어지지 않으면 한도로 멈춘 위임을 끝낸다. 가장 긴 주간 한도보다 오래 기다리지 않는다.
const LIMIT_RECOVERY_GRACE_MS = 60 * 60_000;
const MAX_LIMIT_WAIT_MS = 8 * 24 * 60 * 60_000;
const MAX_DELEGATION_TIMEOUT_SECONDS = 900;
// 아무도 결과를 묻지 않는 fire-and-forget 위임이 completed_at 없이 남지 않도록 열린 기록만 주기 확정한다.
const DELEGATION_SETTLE_INTERVAL_MS = 5_000;
const WORKTREE_CLEAN_INTERVAL_MS = 60 * 60_000;
const DOCKER_CLEAN_INTERVAL_MS = 10 * 60_000;

export interface AgentBridgeRequest {
  id?: string | number;
  method: string;
  // 부른 채팅을 확인하는 값
  caller?: string;
  params?: Record<string, unknown>;
}

// 위임 결과의 메시지 하나가 가질 수 있는 최대 글자 수. 넘는 부분은 잘라내고 몇 자를 줄였는지 남긴다.
const RESULT_MESSAGE_MAX_CHARS = 2_000;

// 위임 결과용으로 메시지 내용을 줄인다. 원본 기록은 바꾸지 않는다.
function compactResultMessage(message: HistoryMessage): HistoryMessage {
  if (message.content.length <= RESULT_MESSAGE_MAX_CHARS) return message;
  const omitted = message.content.length - RESULT_MESSAGE_MAX_CHARS;
  return { ...message, content: `${message.content.slice(0, RESULT_MESSAGE_MAX_CHARS)}\n…(${omitted.toLocaleString("en-US")}자 생략)` };
}

interface AgentBridgeDependencies {
  database: AppDatabase;
  adapters: ProviderAdapter[];
  historyCache: HistoryCache;
  sessions: Pick<SessionManager, "start" | "sendPrompt"> & Partial<Pick<SessionManager, "stop" | "setLaunchModel" | "deliverPromptIfRunning" | "sendPromptIfRunning" | "registerRateLimitWaitFromHook">>;
  // 공급자별 캐시된 모델·추론 강도 목록. 위임 모델 검증과 models.list에 쓴다(#169).
  modelOptions?: (provider: Provider) => ModelOptions | null;
  // 서버 사양·부하 조회. 토론 한도 계산에 쓰며 생략하면 실제 서버 값을 읽는다.
  capacity?: () => ServerCapacity;
  // 연결된 다른 컴퓨터에 작업을 맡기는 서비스(#168). 없으면 이 컴퓨터에서만 맡길 수 있다.
  remote?: RemoteDelegationService;
  // 작업에 맞는 컴퓨터·계정·모델을 고르는 서비스(#169).
  router?: Pick<WorkRouter, "route" | "describe" | "computers">;
  accounts?: Pick<AgentAccountService, "list" | "requireForProvider">;
  // 큰 작업을 나눠 맡길 때 쓰는 작업 폴더와 다른 컴퓨터 연결(#170). 없으면 나눠 맡길 수 없다.
  workspaces?: Pick<GitWorkspaceService, "ensureTaskWorktree" | "removeWorktree" | "workspacePath" | "cleanOldTaskWorktrees" | "cleanFixWorktrees">;
  // 확인용 폴더를 만들 '프로젝트 없음' 프로젝트(#211). 없으면 과제를 확인할 수 없다.
  projectlessProject?: () => { id: number; path: string };
  federation?: Pick<FederationService, "list" | "request" | "upload">;
  notifications?: Notifier;
  // 에이전트가 자기 채팅을 다른 worktree로 옮기는 서비스(#267).
  moves?: { request(chatId: number, folder: string, user: null): Promise<ChatMoveResult> };
  // 네 공급자가 함께 쓰는 규칙(#165).
  sharedMemory?: Pick<SharedMemoryService, "remember" | "list">;
  // 사용자가 로그인해 둔 WAM 브라우저를 에이전트가 이어서 쓰게 한다(#289).
  browser?: Pick<ChatBrowserService, "agentOpen" | "agentRead" | "agentAct" | "assertCanAct">;
  shells?: Pick<ChatShellService, "agentRead" | "agentWrite">;
  computerAccess?: Pick<ComputerAccessService, "read" | "command" | "chats" | "context">;
  phones?: Pick<ChatPhoneService, "agentList" | "agentRead" | "agentAct">;
  deviceTests?: Pick<DeviceTestService, "agentRun" | "agentStatus">;
  testAccess?: Pick<TestAccessService, "create" | "finish" | "browserChat">;
  browserComputers?: Pick<BrowserComputers, "agent">;
  socketPath: string;
  // 취약점 검사가 고쳐 둔 글의 지문에 섞을 비밀키. 없으면 실행할 때마다 새로 만든다.
  scanSecret?: () => Buffer;
  scanFolder?: string;
  // 다른 컴퓨터와 주고받는 코드 묶음을 잠시 두는 폴더
  bundleFolder?: string;
  // 소켓 요청이 어느 채팅에서 왔는지 확인한다.
  callers?: Pick<ChatCallerRegistry, "identify">;
}

interface BridgeChat {
  id: number;
  project_id: number;
  provider: Provider;
  provider_session_id: string | null;
  tmux_name: string;
  title: string;
  status: string;
  busy: number;
  history_file: string | null;
  updated_at: string;
}

interface BridgeDelegation {
  id: string;
  source_chat_id: number | null;
  target_chat_id: number;
  prompt: string;
  history_prompt: string | null;
  status: string;
  error: string | null;
  created_at: string;
  baseline_message_count: number;
  result_json: string | null;
  completed_at: string | null;
  limit_state: string | null;
  reviewer: number;
  automatic: number;
}

// 한도로 멈춘 턴이 끝난 때(turn_results의 줄)와, 지금까지 알게 된 풀리는 시각(#316).
interface LimitStop { at: string; resetAt: string | null }

// ISO 시각 가운데 가장 늦은 것
function latest(...times: Array<string | null>): string | null {
  return times.filter((time): time is string => Boolean(time)).sort().at(-1) ?? null;
}

// 끌 때 막 처리하던 짧은 요청이 답을 마칠 시간
const BRIDGE_CLOSE_GRACE_MS = 500;

// 로컬 에이전트가 세션 문맥을 조회하고 명시적으로 작업을 전달하는 Unix 소켓 API를 제공한다.
// 마지막 답이 끝난 시각. Claude는 메시지로, 나머지는 세션의 종료 시각으로 남긴다.
function lastTurnEnd(session: HistorySession | null): string | null {
  return [...session?.messages ?? []].reverse().find((message) => message.kind === "turn_end")?.createdAt ?? session?.turnEndedAt ?? null;
}

// 사용자가 자식을 멈추는 것은 방향을 고쳐 주려는 때가 많다. 이어서 시킬 시간을 준 뒤에 실패로 정한다(#339).
const INTERRUPTED_HOLD_MS = 10 * 60_000;
// 뒤에서 도는 명령의 결과를 기다리는 시간. 개발 서버처럼 끝나지 않는 명령도 있어 이만큼만 기다린다(#359).
const COMMAND_HOLD_MS = 10 * 60_000;

export class AgentBridge {
  private readonly adapterById: Map<Provider, ProviderAdapter>;
  private server?: net.Server;
  private readonly connections = new Set<net.Socket>();
  private settleTimer?: NodeJS.Timeout;
  private settling = false;
  private deliveryEnabled = false;
  private readonly questions: DelegationQuestionService;
  // 사용자 의견·멈춤은 로그인한 웹 요청으로만 받는다. 소켓 메서드로 열면 에이전트가 사용자 말처럼 보낼 수 있다(#99).
  readonly discussions: DiscussionService;
  readonly goals: GoalLoopService;
  readonly assignments: AssignmentService;
  readonly securityScans: SecurityScanService;
  // 켜고 끄기와 멈춤·다시 하기도 로그인한 웹 요청으로만 받는다(#170).
  readonly orchestrations: OrchestrationService | null;
  readonly externalWorkspaces: ExternalTaskWorkspaces | null;
  // 메인에서 받아 아직 채팅을 준비하고 있는 요청(키별).
  private readonly receiving = new Map<string, Promise<unknown>>();
  private worktreesCleanedAt = 0;
  private dockerCleanedAt = 0;

  constructor(private readonly dependencies: AgentBridgeDependencies) {
    this.adapterById = new Map(dependencies.adapters.map((adapter) => [adapter.id, adapter]));
    this.questions = new DelegationQuestionService({
      database: dependencies.database,
      sessions: dependencies.sessions,
      deliverFollowUp: (delegationId, targetChatId, text) => this.deliverFollowUp(delegationId, targetChatId, text),
    });
    this.discussions = new DiscussionService({
      database: dependencies.database,
      sessions: dependencies.sessions,
      capacity: dependencies.capacity ?? createCapacityReader(),
      sendDelegation: (params) => this.sendDelegation(params, { allowQuestions: false, automatic: true }),
      getDelegation: (delegationId) => this.getDelegation({ delegationId }),
      validateParticipant: ({ provider, model, effort }) => {
        if (!this.isSupportedProvider(provider)) throw new Error(`토론 참가자의 공급자(${this.supportedProviders()})가 올바르지 않습니다.`);
        assertProviderEnabled(dependencies.database, provider, this.adapterById.get(provider)!.displayLabel);
        resolveLaunchModel(provider, model, effort, dependencies.modelOptions?.(provider) ?? null);
      },
    });
    this.goals = new GoalLoopService({
      database: dependencies.database, sessions: dependencies.sessions, notifications: dependencies.notifications,
      sendDelegation: (params, valid) => this.sendDelegation(params, { allowQuestions: false, automatic: true, valid }),
      getDelegation: (delegationId) => this.withAttention(this.getDelegation({ delegationId })),
      finishedTurn: (chatId, prompt, since) => this.finishedTurn(chatId, prompt, since),
      hasOpenWork: (chatId, since) => this.hasOpenWork(chatId, since),
      validateProvider: (provider): asserts provider is Provider => this.validateJudge(provider),
      defaultJudge: (provider) => this.defaultJudge(provider),
    });
    const { database, sessions, workspaces, federation, router, projectlessProject } = dependencies;
    this.externalWorkspaces = workspaces ? new ExternalTaskWorkspaces(database, workspaces, new BundleStore(dependencies.bundleFolder ?? path.join(os.tmpdir(), `wam-bundles-${crypto.randomUUID()}`)), projectlessProject && ((branch, file) => createVerificationWorkspace(projectlessProject().path, branch, file))) : null;
    // 받은 코드로 다른 채팅이 확인하는 두 기능(#211, #213)이 함께 쓴다.
    const verification = {
      database, sessions, notifications: dependencies.notifications,
      finishedTurn: (chatId: number, prompt: string, since: string) => this.finishedTurn(chatId, prompt, since),
      hasOpenWork: (chatId: number, since?: string | null) => this.hasOpenWork(chatId, since),
      startVerification: (request: VerificationRequest) => this.startVerification(request),
      verificationStatus: async (delegationId: string) => await dependencies.remote?.status({ delegationId }) ?? this.withAttention(this.getDelegation({ delegationId })),
      stopVerification: async (delegationId: string) => { await dependencies.remote?.stop(delegationId); },
      computers: async () => await dependencies.remote?.computers() ?? [],
      docker: (place: string) => this.dockerAt(place),
      validateProvider: (provider: unknown): asserts provider is Provider => this.validateJudge(provider),
      defaultJudge: (provider: Provider) => this.defaultJudge(provider),
    };
    const temporarySecret = crypto.randomBytes(32);
    this.securityScans = new SecurityScanService({ ...verification, scanSecret: dependencies.scanSecret ?? (() => temporarySecret), scanFolder: dependencies.scanFolder ?? path.join(os.tmpdir(), "wam-scan-git"), computerCores: (place) => this.coresAt(place), capacity: dependencies.capacity ?? createCapacityReader() });
    this.assignments = new AssignmentService({
      ...verification,
      transcript: (chatId, since) => {
        const chat = this.resolveChat({ chatId });
        return buildAssignmentTranscript(database, chat, this.adapterById.get(chat.provider)!.displayLabel, this.historyMessages(chat), since);
      },
      attach: (chatId, filename, content) => {
        const chat = database.prepare("SELECT p.path AS project, COALESCE(c.worktree_path, p.path) AS workspace FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { project: string; workspace: string };
        return writeChatAttachment(chatId, chat.project, chat.workspace, filename, content);
      },
    });
    this.orchestrations = workspaces && federation && router ? new OrchestrationService({
      database, sessions, workspaces, federation, router,
      send: (params, { route, worktree, workspaceBranch }) => this.wantsRemote(params) ? this.sendRemote(params, route, workspaceBranch) : this.sendDelegation(params, { allowQuestions: true, automatic: true, route, worktree }),
      status: async (delegationId) => await dependencies.remote?.status({ delegationId }) ?? this.getDelegation({ delegationId }),
      stopRemote: async (delegationId) => await dependencies.remote?.stop(delegationId) ?? false,
    }) : null;
  }

  // 사용자가 작업을 중단하면 그 채팅에서 자동으로 이어 가던 것도 멈춘다.
  stopLoops(chatId: number, user: AuthUser | null): void {
    const detail = "사용자가 작업을 중단해 멈췄습니다.";
    for (const stopped of [this.goals.stop(chatId, user, detail), this.assignments.stop(chatId, user, detail), this.securityScans.stopFix(chatId, user, detail)]) void stopped.catch((error: unknown) => this.warnPeriodicFailure("stop-loop", error));
  }

  private validateJudge(provider: unknown): asserts provider is Provider {
    if (!this.isSupportedProvider(provider)) throw new Error(`평가할 공급자(${this.supportedProviders()})가 올바르지 않습니다.`);
    assertProviderEnabled(this.dependencies.database, provider, this.adapterById.get(provider)!.displayLabel);
  }

  private requireOrchestrations(): OrchestrationService {
    if (!this.orchestrations) throw new Error("이 서버에서는 작업을 나눠 맡길 수 없습니다.");
    return this.orchestrations;
  }

  private requireString(value: unknown, label: string): string {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${label}이 필요합니다.`);
    return value.trim();
  }

  // 소유자 전용 권한의 Unix 소켓을 열고 오래된 소켓 파일을 정리한다.
  async start(): Promise<void> {
    const { socketPath } = this.dependencies;
    // Windows 이름 있는 파이프는 파일이 아니라 폴더 생성·기존 파일 정리·권한 변경을 하지 않는다.
    const pipe = isNamedPipe(socketPath);
    if (!pipe) fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    const existing = pipe ? undefined : fs.lstatSync(socketPath, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isSocket()) throw new Error(`에이전트 브리지 경로에 소켓이 아닌 파일이 있습니다: ${socketPath}`);
      fs.unlinkSync(socketPath);
    }
    this.server = net.createServer((socket) => {
      this.connections.add(socket);
      socket.once("close", () => this.connections.delete(socket));
      this.handleConnection(socket);
    });
    this.server.maxConnections = 16;
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(socketPath, () => {
        this.server!.off("error", reject);
        resolve();
      });
    });
    if (!pipe) fs.chmodSync(socketPath, 0o600);
    this.startDelegationSettler();
  }

  // 열린 위임을 기존 resolve 경로로 주기 확정한다. pull 호출이 없어도 완료가 굳어지게 한다.
  private startDelegationSettler(): void {
    if (this.settleTimer) return;
    void this.runPeriodicWork();
    this.settleTimer = setInterval(() => void this.runPeriodicWork(), DELEGATION_SETTLE_INTERVAL_MS);
    this.settleTimer.unref();
  }

  // 위임 완료 확정, 질문·답변 전달, 토론 진행을 한 주기로 돌린다. 한쪽 오류가 다른 쪽을 막지 않게 따로 처리한다.
  private async runPeriodicWork(): Promise<void> {
    await this.settleOpenDelegations().catch((error) => this.warnPeriodicFailure("settle", error));
    if (!this.deliveryEnabled) return;
    // 전송은 CLI 준비를 기다리느라 오래 걸릴 수 있어 서로 기다리지 않는다. 중복 실행은 각 서비스가 막는다.
    void this.questions.flush().catch((error) => this.warnPeriodicFailure("questions", error));
    void this.dependencies.remote?.sync().catch((error) => this.warnPeriodicFailure("remote-delegations", error));
    void this.goals.advanceAll().catch((error) => this.warnPeriodicFailure("goals", error));
    void this.assignments.advanceAll().catch((error) => this.warnPeriodicFailure("assignments", error));
    void this.securityScans.advanceAll().catch((error) => this.warnPeriodicFailure("security-scans", error));
    void this.discussions.advanceAll().catch((error) => this.warnPeriodicFailure("discussions", error));
    void this.orchestrations?.advanceAll().catch((error) => this.warnPeriodicFailure("orchestrations", error));
    if (Date.now() - this.dockerCleanedAt > DOCKER_CLEAN_INTERVAL_MS) {
      this.dockerCleanedAt = Date.now();
      const project = this.dependencies.projectlessProject?.();
      if (project) void cleanDockerLeftovers(this.dependencies.database, project.path).catch((error) => this.warnPeriodicFailure("docker-leftovers", error));
    }
    if (Date.now() - this.worktreesCleanedAt > WORKTREE_CLEAN_INTERVAL_MS) {
      this.worktreesCleanedAt = Date.now();
      void this.dependencies.workspaces?.cleanOldTaskWorktrees().catch((error) => this.warnPeriodicFailure("task-worktrees", error));
      void this.dependencies.workspaces?.cleanFixWorktrees?.().catch((error) => this.warnPeriodicFailure("fix-worktrees", error));
      const project = this.dependencies.projectlessProject?.();
      if (project) void cleanVerificationWorkspaces(this.dependencies.database, project.path).catch((error) => this.warnPeriodicFailure("verification-workspaces", error));
    }
  }

  // 질문·토론 메시지의 자동 전송을 켠다. 재시작 뒤 기존 터미널을 다시 붙이기 전에 보내면 세션을 중복으로 열 수 있어 복구 뒤에 부른다.
  enableDelivery(): void {
    this.deliveryEnabled = true;
  }

  private warnPeriodicFailure(step: string, error: unknown): void {
    console.warn("[web-agent-manager:bridge]", "periodic-work-failed", { step, error: error instanceof Error ? error.message : String(error) });
  }

  // 한 채팅이 맡은 열린 위임을 지금 판정한다. 한도가 풀려 이어서 하기 전에 재개 서비스가 부른다(#316).
  async settleChat(chatId: number): Promise<void> {
    const rows = this.dependencies.database.prepare("SELECT id FROM delegations WHERE target_chat_id = ? AND completed_at IS NULL AND status != 'failed'").all(chatId) as Array<{ id: string }>;
    for (const { id } of rows) await this.resolveDelegationResult(id);
  }

  // 아직 완료되지 않은 위임만 훑어 기존 완료 판정으로 확정한다.
  async settleOpenDelegations(): Promise<number> {
    if (this.settling) return 0;
    this.settling = true;
    try {
      const rows = this.dependencies.database.prepare(`
        SELECT id FROM delegations
        WHERE completed_at IS NULL AND status != 'failed'
      `).all() as Array<{ id: string }>;
      let settled = 0;
      for (const row of rows) {
        try {
          const resolved = await this.resolveDelegationResult(row.id);
          if (resolved) settled += 1;
        } catch (error) {
          console.warn("[web-agent-manager:bridge]", "delegation-settle-failed", {
            delegationId: row.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (settled > 0) {
        console.info("[web-agent-manager:bridge]", "delegation-settled", { count: settled });
      }
      return settled;
    } finally {
      this.settling = false;
    }
  }

  // 새 연결에서 줄 단위 JSON 요청만 제한된 크기로 처리한다.
  private handleConnection(socket: net.Socket): void {
    socket.setEncoding("utf8");
    socket.setTimeout(30_000, () => socket.destroy());
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) {
        socket.end(`${JSON.stringify({ ok: false, error: "브리지 요청이 너무 큽니다." })}\n`);
        return;
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) void this.handleLine(socket, line);
        newline = buffer.indexOf("\n");
      }
    });
  }

  // JSON 요청 하나를 실행해 요청 ID와 함께 성공·오류 응답을 반환한다.
  private async handleLine(socket: net.Socket, line: string): Promise<void> {
    let request: AgentBridgeRequest;
    // 도구가 기다리다 끊으면 아직 하지 않은 일을 나중에 하지 않게 알린다(#313).
    const gone = new AbortController();
    socket.once("close", () => gone.abort());
    try {
      request = JSON.parse(line) as AgentBridgeRequest;
      const requestedTimeout = Number(request.params?.timeoutSeconds);
      if (request.method === "delegation.wait" || request.method === "delegation.send_wait") {
        const timeoutSeconds = Math.min(MAX_DELEGATION_TIMEOUT_SECONDS, Math.max(1, Number.isFinite(requestedTimeout) ? requestedTimeout : DEFAULT_DELEGATION_TIMEOUT_SECONDS));
        socket.setTimeout((timeoutSeconds + 5) * 1000, () => socket.destroy());
      } else if (this.wantsRemote(request.params ?? {}) || request.params?.work || request.method.startsWith("orchestration.") || request.method.startsWith("browser.") || request.method.startsWith("terminal.") || request.method.startsWith("phone.") || request.method === "tests.run") {
        // 다른 컴퓨터의 상태를 묻고 새 채팅의 CLI가 뜰 때까지 기다린다(#168, #169).
        socket.setTimeout(REMOTE_SEND_TIMEOUT_MS + 10_000, () => socket.destroy());
      }
      const { callers } = this.dependencies; const sent: Array<() => void> = [];
      const result = await this.execute(callers ? { ...request, params: callers.identify(request.caller, request.method, request.params ?? {}) } : request, gone.signal, (run) => { sent.push(run); });
      // 받는 쪽이 읽었는지까지는 알 수 없고, 소켓으로 나갔는지만 안다(#387).
      socket.write(`${JSON.stringify({ id: request.id ?? null, ok: true, result })}\n`, (error) => {
        if (error) return;
        try { for (const run of sent) run(); } catch (caught) { console.warn("[web-agent-manager:bridge]", "after-reply-failed", { error: caught instanceof Error ? caught.message : String(caught) }); }
      });
    } catch (error) {
      let id: string | number | null = null;
      try {
        id = (JSON.parse(line) as AgentBridgeRequest).id ?? null;
      } catch {
        // 파싱 실패 응답에는 연결 가능한 요청 ID가 없다.
      }
      socket.write(`${JSON.stringify({ id, ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    }
  }

  // 허용된 브리지 메서드만 명시적으로 분기해 내부 서비스에 전달한다.
  // whenSent는 답이 나간 뒤에 할 일을 맡기는 곳이다. 없으면 답을 돌려주는 것으로 전한 것이다.
  async execute(request: AgentBridgeRequest, signal?: AbortSignal, whenSent?: WhenSent): Promise<unknown> {
    const params = request.params ?? {};
    switch (request.method) {
      case "ping": return { ready: true };
      case "projects.list": return this.wantsRemote(params) && this.dependencies.remote ? this.dependencies.remote.projects(params) : this.listProjects();
      case "chats.list": return this.wantsRemote(params) ? this.computerAccess().chats(params, this.projectNameHere(params)) : this.listChats(params);
      case "models.list": return this.wantsRemote(params) && this.dependencies.remote ? this.dependencies.remote.models(params) : this.listModels(params);
      case "context.get": return this.wantsRemote(params) ? this.computerAccess().context(params, this.projectNameHere(params)) : this.getContext(params);
      case "context.snapshot": return this.createSnapshot(params);
      case "computers.list": return placeOptions({ computers: async () => await this.dependencies.remote?.computers() ?? [], docker: (place) => this.dockerAt(place) });
      case "chat.move": return this.moveChat(params);
      case "browser.open": return this.browse("open", params, (chatId, gone) => this.browser().agentOpen(chatId, params.url, gone), signal);
      case "browser.read": return this.browse("read", params, (chatId, gone) => this.browser().agentRead(chatId, params.screenshot, gone), signal);
      case "browser.act": return this.browse("act", params, (chatId, gone) => this.browser().agentAct(chatId, params, gone), signal);
      case "tests.run": return this.tests().agentRun(Number(params.sourceChatId), params.computers, signal);
      case "tests.status": return this.tests().agentStatus(Number(params.sourceChatId));
      case "tests.access": {
        if (!["create", "finish"].includes(String(params.action))) throw new Error("action은 create나 finish여야 합니다.");
        if (params.action === "create") this.browser().assertCanAct(Number(params.sourceChatId));
        return params.action === "create" ? this.testAccess().create(Number(params.sourceChatId), params.verifier, signal) : this.testAccess().finish(params.run, { chatId: Number(params.sourceChatId) });
      }
      case "terminal.read": return this.shells().agentRead(Number(params.sourceChatId), params);
      case "computer.read": return this.computerAccess().read(params);
      case "computer.command": return this.computerAccess().command(Number(params.sourceChatId), params, signal, whenSent);
      case "phone.list": return this.phones().agentList(Number(params.sourceChatId));
      case "phone.read": return this.phones().agentRead(Number(params.sourceChatId), params, signal);
      case "phone.act": return this.phones().agentAct(Number(params.sourceChatId), params, signal);
      case "terminal.write": return this.shells().agentWrite(Number(params.sourceChatId), params, signal);
      case "memory.save": return this.memory().remember(params, this.memoryChat(params));
      case "memory.list": return { memories: this.memory().list(this.memoryChat(params).project_id) };
      case "delegation.send": return this.dispatch(params);
      case "delegation.send_wait": return this.sendDelegationAndWait(params);
      case "delegation.wait": return this.waitForDelegation(params);
      case "delegation.status": return await this.dependencies.remote?.status(params) ?? this.getDelegation(params);
      case "delegation.ask": return this.questions.ask(params);
      case "delegation.answer": return await this.dependencies.remote?.answer(params) ?? this.questions.answer(params);
      case "discussion.start": return this.discussions.start(params);
      case "discussion.continue": return this.discussions.continueByAgent(params);
      case "discussion.status": return this.discussions.status(params);
      case "discussion.cancel": return this.discussions.cancel(params);
      case "orchestration.start": return this.startOrchestration(params);
      case "projects.add": return this.addRemoteProject(params);
      case "orchestration.update": return this.requireOrchestrations().update(params);
      case "orchestration.status": return this.requireOrchestrations().status(params);
      default: throw new Error(`지원하지 않는 브리지 메서드입니다: ${request.method}`);
    }
  }

  private browser(): NonNullable<AgentBridgeDependencies["browser"]> {
    if (!this.dependencies.browser) throw new Error("이 서버에서는 브라우저를 쓸 수 없습니다.");
    return this.dependencies.browser;
  }

  private phones(): NonNullable<AgentBridgeDependencies["phones"]> {
    if (!this.dependencies.phones) throw new Error("이 서버에서는 휴대폰을 쓸 수 없습니다.");
    return this.dependencies.phones;
  }

  private computerAccess(): NonNullable<AgentBridgeDependencies["computerAccess"]> {
    if (!this.dependencies.computerAccess) throw new Error("이 서버에서는 다른 컴퓨터를 직접 볼 수 없습니다.");
    return this.dependencies.computerAccess;
  }

  private shells(): NonNullable<AgentBridgeDependencies["shells"]> {
    if (!this.dependencies.shells) throw new Error("이 서버에서는 터미널을 쓸 수 없습니다.");
    return this.dependencies.shells;
  }

  private tests(): NonNullable<AgentBridgeDependencies["deviceTests"]> {
    if (!this.dependencies.deviceTests) throw new Error("이 서버에서는 연결된 컴퓨터에서 시험할 수 없습니다.");
    return this.dependencies.deviceTests;
  }

  // 채팅에서 고른 컴퓨터의 브라우저를 쓴다(#396). 시험용 브라우저는 늘 이 컴퓨터에 있다. 도구가 기다리다 끊으면(gone) 아직 하지 않은 조작은 하지 않는다.
  private async browse(method: "open" | "read" | "act", params: Record<string, unknown>, here: (chatId: number, gone?: AbortSignal) => Promise<AgentBrowserResult>, gone?: AbortSignal): Promise<AgentBrowserResult> {
    const chatId = this.browserChat(params); const { browserComputers } = this.dependencies;
    if (params.testBrowser === true && method === "open" && params.computer !== undefined) throw new Error("시험용 브라우저는 다른 컴퓨터에서 열 수 없습니다.");
    if (params.testBrowser === true || !browserComputers) return here(chatId, gone);
    return browserComputers.agent(chatId, method, params, (signal) => here(chatId, signal), gone);
  }

  // 보통은 부른 채팅의 브라우저를 쓰고, 실기기 시험 중이면 시험용 브라우저를 고를 수 있다(#371).
  // 시험용 채팅에는 부른 채팅의 제한이 없으므로, 읽기 전용인지는 부른 채팅으로 먼저 본다.
  private browserChat(params: Record<string, unknown>): number {
    const caller = Number(params.sourceChatId); if (params.testBrowser !== true) return caller;
    this.browser().assertCanAct(caller);
    return this.testAccess().browserChat(caller);
  }

  private testAccess(): NonNullable<AgentBridgeDependencies["testAccess"]> {
    if (!this.dependencies.testAccess) throw new Error("이 서버에서는 실기기 시험 접속을 쓸 수 없습니다.");
    return this.dependencies.testAccess;
  }

  // 부른 채팅만 옮길 수 있다. 채팅 번호는 서버가 확인한 값이다(#267).
  private async moveChat(params: Record<string, unknown>): Promise<unknown> {
    const { moves } = this.dependencies;
    if (!moves) throw new Error("이 서버에서는 채팅을 옮길 수 없습니다.");
    if (!Number.isInteger(params.sourceChatId)) throw new Error("WAM 채팅에서만 옮길 수 있습니다.");
    if (typeof params.path !== "string" || !path.isAbsolute(params.path)) throw new Error("옮길 worktree의 절대 경로가 필요합니다.");
    const result = await moves.request(Number(params.sourceChatId), params.path, null);
    return { ...result, message: result.state === "moved" ? "이미 이 폴더에서 일하고 있습니다." : "예약했습니다. 이제 턴을 마치세요. 뒤에서 도는 작업까지 끝나면 사용자에게 묻고, 허용하면 CLI를 새 폴더에서 다시 켠 뒤 새 메시지로 알립니다." };
  }

  // 부른 곳의 프로젝트 이름. 다른 컴퓨터의 채팅을 볼 때 프로젝트를 정하지 않으면 이 이름으로 찾는다(#407).
  private projectNameHere(params: Record<string, unknown>): string | undefined {
    try { return this.resolveProject({ sourceChatId: params.sourceChatId, cwd: params.cwd }).name; } catch { return undefined; }
  }

  // 다른 컴퓨터를 지정한 요청인지 본다.
  private wantsRemote(params: Record<string, unknown>): boolean {
    return typeof params.computer === "string" && params.computer.trim() !== "";
  }

  // 맡길 곳이 정해졌으면 그대로 보내고, 작업 정보(work)만 받았으면 컴퓨터·계정·모델을 골라 보낸다(#169).
  private async dispatch(params: Record<string, unknown>): Promise<unknown> {
    const { database, router } = this.dependencies;
    const send = (next: Record<string, unknown>, route?: WorkRouteResult): Promise<unknown> => this.wantsRemote(next) ? this.sendRemote(next, route) : this.sendDelegation(next, { allowQuestions: true, route });
    const automatic = params.computer === "auto";
    // 이어서 시키는 작업은 그 채팅의 컴퓨터와 모델을 그대로 쓴다.
    if (!params.work || Number(params.targetChatId)) {
      if (automatic) throw new TextError("computer: \"auto\"는 work(작업 종류와 난이도)와 함께 새 작업에만 쓸 수 있습니다.");
      return send(params);
    }
    if (!router) throw new TextError("이 서버에서는 자동 선택을 쓸 수 없습니다. provider를 직접 정해 주세요.");
    const key = typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim().slice(0, 200) : "";
    if (key) {
      // 같은 요청을 다시 보낸 것이면 새로 고르지 않고 처음 보낸 곳의 결과를 돌려준다.
      const remote = database.prepare("SELECT node_id FROM remote_delegations WHERE idempotency_key = ?").get(key) as { node_id: string } | undefined;
      if (remote) return this.sendRemote({ ...params, computer: remote.node_id });
      if (database.prepare("SELECT 1 FROM delegations WHERE idempotency_key = ?").get(key)) return this.sendDelegation(params);
    }
    const project = this.resolveWorkProject(params, this.resolveSourceChatId(params));
    const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
    if (params.provider !== undefined && !this.isSupportedProvider(params.provider)) throw new TextError("대상 공급자({providers})가 올바르지 않습니다.", { providers: this.supportedProviders() });
    const computer = automatic ? undefined : text(params.computer);
    const route = await router.route(params.work, {
      includeRemote: automatic, computerId: computer && this.dependencies.remote ? this.dependencies.remote.findComputer(computer).id : undefined,
      project: automatic || computer ? await projectHint(project, params.remoteProjectPath, !automatic) : undefined, chatId: this.resolveSourceChatId(params) ?? undefined,
      provider: params.provider as Provider | undefined, model: text(params.model), effort: text(params.effort), account: text(params.account),
    });
    const sent = await send({
      ...params, projectId: project.id, createNew: true, computer: route.computerId ?? undefined, account: undefined, accountId: route.accountId,
      provider: route.provider, model: route.model ?? undefined, effort: route.effort ?? undefined,
    }, route) as Record<string, unknown>;
    return { ...sent, route };
  }

  // 나눠 맡기기를 시작하고, 배정에서 빠진 컴퓨터와 이유를 함께 알려 사용자에게 전하게 한다(#417).
  private async startOrchestration(params: Record<string, unknown>): Promise<unknown> {
    const started = await this.requireOrchestrations().start(params) as Record<string, unknown>;
    const left = await this.orchestrationPlaces(Number((started.orchestration as { sourceChatId: number }).sourceChatId)).then((places) => places.filter((place) => place.problem), () => []);
    return left.length ? { ...started, excludedComputers: left.map(({ name, problem }) => ({ name, reason: problem })) } : started;
  }

  // 이 채팅의 일을 나눠 받을 수 있는 다른 컴퓨터와, 받을 수 없는 이유(#417).
  async orchestrationPlaces(chatId: number): Promise<Array<{ id: string; name: string; problem: Message | null; addable: boolean }>> {
    const { router } = this.dependencies;
    if (!router) return [];
    const { computers, unavailable } = await router.computers(true, await projectHint(this.resolveWorkProject({}, chatId), undefined));
    return [
      ...computers.flatMap((item) => item.id ? [{ id: item.id, name: String(item.name), problem: item.problem ?? null, addable: Boolean(item.problem) }] : []),
      ...unavailable.map(({ id, name, reason }) => ({ id, name, problem: reason as Message, addable: false })),
    ].sort((left, right) => left.name.localeCompare(right.name));
  }

  // 채팅의 프로젝트를 다른 컴퓨터에도 등록한다. 화면에서 사용자가 누르거나, 그 컴퓨터의 명령을 허용받은 채팅만 한다.
  async addProjectAt(chatId: number, computer: unknown, folder: unknown, userId: number | null): Promise<unknown> {
    const { remote, database } = this.dependencies;
    if (!remote) throw new TextError("이 서버에서는 다른 컴퓨터에 작업을 맡길 수 없습니다.");
    const added = await remote.addProject(computer, this.resolveWorkProject({}, chatId), typeof folder === "string" && folder.trim() ? folder.trim() : undefined);
    writeAudit(database, userId, "computer.project_add", "chat", String(chatId), added);
    return added;
  }

  private async addRemoteProject(params: Record<string, unknown>): Promise<unknown> {
    const { remote, database } = this.dependencies; const chatId = this.resolveSourceChatId(params);
    if (!chatId || !remote) throw new Error("WAM 채팅에서만 다른 컴퓨터에 프로젝트를 등록할 수 있습니다.");
    if (isReadOnlyChat(database, chatId)) throw new Error("읽기 전용 채팅은 다른 컴퓨터에 프로젝트를 등록할 수 없습니다.");
    const { id, name } = remote.findComputer(params.computer);
    if (new ChatGrants(database).find(chatId, "computer", id) === null) throw new Error(`${name}에서 명령 실행을 허용받은 채팅만 등록할 수 있습니다. 사용자에게 채팅 상세 > 설정 > 오케스트레이션에서 그 컴퓨터의 등록 단추를 눌러 달라고 하세요.`);
    return this.addProjectAt(chatId, id, params.path, null);
  }

  // 작업할 프로젝트를 정한다. 따로 지정하지 않으면 부모 채팅의 프로젝트다.
  private resolveWorkProject(params: Record<string, unknown>, sourceChatId: number | null): { id: number; name: string; path: string } {
    const source = sourceChatId && !params.projectId && !params.projectPath ? this.dependencies.database.prepare("SELECT project_id AS id FROM chats WHERE id = ?").get(sourceChatId) as { id: number } : null;
    return this.resolveProject(source ? { projectId: source.id } : params);
  }

  // 메인이 맡길 곳을 고를 때 쓰는 이 컴퓨터의 사양·한도와, 같은 프로젝트가 있는지를 알려 준다(#169).
  async capacity(project: unknown): Promise<unknown> {
    if (!this.dependencies.router) throw new TextError("이 서버에서는 자동 선택을 쓸 수 없습니다.");
    const problem = project ? await resolveMatchingProject(this.dependencies.database, project).then(() => null, (error: Error) => allowsNoProject(project, error) ? null : error.message) : null;
    return { ...await this.dependencies.router.describe(), problem };
  }

  // 지정한 다른 컴퓨터로 작업을 보낸다. 깊이 제한은 메인에서 센 값을 이어 간다(#168).
  private async sendRemote(params: Record<string, unknown>, route?: WorkRouteResult, workspaceBranch?: string): Promise<unknown> {
    const { remote } = this.dependencies;
    if (!remote) throw new TextError("이 서버에서는 다른 컴퓨터에 작업을 맡길 수 없습니다.");
    const sourceChatId = this.resolveSourceChatId(params);
    if (this.profileOf(sourceChatId)) throw new TextError("권한 설정이 적용된 채팅은 다른 컴퓨터에 작업을 맡길 수 없습니다. 그 컴퓨터에서는 같은 권한을 보장할 수 없기 때문입니다.");
    // '/' 명령은 어떤 스킬이 있는지 아는 받는 컴퓨터가 확인한다.
    if (typeof params.prompt === "string" && promptCommandKind(params.prompt) === "shell") throw new TextError("맡기는 글은 !로 시작할 수 없습니다. 승인 없이 셸 명령이 실행되기 때문입니다.");
    const lineage = this.resolveDelegationLineage(null, sourceChatId);
    const depth = lineage.depth + 1;
    if (depth > MAX_DELEGATION_DEPTH) throw new TextError("작업 전달 깊이는 {max}단계까지 허용합니다.", { max: MAX_DELEGATION_DEPTH });
    const project = Number(params.targetChatId) ? null : this.resolveWorkProject(params, sourceChatId);
    return remote.send(params, { sourceChatId, depth, project, route, workspaceBranch });
  }

  // 커밋한 코드를 새 폴더에 받고 그 폴더에서 확인할 채팅을 연다(#211). 다른 컴퓨터면 코드를 직접 보낸다.
  // 그 컴퓨터에서 도커를 쓸 수 있는지 묻는다. 이 기능이 없는 옛 버전이면 null이다.
  async dockerAt(place: string): Promise<DockerState | null> {
    if (!place) return localDockerState();
    const reply = await this.dependencies.federation?.request(place, "/agent-delegations/docker", "GET", undefined, 8_000);
    if (reply && reply.status >= 500) throw new TextError("그 컴퓨터가 응답하지 않습니다.");
    if (reply?.status !== 200) return null;
    try { return (JSON.parse(Buffer.from(reply.body).toString("utf8")) as { state?: DockerState }).state ?? null; } catch { return null; }
  }

  // 다른 컴퓨터의 CPU 코어 수를 묻는다. 알려 주지 못하는 버전이면 null이다(#253).
  private async coresAt(place: string): Promise<number | null> {
    const reply = await this.dependencies.federation?.request(place, "/agent-delegations/capacity", "POST", {}, 8_000);
    if (reply?.status !== 200) return null;
    const cores = (JSON.parse(Buffer.from(reply.body).toString("utf8")) as { machine?: { cpuCores?: unknown } }).machine?.cpuCores;
    return typeof cores === "number" && cores > 0 ? cores : null;
  }

  private async startVerification({ chatId, place, branch, bundleFile, prompt, provider, key, targetChatId, valid }: VerificationRequest): Promise<unknown> {
    const { database, remote, federation, projectlessProject } = this.dependencies;
    const params = { sourceChatId: chatId, prompt, idempotencyKey: key, ...(targetChatId ? { targetChatId } : { createNew: true, provider }) };
    if (place) {
      if (!remote || !federation) throw new TextError("이 서버에서는 다른 컴퓨터에서 확인할 수 없습니다.");
      const context = { sourceChatId: chatId, depth: this.resolveDelegationLineage(null, chatId).depth + 1, project: database.prepare("SELECT p.id, p.name, p.path FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?").get(chatId) as { id: number; name: string; path: string } };
      if (targetChatId || database.prepare("SELECT 1 FROM remote_delegations WHERE idempotency_key = ?").get(key)) return remote.send({ ...params, computer: place }, { ...context, noQuestions: true, valid });
      let sent = false; // 코드를 나눠 받았으면 옛 버전이 아니다.
      const deliver = async () => {
        const code = await sendBundle(federation, place, bundleFile, () => valid?.() === false); sent = "upload" in code;
        return federation.request(place, "/agent-delegations/workspaces/receive", "POST", { branch, ...code }, unpackTimeout(bundleFile, WORKSPACE_TIMEOUT_MS));
      };
      const reply = await deliver()
        .catch((error: unknown) => { throw isUnreachable(error) ? new ComputerUnreachableError("그 컴퓨터와 연결이 끊겨 코드를 보내지 못했습니다.", { cause: error }) : error; });
      const received = readJson<{ folder?: string; error?: string }>(reply.body) ?? {};
      // 옛 버전은 이 주소를 몰라 본문 크기 오류(413)나 화면 HTML로 답한다(#241).
      if (reply.status === 413) throw new Error(OUTDATED_COMPUTER);
      if (sent && !received.folder && !received.error) throw new TextError("그 컴퓨터가 HTTP {status}(으)로 답했습니다.", { status: reply.status });
      if (reply.status !== 200 || !received.folder) throw new Error(received.error ?? OUTDATED_COMPUTER);
      return remote.send({ ...params, computer: place }, { ...context, workspaceBranch: branch, workspaceFolder: received.folder, noQuestions: true, valid });
    }
    if (targetChatId) return this.sendDelegation(params, { allowQuestions: false, automatic: true, valid });
    if (!projectlessProject) throw new TextError("이 서버에서는 받은 코드를 확인할 수 없습니다.");
    const project = projectlessProject();
    const sent = database.prepare("SELECT 1 FROM delegations WHERE idempotency_key = ?").get(key);
    const worktree = sent ? undefined : { path: await createVerificationWorkspace(project.path, branch, bundleFile, true), branch };
    return this.sendDelegation({ ...params, projectId: project.id }, { allowQuestions: false, automatic: true, worktree, valid });
  }

  // 메인에 있는 부모가 맡긴 작업을 이 컴퓨터의 자식 채팅으로 시작한다(#168).
  // 연결이 끊긴 메인이 같은 키로 다시 물으면, 준비 중인 앞 요청의 결과를 함께 기다려 채팅을 두 번 만들지 않는다.
  receiveExternal(params: Record<string, unknown>): Promise<unknown> {
    const key = typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim().slice(0, 200) : "";
    const running = this.receiving.get(key);
    if (running) return running;
    const task = this.startExternal(params);
    if (!key) return task;
    this.receiving.set(key, task);
    const done = (): void => { this.receiving.delete(key); };
    task.then(done, done);
    return task;
  }

  // 메인이 시작됐는지 모르는 작업을 취소한다. 키를 적어 두어 늦게 도착하거나 준비 중인 시작 요청도 실행하지 않는다. 이미 시작했으면 그 작업을 알려 준다.
  async cancelExternal(idempotencyKey: unknown): Promise<unknown> {
    const { database } = this.dependencies; const key = this.requireString(idempotencyKey, "요청 키").slice(0, 200);
    database.prepare("DELETE FROM cancelled_delegations WHERE cancelled_at < datetime('now', '-30 days')").run();
    database.prepare("INSERT OR IGNORE INTO cancelled_delegations(idempotency_key) VALUES (?)").run(key);
    return await this.externalOfKey(key) ?? { cancelled: true };
  }

  // 같은 키로 이미 시작한 작업. 메인이 첫 답을 받지 못해 다시 물으면, 그사이 프로젝트를 빼거나 한도로 멈췄어도 이것을 돌려준다.
  private async externalOfKey(key: string): Promise<unknown | null> {
    const row = this.dependencies.database.prepare("SELECT id FROM delegations WHERE idempotency_key = ? AND external_parent IS NOT NULL").get(key) as { id: string } | undefined;
    return row ? this.externalStatus(row.id) : null;
  }

  private async startExternal(params: Record<string, unknown>): Promise<unknown> {
    const key = typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim().slice(0, 200) : "";
    const started = key ? await this.externalOfKey(key) : null;
    if (started) return started;
    const valid = (): boolean => !key || !this.dependencies.database.prepare("SELECT 1 FROM cancelled_delegations WHERE idempotency_key = ?").get(key);
    if (!valid()) throw new Error(CANCELLED);
    const parent = this.requireString(params.parentLabel, "부모 이름").slice(0, 200);
    const depth = Math.max(1, Math.trunc(Number(params.depth)) || 1);
    if (depth > MAX_DELEGATION_DEPTH) throw new Error(`작업 전달 깊이는 ${MAX_DELEGATION_DEPTH}단계까지 허용합니다.`);
    if (params.workspaceFolder) {
      const project = this.dependencies.projectlessProject?.();
      if (!project) throw new Error("이 컴퓨터의 WAM은 과제 확인을 지원하지 않습니다.");
      return this.sendDelegation({ prompt: params.prompt, idempotencyKey: params.idempotencyKey, projectId: project.id, provider: params.provider, createNew: true },
        { allowQuestions: false, automatic: true, valid, external: { parent, depth }, worktree: { path: requireVerificationWorkspace(this.dependencies.database, params.workspaceFolder), branch: assertTaskBranch(params.workspaceBranch) } });
    }
    let prompt = params.prompt;
    const projectId = Number(params.targetChatId) ? undefined : await resolveMatchingProject(this.dependencies.database, params.project).catch((error: unknown) => {
      const empty = allowsNoProject(params.project, error) ? this.dependencies.projectlessProject?.() : null;
      if (!empty) throw error;
      // 슬래시 명령은 뒤에 글을 붙이면 명령 인자가 바뀐다.
      if (typeof prompt === "string" && !prompt.trim().startsWith("/")) prompt = `${prompt.trim()}\n\n${NO_PROJECT_NOTE}`;
      return empty.id;
    });
    // 나눠 맡긴 작업이면 메인이 미리 만들게 한 전용 폴더에서 한다(#170).
    const branch = params.workspaceBranch ? assertTaskBranch(params.workspaceBranch) : null;
    const worktree = branch && projectId && this.dependencies.workspaces ? { path: await this.dependencies.workspaces.ensureTaskWorktree(projectId, branch, null), branch } : undefined;
    if (branch && !worktree) throw new Error("그 컴퓨터의 WAM이 나눠 맡긴 작업을 지원하지 않습니다.");
    // 받은 값 가운데 위임에 필요한 것만 넘긴다. 이 컴퓨터의 채팅을 부모로 꾸밀 수 없게 부모 번호는 받지 않는다.
    return this.sendDelegation({
      prompt, idempotencyKey: params.idempotencyKey, targetChatId: params.targetChatId, projectId, fromUser: params.fromUser === true,
      provider: params.provider, model: params.model, effort: params.effort, account: params.account, accountId: params.accountId, createNew: true,
    }, { allowQuestions: params.noQuestions !== true, automatic: params.noQuestions === true || Boolean(branch), valid, external: { parent, depth, reviewer: params.reviewer === true }, worktree });
  }

  // 메인이 맡긴 작업의 상태를 돌려준다. 메인이 맡긴 것이 아닌 작업은 없는 것으로 본다(#168).
  async externalStatus(delegationId: string): Promise<unknown | null> {
    if (!this.dependencies.database.prepare("SELECT 1 FROM delegations WHERE id = ? AND external_parent IS NOT NULL").get(delegationId)) return null;
    return this.withAttention(await this.resolveDelegationResult(delegationId) ?? this.getDelegation({ delegationId }));
  }

  // 위임 상태에 자식 채팅이 멈춰 있는 이유(한도, 권한 요청, 서브 에이전트나 명령 대기)를 붙인다.
  private withAttention(view: unknown): unknown {
    const { delegation } = view as { delegation: { id: string; target_chat_id: number | null; created_at: string } };
    const reason = chatAttention(this.dependencies.database, delegation.target_chat_id);
    const chat = !reason && delegation.target_chat_id ? this.resolveChat({ chatId: delegation.target_chat_id }) : null;
    const session = chat && this.historySession(chat);
    const waits = chat && (this.waitsForSubagents(chat, session) || (this.dependencies.database.prepare("SELECT 1 FROM delegations WHERE id = ? AND automatic = 1").get(delegation.id)
      && this.waitsForCommands(chat, session, `${delegation.created_at.replace(" ", "T")}Z`)));
    return { ...view as object, delegation: { ...delegation, attention: reason ?? (waits ? "subagents" : null) } };
  }

  // 답을 끝냈어도 서브 에이전트가 돌고 있으면 중간 보고다. 결과를 받아 이어서 답할 때까지 기다린다(#263).
  private waitsForSubagents(chat: BridgeChat, session: HistorySession | null, since?: string): boolean {
    if (!session || ["stopped", "error"].includes(chat.status)) return false;
    // 다른 컴퓨터에서 도는 시험(#306)의 결과를 기다리는 것도 중간 보고다.
    if (awaitsDeviceTests(this.dependencies.database, chat.id, lastTurnEnd(session))) return true;
    // CLI가 이미 쉬고 있다고 알려주면 끝 기록만 빠진 것이다.
    const alive = chat.history_file ? this.adapterById.get(chat.provider)?.hasRunningBackgroundWork?.(chat.history_file) !== false : true;
    if (alive && (session.backgroundTasks ?? []).some((task) => Date.now() - Date.parse(task.startedAt) < BACKGROUND_HOLD_MS && !(Date.parse(task.startedAt) < Date.parse(since ?? "")))) return true;
    const finished = Date.parse(session.backgroundEndedAt ?? "");
    const answered = Date.parse(lastTurnEnd(session) ?? "");
    return finished > answered && (Boolean(chat.busy) || Date.now() - finished < BACKGROUND_FOLLOW_UP_MS);
  }

  // since 뒤에 띄운 명령의 결과를 기다리는 중인지. 명령이 끝나면 CLI가 스스로 이어서 답하므로 그 답을 결과로 쓴다(#359).
  private waitsForCommands(chat: BridgeChat, session: HistorySession | null, since: string): boolean {
    if (!session || ["stopped", "error"].includes(chat.status)) return false;
    const answered = Date.parse(lastTurnEnd(session) ?? "");
    if (Date.now() - answered < COMMAND_HOLD_MS && (session.backgroundCommands ?? []).some((command) => Date.parse(command.startedAt) >= Date.parse(since))) return true;
    const finished = Math.max(0, ...Object.values(session.backgroundEnds ?? {}).map((at) => Date.parse(at) || 0));
    return finished > answered && (Boolean(chat.busy) || Date.now() - finished < BACKGROUND_FOLLOW_UP_MS);
  }

  // 메인의 부모가 보낸 답을 자식에게 넣는다(#168).
  answerExternal(delegationId: string, questionId: unknown, answer: unknown): unknown {
    if (!this.dependencies.database.prepare(`SELECT 1 FROM delegation_questions q JOIN delegations d ON d.id = q.delegation_id
      WHERE q.id = ? AND d.id = ? AND d.external_parent IS NOT NULL`).get(questionId, delegationId)) throw new TextError("질문을 찾을 수 없습니다.");
    return this.questions.answer({ questionId, answer });
  }

  // 활성 프로젝트의 식별 정보만 반환하고 파일 내용은 노출하지 않는다.
  private listProjects(): unknown {
    return {
      projects: this.dependencies.database.prepare(
        "SELECT id, name, path, updated_at FROM projects WHERE active = 1 ORDER BY updated_at DESC",
      ).all(),
    };
  }

  // 프로젝트 ID·경로·호출 채팅·호출 위치 순으로 대상 프로젝트를 결정한다.
  private resolveProject(params: Record<string, unknown>): { id: number; name: string; path: string } {
    const projectId = Number(params.projectId);
    if (Number.isInteger(projectId) && projectId > 0) {
      const project = this.dependencies.database.prepare(
        "SELECT id, name, path FROM projects WHERE id = ? AND active = 1",
      ).get(projectId) as { id: number; name: string; path: string } | undefined;
      if (!project) throw new TextError("등록된 프로젝트를 찾을 수 없습니다.");
      return project;
    }
    const explicitPath = typeof params.projectPath === "string" ? params.projectPath : "";
    const callerCwd = typeof params.cwd === "string" ? params.cwd : "";
    if (!explicitPath) {
      const sourceChatId = Number(params.sourceChatId);
      if (Number.isInteger(sourceChatId) && sourceChatId > 0) {
        const source = this.dependencies.database.prepare(
          "SELECT project_id AS id FROM chats WHERE id = ? AND delete_requested_at IS NULL",
        ).get(sourceChatId) as { id: number } | undefined;
        if (source) return this.resolveProject({ projectId: source.id });
      }
    }
    const candidate = explicitPath || callerCwd;
    if (candidate) {
      const actual = fs.realpathSync(candidate);
      const projects = this.dependencies.database.prepare(
        "SELECT id, name, path FROM projects WHERE active = 1 ORDER BY length(path) DESC",
      ).all() as Array<{ id: number; name: string; path: string }>;
      const project = projects.find((item) => actual === item.path || actual.startsWith(`${item.path}${path.sep}`));
      if (project) return project;
    }
    throw new TextError("등록된 프로젝트 ID 또는 경로가 필요합니다.");
  }

  // 프로젝트의 공개 가능한 채팅 메타데이터를 최근 순으로 반환한다.
  private listChats(params: Record<string, unknown>): unknown {
    const project = this.resolveProject(params);
    const chats = this.dependencies.database.prepare(`
      SELECT id, project_id, provider, title, status, busy, model, updated_at
      FROM chats WHERE project_id = ? AND delete_requested_at IS NULL ORDER BY ${chatRecentAt()} DESC LIMIT 300
    `).all(project.id) as Array<Record<string, unknown>>;
    return { project, chats: chats.filter((chat) => this.isVisibleChat(chat)) };
  }

  // 위임 부모 채팅을 확인하고, 없거나 존재하지 않으면 부모 없이 진행한다.
  // 부모가 지워졌거나 지우는 중이면 그 채팅의 제한을 알 수 없으므로, 부모 없는 작업으로 바꾸지 않고 거절한다.
  private resolveSourceChatId(params: Record<string, unknown>): number | null {
    if (params.sourceChatId === undefined) return null;
    const sourceChatId = Number(params.sourceChatId);
    if (!this.dependencies.database.prepare("SELECT 1 FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(sourceChatId)) {
      throw new TextError("맡기는 채팅이 삭제됐거나 삭제하는 중이라 작업을 맡길 수 없습니다.");
    }
    return sourceChatId;
  }

  // 채팅 번호 또는 프로젝트·공급자로 읽을 세션을 결정한다.
  private resolveChat(params: Record<string, unknown>): BridgeChat {
    const chatId = Number(params.chatId);
    let chat: BridgeChat | undefined;
    if (Number.isInteger(chatId) && chatId > 0) {
      chat = this.dependencies.database.prepare(`
        SELECT id, project_id, provider, provider_session_id, tmux_name, title, status, busy, history_file, updated_at
        FROM chats WHERE id = ? AND delete_requested_at IS NULL
      `).get(chatId) as BridgeChat | undefined;
    } else {
      const project = this.resolveProject(params);
      const provider = this.isSupportedProvider(params.provider) ? params.provider : undefined;
      chat = this.dependencies.database.prepare(`
        SELECT id, project_id, provider, provider_session_id, tmux_name, title, status, busy, history_file, updated_at
        FROM chats WHERE project_id = ? AND (? IS NULL OR provider = ?) AND delete_requested_at IS NULL ORDER BY ${chatRecentAt()} DESC LIMIT 1
      `).get(project.id, provider ?? null, provider ?? null) as BridgeChat | undefined;
    }
    if (!chat || !this.isVisibleChat(chat as unknown as Record<string, unknown>)) throw new TextError("채팅을 찾을 수 없습니다.");
    return chat;
  }

  // 어댑터가 등록된 공급자만 브리지 대상으로 인정한다(공급자를 늘려도 여기서 자동 반영된다).
  private isSupportedProvider(value: unknown): value is Provider {
    return typeof value === "string" && this.adapterById.has(value as Provider);
  }

  // 오류 메시지에 실제로 지원하는 공급자 이름을 그대로 보여준다.
  private supportedProviders(): string {
    return [...this.adapterById.keys()].join(" 또는 ");
  }

  // 내부 모니터 세션처럼 웹 목록에서 숨기는 기록은 브리지에서도 제외한다.
  private isVisibleChat(chat: Record<string, unknown>): boolean {
    const adapter = this.adapterById.get(chat.provider as Provider);
    const historyFile = typeof chat.history_file === "string" ? chat.history_file : "";
    return !historyFile || !adapter?.isHiddenHistoryFile?.(historyFile);
  }

  // 선택한 세션의 마지막 메시지를 크기 제한과 함께 구조화해 반환한다.
  private getContext(params: Record<string, unknown>): unknown {
    const chat = this.requestedChat(params);
    const requestedLimit = Number(params.limit);
    const limit = Math.min(MAX_CONTEXT_MESSAGES, Math.max(1, Number.isInteger(requestedLimit) ? requestedLimit : 60));
    const messages = this.historyMessages(chat);
    const selected = messages.slice(-limit);
    return {
      chat: {
        id: chat.id,
        projectId: chat.project_id,
        provider: chat.provider,
        title: chat.title,
        status: chat.status,
        busy: Boolean(chat.busy),
        updatedAt: chat.updated_at,
      },
      messages: selected,
      hasMore: messages.length > selected.length,
    };
  }

  // 채팅의 현재 공급자 세션을 읽고 아직 기록 파일이 없으면 null을 반환한다.
  private historySession(chat: BridgeChat): HistorySession | null {
    const adapter = this.adapterById.get(chat.provider);
    return chat.history_file && adapter ? this.dependencies.historyCache.get(adapter, chat.history_file) : null;
  }

  // 채팅의 현재 공급자 기록을 읽고 아직 기록 파일이 없으면 빈 목록을 반환한다.
  private historyMessages(chat: BridgeChat): HistoryMessage[] {
    return this.historySession(chat)?.messages ?? [];
  }

  private memory(): Pick<SharedMemoryService, "remember" | "list"> {
    if (!this.dependencies.sharedMemory) throw new Error("이 서버에서는 공용 기억을 쓸 수 없습니다.");
    return this.dependencies.sharedMemory;
  }

  // 공용 기억은 WAM 채팅이 자기 프로젝트에만 쓴다.
  private memoryChat(params: Record<string, unknown>): BridgeChat {
    if (!Number.isInteger(params.sourceChatId)) throw new Error("WAM 채팅에서만 공용 기억을 쓸 수 있습니다.");
    return this.resolveChat({ chatId: params.sourceChatId });
  }

  // 채팅에 넣은 글의 턴이 끝났으면 마지막 답이나 오류를 준다. 아직이면 null이다(#164).
  private finishedTurn(chatId: number, prompt: string, since: string): TurnOutcome | null {
    const chat = this.resolveChat({ chatId }); const session = this.historySession(chat);
    const messages = session?.messages ?? [];
    // CLI와 서버의 시각이 조금 달라도 찾도록 1분 여유를 둔다.
    const from = Date.parse(since) - 60_000;
    let index = messages.length - 1;
    while (index >= 0 && !(messages[index].role === "user" && Date.parse(messages[index].createdAt) >= from && deliveredPromptMatches(messages[index].content, prompt.trim()))) index -= 1;
    if (index < 0) return null;
    // 확인 중이거나, 한도가 풀리기를 기다리거나, 사용자가 중간에 멈춘 턴이면 아직이다.
    const { end, running, turn } = requestResult(this.dependencies.database, chat, session, index);
    if (!end || running) return null;
    if (end.state === "error") return { error: end.detail ?? "" };
    const answer = end.state === "answer" ? lastAnswer(turn) : undefined;
    return answer ? { answer: answer.content } : null;
  }

  // 맡긴 작업, 다른 컴퓨터의 시험, 뒤에서 도는 서브 에이전트가 남아 있으면 아직 끝난 것이 아니다.
  private hasOpenWork(chatId: number, since?: string | null): boolean {
    const { database } = this.dependencies; const chat = this.resolveChat({ chatId }); const session = this.historySession(chat);
    return listOpenSourceDelegations(database, chatId).length > 0
      || awaitsDeviceTests(database, chatId, lastTurnEnd(session))
      || Boolean(database.prepare("SELECT 1 FROM orchestrations WHERE source_chat_id = ? AND (status = 'running' OR (status = 'completed' AND reported_at IS NULL))").get(chatId))
      || (session?.backgroundTasks ?? []).some((task) => Date.now() - Date.parse(task.startedAt) < BACKGROUND_HOLD_MS)
      || Boolean(since && this.waitsForCommands(chat, session, since));
  }

  // 같은 모델의 버릇을 피하려고 이 컴퓨터에서 써 본 다른 공급자에게 평가를 맡긴다. 없으면 같은 공급자의 새 채팅이 한다.
  private defaultJudge(provider: Provider): Provider {
    const used = this.dependencies.database.prepare("SELECT 1 FROM chats WHERE provider = ? AND history_file IS NOT NULL LIMIT 1");
    return PROVIDER_IDS.find((id) => id !== provider && this.isSupportedProvider(id) && isProviderEnabled(this.dependencies.database, id) && used.get(id)) ?? provider;
  }

  // 현재 세션 문맥을 만료 시각이 있는 불변 스냅샷으로 저장한다.
  private createSnapshot(params: Record<string, unknown>): unknown {
    const context = this.getContext(params) as { chat: { id: number; projectId: number } };
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    this.dependencies.database.prepare(
      "INSERT INTO context_snapshots(id, project_id, source_chat_id, content_json, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, context.chat.projectId, context.chat.id, JSON.stringify(context), expiresAt);
    this.dependencies.database.prepare("DELETE FROM context_snapshots WHERE expires_at <= ?").run(new Date().toISOString());
    writeAudit(this.dependencies.database, null, "agent.context_snapshot", "chat", context.chat.id, { snapshotId: id });
    return { snapshotId: id, expiresAt, context };
  }

  // 공급자별로 위임에 지정할 수 있는 모델·추론 강도 목록을 돌려준다. 목록이 아직 없으면 그 사실을 알린다.
  private listModels(params: Record<string, unknown>): unknown {
    const providers = params.provider === undefined ? this.dependencies.adapters.map((adapter) => adapter.id) : [params.provider];
    return {
      providers: providers.map((provider) => {
        if (!this.isSupportedProvider(provider)) throw new TextError("공급자({providers})가 올바르지 않습니다.", { providers: this.supportedProviders() });
        const options = this.dependencies.modelOptions?.(provider) ?? null;
        return {
          provider,
          available: !!options?.models.length,
          currentModel: options?.currentModel ?? null,
          currentEffort: options?.currentEffort ?? null,
          // cliModel은 실제로 CLI에 넘어가는 모델 ID다(Claude는 id가 화면 선택용이라 다르다).
          models: (options?.models ?? []).map((item) => ({ id: item.id, cliModel: item.resolvedModelId ?? item.id, label: item.label, description: item.description ?? null })),
          efforts: (options?.efforts ?? []).map((item) => ({ id: item.id, label: item.label })),
          accounts: (this.dependencies.accounts?.list(provider) ?? []).map((item) => item.label),
        };
      }),
    };
  }

  // 새 채팅을 실행할 계정을 이름이나 번호로 찾는다.
  private resolveAccount(provider: Provider, params: Record<string, unknown>): number {
    const { accounts } = this.dependencies;
    if (!accounts) throw new TextError("이 서버는 위임 채팅의 계정 지정을 지원하지 않습니다.");
    if (params.accountId) return accounts.requireForProvider(provider, Number(params.accountId)).id;
    const label = String(params.account).trim().toLowerCase();
    const list = accounts.list(provider);
    const found = list.find((item) => item.label.toLowerCase() === label);
    if (!found) throw new TextError("계정을 찾을 수 없습니다: {account}(가능: {items}).", { account: String(params.account), items: list.map((item) => item.label).join(", ") });
    return found.id;
  }

  // 대상 채팅이 없을 때 지정 프로젝트와 공급자로 새 위임 채팅 레코드를 만든다. 모델을 지정하면 그 모델로 시작한다(#169).
  private createTargetChat(projectId: number, provider: Provider, launchModel: LaunchModel | null = null, accountId: number | null = null, worktree?: { path: string; branch: string }, restrictions: string | null = null): BridgeChat {
    const adapter = this.adapterById.get(provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    // 관리자가 끈 공급자로는 위임 채팅을 새로 만들지 않는다(#194).
    assertProviderEnabled(this.dependencies.database, provider, adapter.displayLabel);
    const placeholder = `pending_${crypto.randomUUID().replaceAll("-", "")}`;
    const created = this.dependencies.database.prepare(`
      INSERT INTO chats(project_id, provider, account_id, tmux_name, status, title, origin, worktree_path, git_branch, preset_config_json) VALUES (?, ?, ?, ?, 'starting', ?, 'delegation', ?, ?, ?)
    `).run(projectId, provider, accountId, placeholder, `새 ${adapter.displayLabel} 채팅`, worktree?.path ?? null, worktree?.branch || null, restrictions);
    const chatId = Number(created.lastInsertRowid);
    this.dependencies.database.prepare("UPDATE chats SET tmux_name = ? WHERE id = ?").run(`web_agent_manager_chat_${chatId}`, chatId);
    const project = this.dependencies.database.prepare("SELECT path, projectless FROM projects WHERE id = ?").get(projectId) as { path: string; projectless: number };
    if (project.projectless && !worktree) {
      // 프로젝트 없는 채팅끼리 파일이 섞이지 않게 채팅마다 새 폴더를 쓴다(#104).
      try { this.dependencies.database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(createProjectlessWorkspace(project.path, chatId), chatId); }
      catch (error) { this.dependencies.database.prepare("DELETE FROM chats WHERE id = ?").run(chatId); throw error; }
    }
    if (launchModel) {
      if (!this.dependencies.sessions.setLaunchModel) throw new TextError("이 서버는 위임 채팅의 모델 지정을 지원하지 않습니다.");
      this.dependencies.sessions.setLaunchModel(chatId, launchModel);
      // 표시용 값이자 Codex 앱 서버 경로의 모델 ID 출처다. 기록이 붙으면 실제 모델로 다시 갱신된다.
      this.dependencies.database.prepare("UPDATE chats SET model = ? WHERE id = ?").run(launchModelLabel(launchModel), chatId);
    }
    this.dependencies.sessions.start(chatId, false);
    return this.resolveChat({ chatId });
  }

  // 채팅에 적용된 권한 설정을 읽는다. 없으면 null이다.
  private profileOf(chatId: number | null): string | null {
    if (!chatId) return null;
    return (this.dependencies.database.prepare("SELECT preset_config_json AS config FROM chats WHERE id = ?").get(chatId) as { config: string | null } | undefined)?.config ?? null;
  }

  // 채팅이 실제로 일하는 폴더와 브랜치
  private workspaceOf(chatId: number): { projectId: number; path: string; branch: string | null; own: boolean } {
    const row = this.dependencies.database.prepare(`SELECT c.project_id, c.worktree_path, c.git_branch, p.path FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?`)
      .get(chatId) as { project_id: number; worktree_path: string | null; git_branch: string | null; path: string };
    return { projectId: row.project_id, path: row.worktree_path ?? row.path, branch: row.git_branch, own: row.worktree_path !== null };
  }

  // 작업 폴더로 좁힌 채팅의 자식이 그 밖에 쓰지 못하게, 같은 프로젝트면 부모의 폴더에서 열고 다른 프로젝트면 거절한다.
  private restrictedWorkspace(sourceChatId: number, profile: string, project: { id: number; path: string }): { path: string; branch: string } | undefined {
    const source = this.workspaceOf(sourceChatId);
    if (canWriteFolder(profile, source.path, project.path)) return undefined;
    if (source.projectId === project.id && source.own) return { path: source.path, branch: source.branch ?? "" };
    throw new TextError("쓰기 범위가 작업 폴더로 정해진 채팅은 다른 프로젝트에 작업을 맡길 수 없습니다. 사용자에게 그 프로젝트에서 직접 맡겨 달라고 하세요.");
  }

  // 에이전트가 번호로 고른 채팅을 찾는다. 목록에서 뺀 프로젝트의 채팅은 읽거나 다시 켜지 못한다.
  private requestedChat(params: Record<string, unknown>): BridgeChat {
    const chat = this.resolveChat(params);
    if (!this.dependencies.database.prepare("SELECT 1 FROM projects WHERE id = ? AND active = 1").get(chat.project_id)) throw new TextError("채팅을 찾을 수 없습니다.");
    return chat;
  }

  private projectPath(projectId: number): string {
    return (this.dependencies.database.prepare("SELECT path FROM projects WHERE id = ?").get(projectId) as { path: string }).path;
  }

  // 명시한 대상 세션 또는 프로젝트의 공급자 세션에 작업을 중복 없이 전달한다.
  // allowQuestions가 false면 부모에게 묻는 방법을 붙이지 않는다(토론 참가자는 의견만 낸다). valid는 채팅을 만들기 직전과 글을 넣기 직전에 본다.
  private async sendDelegation(params: Record<string, unknown>, options: { allowQuestions: boolean; automatic?: boolean; external?: { parent: string; depth: number; reviewer?: boolean }; route?: WorkRouteResult; worktree?: { path: string; branch: string }; valid?: () => boolean } = { allowQuestions: true }): Promise<unknown> {
    const assertValid = (): void => { if (options.valid?.() === false) throw new Error(CANCELLED); };
    const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
    if (!prompt || prompt.length > 100_000) throw new TextError("전달할 작업은 1자 이상 100,000자 이하여야 합니다.");
    const validSourceChatId = options.external ? null : this.resolveSourceChatId(params);
    const idempotencyKey = typeof params.idempotencyKey === "string" && params.idempotencyKey.trim()
      ? params.idempotencyKey.trim().slice(0, 200)
      : crypto.randomUUID();
    const existing = this.dependencies.database.prepare(
      "SELECT id, source_chat_id, target_chat_id, status, error, created_at, updated_at FROM delegations WHERE idempotency_key = ?",
    ).get(idempotencyKey);
    if (existing) return { delegation: existing, duplicate: true };

    // 제한된 채팅이 다른 채팅에 맡겨 제한을 벗어나지 못하게 한다.
    const profile = this.profileOf(validSourceChatId);
    let target: BridgeChat;
    const targetChatId = Number(params.targetChatId);
    const wantsAccount = Boolean(params.account || params.accountId);
    const wantsModel = wantsAccount || (params.model !== undefined && params.model !== null && params.model !== "") || (params.effort !== undefined && params.effort !== null && params.effort !== "");
    if (Number.isInteger(targetChatId) && targetChatId > 0) {
      if (wantsModel) throw new TextError("모델·추론 강도·계정은 새 자식 채팅(createNew: true)을 만들 때만 지정할 수 있습니다. 기존 채팅은 그 채팅의 모델 그대로 받습니다.");
      target = this.requestedChat({ chatId: targetChatId });
      if (profile && !withinRestrictions(this.profileOf(target.id), profile, this.workspaceOf(target.id).path, this.workspaceOf(validSourceChatId!).path)) throw new TextError("권한 설정이 적용된 채팅은 새 자식 채팅(createNew: true)이나 권한이 더 넓지 않은 채팅에만 작업을 맡길 수 있습니다.");
      await assertDelegablePrompt(target.provider, this.projectPath(target.project_id), prompt);
      assertValid();
    } else {
      const project = this.resolveProject(params);
      const provider = params.provider;
      if (!this.isSupportedProvider(provider)) throw new TextError("대상 공급자({providers})가 필요합니다.", { providers: this.supportedProviders() });
      await assertDelegablePrompt(provider, project.path, prompt);
      assertValid();
      if (params.createNew === true || profile) {
        const launchModel = resolveLaunchModel(provider, params.model, params.effort, this.dependencies.modelOptions?.(provider) ?? null);
        const worktree = options.worktree ?? (profile ? this.restrictedWorkspace(validSourceChatId!, profile, project) : undefined);
        target = this.createTargetChat(project.id, provider, launchModel, wantsAccount ? this.resolveAccount(provider, params) : null, worktree, inheritedRestrictions(profile, provider));
      } else {
        if (wantsModel) throw new TextError("모델·추론 강도·계정을 지정하려면 createNew: true로 새 자식 채팅을 만들어야 합니다.");
        const existingTarget = this.dependencies.database.prepare(`
          SELECT id, project_id, provider, provider_session_id, tmux_name, title, status, busy, history_file, updated_at
          FROM chats WHERE project_id = ? AND provider = ? AND delete_requested_at IS NULL ORDER BY ${chatRecentAt()} DESC LIMIT 1
        `).get(project.id, provider) as BridgeChat | undefined;
        target = existingTarget && this.isVisibleChat(existingTarget as unknown as Record<string, unknown>)
          ? existingTarget
          : this.createTargetChat(project.id, provider);
      }
    }
    if (validSourceChatId === target.id) throw new TextError("같은 채팅으로 작업을 다시 전달할 수 없습니다.");
    const parentDelegationId = typeof params.parentDelegationId === "string" && params.parentDelegationId.trim()
      ? params.parentDelegationId.trim()
      : null;
    const lineage = this.resolveDelegationLineage(parentDelegationId, validSourceChatId);
    if (options.external) lineage.depth = options.external.depth;
    if (lineage.depth > MAX_DELEGATION_DEPTH) throw new TextError("작업 전달 깊이는 {max}단계까지 허용합니다.", { max: MAX_DELEGATION_DEPTH });
    if (lineage.chatIds.has(target.id)) throw new TextError("조상 채팅으로 작업을 다시 전달할 수 없습니다. 맡은 작업이 애매하면 web_agent_manager_ask_parent로 질문하세요.");
    const waiting = this.questions.openQuestionOfTarget(target.id);
    if (waiting) throw new TextError("채팅 #{id}이 앞선 작업의 답을 기다리고 있습니다. 새 작업 대신 web_agent_manager_answer_question으로 답하세요(questionId: {question}).", { id: target.id, question: waiting.id });

    const id = crypto.randomUUID();
    // 슬래시 명령은 뒤에 글을 붙이면 명령 인자가 바뀌므로 안내를 넣지 않는다.
    const parent = options.external?.parent ?? (validSourceChatId ? `#${validSourceChatId}` : null);
    const text = options.allowQuestions && parent && !prompt.startsWith("/") ? prompt + askParentFooter(id, parent, params.fromUser === true) : prompt;
    // 전송이 끝나기 전에 기록 동기화가 새 세션을 찾을 때도 실제 문구로 대조하도록 history_prompt를 먼저 넣는다.
    this.dependencies.database.prepare(`
      INSERT INTO delegations(
        id, idempotency_key, parent_delegation_id, depth, source_chat_id, target_chat_id,
        prompt, history_prompt, external_parent, route_json, status, reviewer, automatic
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', COALESCE(?, (SELECT reviewer FROM delegations WHERE target_chat_id = ? ORDER BY rowid LIMIT 1), 0),
        COALESCE(?, (SELECT automatic FROM delegations WHERE target_chat_id = ? AND external_parent IS NOT NULL ORDER BY rowid DESC LIMIT 1), 0))
    `).run(id, idempotencyKey, parentDelegationId, lineage.depth, validSourceChatId, target.id, prompt, text, options.external?.parent ?? null, options.route ? JSON.stringify(options.route) : null,
      // 이어서 시킨 요청은 그 채팅에 처음 맡긴 것을 따른다. 다른 컴퓨터에서 이어서 시킨 것은 자동인지 따로 오지 않는다.
      options.route?.reviewer || options.external?.reviewer ? 1 : null, target.id, options.automatic ? 1 : null, target.id);
    try {
      await this.deliverFollowUp(id, target.id, text, options.valid);
      this.dependencies.database.prepare("UPDATE delegations SET status = 'sent', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
      writeAudit(this.dependencies.database, null, "agent.delegate", "chat", target.id, { delegationId: id, sourceChatId: validSourceChatId });
    } catch (error) {
      this.dependencies.database.prepare(
        "UPDATE delegations SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(error instanceof Error ? error.message : String(error), id);
      throw error;
    }
    return this.getDelegation({ delegationId: id });
  }

  // 위임 대상에게 메시지를 넣고, 완료 판정이 이 메시지 뒤의 턴만 보도록 기준을 새로 잡는다.
  private async deliverFollowUp(delegationId: string, targetChatId: number, text: string, allowed?: () => boolean): Promise<void> {
    const chat = this.resolveChat({ chatId: targetChatId }); const session = this.historySession(chat);
    // 같은 자식을 다시 쓰면 앞선 턴의 끝이 세션에 남아 있다. 먼저 적어 두어 이번 턴의 끝으로 보지 않게 한다(#359).
    if (session) recordTurnEnds(this.dependencies.database, chat, session, session.messages.length);
    this.dependencies.database.prepare("UPDATE delegations SET history_prompt = ?, baseline_message_count = ?, limit_state = NULL WHERE id = ?")
      .run(text, session?.messages.length ?? 0, delegationId);
    const delivered = await this.dependencies.sessions.sendPrompt(targetChatId, text, null, { allowed });
    // 긴 메시지는 첨부 참조문으로 바뀌어 들어가므로 실제로 기록에 남는 문구로 고친다.
    if (typeof delivered === "string" && delivered !== text) {
      this.dependencies.database.prepare("UPDATE delegations SET history_prompt = ? WHERE id = ?").run(delivered, delegationId);
    }
  }

  // 새 자식 채팅 생성을 기본값으로 작업을 전달하고 같은 호출에서 완료 응답까지 기다린다.
  private async sendDelegationAndWait(params: Record<string, unknown>): Promise<unknown> {
    const sent = await this.dispatch(this.wantsRemote(params) ? params : { ...params, createNew: params.createNew !== false }) as {
      delegation?: { id?: string }; route?: WorkRouteResult;
    };
    const delegationId = sent.delegation?.id;
    if (!delegationId) throw new Error("작업 전달 ID를 확인할 수 없습니다.");
    const result = await this.waitForDelegation({ delegationId, timeoutSeconds: params.timeoutSeconds }) as Record<string, unknown>;
    return sent.route ? { ...result, route: sent.route } : result;
  }

  // 전달 프롬프트에 대한 턴이 끝난 뒤에 결과를 영속화하고 반환한다.
  private async waitForDelegation(params: Record<string, unknown>): Promise<unknown> {
    const delegationId = typeof params.delegationId === "string" ? params.delegationId : "";
    if (!delegationId) throw new Error("전달 ID가 필요합니다.");
    const requestedTimeout = Number(params.timeoutSeconds);
    const timeoutSeconds = Math.min(
      MAX_DELEGATION_TIMEOUT_SECONDS,
      Math.max(1, Number.isFinite(requestedTimeout) ? requestedTimeout : DEFAULT_DELEGATION_TIMEOUT_SECONDS),
    );
    const deadline = Date.now() + timeoutSeconds * 1000;
    if (this.dependencies.remote?.has(delegationId)) return this.dependencies.remote.wait(delegationId, deadline);
    while (true) {
      const completed = await this.resolveDelegationResult(delegationId);
      if (completed) return completed;
      const question = this.questions.openQuestion(delegationId);
      if (question) {
        // 부모가 기다리기만 하면 자식도 답을 못 받아 서로 멈추므로, 질문이 오면 대기를 끝내고 돌려준다.
        this.questions.markSeen(question.id);
        return {
          ...(this.getDelegation({ delegationId }) as Record<string, unknown>),
          guidance: "자식이 질문했습니다. web_agent_manager_answer_question으로 답한 뒤 이 delegationId로 다시 기다리세요. 사용자가 결정할 내용이면 먼저 사용자에게 물어보세요.",
        };
      }
      if (Date.now() >= deadline) return { ...(this.getDelegation({ delegationId }) as Record<string, unknown>), timedOut: true };
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  // 전달 프롬프트 이후에 끝난 턴의 assistant 응답을 찾아 완료 상태로 확정한다.
  private async resolveDelegationResult(delegationId: string): Promise<unknown | null> {
    const delegation = this.dependencies.database.prepare(`
      SELECT id, source_chat_id, target_chat_id, prompt, history_prompt, status, error, created_at,
             baseline_message_count, result_json, completed_at, limit_state, reviewer, automatic
      FROM delegations WHERE id = ?
    `).get(delegationId) as BridgeDelegation | undefined;
    if (!delegation) throw new TextError("작업 전달 기록을 찾을 수 없습니다.");
    if (delegation.completed_at && delegation.result_json) return this.getDelegation({ delegationId });
    if (delegation.status === "failed") return this.getDelegation({ delegationId });
    // 질문을 남기고 턴을 마친 자식은 끝난 것이 아니다. 답을 넣은 뒤의 턴에서 다시 판정한다.
    if (this.questions.isUnresolved(delegationId)) return null;

    const chat = this.resolveChat({ chatId: delegation.target_chat_id });
    const session = this.historySession(chat);
    const messages = session?.messages ?? [];
    // 대화 압축(Grok compaction 등)으로 기록이 위임 시점보다 짧아지면 기준 위치 이후만 보면 프롬프트를 영영 못 찾는다
    // (실사용: Grok이 답을 끝냈는데 완료를 못 알아채 유휴 정리로 실패). 그때는 전체 기록에서 찾는다.
    const searchFrom = messages.length >= delegation.baseline_message_count ? delegation.baseline_message_count : 0;
    const added = messages.slice(searchFrom);
    const expectedPrompt = delegation.history_prompt ?? delegation.prompt;
    let promptIndex = -1;
    for (let index = added.length - 1; index >= 0; index -= 1) {
      if (added[index].role === "user" && deliveredPromptMatches(added[index].content, expectedPrompt)) { promptIndex = index; break; }
    }
    const resultMessages = promptIndex >= 0 ? added.slice(promptIndex + 1) : [];
    // 이번 위임에서 띄운 것인지는 맡긴 때로 가른다. Grok의 기록에는 메시지의 시각이 없어, 읽은 때가 대신 들어온다.
    const since = `${delegation.created_at.replace(" ", "T")}Z`;
    const outcome = requestResult(this.dependencies.database, chat, session, promptIndex < 0 ? -1 : searchFrom + promptIndex, { since });
    // 업그레이드 뒤 처음 읽은 답도 화면을 확인할 때까지는 채팅이 꺼졌다는 이유로 버리지 않는다.
    if (hasUnsettledTurns(this.dependencies.database, chat.id)) return null;
    const limited = this.settleLimit(delegation, chat, outcome);
    if (limited === "failed") return this.getDelegation({ delegationId });
    const end = limited === "none" ? outcome.end : null;
    const response = lastAnswer(outcome.turn); const failure = end?.state === "error" ? end.detail : null;
    if (end && end.state !== "stopped" && !outcome.running && (response || failure)
      && !this.waitsForSubagents(chat, session, since)
      && !(delegation.automatic && this.waitsForCommands(chat, session, since))) {
      // 개발 서버처럼 끝나지 않는 명령도 있어 기다리지는 않고, 이번 작업에서 띄운 것이 남았다고 알린다(#351).
      const running = (session?.backgroundCommands ?? []).filter((command) => Date.parse(command.startedAt) >= Date.parse(since)).map((command) => command.label);
      const result = {
        response: response?.content ?? `오류로 끝났습니다. ${failure}`,
        ...(failure ? { turnError: failure } : {}),
        ...(running.length ? { stillRunning: running, stillRunningNote: "뒤에서 도는 명령이 남은 채 답했습니다. 중간 보고일 수 있으니 targetChatId로 이어서 결과를 물어보세요." } : {}),
        // 도구 출력 전문까지 넣으면 결과가 수십만 자가 돼 MCP 응답 한도를 넘었다(실사용 31만 자). 최종 답변은 response에 그대로 있다.
        messages: resultMessages.slice(-40).map(compactResultMessage),
        chat: { id: chat.id, provider: chat.provider, title: chat.title, status: chat.status, busy: Boolean(chat.busy) },
      };
      this.dependencies.database.prepare(`
        UPDATE delegations
        SET result_json = ?, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(JSON.stringify(result), delegationId);
      // 같은 자식에게 이어서 시킬 수 있도록 터미널을 바로 닫지 않는다(#100). 쉬는 자식은 IdleChatReaper가 유예 뒤 닫는다.
      return this.getDelegation({ delegationId });
    }
    // 턴이 응답도 오류 메시지도 없이 끝났으면(중단 등) 유예 뒤 실패로 확정해 무한 대기를 막는다(#339).
    const interrupted = end?.state === "stopped";
    if (end && (interrupted || (!outcome.running && !response && !failure)) && !chat.busy
      && Date.now() - Date.parse(end.ended_at) >= (interrupted ? INTERRUPTED_HOLD_MS : 5_000)
      && !this.waitsForSubagents(chat, session, since)) {
      this.dependencies.database.prepare(`
        UPDATE delegations SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(interrupted ? phrase("작업이 중간에 멈춰 답을 받지 못했습니다. 이어서 시키려면 같은 채팅에 다시 맡기세요.") : phrase("응답 없이 턴이 종료되었습니다."), delegationId);
      return this.getDelegation({ delegationId });
    }
    if (!chat.busy && ["stopped", "error"].includes(chat.status)) {
      this.dependencies.database.prepare(`
        UPDATE delegations SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(`대상 채팅이 ${chat.status} 상태로 종료됐습니다.`, delegationId);
      return this.getDelegation({ delegationId });
    }
    return null;
  }

  // 한도로 멈춘 위임을 기다릴지 끝낼지 여기서만 정한다(#316). 무엇으로 끝났는지는 turn_results가 정하고, 위임에는 언제까지 기다릴지만 남긴다.
  // 사용자가 정한 리뷰 모델이면 바로 끝내 다음 순위로 가게 하고, 다른 위임은 풀리기를 기다리다 기한이 지나면 끝낸다.
  private settleLimit(delegation: BridgeDelegation, chat: BridgeChat, { end, running }: RequestResult<HistoryMessage>): "none" | "waiting" | "failed" {
    const { database, sessions } = this.dependencies;
    const now = new Date();
    const wait = database.prepare("SELECT resume_after, created_at FROM rate_limit_waits WHERE chat_id = ?").get(chat.id) as { resume_after: string | null; created_at: string } | undefined;
    if (end?.state !== "limit") {
      // 사용자가 직접 이어서 끝냈으면 남은 대기로 "계속"을 또 보내지 않는다. 끝난 뒤에 걸린 대기는 다음 일의 것이라 둔다.
      if (wait && end && !running && Date.parse(`${wait.created_at.replace(" ", "T")}Z`) <= Date.parse(end.ended_at)) database.prepare("DELETE FROM rate_limit_waits WHERE chat_id = ? AND created_at = ?").run(chat.id, wait.created_at);
      return "none";
    }
    // 여기부터는 한도로 멈춰 있고, 그 뒤에 끝난 턴이 없다. 다시 멈췄으면 새 줄이므로 시각을 새로 읽는다.
    const notice = end.detail ?? ""; const stop = delegation.limit_state ? JSON.parse(delegation.limit_state) as LimitStop : null;
    const known = stop?.at === end.ended_at ? stop : { at: end.ended_at, resetAt: wait?.resume_after ?? parseLimitResetTime(notice, new Date(end.ended_at))?.toISOString() ?? null };
    if (delegation.reviewer && !running) {
      this.failLimited(delegation.id, chat.id, "리뷰 모델의 한도가 끝나 멈췄습니다. 같은 요청을 createNew와 work로 새로 맡기면 다음 순위의 모델을 고릅니다.", known.resetAt ?? new Date(now.getTime() + UNKNOWN_REVIEW_LIMIT_MS).toISOString(), true);
      return "failed";
    }
    // 아직 한도가 남지 않았을 때만 초기화 시각을 늦춘다. 이미 풀린 뒤의 다음 초기화 시각은 이 한도와 관계없다.
    if (wait) known.resetAt = latest(known.resetAt, wait.resume_after, this.exhaustedUntil(chat, wait.resume_after, now));
    const state = JSON.stringify(known);
    if (state !== delegation.limit_state) database.prepare("UPDATE delegations SET limit_state = ? WHERE id = ?").run(state, delegation.id);
    // 화면과 훅이 놓친 한도도 풀리면 이어서 하고, 그동안 유휴 정리가 채팅을 닫지 않게 대기 목록에 올린다. 이미 있으면 빈 시각만 채운다.
    if (known !== stop && !running && supportsFeature("limitRecord", chat.provider)) sessions.registerRateLimitWaitFromHook?.(chat.id, isLimitStillPending(notice, end.ended_at, now) ? notice : null);
    if (chat.busy) return "waiting";
    const since = Date.parse(known.at);
    const deadline = Math.min(Math.max(since, Date.parse(known.resetAt ?? "") || 0) + LIMIT_RECOVERY_GRACE_MS, since + MAX_LIMIT_WAIT_MS);
    if (now.getTime() < deadline) return "waiting";
    this.failLimited(delegation.id, chat.id, `한도로 멈춘 뒤 이어서 하지 못해 더 기다리지 않습니다. 작업은 끝나지 않았습니다. 채팅 #${chat.id}에 이어서 시키거나 새로 맡기세요.`, now.toISOString(), false);
    return "failed";
  }

  // 사용량으로 보아 아직 한도가 남지 않은 채팅이면 그 한도의 초기화 시각을 돌려준다.
  private exhaustedUntil(chat: BridgeChat, resumeAfter: string | null, now: Date): string | null {
    const usage = this.dependencies.database.prepare(`
      SELECT reset_at AS resetAt, remaining_percent AS remainingPercent, details_json AS detailsJson FROM usage_status
      WHERE provider = ? AND account_id = COALESCE((SELECT account_id FROM chats WHERE id = ?), (SELECT id FROM agent_accounts WHERE provider = ? AND is_default = 1))
    `).get(chat.provider, chat.id, chat.provider) as Parameters<typeof recoveryWindow>[1] | undefined;
    const window = usage && recoveryWindow(this.adapterById.get(chat.provider), usage, resumeAfter, now);
    if (window?.remainingPercent == null || isRateLimitRecovered(null, window.remainingPercent, now)) return null;
    return parseUsageResetMoment(window.resetAt, now)?.toISOString() ?? null;
  }

  // 한도로 멈춘 위임을 실패로 끝내고 자동 재개를 취소한다. limited_until이 있으면 나중에 한도가 풀려도 저절로 다시 시작하지 않는다.
  // 리뷰는 같은 키로 다시 맡겨도 멈춘 결과 대신 다음 순위의 모델로 가게 키를 놓아 주고, 뺄 모델을 알 수 있게 고른 기록을 옮겨 적는다.
  // 메인이 맡긴 것의 키는 답을 잃었을 때 같은 작업을 다시 찾는 데만 쓰므로 놓지 않는다. 다음 순위로 가는 것은 메인이 제 키로 정한다.
  private failLimited(delegationId: string, chatId: number, error: string, until: string, reviewer: boolean): void {
    const { database } = this.dependencies;
    database.transaction(() => {
      database.prepare("UPDATE delegations SET status = 'failed', error = ?, limited_until = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(error, until, delegationId);
      if (reviewer) database.prepare(`UPDATE delegations SET idempotency_key = CASE WHEN external_parent IS NULL THEN idempotency_key || ':limited:' || id ELSE idempotency_key END,
        route_json = (SELECT route_json FROM delegations WHERE target_chat_id = ? AND route_json IS NOT NULL ORDER BY rowid LIMIT 1) WHERE id = ?`).run(chatId, delegationId);
      database.prepare("DELETE FROM rate_limit_waits WHERE chat_id = ?").run(chatId);
    })();
  }

  // 이 채팅을 대상으로 한 최근 위임을 찾아, 부모 ID가 없어도 조상 체인을 잇는다.
  private findIncomingDelegationId(targetChatId: number | null): string | null {
    if (!targetChatId) return null;
    const row = this.dependencies.database.prepare(`
      SELECT id FROM delegations
      WHERE target_chat_id = ? AND status != 'failed'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(targetChatId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  // 부모 전달 체인(없으면 sourceChatId의 기존 위임)을 따라 깊이와 조상 채팅을 계산한다.
  private resolveDelegationLineage(parentDelegationId: string | null, sourceChatId: number | null): { depth: number; chatIds: Set<number> } {
    const chatIds = new Set<number>();
    if (sourceChatId) chatIds.add(sourceChatId);
    let currentId: string | null = parentDelegationId ?? this.findIncomingDelegationId(sourceChatId);
    if (!currentId) return { depth: 0, chatIds };
    let expectedSource = sourceChatId;
    let depth = 0;
    let hops = 0;
    const seen = new Set<string>();
    while (currentId) {
      if (seen.has(currentId)) break;
      seen.add(currentId);
      const parent = this.dependencies.database.prepare(`
        SELECT id, parent_delegation_id, depth, source_chat_id, target_chat_id FROM delegations WHERE id = ?
      `).get(currentId) as {
        id: string;
        parent_delegation_id: string | null;
        depth: number;
        source_chat_id: number | null;
        target_chat_id: number;
      } | undefined;
      if (!parent) {
        if (hops === 0 && parentDelegationId) throw new Error("부모 작업 전달 기록을 찾을 수 없습니다.");
        break;
      }
      if (expectedSource && parent.target_chat_id !== expectedSource) throw new Error("부모 작업의 대상 채팅과 현재 원본 채팅이 일치하지 않습니다.");
      if (parent.source_chat_id) chatIds.add(parent.source_chat_id);
      chatIds.add(parent.target_chat_id);
      hops += 1;
      depth = Math.max(depth, parent.depth + 1, hops);
      expectedSource = parent.source_chat_id;
      currentId = parent.parent_delegation_id ?? this.findIncomingDelegationId(expectedSource);
      if (depth > MAX_DELEGATION_DEPTH) break;
    }
    return { depth, chatIds };
  }

  // 전달 레코드와 대상 채팅의 현재 상태를 함께 반환한다.
  private getDelegation(params: Record<string, unknown>): unknown {
    const id = typeof params.delegationId === "string" ? params.delegationId : "";
    if (!id) throw new Error("전달 ID가 필요합니다.");
    const delegation = this.dependencies.database.prepare(`
      SELECT d.id, d.parent_delegation_id, d.depth, d.source_chat_id, d.target_chat_id,
             d.status, d.error, d.limited_until, d.result_json, d.completed_at, d.created_at, d.updated_at,
             c.provider, c.title, c.status AS chat_status, c.busy
      FROM delegations d JOIN chats c ON c.id = d.target_chat_id WHERE d.id = ?
    `).get(id) as Record<string, unknown> | undefined;
    if (!delegation) throw new TextError("작업 전달 기록을 찾을 수 없습니다.");
    let result: unknown = null;
    if (typeof delegation.result_json === "string") {
      try {
        result = JSON.parse(delegation.result_json);
      } catch {
        result = null;
      }
    }
    const { result_json: _resultJson, ...publicDelegation } = delegation;
    if (publicDelegation.completed_at) publicDelegation.status = "completed";
    const question = this.questions.openQuestion(id);
    if (question) publicDelegation.status = "waiting_answer";
    return { delegation: publicDelegation, result, ...(question ? { question } : {}) };
  }

  // 서버를 닫고 소켓 파일을 제거해 다음 시작에서 안전하게 다시 만들 수 있게 한다.
  async close(): Promise<void> {
    if (this.settleTimer) {
      clearInterval(this.settleTimer);
      this.settleTimer = undefined;
    }
    const server = this.server;
    this.server = undefined;
    if (server) {
      // 다른 AI의 결과를 기다리는 연결은 몇 분씩 열려 있어, 끊지 않으면 서버가 꺼지지 못하고 강제 종료된다(#230).
      const timer = setTimeout(() => { for (const socket of this.connections) socket.destroy(); }, BRIDGE_CLOSE_GRACE_MS);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      clearTimeout(timer);
    }
    if (isNamedPipe(this.dependencies.socketPath)) return;
    const existing = fs.lstatSync(this.dependencies.socketPath, { throwIfNoEntry: false });
    if (existing?.isSocket()) fs.unlinkSync(this.dependencies.socketPath);
  }
}
