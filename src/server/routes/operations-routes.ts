import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Router } from "express";
import type { AppDatabase } from "../core/database";
import { isLimitedViewer, requestReauthentication, requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { ApprovalService } from "../services/approval";
import type { UsageMonitor } from "../services/usage-monitor";
import { withoutProcesses, type SystemMetricsService } from "../services/system-metrics";
import type { SystemSecurityService } from "../services/system-security";
import type { SlackNotifier } from "../services/slack";
import type { NtfyNotifier } from "../services/ntfy";
import type { Provider } from "../../shared/types";
import { writeAudit } from "../core/audit";
import type { IdleChatReaper } from "../services/idle-chat-reaper";
import { disabledProviders, setProviderEnabled } from "../services/provider-preferences";
import type { ProviderAdapter } from "../providers/provider";
import { ProviderCapabilityRegistry } from "../services/provider-capabilities";
import type { CodexStructuredShadowService } from "../services/codex-structured-shadow";
import { resolveExecutableCommand } from "../core/windows-command";
import { findExecutable } from "../services/agent-integration";
import { resolveCliUpdate } from "../services/homebrew-update";
import { withAbsoluteResets } from "../services/usage-reset-notifier";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

const runFile = promisify(execFile);

// CLI 버전 명령을 실행하고 첫 출력 줄만 반환한다.
async function version(command: string, args: string[]): Promise<string | null> {
  try {
    const resolved = resolveExecutableCommand(command, args, findExecutable);
    const { stdout, stderr } = await runFile(resolved.command, resolved.args, { timeout: 5_000, windowsVerbatimArguments: resolved.verbatim, windowsHide: true });
    return `${stdout}${stderr}`.trim().split("\n")[0] || null;
  } catch {
    return null;
  }
}

// 어댑터가 선언한 고정 명령만 직접 실행한다. 셸을 거치지 않아 공급자·요청값이 임의 명령으로
// 해석되지 않으며, 설치 파일 다운로드 시간을 고려해 버전 조회보다 긴 제한을 둔다.
async function updateCli(command: string, args: string[], env?: Record<string, string>): Promise<void> {
  ({ command, args, env } = resolveCliUpdate({ command, args, env }));
  const resolved = resolveExecutableCommand(command, args, findExecutable);
  await runFile(resolved.command, resolved.args, { timeout: 5 * 60_000, maxBuffer: 2 * 1024 * 1024, windowsVerbatimArguments: resolved.verbatim, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
}

// 승인·사용량·시스템·Slack 운영 API를 구성한다.
export function createOperationsRouter(
  database: AppDatabase,
  approvals: ApprovalService,
  usage: UsageMonitor,
  metrics: SystemMetricsService,
  slack: SlackNotifier,
  ntfy: NtfyNotifier,
  adapters: ProviderAdapter[],
  idleChatReaper: IdleChatReaper,
  readVersion: typeof version = version,
  runCliUpdate: typeof updateCli = updateCli,
  codexShadow?: Pick<CodexStructuredShadowService, "snapshot" | "probeChat">,
  security?: Pick<SystemSecurityService, "check">,
): Router {
  const router = Router();
  const adapterById = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const updatingProviders = new Set<Provider>();
  const capabilityRegistry = new ProviderCapabilityRegistry(database);
  // 런타임 버전은 서버 라우터 생성 시 한 번만 조회해 모든 API 요청에서 재사용한다.
  const runtimeSnapshot = (async (): Promise<Record<string, string | null>> => {
    const providerVersions = await Promise.all(adapters.map(async (adapter) => [
      adapter.id,
      await readVersion(adapter.cliVersionCommand.command, adapter.cliVersionCommand.args),
    ] as const));
    const [git, gh, tmux] = await Promise.all([
      readVersion("git", ["--version"]),
      readVersion("gh", ["--version"]),
      readVersion("tmux", ["-V"]),
    ]);
    return { ...Object.fromEntries(providerVersions), git, gh, tmux };
  })();
  const getProvider = (value: string): Provider => {
    const provider = value as Provider;
    if (!adapterById.has(provider)) throw new TextError("지원하지 않는 공급자입니다.");
    return provider;
  };
  router.get("/providers", (_request, response) => {
    const disabled = disabledProviders(database);
    response.json({ providers: adapters.map((adapter) => ({
      id: adapter.id,
      label: adapter.displayLabel,
      usageWindowId: adapter.usageWindowId,
      usageWindowLabels: adapter.usageWindowLabels ?? {},
      supportsSessionRename: !!adapter.supportsSessionRename,
      supportsPermissionMode: !!adapter.detectPermissionMode,
      supportsCliUpdate: !!adapter.cliUpdateCommand,
      supportsFork: !!adapter.supportsFork,
      supportsTurnFork: !!adapter.supportsTurnFork,
      supportsTurnRewind: !!adapter.supportsTurnRewind,
      rewindTuiTrigger: adapter.rewindTuiTrigger ?? null,
      // 끈 공급자도 목록에 남겨 기존 채팅의 라벨·기록 표시는 유지하고, 새로 만들기 화면만 이 값으로 거른다(#194).
      enabled: !disabled.has(adapter.id),
    })) });
  });
  // 관리자가 안 쓰는 공급자를 끄거나 다시 켠다. 끄면 사용량 수집 PTY를 정리하고 인증 안내에서 뺀다(#194).
  router.put("/providers/:provider/enabled", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const provider = getProvider(String(request.params.provider));
      if (typeof request.body?.enabled !== "boolean") throw new TextError("enabled는 true 또는 false여야 합니다.");
      const enabled = request.body.enabled as boolean;
      const disabled = disabledProviders(database);
      if (!enabled && adapters.every((adapter) => adapter.id === provider || disabled.has(adapter.id))) {
        throw new TextError("최소 한 개의 공급자는 사용 중이어야 합니다.");
      }
      setProviderEnabled(database, provider, enabled);
      usage.applyProviderPreferenceChange();
      writeAudit(database, request.authUser!.id, "provider.enabled.update", "provider", provider, { enabled });
      response.json({ provider, enabled });
    } catch (error) {
      next(error);
    }
  });
  router.get("/providers/capabilities", async (_request: AuthenticatedRequest, response, next) => {
    try {
      const versions = await runtimeSnapshot;
      const providers = adapters.map((adapter) => capabilityRegistry.capture(adapter, versions[adapter.id] ?? null));
      response.json({ providers });
    } catch (error) {
      next(error);
    }
  });
  router.get("/admin/providers/codex/shadow", requireAdmin, (_request, response) => {
    response.json(codexShadow?.snapshot() ?? { enabled: false, mode: "off", windowDays: 7, summary: {}, latest: [] });
  });
  router.post("/admin/providers/codex/shadow/chats/:chatId/probe", requireAdmin, async (request, response, next) => {
    try {
      if (!codexShadow) throw new TextError("Codex app-server shadow가 비활성화되어 있습니다.", {}, 409);
      const chatId = Number(request.params.chatId);
      if (!Number.isInteger(chatId) || chatId < 1) throw new TextError("유효한 채팅 ID가 필요합니다.");
      response.json({ observation: await codexShadow.probeChat(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // 관리자가 확인창에서 승인하면 공급자 공식 업데이트 명령을 바로 실행한다(#199, 카나리·단계 rollout 제거).
  // 실행 중인 채팅은 끊지 않고 새로 시작하는 채팅부터 새 버전을 쓴다. 상태 조회 PTY만 새 버전으로 다시 띄운다.
  // 같은 설치 파일을 동시에 바꾸지 않도록 공급자별 잠금을 둔다.
  router.post("/providers/:provider/update", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    let provider: Provider | undefined;
    let updateLockHeld = false;
    try {
      provider = getProvider(String(request.params.provider));
      const adapter = adapterById.get(provider)!;
      const updateLaunch = adapter.cliUpdateCommand;
      if (!updateLaunch) throw new TextError("이 공급자는 CLI 업데이트를 지원하지 않습니다.");
      if (updatingProviders.has(provider)) throw new TextError("이 공급자의 CLI 업데이트가 이미 진행 중입니다.", {}, 409);
      updatingProviders.add(provider);
      updateLockHeld = true;
      const versions = await runtimeSnapshot;
      const previousVersion = versions[provider] ?? null;
      try {
        await runCliUpdate(updateLaunch.command, updateLaunch.args, updateLaunch.env);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeAudit(database, request.authUser!.id, "provider.cli_update", "provider", provider, { previousVersion, result: "failed", error: message.slice(0, 500) });
        throw new TextError("{provider} CLI 업데이트에 실패했습니다: {error}", { provider: adapter.displayLabel, error: message.split("\n").filter(Boolean).slice(-2).join(" ").slice(0, 300) });
      }
      const currentVersion = await readVersion(adapter.cliVersionCommand.command, adapter.cliVersionCommand.args);
      const warnings = currentVersion ? [] : [phrase("업데이트 후 CLI 버전을 확인하지 못했습니다.")];
      if (currentVersion) versions[provider] = currentVersion;
      const restartedMonitorCount = usage.restartProviderTerminals(provider);
      writeAudit(database, request.authUser!.id, "provider.cli_update", "provider", provider, {
        previousVersion, currentVersion, restartedMonitorCount, warnings, result: "succeeded",
      });
      response.json({ status: warnings.length ? "partial" : "completed", provider, previousVersion, currentVersion, restartedMonitorCount, warnings });
    } catch (error) {
      next(error);
    } finally {
      if (provider && updateLockHeld) updatingProviders.delete(provider);
    }
  });
  router.get("/approvals", (request: AuthenticatedRequest, response) => {
    // 결정을 막았으면 조회도 막아야 한다. request_payload에는 도구 이름과 인자(경로 등)가 그대로
    // 실려 손님에게 보일 이유가 없고, 목록만 보이면 눌러도 403인 카드가 뜬다.
    // 403이 아니라 빈 목록인 것은 클라이언트 loadCore가 여러 API를 Promise.all로 묶어, 한 곳이
    // 실패하면 임시 사용자 화면 전체 로딩이 깨지기 때문이다.
    if (isLimitedViewer(request)) return response.json({ approvals: [] });
    const rows = database.prepare(`
      SELECT a.*, c.title AS chat_title, c.project_id AS chat_project_id, c.origin AS chat_origin,
             d.id AS delegation_id, d.source_chat_id AS delegation_source_chat_id
      FROM approvals a
      JOIN chats c ON c.id = a.chat_id
      LEFT JOIN delegations d ON d.id = (
        SELECT candidate.id FROM delegations candidate
        WHERE candidate.target_chat_id = a.chat_id
        ORDER BY
          CASE WHEN candidate.completed_at IS NULL AND candidate.status != 'failed' THEN 0 ELSE 1 END,
          candidate.updated_at DESC,
          candidate.created_at DESC
        LIMIT 1
      )
      ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END, a.created_at DESC LIMIT 200
    `).all();
    response.json({ approvals: rows });
  });
  // 허용하면 강한 권한으로 실행 중인 AI의 도구 실행이 그대로 이어지고, 거부·취소도 남의 작업 흐름을
  // 막을 수 있어 결정은 관리자만 한다.
  router.post("/approvals/:id/decision", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const decision = String(request.body?.decision);
      const approvalId = String(request.params.id);
      // "dismiss"는 웹 목록에서만 정리하는 것이라 AI에 실제 응답을 전달하는 decide()와는 완전히 다른
      // 경로를 탄다(ApprovalService.dismiss 참고) — 아직 실제로 살아있는 요청이면 여기서 에러가 난다.
      if (decision === "dismiss") {
        approvals.dismiss(approvalId, request.authUser!);
        writeAudit(database, request.authUser!.id, "approval.dismiss", "approval", approvalId, {});
        response.status(204).end();
        return;
      }
      // 작업 폴더 밖의 worktree를 허용하면서 채팅도 그 폴더로 옮긴다(#267).
      if (decision === "acceptAndMove") {
        void approvals.acceptAndMove(approvalId, request.authUser!).then((move) => {
          writeAudit(database, request.authUser!.id, "approval.decide", "approval", approvalId, { decision });
          response.json(move);
        }).catch(next);
        return;
      }
      // 이 채팅에서는 어느 폴더든 묻지 않게 한다(#293).
      if (decision === "acceptAllFolders") {
        // 상세 정보에서 켤 때와 똑같이 최근 본인 확인을 요구한다(#303).
        if (!request.recentReauth) return requestReauthentication(response);
        approvals.acceptAllFolders(approvalId, request.authUser!);
        writeAudit(database, request.authUser!.id, "approval.decide", "approval", approvalId, { decision });
        response.status(204).end();
        return;
      }
      if (!["accept", "acceptForSession", "decline", "cancel"].includes(decision)) throw new TextError("유효하지 않은 승인 결정입니다.");
      // AskUserQuestion처럼 실제 답변이 필요한 도구 호출은 사용자가 고른 답을 여기 실어 보낸다.
      const answer = typeof request.body?.answer === "string" && request.body.answer.trim() ? request.body.answer.trim().slice(0, 4000) : undefined;
      // 비밀번호를 묻는 질문일 수도 있어 답의 내용은 어디에도 적지 않는다.
      approvals.decide(approvalId, decision as "accept" | "acceptForSession" | "decline" | "cancel", request.authUser!, answer);
      writeAudit(database, request.authUser!.id, "approval.decide", "approval", approvalId, { decision, ...(answer ? { answerLength: answer.length } : {}) });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  // 채팅의 상세 정보에서 작업 폴더 밖 접근을 모두 허용하거나 다시 묻게 한다(#293).
  router.put("/chats/:id/outside-access", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      if (typeof request.body?.enabled !== "boolean") throw new TextError("허용 여부를 확인해 주세요.");
      response.json(approvals.setAllowOutside(Number(request.params.id), request.body.enabled, request.authUser!));
    } catch (error) { next(error); }
  });
  router.get("/usage", (_request, response) => response.json({ usage: usage.list().map(withAbsoluteResets) }));
  router.post("/usage/:provider/refresh", requireNonTemporarySession, (request, response, next) => {
    try {
      const provider = getProvider(String(request.params.provider));
      usage.refresh(provider);
      response.status(202).json({ accepted: true });
    } catch (error) {
      next(error);
    }
  });
  // 조회 전용 PTY를 지금 끊고 새 프로세스로 갈아탄다. 위의 `refresh`는 이미 떠 있는 PTY에 슬래시
  // 명령만 다시 보내므로, 플랜 변경처럼 CLI가 시작 시점 캐시를 계속 돌려주는 값은 바뀌지 않는다
  // (자동으로는 MONITOR_PTY_MAX_AGE_MS가 지나야 교체된다). 실행 중인 채팅 세션은 건드리지 않아
  // CLI 업데이트 경로와 달리 진행 중인 응답이 끊기지 않는다. 이슈 #86.
  router.post("/usage/:provider/restart", requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const provider = getProvider(String(request.params.provider));
      const restartedMonitorCount = usage.restartProviderTerminals(provider);
      writeAudit(database, request.authUser!.id, "usage.monitor_restart", "provider", provider, { restartedMonitorCount });
      response.status(202).json({ accepted: true, restartedMonitorCount });
    } catch (error) {
      next(error);
    }
  });
  // macOS 키체인에서 Claude 로그인 정보를 읽어도 되는지 관리자가 정한다(#207).
  router.put("/usage/claude/keychain", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const enabled = request.body?.enabled;
      if (typeof enabled !== "boolean") return void response.status(400).json({ error: phrase("켜고 끄는 값이 필요합니다.") });
      usage.setClaudeKeychainEnabled(enabled);
      writeAudit(database, request.authUser!.id, "usage.claude_keychain", "provider", "claude", { enabled });
      response.json({ enabled });
    } catch (error) {
      next(error);
    }
  });
  // 가치가 있는 초기화권 소모는 관리자만 가능하며, 서비스가 실제 잔여량과 중복 요청을 다시 검증한다.
  router.post("/usage/:provider/reset-credit/redeem", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const provider = getProvider(String(request.params.provider));
      const accountId = Number(request.body?.accountId);
      const label = provider === "claude" ? "Claude" : "Codex";
      if (!Number.isInteger(accountId) || accountId < 1) throw new TextError("유효한 {label} 계정을 지정해주세요.", { label });
      const kind: unknown = request.body?.kind;
      if (kind !== undefined && (typeof kind !== "string" || !kind || kind.length > 300)) throw new TextError("초기화권 종류가 올바르지 않습니다.");
      // 되돌릴 수 없는 일이라, 사용자가 무엇을 확인했는지 보내지 않는 옛 화면의 요청으로는 쓰지 않는다(#352).
      const confirmed = request.body?.confirmed as Record<string, unknown> | undefined; const text = (value: unknown): value is string | null => value === null || typeof value === "string" && value.length <= 300;
      if (!confirmed || typeof confirmed !== "object") throw new TextError("화면이나 메인 컴퓨터가 옛 버전이라 어떤 초기화권을 쓸지 확인하지 못했습니다. 쓴 초기화권은 없습니다. 업데이트하거나 새로고침한 뒤 다시 눌러 주세요.");
      if (!text(confirmed.expiresAt) || confirmed.label !== undefined && !text(confirmed.label)) throw new TextError("초기화권 종류가 올바르지 않습니다.");
      const result = await usage.redeemResetCredit(provider, accountId, { ...(kind === undefined ? {} : { kind }), confirmed: { expiresAt: confirmed.expiresAt, ...(confirmed.label === undefined ? {} : { label: confirmed.label }) } });
      writeAudit(database, request.authUser!.id, "usage.reset_credit.redeem", "provider", provider, {
        accountId,
        outcome: result.outcome,
        kind: result.used?.id ?? null,
        remainingCount: result.after?.availableCount ?? null,
      });
      response.json({ outcome: result.outcome, credits: result.after, used: result.used });
    } catch (error) {
      next(error);
    }
  });
  // 마지막 사용량 조회 때 파서에 실제로 넘어간 원본 화면 텍스트를 그대로 보여준다 — 파싱이 왜
  // 실패·이상하게 됐는지 숫자만으로는 알기 어려워, 실제 CLI 화면을 웹에서 바로 확인할 수 있게 한다.
  // 로그인한 계정의 주소 같은 화면 글이 그대로 나올 수 있어 관리자에게만 준다.
  router.get("/usage/:provider/snapshot", requireAdmin, (request, response, next) => {
    try {
      const provider = getProvider(String(request.params.provider));
      const accountId = Number(request.query.accountId);
      response.json({ snapshot: usage.snapshot(provider, Number.isInteger(accountId) && accountId > 0 ? accountId : undefined) });
    } catch (error) {
      next(error);
    }
  });
  // 채팅 화면 진입마다 부르므로 CLI를 다시 조회하지 않고 캐시된 목록만 돌려준다.
  router.get("/models/:provider", (request, response, next) => {
    try {
      const provider = getProvider(request.params.provider);
      response.json({ options: usage.cachedModelOptions(provider) });
    } catch (error) {
      next(error);
    }
  });
  // 사용자가 명시적으로 새로고침을 눌렀을 때 direct catalog를 다시 읽고 실패할 때만 /model PTY를 연다.
  // 폴백은 실행 중인 공급자 화면을 조작할 수 있으므로 임시 세션에는 열지 않는다.
  router.post("/models/:provider/refresh", requireNonTemporarySession, async (request, response, next) => {
    try {
      const provider = getProvider(String(request.params.provider));
      response.json({ options: await usage.modelOptions(provider) });
    } catch (error) {
      next(error);
    }
  });
  router.get("/system", (request: AuthenticatedRequest, response) => {
    const snapshot = metrics.snapshot();
    // 프로세스 목록에는 맡긴 작업의 채팅 제목이 들어 있어 손님에게는 뺀다.
    response.json(isLimitedViewer(request) ? { latest: snapshot.latest && withoutProcesses(snapshot.latest), recent: snapshot.recent.map(withoutProcesses) } : snapshot);
  });
  // 이 컴퓨터의 서버 설정과 내부망 노출을 읽기만 해서 점검한다. 연결된 컴퓨터에도 같은 경로로 묻는다(#269).
  router.get("/system/security-check", requireAdmin, requireNonTemporarySession, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!security) throw new TextError("이 서버에서는 보안 점검을 쓸 수 없습니다.");
      const result = await security.check();
      writeAudit(database, request.authUser!.id, "system.security_check", "system", null, { danger: result.items.filter((item) => item.level === "danger").length, warn: result.items.filter((item) => item.level === "warn").length });
      response.json(result);
    } catch (error) { next(error); }
  });
  // 대시보드 프로세스 표에서 관리자가 직접 종료(SIGTERM)·강제 종료(SIGKILL)할 수 있게 한다.
  // 사용자의 결정으로 외부망 관리자에게도 허용하되, 서버 자기 자신과 init(pid 1)은 계속 거부한다.
  router.post("/system/processes/:pid/kill", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const pid = Number(request.params.pid);
      if (!Number.isInteger(pid) || pid <= 1) throw new TextError("유효하지 않은 PID입니다.");
      if (pid === process.pid) throw new TextError("이 앱 자신의 프로세스는 종료할 수 없습니다.");
      // 서버를 띄운 watch 프로세스나 MCP 브리지처럼 앱 구동에 필요한 프로세스도 막는다. 화면에서
      // 버튼을 없애는 것만으로는 API를 직접 부르는 경로가 남는다.
      const systemProcess = metrics.snapshot().latest?.processes.find((item) => item.pid === pid && item.group.kind === "system");
      if (systemProcess) throw new TextError("web-agent-manager 시스템 프로세스는 대시보드에서 종료할 수 없습니다.");
      const force = request.body?.force === true;
      process.kill(pid, force ? "SIGKILL" : "SIGTERM");
      writeAudit(database, request.authUser!.id, "process.kill", "process", String(pid), { force });
      response.status(202).json({ accepted: true });
      // 신호를 받은 프로세스가 정리하고 꺼질 틈을 준 뒤 목록을 고친다.
      setTimeout(() => void metrics.refreshProcesses(), 1_000).unref();
    } catch (error) {
      next(error instanceof Error && (error as NodeJS.ErrnoException).code === "ESRCH" ? new TextError("이미 종료된 프로세스입니다.") : error);
    }
  });
  router.get("/slack", (_request, response) => response.json(slack.status()));
  router.post("/slack/test", requireAdmin, async (request: AuthenticatedRequest, response) => {
    const id = `slack-test:${Date.now()}:${request.authUser!.id}`;
    await slack.notify(id, "test", "웹 에이전트 관리자 Slack 연동 테스트입니다.");
    response.json({ requested: true });
  });
  // Slack bot token·channel id는 관리자만 조회·변경할 수 있다(토큰 원문은 응답에 절대 포함하지 않음).
  router.get("/admin/slack-settings", requireAdmin, (_request, response) => {
    response.json(slack.settingsForAdmin());
  });
  router.put("/admin/slack-settings", requireAdmin, (request: AuthenticatedRequest, response) => {
    const botToken = typeof request.body?.botToken === "string" ? request.body.botToken : "";
    const channelId = typeof request.body?.channelId === "string" ? request.body.channelId : "";
    slack.updateSettings(botToken, channelId);
    writeAudit(database, request.authUser!.id, "slack.settings.update", "slack_settings", "1", { channelIdChanged: !!channelId.trim(), botTokenChanged: !!botToken.trim() });
    response.json(slack.settingsForAdmin());
  });
  router.get("/ntfy", (_request, response) => response.json(ntfy.status()));
  router.post("/ntfy/test", requireAdmin, async (request: AuthenticatedRequest, response) => {
    const id = `ntfy-test:${Date.now()}:${request.authUser!.id}`;
    await ntfy.notify(id, "test", "웹 에이전트 관리자 ntfy 연동 테스트입니다.");
    response.json({ requested: true });
  });
  // ntfy topic·서버 URL은 관리자만 조회·변경할 수 있다(topic이 곧 구독 URL의 일부라 토큰처럼 감추지는
  // 않지만, 설정 변경은 여전히 관리자 전용으로 제한한다).
  router.get("/admin/ntfy-settings", requireAdmin, (_request, response) => {
    response.json(ntfy.settingsForAdmin());
  });
  router.put("/admin/ntfy-settings", requireAdmin, (request: AuthenticatedRequest, response) => {
    const topic = typeof request.body?.topic === "string" ? request.body.topic : "";
    const serverUrl = typeof request.body?.serverUrl === "string" ? request.body.serverUrl : "";
    ntfy.updateSettings(topic, serverUrl);
    writeAudit(database, request.authUser!.id, "ntfy.settings.update", "ntfy_settings", "1", { topicChanged: !!topic.trim(), serverUrlChanged: !!serverUrl.trim() });
    response.json(ntfy.settingsForAdmin());
  });
  // 유휴 채팅 자동 종료 정책. 되돌릴 수 없는 동작이라 조회도 관리자로 제한한다.
  router.get("/admin/idle-chat-settings", requireAdmin, (_request, response) => {
    response.json(idleChatReaper.settings());
  });
  router.put("/admin/idle-chat-settings", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const enabled = request.body?.enabled !== false;
      const timeoutHours = Number(request.body?.timeoutHours ?? 24);
      const saved = idleChatReaper.updateSettings(enabled, timeoutHours);
      writeAudit(database, request.authUser!.id, "idle_chat.settings.update", "idle_chat_settings", "1", { ...saved });
      response.json(saved);
    } catch (error) {
      next(error);
    }
  });
  router.get("/runtime", async (_request, response) => {
    response.json(await runtimeSnapshot);
  });
  return router;
}
