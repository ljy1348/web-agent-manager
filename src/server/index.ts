import { providersWith } from "../shared/providers";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { loadConfig, loadPrivateFcmEnv, loadServerEnv } from "./core/config";
import { createNetworkCapability } from "./core/network";
import { movingBundles } from "./services/code-bundles";
import { readAppVersion, SelfUpdateService } from "./services/self-update";
import { UPDATE_EXIT_CODE } from "./core/update-swap";
import { ensurePtyHelperExecutable } from "./core/pty-helper";
import { createProblemReportRouter } from "./routes/problem-report-routes";
import { createRequiredUpdateGate, createUpdateRouter } from "./routes/update-routes";
import { initServerLogging, createRequestLogger, createClientLogHandler, createLogReadHandler, createLogger, loggedPath } from "./core/logger";
import { createHttpSecurityHeaders } from "./core/http-security";
import { openDatabase } from "./core/database";
import { StartupProgress } from "./core/startup-progress";
import { ensureOneTimeCodeSecret } from "./core/one-time-login";
import { serverSecret } from "./core/server-secret";
import { createRecentReauthenticationGuard, createSessionLoader, limitViewerToUserChats, limitViewerWorkspace, requireAdmin, requireAuth, requireCsrf, requireNonTemporarySession, requiresRecentReauthentication, restrictTestOnlyMutations, type AuthenticatedRequest } from "./core/auth";
import { timingSafeEqualString } from "./core/security";
import { writeAudit } from "./core/audit";
import { assertDeploymentSecurity, diagnoseDeploymentSecurity, dismissDeploymentSecurity, visibleDeploymentSecurity } from "./core/deployment-security";
import { createAuthRouter } from "./routes/auth-routes";
import { createProjectRouter } from "./routes/project-routes";
import { createPromptScheduleRouter } from "./routes/prompt-schedule-routes";
import { createQuickPromptRouter } from "./routes/quick-prompt-routes";
import { QuickPromptService } from "./services/quick-prompts";
import { createFileRouter } from "./routes/file-routes";
import { createInstructionRouter } from "./routes/instruction-routes";
import { createGitRouter, run as runCommand } from "./routes/git-routes";
import { createOperationsRouter } from "./routes/operations-routes";
import { createToolRouter } from "./routes/tool-routes";
import { ChatMoveService } from "./services/chat-move";
import { SystemSecurityService } from "./services/system-security";
import { PROVIDER_IDS } from "../shared/providers";
import { installAntigravityHooks, installGrokHooks, prepareRuntimeFiles } from "./services/runtime-files";
import { CodexAdapter } from "./providers/codex";
import { ClaudeAdapter } from "./providers/claude";
import { GrokAdapter } from "./providers/grok";
import { AntigravityAdapter } from "./providers/antigravity";
import { RealtimeHub } from "./services/realtime";
import { SlackNotifier } from "./services/slack";
import { MessengerService } from "./services/messenger";
import { SlackConnection } from "./services/messenger-slack";
import { DiscordConnection } from "./services/messenger-discord";
import { createMessengerRouter } from "./routes/messenger-routes";
import { NtfyNotifier } from "./services/ntfy";
import { NotificationHub } from "./services/notifier";
import { ApprovalService, MOVE_CHAT_TOOL } from "./services/approval";
import { readHookCall } from "./services/hook-call";
import { LateAnswerService } from "./services/late-answers";
import { SessionManager } from "./services/session-manager";
import { HistorySynchronizer } from "./services/history-sync";
import { AgentHookEventService, HookObserver, HOOK_CHAT_ID_HEADER, parseHookChatId } from "./services/agent-hook-events";
import { HistoryCache } from "./services/history-cache";
import { HistoryMessageStore } from "./services/history-messages";
import { UsageMonitor } from "./services/usage-monitor";
import { SystemMetricsService } from "./services/system-metrics";
import { SessionBackupService } from "./services/session-backups";
import { ChatDeletionService } from "./services/chat-deletion";
import { ChatSearchService } from "./services/chat-search";
import { PrWatchService } from "./services/pr-watch";
import { createPrWatchRouter } from "./routes/pr-watch-routes";
import { LimitHandoverService } from "./services/limit-handover";
import { createLimitHandoverRouter } from "./routes/limit-handover-routes";
import { projectlessProject } from "./services/projectless";
import { createAssignmentRouter } from "./routes/assignment-routes";
import { createSecurityScanRouter } from "./routes/security-scan-routes";
import { createGoalRouter } from "./routes/goal-routes";
import { createSharedMemoryRouter } from "./routes/shared-memory-routes";
import { CHAT_REF_HEADER, ChatCallerRegistry } from "./services/chat-caller";
import { sharedMemoryHookOutput, SharedMemoryService } from "./services/shared-memory";
import { createChatSearchRouter } from "./routes/chat-search-routes";
import { RateLimitResumeService } from "./services/rate-limit-resume";
import { AgentBridge } from "./services/agent-bridge";
import { installProjectAgentSkills } from "./services/agent-skill-installer";
import { AgentIntegrationManager } from "./services/agent-integration";
import { createAgentIntegrationRouter } from "./routes/agent-integration-routes";
import { createAgentDelegationRouter, WORKSPACE_UPLOAD_PATHS } from "./routes/agent-delegation-routes";
import { NativeSubagentService } from "./services/native-subagents";
import { SubagentUsageService } from "./services/subagent-usage";
import { workingSubagentCounts } from "./services/working-subagents";
import { removeUsageOnlyRecords } from "./services/usage-record-cleanup";
import { removeAutomaticSessions } from "./services/cli-record-cleanup";
import { isProviderEnabled } from "./services/provider-preferences";
import { ChatPromptQueueService } from "./services/chat-prompt-queue";
import { ConversationBranchService } from "./services/conversation-branch";
import { CliAuthManager } from "./services/cli-auth";
import { AgentAccountService } from "./services/agent-accounts";
import { createCliAuthRouter } from "./routes/cli-auth-routes";
import { createAgentAccountRouter } from "./routes/agent-account-routes";
import { GitWorkspaceService } from "./services/git-workspaces";
import { PromptScheduler } from "./services/prompt-scheduler";
import { IdleChatReaper } from "./services/idle-chat-reaper";
import { CliPromptAutomation } from "./services/cli-prompt-automation";
import { CliUpdateService } from "./services/cli-updates";
import { createCliPromptRouter } from "./routes/cli-prompt-routes";
import { UsageResetNotifier } from "./services/usage-reset-notifier";
import { FcmNotifier } from "./services/fcm";
import { PushEventJournal } from "./services/push-event-journal";
import { FederationPushPoller } from "./services/federation-push-poller";
import { KeepaliveOwner } from "./services/keepalive-owner";
import { ClaudeKeychain } from "./services/claude-keychain";
import { createMobileRouter } from "./routes/mobile-routes";
import { MobileDeviceTrustService } from "./services/mobile-device-trust";
import { createMobileTrustBootstrapRouter, createMobileTrustRouter } from "./routes/mobile-trust-routes";
import { TokenUsageLedger } from "./services/token-usage-ledger";
import { ToolApprovals } from "./services/tool-approvals";
import { hasUnsettledTurns } from "./services/turn-results";
import { createTokenUsageRouter } from "./routes/token-usage-routes";
import { TaskCommandService } from "./services/task-command-service";
import { ProviderEventJournal } from "./services/provider-event-journal";
import { CodexStructuredShadowService } from "./services/codex-structured-shadow";
import { CredentialVault } from "./services/credential-vault";
import { ChatBrowserService } from "./services/chat-browser";
import { ChatShellService } from "./services/chat-shells";
import { ComputerAccessService } from "./services/computer-access";
import { createShellRouter } from "./routes/shell-routes";
import { createPhoneRouter } from "./routes/phone-routes";
import { ChatPhoneService } from "./services/chat-phones";
import { PhoneHub } from "./services/phone-hub";
import { PhoneMains, PhoneRelay } from "./services/phone-relay";
import { createBrowserRouter } from "./routes/browser-routes";
import { createBrowserComputerRouter } from "./routes/browser-computer-routes";
import { BrowserComputers } from "./services/browser-computers";
import { BrowserSeatService } from "./services/browser-seats";
import { ChatGrants } from "./services/chat-grants";
import { createBrowserLinkRouter, createBrowserLinkSyncRouter } from "./routes/browser-link-routes";
import { BrowserLinkService } from "./services/browser-links";
import { createDeviceTestRouter } from "./routes/device-test-routes";
import { DeviceTestRunner } from "./services/device-test-runner";
import { DeviceTestService } from "./services/device-tests";
import { FullBackupService } from "./services/full-backup";
import { createFullBackupRouter } from "./routes/full-backup-routes";
import { WebhookNotifier } from "./services/webhook";
import { createWebhookRouter } from "./routes/webhook-routes";
import { CodexStructuredTransportService } from "./services/codex-structured-transport";
import { setChatBusy } from "./core/chat-busy";
import { DirectLinkSettings } from "./services/direct-links";
import { TestAccessService } from "./services/test-access";
import { createTestAccessEnterRouter, createTestAccessRouter } from "./routes/test-access-routes";
import { DirectTransport } from "./services/direct-transport";
import { MainRoutes } from "./services/main-route";
import { authenticateFederationAgent, FederationService } from "./services/federation";
import { createFederationLinkRouter, createFederationPairRouter, createFederationRouter, restrictTunnelRequests } from "./routes/federation-routes";
import { RemoteDelegationService } from "./services/remote-delegation";
import type { Provider } from "../shared/types";
import { WorkRouter } from "./services/work-router";
import { ModelBenchmarkService } from "./services/model-benchmarks";
import { createCapacityReader } from "./core/server-capacity";
import { FederationPairingService, FederationUplinkService } from "./services/federation-pairing";
import { ProviderSettingsService } from "./services/provider-settings";
import { defaultCodexHome } from "./services/agent-accounts";
import { createProviderSettingsRouter, PROVIDER_SETTINGS_APPLY_PATH } from "./routes/provider-settings-routes";
import { ProjectTransferReceiver, ProjectTransferSender } from "./services/project-transfer";
import { createProjectTransferRouter } from "./routes/project-transfer-routes";
import { createCredentialSyncRouter } from "./routes/credential-sync-routes";
import { agentSocketPath } from "./core/agent-socket";
import { errorBody } from "./core/text-error";
import { ComputerStatusService } from "./services/computer-status";
import { ComputerAlertService } from "./services/computer-alerts";
import { WatchService } from "./services/watch-service";
import { createWatchHookRouter, createWatchRouter, WATCH_HOOK_PATH } from "./routes/watch-routes";
import { MainHeartbeat } from "./services/main-heartbeat";
import { ComputerAssistService } from "./services/computer-assist";
import { readSystemSummary, runsInContainer } from "./services/system-summary";
import { createComputerRouter } from "./routes/computer-routes";
import { HostServicesService } from "./services/host-services";
import { MetricHistory } from "./services/metric-history";
import { createHostServiceRouter } from "./routes/host-service-routes";
import { createComputerManageRouter } from "./routes/computer-manage-routes";
import { setTerminalBackend } from "./services/direct-terminal";
import { GithubProjectService } from "./services/github-projects";

// 종료 신호를 받은 뒤 처리 중이던 요청을 기다려 주는 한계 시간. systemd 유닛의 TimeoutStopSec(20초)과
// 감시 스크립트의 강제 종료 유예(10초)보다 짧게 잡아 항상 애플리케이션이 먼저 스스로 정리하도록 한다.
const SHUTDOWN_GRACE_MS = 5_000;

// 이름 변경 전 남은 비활성 Unix 소켓만 제거해 새 브리지 경로와 혼동되지 않게 한다.
function removeLegacyAgentSocket(dataDir: string): void {
  const legacySocket = path.join(dataDir, "myagent-agent.sock");
  try {
    if (fs.lstatSync(legacySocket).isSocket()) fs.unlinkSync(legacySocket);
  } catch {
    // 기존 소켓이 없거나 다른 파일이면 건드리지 않는다.
  }
}

// 서버 구성 요소를 연결하고 HTTP·WebSocket 서비스를 시작한다.
async function main(): Promise<void> {
  loadServerEnv();
  loadPrivateFcmEnv();
  const config = loadConfig();
  ensurePtyHelperExecutable(config.rootDir);
  setTerminalBackend(config.terminalBackend ?? "tmux");
  initServerLogging(config.dataDir);
  const log = createLogger("server");
  const deploymentSecurity = diagnoseDeploymentSecurity(config, process.env.NODE_ENV === "production");
  assertDeploymentSecurity(deploymentSecurity);
  for (const issue of deploymentSecurity.issues) log.warn("deployment_security", issue);
  // 채팅이 이 서버의 환경변수를 물려받아 띄운 다른 서버가 같은 파일을 덮어쓰지 않게 읽고 지운다.
  const startup = new StartupProgress(process.env.WAM_STARTUP_FILE);
  delete process.env.WAM_STARTUP_FILE;
  startup.step("database");
  const database = openDatabase(config);
  startup.step("services");
  const credentialVault = new CredentialVault(database, config.dataDir);
  const federation = new FederationService(database, credentialVault, config.publicUrl);
  const federationPairing = new FederationPairingService(federation, config.publicUrl);
  const fullBackups = new FullBackupService(database, config.dataDir);
  // 일회용 코드 시크릿을 여기서 확정한다. 첫 로그인 요청 때 만들면 잘못된 설정을 그때야 알게 된다.
  ensureOneTimeCodeSecret(config);
  const runtime = prepareRuntimeFiles(config);
  const app = express();
  if (config.trustedProxies?.length) app.set("trust proxy", config.trustedProxies);
  const server = http.createServer(app);
  // 앱이 켠 서버면 메인을 직접 연결로 볼 길을 앱에 알린다. 앱이 먼저 꺼졌으면 보낼 곳이 없다(#334).
  const mainRoutes = process.send ? new MainRoutes((routes) => { if (process.connected) process.send!({ type: "main-routes", routes }, () => undefined); }) : undefined;
  const federationUplinks = new FederationUplinkService(database, credentialVault, config.publicUrl, server, mainRoutes);
  // 링크로 연결한 컴퓨터와 가능하면 직접 통신한다. 안 되면 메인 주소를 거치는 기존 통로를 쓴다(#167).
  const directTransport = new DirectTransport(config.rootDir);
  const directSettings = new DirectLinkSettings(database);
  const directLinks = federation.enableDirect(directTransport, directSettings, undefined, server);
  const realtime = new RealtimeHub(server, database, config.publicUrl, undefined, config.sessionIdleMinutes ?? 720, federation, config.reauthenticationWindowMinutes ?? 15);
  realtime.enablePeers(directTransport, directSettings);
  federationUplinks.onAccessReduced = () => realtime.sweepAuthorization();
  const slack = new SlackNotifier(config, database, credentialVault);
  const ntfy = new NtfyNotifier(config, database);
  const fcm = new FcmNotifier(config, database);
  const pushEvents = new PushEventJournal(database);
  const federationPush = new FederationPushPoller(database, federation, fcm);
  const webhook = new WebhookNotifier(database, credentialVault);
  const mobileTrust = new MobileDeviceTrustService(database);
  // 각 서비스는 이 허브 하나만 알면 되고, Slack·ntfy 둘 다(또는 나중에 추가될 다른 채널도) 같이 알림이
  // 간다 — 채널별 세부 설정(토큰·topic)은 관리자 설정 API에서만 개별 SlackNotifier·NtfyNotifier로 다룬다.
  const notifications = new NotificationHub([slack, ntfy, fcm, webhook, pushEvents]);
  const approvals = new ApprovalService(config, database, realtime, notifications);
  const adapters = [new CodexAdapter(runtime.codexHookArgs, runtime.hookEnvironment), new ClaudeAdapter(runtime.claudeSettingsFile, runtime.hookEnvironment), new GrokAdapter(runtime.hookEnvironment), new AntigravityAdapter()];
  // Grok 전역 훅은 신뢰 절차 없이 로드되는 ~/.grok/hooks에만 둘 수 있다(#96). 실패해도 Grok 채팅은
  // 기존 폴링으로 동작하므로 서버 시작을 막지 않는다.
  try {
    installGrokHooks(runtime.grokHooks, path.join(os.homedir(), ".grok"));
  } catch (error) {
    log.warn("grok_hooks_install_failed", { error: error instanceof Error ? error.message : String(error) });
  }
  // agy 훅은 사용자와 함께 쓰는 파일이라 WAM 항목만 바꾼다. 실패하면 agy의 원래 승인 절차만 남는다(#268).
  try {
    installAntigravityHooks(runtime.antigravityHooks, os.homedir());
  } catch (error) {
    log.warn("antigravity_hooks_install_failed", { error: error instanceof Error ? error.message : String(error) });
  }
  const accounts = new AgentAccountService(config, database);
  // 추가 Grok 계정은 설정 폴더가 따로라 실행할 때마다 그 폴더에도 훅을 둔다.
  accounts.setConfigDirHandler((provider, directory) => { if (provider === "grok") installGrokHooks(runtime.grokHooks, directory); });
  const taskCommands = new TaskCommandService(database);
  const providerEvents = new ProviderEventJournal(database);
  const codexShadow = new CodexStructuredShadowService(
    database,
    accounts,
    config.codexAppServerShadowEnabled === true,
    undefined,
    undefined,
    undefined,
    config.codexInteractiveTransportCandidateEnabled === true,
    config.codexInteractiveTransportCandidateCohort,
    config.codexInteractiveTransportMaxNewChats,
  );
  let history!: HistorySynchronizer;
  let structuredHistoryTimer: NodeJS.Timeout | undefined;
  const callers = new ChatCallerRegistry(database, config.dataDir);
  const structuredTransport = new CodexStructuredTransportService(
    database,
    accounts,
    approvals,
    credentialVault,
    {
      onStatus: (chatId, status, error, errorText) => {
        database.prepare("UPDATE chats SET status=?, last_error=?, last_error_text=?, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(status, error, errorText ? JSON.stringify(errorText) : null, chatId);
        realtime.broadcast("chat_status", { chatId, status, error, errorText });
      },
      onBusy: (chatId, busy) => setChatBusy(database, realtime, chatId, busy),
      onEvent: (event) => {
        providerEvents.record(event);
        taskCommands.observeProviderEvent(event);
      },
      // delta마다 전체 history tree를 훑지 않도록 짧게 합치되 기존 2초 polling보다 먼저 반영한다.
      onHistorySignal: () => {
        if (structuredHistoryTimer) return;
        structuredHistoryTimer = setTimeout(() => {
          structuredHistoryTimer = undefined;
          history?.syncActive(true);
        }, 100);
        structuredHistoryTimer.unref();
      },
    },
    {
      enabled: config.codexInteractiveTransportCandidateEnabled === true,
      cohort: config.codexInteractiveTransportCandidateCohort,
      appServerOnly: config.codexAppServerOnly === true,
      maxNewChats: config.codexInteractiveTransportMaxNewChats,
      readiness: codexShadow,
      callers,
    },
  );
  startup.step("recover-prompts");
  const recoveredStructuredDeliveries = structuredTransport.recoverInterruptedDeliveries();
  if (recoveredStructuredDeliveries > 0) log.warn("재시작 전 진행 중이던 구조화 프롬프트를 재전송 없이 확인 필요 상태로 보존했다", { count: recoveredStructuredDeliveries });
  structuredTransport.releaseAppServerOnly();
  const sessions = new SessionManager(database, adapters, realtime, approvals, notifications, accounts, credentialVault, structuredTransport);
  sessions.setCallers(callers);
  const recoveredPromptCommands = config.taskLedgerEnabled !== false ? taskCommands.recoverInterruptedCommands() : 0;
  if (recoveredPromptCommands > 0) {
    log.warn("재시작 전 전달이 끝나지 않은 프롬프트를 확인 필요 상태로 보존했다", { count: recoveredPromptCommands });
  }
  const reconciledCompletedTurns = config.taskLedgerEnabled !== false ? taskCommands.reconcileCompletedTurns() : 0;
  if (reconciledCompletedTurns > 0) {
    log.info("idle 채팅에 남아 있던 완료 턴의 작업 상태를 정리했다", { count: reconciledCompletedTurns });
  }
  startup.step("routes");
  const historyMessages = new HistoryMessageStore(path.join(config.dataDir, "history-messages.sqlite"));
  const historyCache = new HistoryCache(undefined, historyMessages);
  historyCache.useReplyStore(database);
  const tokenUsage = new TokenUsageLedger(database);
  const backups = new SessionBackupService(config, database, adapters, historyCache, accounts, tokenUsage);
  const hookObserver = new HookObserver();
  history = new HistorySynchronizer(config, database, adapters, realtime, notifications, historyCache, approvals, accounts, tokenUsage, hookObserver, taskCommands);
  history.onLimitNotice = (chatId, notice) => { sessions.registerRateLimitWaitFromHook(chatId, notice); };
  sessions.setBeforePrompt((chatId) => history.syncChat(chatId));
  const sharedMemory = new SharedMemoryService(database, config.dataDir);
  sessions.setSharedMemory(sharedMemory);
  const agentHookEvents = new AgentHookEventService(database, realtime, () => history.syncActive(true), {
    releaseHistoryFile: (file) => history.forgetHistoryFile(file),
    observer: hookObserver,
    onRateLimit: (chatId, details) => { sessions.registerRateLimitWaitFromHook(chatId, details); },
    onPromptSubmit: (chatId) => sessions.notePromptSubmitted(chatId),
    onTurnReply: (chatId, reply, at) => {
      const chat = database.prepare("SELECT provider, history_file AS file FROM chats WHERE id = ?").get(chatId) as { provider: Provider; file: string | null } | undefined;
      const adapter = adapters.find((item) => item.id === chat?.provider);
      if (!chat?.file || !adapter || !historyCache.noteLastReply(adapter, chat.file, reply, at)) return;
      createLogger("agent-hook").warn("reply_missing_from_history", { chatId });
      history.forgetHistoryFile(chat.file);
      history.syncActive(true);
      realtime.broadcast("history_updated", { chatId });
    },
    onNormalizedEvent: (event) => {
      providerEvents.record(event);
      taskCommands.observeProviderEvent(event);
    },
  });
  const usageResetNotifier = new UsageResetNotifier(database, notifications, realtime, adapters);
  // cliAuth는 usage보다 뒤에 만들어져 여기서는 아직 없다 — 클로저로 참조만 걸어두고 실제 호출은
  // usage.start() 이후(cliAuth 생성 뒤)에나 일어나므로 안전하다. 인증 안 된 계정을 무작정 폴링하면
  // codex·claude 모두 로그인 화면에 계속 걸리는 문제가 있어(실사용 보고), 인증된 계정만 조회한다.
  let cliAuth: CliAuthManager;
  const usage = new UsageMonitor(database, adapters, realtime, accounts, usageResetNotifier, (provider, accountId) => cliAuth.isAuthenticatedCached(provider, accountId), notifications);
  usage.setClaudeKeychain(new ClaudeKeychain(database));
  const keepaliveOwner = new KeepaliveOwner(federation, () => usage.list());
  usage.setKeepaliveCoverage((row) => keepaliveOwner.covers(row));
  const metrics = new SystemMetricsService(realtime, database);
  const summaryCapacity = createCapacityReader();
  summaryCapacity(); // CPU 사용률은 직전 측정과의 차이라 기준점을 먼저 만든다.
  const appVersion = readAppVersion(config.rootDir);
  const localSummary = () => readSystemSummary(metrics, summaryCapacity(), appVersion);
  const computerStatus = new ComputerStatusService(database, federation, localSummary);
  const computerAlerts = new ComputerAlertService(database, notifications);
  const heartbeat = new MainHeartbeat(database, credentialVault);
  const alertChannelReady = () => { const app = fcm.status(); return slack.status().enabled || ntfy.status().enabled || webhook.status().enabled || (app.enabled && app.registeredDevices > 0); };
  const rateLimitResume = new RateLimitResumeService(database, sessions, notifications, realtime, adapters, (chatId) => agentBridge.settleChat(chatId));
  // 화면의 업데이트 단추와 자동 업데이트가 함께 쓴다(#385).
  const cliUpdates = new CliUpdateService(adapters, usage);
  const cliPrompts = new CliPromptAutomation(database, adapters, notifications, cliUpdates);
  sessions.setCliPromptAutomation(cliPrompts);
  const idleChatReaper = new IdleChatReaper(database, (chatId) => sessions.stop(chatId, null), Date.now, (chatId) => sessions.hasLiveTerminal(chatId));
  const workRouter = new WorkRouter({
    database, adapters, accounts, usage, metrics, federation, homeDir: config.homeDir,
    capacity: createCapacityReader(), benchmarks: new ModelBenchmarkService(config.dataDir),
    isAuthenticated: (provider, accountId) => cliAuth.isAuthenticatedCached(provider, accountId),
    authChecked: () => cliAuth.initialize(),
  });
  const gitWorkspaces = new GitWorkspaceService(database, config);
  sessions.setTaskFolders(gitWorkspaces);
  // 채팅을 실제로 작업하는 worktree로 옮긴다(#267).
  const chatMoves = new ChatMoveService({
    database, adapters, workspaces: gitWorkspaces, sessions, realtime,
    hasBackgroundWork: (chatId) => history.hasChatBackgroundWork(chatId),
    approve: async (chatId, folder) => {
      const chat = database.prepare("SELECT provider FROM chats WHERE id = ?").get(chatId) as { provider: Provider } | undefined;
      if (!chat) return "declined";
      const { decision, expired } = await approvals.handleOutsideAccess(chat.provider, chatId, { tool_name: MOVE_CHAT_TOOL, tool_input: { path: folder }, outside: [folder] });
      return expired ? "expired" : decision === "deny" ? "declined" : "allowed";
    },
    notifyAgent: (chatId, text) => { chatPromptQueue.enqueue(chatId, text, null); chatPromptQueue.scheduleDrain(chatId); },
  });
  approvals.setWorktreeHandlers(async (chatId, folder) => {
    const chat = database.prepare("SELECT project_id AS projectId FROM chats WHERE id = ?").get(chatId) as { projectId: number } | undefined;
    return chat ? (await gitWorkspaces.findWorktree(chat.projectId, folder))?.path ?? null : null;
  }, (chatId, folder, user) => chatMoves.request(chatId, folder, user));
  const lanAddresses = Object.values(os.networkInterfaces()).flatMap((items) => items ?? []).map((item) => item.family === "IPv6" ? `[${item.address}]` : item.address);
  const ownUrls = [config.publicUrl, ...["127.0.0.1", ...lanAddresses].map((host) => `http://${host}:${config.port}`)];
  const watches = new WatchService(database, credentialVault, notifications, { ownUrls, channelReady: alertChannelReady });
  // 브라우저, 휴대폰, 다른 컴퓨터의 명령, 터미널의 승인을 함께 다룬다(#449).
  const toolApprovals = new ToolApprovals(database, notifications);
  const browserSeats = new BrowserSeatService({ database, dataDir: config.dataDir, browser: () => chatBrowser });
  const chatBrowser: ChatBrowserService = new ChatBrowserService({
    database, dataDir: config.dataDir, vault: credentialVault, transport: realtime, approvals: toolApprovals, capacity: createCapacityReader(), ownUrls, ownerOf: (chatId) => testAccess.ownerOf(chatId),
    seats: browserSeats,
  });
  realtime.setBrowserHandlers({
    view: (chatId, viewport) => void chatBrowser.view(chatId, viewport).catch((error) => log.warn("브라우저 화면을 보내지 못했습니다", { chatId, error })),
    unview: (chatId) => chatBrowser.unview(chatId),
    frameSeen: (chatId) => chatBrowser.frameSeen(chatId),
    input: (chatId, input) => chatBrowser.input(chatId, input),
    mirror: (chatId, on) => chatBrowser.mirror(chatId, on), mirrorSeen: (chatId) => chatBrowser.mirrorSeen(chatId), shot: (chatId, page, nodes, answer) => chatBrowser.shot(chatId, page, nodes, answer), reframe: (chatId, fresh) => chatBrowser.reframe(chatId, fresh),
  });
  // 실제 기기에서 화면을 시험하는 한 번뿐인 계정(#371)
  const testAccess: TestAccessService = new TestAccessService({
    database, config, disconnect: () => realtime.sweepAuthorization(), discard: (projectId) => chatBrowser.discard(projectId),
    notify: (key, text) => void notifications.notify(key, "test_access", text),
  });
  realtime.setTestAccess(testAccess);
  const chatShells = new ChatShellService({ database, transport: realtime, approvals: toolApprovals, capacity: createCapacityReader(), computers: () => computerAccess });
  realtime.setShellHandlers(chatShells);
  const remoteDelegations = new RemoteDelegationService({ database, federation, sessions });
  const browserComputers = new BrowserComputers({
    database, federation, browser: chatBrowser, approvals: toolApprovals, findComputer: (value) => remoteDelegations.findComputer(value), changed: (chatId) => realtime.broadcast("chat_browser_computer", { chatId }),
  });
  const computerAccess = new ComputerAccessService({ database, federation, approvals: toolApprovals, findComputer: (value) => remoteDelegations.findComputer(value), changed: (chatId) => chatShells.refresh(chatId) });
  const deviceTestRunner = new DeviceTestRunner({ dataDir: config.dataDir, homeDir: config.homeDir, workspaceRoot: () => projectlessProject(database, config).path });
  const deviceTests = new DeviceTestService({
    database, federation, runner: deviceTestRunner, computers: () => remoteDelegations.computers(),
    // 턴을 마치고 쉬는 채팅에는 유휴 신호가 다시 오지 않으므로 직접 전달을 시작한다.
    notifyChat: (chatId, text, key) => {
      const { item } = chatPromptQueue.enqueueIdempotent(chatId, text, null, key, true);
      // 결과를 저장하는 트랜잭션이 끝난 뒤에 보낸다.
      setImmediate(() => void chatPromptQueue.deliverFirst(chatId, item.id).catch((error) => log.warn("시험 결과를 채팅에 보내지 못했습니다", { chatId, error })));
    },
  });
  // AI가 다루는 휴대폰(#372). 이 서버에 등록한 것과, 이 컴퓨터를 관리하는 메인의 것을 함께 쓴다.
  const phoneHub = new PhoneHub({ database, push: fcm });
  const phoneMains = new PhoneMains();
  const phoneRelay = new PhoneRelay(federation, phoneHub);
  const chatPhones = new ChatPhoneService({ database, sources: [phoneHub, phoneMains], transport: realtime, approvals: toolApprovals });
  const agentBridge = new AgentBridge({
    phones: chatPhones,
    browserComputers,
    browser: chatBrowser,
    shells: chatShells,
    computerAccess,
    deviceTests,
    testAccess,
    moves: chatMoves,
    database,
    callers,
    sharedMemory,
    adapters,
    historyCache,
    sessions,
    modelOptions: (provider) => usage.cachedModelOptions(provider),
    remote: remoteDelegations,
    router: workRouter,
    accounts,
    workspaces: gitWorkspaces,
    projectlessProject: () => projectlessProject(database, config),
    federation,
    notifications,
    socketPath: agentSocketPath(config.dataDir),
    scanSecret: () => serverSecret(config.dataDir, "security-scan-secret"),
    scanFolder: path.join(config.dataDir, "scan-git"),
    bundleFolder: path.join(config.dataDir, "code-bundles"),
  });
  const agentIntegrations = new AgentIntegrationManager(config, database);
  cliAuth = new CliAuthManager(config, realtime, accounts, undefined, (provider, accountId) => usage.notifyAuthenticated(provider, accountId));
  const promptScheduler = new PromptScheduler(database, sessions, adapters, accounts);

  app.disable("x-powered-by");
  app.use(createHttpSecurityHeaders(config.publicUrl, process.env.NODE_ENV !== "production"));
  // 주소가 비밀이라 요청 기록보다 앞에 두고, 본문도 따로 작은 크기까지만 읽는다(#278).
  app.use(WATCH_HOOK_PATH, createWatchHookRouter(watches));
  // 설정 번들 수신 경로는 인증 뒤 라우트에서 큰 본문 파서로 읽는다. 인증 전에 큰 본문을 파싱하지 않기 위해서다.
  const defaultJson = express.json({ limit: "2mb" });
  app.use((request: Request, response: Response, next: NextFunction) => [PROVIDER_SETTINGS_APPLY_PATH, ...WORKSPACE_UPLOAD_PATHS].includes(request.path) ? next() : defaultJson(request, response, next));
  app.use(createNetworkCapability(config.trustedNetworks, Boolean(config.trustedProxies?.length), config.publicUrl));
  app.use(createSessionLoader(database, config.sessionIdleMinutes ?? 720, config.reauthenticationWindowMinutes ?? 15));
  app.use(authenticateFederationAgent(database));
  app.use(restrictTunnelRequests);
  app.use(createRequestLogger());
  app.use(testAccess.guard);
  app.get("/health", (_request, response) => response.json({ ok: true }));
  app.use("/api/auth", createAuthRouter(database, config));
  app.use("/api", createMobileTrustBootstrapRouter(database, config, mobileTrust));
  // 훅을 보낸 채팅은 채팅마다 다른 값으로 확인한다. 헤더에 적힌 번호만으로는 다른 채팅인 척할 수 있다.
  const hookChat = (request: Request): number | null => callers.fromHook(request.headers[CHAT_REF_HEADER], request.headers.authorization, parseHookChatId(request.headers[HOOK_CHAT_ID_HEADER]));
  app.post("/internal/claude/permission", (request, response, next) => {
    const chatId = hookChat(request);
    if (!chatId) return response.status(401).json({ error: "내부 인증 실패" });
    void approvals.handleClaudeHook(request.body, chatId, readHookCall(request, response)).then((result) => response.json(result)).catch(next);
  });
  // Codex PermissionRequest 훅(#95). 결정이 없으면 빈 JSON이라 Codex 기본 승인 화면으로 넘어간다.
  app.post("/internal/codex/permission", (request, response, next) => {
    const chatId = hookChat(request);
    if (!chatId) return response.status(401).json({ error: "내부 인증 실패" });
    void approvals.handleCodexHook(request.body, chatId, readHookCall(request, response)).then((result) => response.json(result)).catch(next);
  });
  // 도구 실행 전 훅(#268). 작업 폴더 밖을 건드리는 호출만 오고, 사용자가 답할 때까지 기다린다.
  for (const provider of PROVIDER_IDS) {
    app.post(`/internal/${provider}/outside-access`, (request, response, next) => {
      const chatId = hookChat(request);
      if (!chatId) return response.status(401).json({ error: "내부 인증 실패" });
      void approvals.handleOutsideAccess(provider, chatId, request.body ?? {}, readHookCall(request, response)).then((result) => response.json(result)).catch(next);
    });
  }
  // Claude·Codex 관찰 훅. 응답 본문은 CLI가 훅 출력으로 해석할 수 있으므로, 시작 훅의 공용 기억(#165) 말고는 빈 JSON만 돌려준다.
  for (const provider of providersWith("turnHooks")) {
    app.post(`/internal/${provider}/hook-event`, (request, response) => {
      const chatId = hookChat(request);
    if (!chatId) return response.status(401).json({ error: "내부 인증 실패" });
      agentHookEvents.handle(provider, String(chatId), request.body ?? {});
      if (request.body?.hook_event_name === "PostCompact") agentBridge.orchestrations?.forgetNotice(chatId);
      response.json(sharedMemoryHookOutput(sharedMemory, provider, chatId, request.body ?? {}));
    });
  }
  // 받은 프로젝트는 일반 프로젝트 등록과 같은 경로(허용 루트 검증·WAM 스킬 링크 설치)로 등록한다.
  const transferProjects = new GithubProjectService(database, config);
  const projectTransfers = new ProjectTransferReceiver(config, async (projectPath, name) => {
    const { project } = await transferProjects.registerLocal({ projectPath, name });
    installProjectAgentSkills(project.path, config.rootDir);
    return project as { id: number; path: string };
  });
  const projectSender = new ProjectTransferSender(federation);
  const selfUpdate = new SelfUpdateService({
    rootDir: config.rootDir, dataDir: config.dataDir, enabled: config.updateCheckEnabled !== false, notifications, restartStopsChats: config.terminalBackend === "direct",
    isIdle: () => !database.prepare("SELECT 1 FROM chats WHERE busy = 1 AND status IN ('starting', 'running', 'resuming') LIMIT 1").get() && !history.hasBackgroundWork() && !hasUnsettledTurns(database) && !deviceTestRunner.busy() && !deviceTests.busy() && !agentBridge.externalWorkspaces?.bundles.busy() && !movingBundles()
      && !projectTransfers.busy() && !projectSender.busy() && !fullBackups.busy(),
    backupDatabase: (target) => { fs.rmSync(target, { force: true }); return database.backup(target); },
    restart: () => shutdown(UPDATE_EXIT_CODE),
  });
  app.use("/api", createFederationPairRouter(database, federationPairing));
  const browserLinks = new BrowserLinkService({ database, federation, ownUrls, importLocal: (projectId, body) => chatBrowser.importLogin(projectId, body) });
  app.use("/api", createBrowserLinkSyncRouter(browserLinks));
  app.use("/api", createTestAccessEnterRouter(testAccess));
  app.use("/api", requireAuth, requireCsrf);
  app.use("/api", restrictTestOnlyMutations);
  app.use("/api/chats/:id", limitViewerToUserChats(database));
  app.use("/api/projects/:id", limitViewerWorkspace(database));
  const requireRecentReauthentication = createRecentReauthenticationGuard(database, config.reauthenticationWindowMinutes ?? 15);
  app.use("/api", (request: Request, response: Response, next: NextFunction) => requiresRecentReauthentication(request.method, request.path)
    ? requireRecentReauthentication(request, response, next)
    : next());
  app.use("/api", createRequiredUpdateGate(selfUpdate), createUpdateRouter(database, selfUpdate), createProblemReportRouter(database, { version: selfUpdate.current, installKind: selfUpdate.status().installKind }));
  app.get("/api/security/deployment", (_request, response) => response.json(visibleDeploymentSecurity(database, deploymentSecurity)));
  app.post("/api/security/deployment/dismiss", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    const codes = dismissDeploymentSecurity(database, deploymentSecurity, request.body?.codes);
    writeAudit(database, request.authUser!.id, "deployment_security.dismiss", "deployment_security", null, { codes });
    response.status(204).end();
  });
  app.post("/api/logs/client", createClientLogHandler());
  app.get("/api/logs/server", requireAdmin, requireNonTemporarySession, createLogReadHandler());
  // 훅 도착 관찰 통계(#93). 폴링·추측 fallback을 걷을지 판단하는 근거라 관리자만 본다.
  app.get("/api/admin/hook-stats", requireAdmin, (_request, response) => response.json(hookObserver.snapshot()));
  const chatPromptQueue = new ChatPromptQueueService(database, realtime, (chatId, text, user, dispatchKey, writtenAt) => {
    if (config.taskLedgerEnabled === false) {
      return sessions.sendPrompt(chatId, text, user, { writtenAt });
    }
    return taskCommands.receiveAndDispatch(
      chatId,
      text,
      user,
      dispatchKey,
      (commandId) => sessions.sendPrompt(chatId, text, user, { trackedDelivery: true, commandId, writtenAt }),
      () => sessions.deliveryContext(chatId),
    );
  }, {
    autoRecoverDrains: false, cliQueue: (chatId) => sessions.cliQueue(chatId),
    sendIfAllowed: (chatId, text, allowed) => sessions.sendPromptIfRunning(chatId, text, null, allowed),
    syncChat: (chatId) => history.syncChat(chatId),
  });
  // 늦은 답을 채팅에 보내 이어서 하게 한다(#432, #449).
  const lateAnswers = new LateAnswerService(database, chatPromptQueue);
  // 쉬는 채팅은 승인이 끝나도 쉰다는 신호가 다시 오지 않아, 미뤄 둔 글을 여기에서 보낸다.
  approvals.setResolvedHandler((chatId) => chatPromptQueue.scheduleDrain(chatId));
  approvals.setLateAnswers(lateAnswers); toolApprovals.connect(lateAnswers);
  const conversationBranches = new ConversationBranchService(database, adapters, accounts, sessions, historyCache, realtime);
  const chatSearch = new ChatSearchService(database, config.dataDir, config.rootDir,
    (provider, file) => adapters.find((adapter) => adapter.id === provider)?.isHiddenHistoryFile?.(file) ?? false);
  app.use("/api", createChatSearchRouter(chatSearch));
  const chatDeletion = new ChatDeletionService(database, backups, sessions, gitWorkspaces, realtime, () => chatSearch.refresh(), () => browserComputers.dropDeleted());
  const nativeSubagents = new NativeSubagentService(adapters, {
    homeDir: config.homeDir,
    accountConfigDir: (accountId) => {
      if (!accountId) return null;
      const row = database.prepare("SELECT config_dir FROM agent_accounts WHERE id = ?").get(accountId) as { config_dir: string | null } | undefined;
      return row?.config_dir ?? null;
    },
  });
  const subagentUsage = new SubagentUsageService(database, nativeSubagents, adapters, tokenUsage);
  app.use("/api", createProjectRouter(database, config, sessions, adapters, accounts, historyCache, backups, gitWorkspaces, taskCommands, chatPromptQueue, conversationBranches, chatDeletion,
    (chatId, user) => agentBridge.stopLoops(chatId, user), (chats) => workingSubagentCounts(database, nativeSubagents, chats), () => void metrics.refreshProcesses(), () => browserComputers.dropDeleted()));
  app.use("/api", createGoalRouter(agentBridge.goals));
  app.use("/api", createBrowserRouter(chatBrowser, new ChatGrants(database), browserComputers));
  app.use("/api", createBrowserComputerRouter(browserComputers, browserSeats));
  app.use("/api", createTestAccessRouter(testAccess));
  app.use("/api", createBrowserLinkRouter(database, browserLinks, path.join(config.rootDir, ...(process.env.NODE_ENV === "production" ? ["dist", "client"] : ["src", "client", "public"]), "browser-extension")));
  app.use("/api", createShellRouter(chatShells));
  app.use("/api", createPhoneRouter({ phones: chatPhones, hub: phoneHub, mains: phoneMains, trust: mobileTrust }));
  app.use("/api", createDeviceTestRouter(database, deviceTests, deviceTestRunner));
  app.use("/api", createAssignmentRouter(agentBridge.assignments));
  app.use("/api", createSecurityScanRouter(agentBridge.securityScans));
  app.use("/api", createSharedMemoryRouter(sharedMemory));
  // Slack·Discord에서 온 요청도 웹과 같은 대기열로 보낸다(#166).
  const prWatches = new PrWatchService({ database, runner: runCommand, workspaces: gitWorkspaces, queue: chatPromptQueue, sessions, notifications });
  app.use("/api", createPrWatchRouter(prWatches));
  const limitHandovers = new LimitHandoverService({
    database, adapters, accounts, usage, branches: conversationBranches, queue: chatPromptQueue, sessions, notifications, realtime,
    isAuthenticated: (provider, accountId) => cliAuth.isAuthenticatedCached(provider, accountId),
    moveReplies: (fromChatId, toChatId, entryId) => messengers.handOver(fromChatId, toChatId, entryId),
    syncChat: (chatId) => history.syncChat(chatId),
  });
  app.use("/api", createLimitHandoverRouter(limitHandovers));
  const messengers = new MessengerService({
    database, vault: credentialVault, adapters, accounts, sessions, queue: chatPromptQueue, approvals, history: historyCache, publicUrl: config.publicUrl,
    onInterrupted: (chatId, user) => agentBridge.stopLoops(chatId, user),
    connect: (service, secrets, handlers) => service === "slack" ? new SlackConnection(secrets, handlers) : new DiscordConnection(secrets, handlers),
  });
  notifications.add(messengers);
  sessions.setInterruptListener((chatId) => messengers.turnInterrupted(chatId));
  app.use("/api", createMessengerRouter(database, messengers));
  app.use("/api", createPromptScheduleRouter(promptScheduler));
  app.use("/api", createQuickPromptRouter(new QuickPromptService(database)));
  app.use("/api", createFileRouter(database, gitWorkspaces));
  app.use("/api", createInstructionRouter(database, gitWorkspaces, { claudeHome: path.join(os.homedir(), ".claude"), codexHome: defaultCodexHome(config.homeDir) }));
  app.use("/api", createGitRouter(database, gitWorkspaces, undefined, undefined, undefined, chatMoves));
  app.use("/api", createToolRouter(database, credentialVault, defaultCodexHome(config.homeDir)));
  app.use("/api", createFullBackupRouter(database, fullBackups));
  app.use("/api", createComputerManageRouter(database, { dataDir: config.dataDir, terminal: (chatId) => sessions.captureTerminalDiagnostic(chatId) }));
  app.use("/api", createFederationRouter(database, federation, pushEvents, keepaliveOwner));
  const computerAssist = new ComputerAssistService({
    database, adapters, accounts, sessions, queue: chatPromptQueue, projectless: () => projectlessProject(database, config),
    readSummary: localSummary, readProcesses: () => metrics.processes(),
  });
  const systemSecurity = new SystemSecurityService(database, config);
  const hostServices = new HostServicesService({ database, history: new MetricHistory(database, metrics), openPorts: () => systemSecurity.openPorts(), container: runsInContainer() });
  app.use("/api", createHostServiceRouter(database, hostServices, config.publicUrl));
  app.use("/api", createComputerRouter(database, computerStatus, computerAlerts, localSummary, alertChannelReady, computerAssist, federation, heartbeat));
  app.use("/api", createWatchRouter(database, watches, computerAssist, config.publicUrl));
  app.use("/api", createFederationLinkRouter(database, federationPairing, federationUplinks, { transport: directTransport, settings: directSettings, links: directLinks }));
  app.use("/api", createProviderSettingsRouter(database, new ProviderSettingsService(config.dataDir, os.homedir(), defaultCodexHome(config.homeDir)), federation));
  app.use("/api", createProjectTransferRouter(database, federation, projectSender, projectTransfers));
  app.use("/api", createCredentialSyncRouter(database, federation, { homeDir: os.homedir(), codexHome: defaultCodexHome(config.homeDir) }, (provider) => cliAuth.refreshDefault(provider)));
  app.use("/api", createWebhookRouter(database, webhook));
  app.use("/api", createCliPromptRouter(database, cliPrompts, () => { chatBrowser.releaseAuto(); chatPhones.releaseAuto(); return browserComputers.allowanceChanged(); }));
  app.use("/api", createAgentIntegrationRouter(database, agentIntegrations));
  app.use("/api", createCliAuthRouter(database, cliAuth));
  app.use("/api", createAgentAccountRouter(database, accounts, cliAuth, usage, sessions, backups));
  app.use("/api", createAgentDelegationRouter(database, agentBridge, nativeSubagents, history, workRouter));
  app.use("/api", createOperationsRouter(database, approvals, usage, metrics, slack, ntfy, adapters, idleChatReaper, undefined, cliUpdates, codexShadow, systemSecurity));
  app.use("/api", createMobileRouter(database, usage, metrics, fcm, adapters));
  app.use("/api", createMobileTrustRouter(database, config, mobileTrust));
  app.use("/api", createTokenUsageRouter(tokenUsage));

  if (process.env.NODE_ENV === "production") {
    const clientDir = path.join(config.rootDir, "dist", "client");
    app.use(express.static(clientDir));
    app.get("/{*splat}", (_request, response) => response.sendFile(path.join(clientDir, "index.html")));
  } else {
    const { createServer } = await import("vite");
    const vite = await createServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
  }

  app.use((error: unknown, request: Request, response: Response, _next: NextFunction) => {
    const statusCode = typeof (error as { statusCode?: unknown })?.statusCode === "number"
      ? (error as { statusCode: number }).statusCode
      : 400;
    log.error("API 오류 응답", { method: request.method, path: loggedPath(request.originalUrl), error });
    response.status(statusCode).json(errorBody(error));
  });

  startup.step("project-skills");
  const registeredProjects = database.prepare("SELECT path FROM projects WHERE active = 1").all() as Array<{ path: string }>;
  for (const project of registeredProjects) {
    const integration = installProjectAgentSkills(project.path, config.rootDir);
    if (integration.errors.length) log.warn("프로젝트 에이전트 스킬 설치 일부 실패", { projectPath: project.path, errors: integration.errors });
  }
  removeLegacyAgentSocket(config.dataDir);
  // 에이전트 위임 브리지를 못 열어도(Windows 파이프 권한, 긴 소켓 경로 등) 웹 서버와 채팅 관리는 계속 쓸 수 있어야 한다.
  startup.step("agent-bridge");
  await agentBridge.start().catch((error) => log.error("에이전트 브리지를 시작하지 못해 MCP 위임·세션 조회 도구를 끕니다", { error }));
  startup.step("git-workspaces");
  await gitWorkspaces.initialize();
  chatMoves.start();
  startup.watchBlocking();
  server.listen(config.port, config.host, () => { startup.listening(); process.stdout.write(`web-agent-manager: ${config.publicUrl}\n`); });
  startup.step("history");
  history.start();
  startup.step("restore-chats");
  sessions.restore();
  startup.step("timers");
  // 재시작 전에 끝내지 못한 채팅 삭제를 이어서 처리한다.
  chatDeletion.drain();
  agentBridge.enableDelivery();
  chatPromptQueue.scheduleRecoveryDrains();
  toolApprovals.askLost();
  metrics.start();
  if (config.runtimeEnabled) usageResetNotifier.start();
  if (config.runtimeEnabled) usage.start();
  if (config.runtimeEnabled) rateLimitResume.start();
  if (config.runtimeEnabled) idleChatReaper.start();
  if (config.runtimeEnabled) promptScheduler.start();
  if (config.runtimeEnabled) codexShadow.start();
  federationPush.start();
  computerStatus.start((computers) => computerAlerts.evaluate(computers));
  hostServices.start();
  void heartbeat.start();
  watches.start();
  void federationUplinks.start().catch((error) => log.error("메인 WAM 연결을 시작하지 못했습니다", { error }));
  keepaliveOwner.start();
  phoneRelay.start();
  messengers.start();
  chatSearch.start();
  startup.step("history-store");
  historyMessages.prune();
  startup.step("watchers");
  prWatches.start();
  limitHandovers.start();
  subagentUsage.start();
  const pushMaintenance = setInterval(() => {
    pushEvents.prune();
  }, 300_000);
  pushMaintenance.unref();
  // Claude Code가 오래된 기록을 지우기 전에 하루 네 번 확인해 백업한다(#112). 시작 직후는 바쁘므로 5분 뒤에 처음 확인한다.
  const backupExpiring = (): void => { void backups.backupExpiringClaudeChats().catch((error) => log.error("자동 백업을 실행하지 못했습니다", { error })); };
  // 예전 버전이 사용량을 읽으며 남긴 빈 Claude 기록도 이때 정리한다(#185).
  const cleanUsageRecords = async (): Promise<void> => {
    const roots = adapters.filter((adapter) => adapter.id === "claude").flatMap((adapter) => accounts.list("claude").map((account) => adapter.historyRootFor(accounts.cliConfigDir(account))));
    await removeUsageOnlyRecords(database, roots)
      .then((count) => { if (count) log.info("사용량 조회만 남은 Claude 기록을 정리했습니다", { count }); })
      .catch((error) => log.error("Claude 기록을 정리하지 못했습니다", { error }));
    // Grok의 빈 기록과 Codex·agy의 세션 유지 기록도 한 계정씩 차례로 정리한다(#186).
    for (const provider of providersWith("automaticRecordCleanup")) {
      const adapter = adapters.find((item) => item.id === provider);
      if (!adapter || !isProviderEnabled(database, provider)) continue;
      for (const account of accounts.list(provider)) {
        try {
          const count = await removeAutomaticSessions(database, { provider, root: adapter.historyRootFor(accounts.cliConfigDir(account)), env: accounts.environment(account) });
          if (count) log.info("자동으로 생긴 기록을 정리했습니다", { provider, accountId: account.id, count });
        } catch (error) { log.warn("자동으로 생긴 기록을 정리하지 못했습니다", { provider, accountId: account.id, error }); }
      }
    }
  };
  const historyMaintenance = (): void => { backupExpiring(); void cleanUsageRecords(); };
  const firstAutoBackup = setTimeout(historyMaintenance, 5 * 60_000);
  const autoBackupTimer = setInterval(historyMaintenance, 6 * 60 * 60_000);
  firstAutoBackup.unref();
  autoBackupTimer.unref();

  // 종료 신호에서 앱 소유 자원만 닫고 tmux 채팅은 유지한다.
  let shuttingDown = false;
  function shutdown(exitCode = 0): void {
    if (shuttingDown) return;
    shuttingDown = true;
    selfUpdate.stop();
    if (config.runtimeEnabled) usage.stop();
    if (config.runtimeEnabled) usageResetNotifier.stop();
    if (config.runtimeEnabled) rateLimitResume.stop();
    if (config.runtimeEnabled) idleChatReaper.stop();
    if (config.runtimeEnabled) promptScheduler.stop();
    if (config.runtimeEnabled) codexShadow.stop();
    federationPush.stop();
    computerStatus.stop();
    hostServices.stop();
    heartbeat.stop();
    watches.stop();
    keepaliveOwner.stop();
    phoneRelay.stop();
    messengers.close();
    chatSearch.close();
    prWatches.close();
    limitHandovers.close();
    subagentUsage.close();
    clearInterval(pushMaintenance);
    clearTimeout(firstAutoBackup);
    clearInterval(autoBackupTimer);
    // 브라우저와 터미널을 닫기 전에 멈춰, 기다리던 승인을 다시 켠 뒤에 알린다.
    toolApprovals.close();
    chatDeletion.close();
    metrics.stop();
    if (structuredHistoryTimer) clearTimeout(structuredHistoryTimer);
    history.stop();
    hookObserver.stop();
    chatPromptQueue.close();
    chatMoves.close();
    sessions.close();
    cliAuth.close();
    chatShells.shutdown();
    browserComputers.close();
    deviceTests.close();

    // 정상 종료와 시간 초과 경로가 함께 도달할 수 있어 마무리는 한 번만 수행한다.
    let finalized = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const finalize = (): void => {
      if (finalized) return;
      finalized = true;
      if (forceTimer) clearTimeout(forceTimer);
      void Promise.allSettled([agentBridge.close(), testAccess.close().then(() => chatBrowser.shutdown()), deviceTestRunner.shutdown()]).finally(() => {
        historyMessages.close();
        database.close();
        process.exit(exitCode);
      });
    };

    // server.close는 새 연결만 막고 이미 열린 연결이 모두 끊겨야 콜백을 부른다. 웹 화면이 붙어 있으면
    // 승격된 WebSocket이 남아 콜백이 호출되지 않으므로 실시간 연결과 유휴 keep-alive 연결을 먼저 끊는다.
    realtime.close();
    federationUplinks.close();
    federation.close();
    directTransport.close();
    server.close(finalize);
    server.closeIdleConnections();

    // 처리 중이던 요청이 끝나지 않아도 종료가 막히지 않도록 한계 시간이 지나면 남은 연결까지 정리한다.
    forceTimer = setTimeout(() => {
      log.warn("종료 대기 시간이 지나 남은 연결을 정리한다", { graceMs: SHUTDOWN_GRACE_MS });
      server.closeAllConnections();
      finalize();
    }, SHUTDOWN_GRACE_MS);
  }
  process.on("SIGINT", () => shutdown());
  process.on("SIGTERM", () => shutdown());
  selfUpdate.start();
  deviceTests.start();
  startup.done();
  // 답이 없는 CLI는 하나에 15초씩 걸리고 백업이 많으면 읽는 데 오래 걸려, 응답을 시작한 뒤에 한다(#205).
  // 로그인 상태와 연동 상태를 묻는 요청은 각 서비스가 확인이 끝날 때까지 기다리게 한다.
  void startup.background("cli-auth", () => cliAuth.initialize())
    .then(() => startup.background("agent-integrations", () => agentIntegrations.initialize()))
    .then(() => startup.background("backup-usage", () => backups.backfillTokenUsage()));
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
