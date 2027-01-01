import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import { safeBasename } from "../core/security";
import { processMultipartFiles, streamToFile } from "../core/uploads";
import { writeAudit } from "../core/audit";
import { chatRecentAt } from "../core/chat-recency";
import { isLimitedViewer, requireAdmin, requireNonTemporarySession, requireRegularAccount, type AuthenticatedRequest } from "../core/auth";
import { requireTrustedNetworkOrMfa } from "../core/network";
import { resolveProjectPath } from "./helpers";
import type { AuthUser, ChatRecord, Provider } from "../../shared/types";
import { CHAT_ATTACHMENT_MAX_FILES, CHAT_ATTACHMENT_MAX_FILE_BYTES, CHAT_ATTACHMENT_MAX_TOTAL_BYTES } from "../../shared/chat-attachments";
import { EXTERNAL_DONE_VISIBLE_MS } from "../../shared/external-done";
import type { SessionManager } from "../services/session-manager";
import type { ProviderAdapter } from "../providers/provider";
import type { HistoryCache } from "../services/history-cache";
import type { SessionBackupService } from "../services/session-backups";
import { installProjectAgentSkills } from "../services/agent-skill-installer";
import { createFolder, listFolders } from "../services/folder-browser";
import { GithubProjectService } from "../services/github-projects";
import { createUserChat } from "../services/chat-creation";
import { assertProviderEnabled } from "../services/provider-preferences";
import type { GitWorkspaceService } from "../services/git-workspaces";
import type { AgentAccountService } from "../services/agent-accounts";
import { IdempotencyConflictError, TaskCommandService } from "../services/task-command-service";
import { AgentPresetService } from "../services/agent-preset-service";
import type { ChatPromptQueueService } from "../services/chat-prompt-queue";
import type { ContinueChatOptions, ConversationBranchService } from "../services/conversation-branch";
import { matchingProjects } from "../services/remote-delegation";
import type { ChatDeletionService } from "../services/chat-deletion";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

// 채팅 첨부 파일을 저장할 프로젝트 내 전용 디렉터리 이름.
const ATTACHMENTS_DIRNAME = ".web-agent-manager-uploads";
const TERMINAL_SNAPSHOTS_DIRNAME = "terminal-snapshots";
const TERMINAL_SNAPSHOT_FILENAME_PATTERN = /^chat-\d+-\d{17}-[0-9a-f]{8}\.json$/;
const DEFAULT_MESSAGE_LIMIT = 60;
const MAX_MESSAGE_LIMIT = 200;

// ISO 시각의 숫자 17자리(밀리초 포함)와 난수를 써 같은 채팅에서 빠르게 연속 촬영해도 덮어쓰지 않는다.
function terminalSnapshotFilename(chatId: number, capturedAt: string): string {
  return `chat-${chatId}-${capturedAt.replace(/\D/g, "").slice(0, 17)}-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}.json`;
}

// 민감한 터미널 원문은 공개 정적 경로가 아닌 data 아래 채팅별 0700 폴더에만 저장한다.
function terminalSnapshotDirectory(config: AppConfig, chatId: number): string {
  return path.join(config.dataDir, TERMINAL_SNAPSHOTS_DIRNAME, `chat-${chatId}`);
}

// 채팅 선택/전송 흐름을 서버 로그에서 추적하기 위한 민감정보 없는 구조화 로그를 남긴다.
function logChatServer(event: string, details: Record<string, unknown>): void {
  console.debug("[web-agent-manager:chat:server]", event, { at: new Date().toISOString(), ...details });
}

// 요청의 Idempotency-Key를 읽고 검사한다. 없으면 이번 요청에만 쓰는 키를 만든다.
function requestIdempotencyKey(request: Request): string {
  const headerKey = request.get("Idempotency-Key")?.trim();
  const bodyKey = typeof request.body?.idempotencyKey === "string" ? request.body.idempotencyKey.trim() : "";
  const key = headerKey || bodyKey || crypto.randomUUID();
  if (key.length < 8 || key.length > 200 || /[^\x21-\x7e]/.test(key)) throw new TextError("Idempotency-Key는 공백 없는 ASCII 8~200자여야 합니다.");
  return key;
}

// 이미 등록된 내부 공급자 세션을 채팅 목록 응답에서 제외한다.
function visibleChats(chats: Array<Record<string, unknown>>, adapterById: Map<Provider, ProviderAdapter>): Array<Record<string, unknown>> {
  return chats.filter((chat) => {
    const provider = chat.provider as Provider;
    const historyFile = typeof chat.history_file === "string" ? chat.history_file : "";
    const adapter = adapterById.get(provider);
    return !historyFile || !adapter?.isHiddenHistoryFile?.(historyFile);
  });
}

// 프로젝트·채팅·메시지 생명주기 API를 구성한다.
export function createProjectRouter(database: AppDatabase, config: AppConfig, sessions: SessionManager, adapters: ProviderAdapter[], accounts: AgentAccountService, historyCache: HistoryCache, backups?: SessionBackupService, gitWorkspaces?: GitWorkspaceService, commandService?: TaskCommandService, promptQueue?: ChatPromptQueueService, branches?: ConversationBranchService,
  chatDeletion?: ChatDeletionService,
  onInterrupted?: (chatId: number, user: AuthUser) => void,
  subagentCounts?: (chats: Array<Record<string, unknown>>) => Record<number, number>,
  onTerminalStopped?: () => void,
  onProjectDeleted?: () => void,
): Router {
  const router = Router();
  // 목록에 보일 채팅만 남기고, 뒤에서 일하는 서브 에이전트 수를 함께 담는다(#229).
  const listed = (chats: Array<Record<string, unknown>>): Array<Record<string, unknown>> => {
    const visible = visibleChats(chats, adapterById);
    const counts = subagentCounts?.(visible) ?? {};
    return visible.map((chat) => ({ ...chat, working_subagents: counts[Number(chat.id)] ?? 0 }));
  };
  const taskCommands = commandService ?? new TaskCommandService(database);
  // 실제 서버는 service를 명시적으로 주입한다. 독립 라우터/구버전 임베더는 flag를 명시했을 때만
  // 새 DB 계약을 사용해 기존 최소 SessionManager 통합도 깨지지 않게 한다.
  const taskLedgerEnabled = commandService ? config.taskLedgerEnabled !== false : config.taskLedgerEnabled === true;
  const adapterById = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const githubProjects = new GithubProjectService(database, config);
  const profiles = new AgentPresetService(database);
  // 권한 정책: 일반 사용자는 조회만 한다. 메시지 전송과 프로젝트/세션/터미널 변경은 관리자만 허용한다.
  router.get("/projects", (_request, response) => {
    const projects = database.prepare(`
      SELECT p.*, COUNT(c.id) AS chat_count FROM projects p LEFT JOIN chats c ON c.project_id = p.id AND c.delete_requested_at IS NULL
      WHERE p.active = 1
      -- '프로젝트 없음'은 처음 열 때 기본으로 골라지지 않게 항상 맨 아래에 둔다(#104).
      GROUP BY p.id ORDER BY p.projectless, p.updated_at DESC
    `).all();
    // 프로젝트 추가 프롬프트 기본값·경로 표시 축약 기준: web-agent-manager가 설치된 계정의 홈 디렉터리(config.homeDir).
    response.json({
      projects,
      defaultPath: config.homeDir,
      defaultWorkspacePath: config.projectsDir ?? path.join(config.homeDir, "Projects"),
    });
  });
  // 프로젝트를 추가할 때 고를 폴더. 파일 이름은 알리지 않고 관리자만 본다(#326).
  router.get("/folders", requireAdmin, async (request, response, next) => {
    try {
      response.json(await listFolders(database, config, typeof request.query.path === "string" ? request.query.path : "", request.query.hidden === "1"));
    } catch (error) {
      next(error);
    }
  });
  router.post("/folders", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const created = createFolder(config, String(request.body?.parent ?? ""), String(request.body?.name ?? ""));
      writeAudit(database, request.authUser!.id, "folder.create", "folder", null, { path: created });
      response.status(201).json({ path: created });
    } catch (error) {
      next(error);
    }
  });
  router.post("/projects", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const common = {
        name: typeof request.body?.name === "string" ? request.body.name : undefined,
        createGithub: request.body?.createGithub === true,
        repository: typeof request.body?.repository === "string" ? request.body.repository : undefined,
        visibility: typeof request.body?.visibility === "string" ? request.body.visibility : undefined,
        description: typeof request.body?.description === "string" ? request.body.description : undefined,
      };
      const creating = request.body?.mode === "create";
      const result = creating
        ? await githubProjects.createLocal({
          ...common,
          workspacePath: typeof request.body?.workspacePath === "string" ? request.body.workspacePath : "",
          directoryName: typeof request.body?.directoryName === "string" ? request.body.directoryName : "",
        })
        : await githubProjects.registerLocal({
          ...common,
          projectPath: typeof request.body?.path === "string" ? request.body.path : "",
        });
      const project = result.project;
      const integration = installProjectAgentSkills(project.path, config.rootDir);
      writeAudit(database, request.authUser!.id, "project.save", "project", (project as { id: number }).id, {
        path: project.path,
        mode: creating ? "create" : "register",
        githubRepository: result.repository?.nameWithOwner ?? null,
        installedAgentSkills: integration.installed.length,
        agentSkillErrors: integration.errors,
      });
      response.status(201).json({ project, repository: result.repository, agentSkills: integration });
    } catch (error) {
      next(error);
    }
  });
  router.get("/projects/:id/profiles", requireAdmin, (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      if (!database.prepare("SELECT 1 FROM projects WHERE id = ? AND active = 1").get(projectId)) throw new TextError("프로젝트를 찾을 수 없습니다.");
      response.json({ profiles: profiles.list(projectId) });
    } catch (error) { next(error); }
  });
  router.get("/admin/project-profiles/readiness", requireAdmin, (_request, response, next) => {
    try { response.json({ readiness: profiles.readiness() }); } catch (error) { next(error); }
  });
  router.post("/projects/:id/profile-draft", requireAdmin, (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const provider = request.body?.provider as Provider;
      if (!adapterById.has(provider)) throw new TextError("지원하는 공급자가 필요합니다.");
      response.json({ draft: profiles.draft(projectId, provider, request.body?.taskKind) });
    } catch (error) { next(error); }
  });
  router.post("/projects/:id/profiles", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const profile = profiles.createManual({
        projectId, userId: request.authUser!.id, name: request.body?.name, taskKind: request.body?.taskKind,
        configSnapshot: request.body?.configSnapshot, note: request.body?.note,
      });
      writeAudit(database, request.authUser!.id, "project.profile_create", "agent_preset", profile.id, { projectId, taskKind: profile.taskKind, version: 1 });
      response.status(201).json({ profile });
    } catch (error) { next(error); }
  });
  router.post("/projects/:id/profiles/:profileId/versions", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const profile = profiles.addManualVersion({
        projectId, presetId: String(request.params.profileId), userId: request.authUser!.id,
        configSnapshot: request.body?.configSnapshot, note: request.body?.note,
      });
      writeAudit(database, request.authUser!.id, "project.profile_version_create", "agent_preset", profile.id, { projectId, version: profile.versions[0]?.version });
      response.status(201).json({ profile });
    } catch (error) { next(error); }
  });
  router.post("/projects/:id/profiles/:profileId/activate", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const profile = profiles.activate({ projectId, presetId: String(request.params.profileId), versionId: String(request.body?.versionId ?? "") });
      writeAudit(database, request.authUser!.id, "project.profile_activate", "agent_preset", profile.id, { projectId, activeVersion: profile.activeVersion });
      response.json({ profile });
    } catch (error) { next(error); }
  });
  // 인증된 GitHub 계정의 저장소와 프로젝트 연결 여부를 조회한다.
  router.get("/github/repositories", requireAdmin, async (request, response, next) => {
    try {
      response.json(await githubProjects.listRepositories(request.query.refresh === "1"));
    } catch (error) {
      next(error);
    }
  });
  // 저장소를 clone하거나 이미 연결된 프로젝트를 재활성화한다.
  router.post("/github/projects", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const repository = typeof request.body?.repository === "string" ? request.body.repository : "";
      const destination = typeof request.body?.destination === "string" ? request.body.destination : undefined;
      const result = await githubProjects.cloneProject(repository, destination);
      const integration = installProjectAgentSkills(result.project.path, config.rootDir);
      writeAudit(database, request.authUser!.id, "github.project.clone", "project", result.project.id, {
        repository,
        path: result.project.path,
        reused: result.reused,
        installedAgentSkills: integration.installed.length,
        agentSkillErrors: integration.errors,
      });
      response.status(result.reused ? 200 : 201).json({ ...result, agentSkills: integration });
    } catch (error) {
      next(error);
    }
  });
  // 프로젝트를 실제로 지우지 않고 active=0으로만 표시해 목록에서 숨긴다(채팅 기록·백업은 그대로 보존).
  router.delete("/projects/:id", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const project = database.prepare("SELECT * FROM projects WHERE id = ? AND active = 1").get(projectId) as { id: number; path: string; projectless: number } | undefined;
      if (!project) throw new TextError("프로젝트를 찾을 수 없습니다.");
      if (project.projectless) throw new TextError("'프로젝트 없음'은 삭제할 수 없습니다. 필요 없는 채팅만 삭제하세요.");
      database.prepare("UPDATE projects SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(projectId);
      onProjectDeleted?.();
      writeAudit(database, request.authUser!.id, "project.delete", "project", projectId, { path: project.path });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  router.get("/chats", (request, response) => {
    const projectId = Number(request.query.projectId);
    // 여러 프로젝트를 동시에 돌릴 때 프로젝트를 옮기지 않고 실행 중인 채팅을 한 번에 보여준다(#100).
    // 활성 프로젝트의 사용자 채팅 중 터미널이 살아 있거나 작업 중·리밋 대기인 것만, 프로젝트 이름과 함께 준다.
    // 시작하지 못했거나 오류로 꺼진 채팅도 하루 동안 보여준다(#365).
    if (request.query.scope === "active") {
      const recently = new Date(Date.now() - EXTERNAL_DONE_VISIBLE_MS).toISOString();
      const active = database.prepare(`
        SELECT c.*, ${chatRecentAt("c")} AS recent_at, p.name AS project_name, CASE WHEN r.chat_id IS NULL THEN 0 ELSE 1 END AS rate_limit_waiting,
          CASE WHEN st.chat_id IS NOT NULL AND st.state <> 'fallback_tui' THEN 'app_server' ELSE 'tui' END AS interactive_transport,
          st.state AS transport_state, st.cohort AS transport_cohort
        FROM chats c JOIN projects p ON p.id = c.project_id LEFT JOIN rate_limit_waits r ON r.chat_id = c.id
        LEFT JOIN codex_structured_transports st ON st.chat_id = c.id
        WHERE c.origin = 'user' AND p.active = 1 AND c.delete_requested_at IS NULL
          AND (c.status IN ('starting', 'running', 'resuming', 'stopping') OR c.busy = 1 OR c.external_busy = 1 OR c.external_done_at >= ? OR r.chat_id IS NOT NULL
            OR (c.status = 'error' AND ${chatRecentAt("c")} >= ?))
        ORDER BY recent_at DESC
      `).all(recently, recently) as Array<Record<string, unknown>>;
      response.json({ chats: listed(active) });
      return;
    }
    // 최근 채팅부터 나눠 받는다(#199). 열려 있거나 승인을 기다리는 채팅과 작업공간별 채팅은 개수와 상관없이 모두 준다.
    // 화면이 이 목록으로 승인 카드를 거르고, 작업공간의 마지막 채팅인지도 세기 때문이다.
    const limit = Number(request.query.limit);
    if (Number.isInteger(projectId) && projectId > 0 && Number.isInteger(limit) && limit > 0) {
      const include = String(request.query.include ?? "").split(",").map(Number).filter((id) => Number.isInteger(id) && id > 0).slice(0, 10);
      const listedWhere = "project_id = ? AND origin = 'user' AND delete_requested_at IS NULL";
      const projectless = (database.prepare("SELECT projectless FROM projects WHERE id = ?").get(projectId) as { projectless: number } | undefined)?.projectless === 1;
      const recent = database.prepare(`SELECT id FROM chats WHERE ${listedWhere} ${projectless ? "" : "AND worktree_path IS NULL"} ORDER BY ${chatRecentAt()} DESC LIMIT ?`).all(projectId, limit) as Array<{ id: number }>;
      const always = database.prepare(`
        SELECT id FROM chats WHERE ${listedWhere} AND (
          ${projectless ? "" : "worktree_path IS NOT NULL OR"} status NOT IN ('stopped', 'error') OR busy = 1
          OR id IN (SELECT chat_id FROM rate_limit_waits) OR id IN (SELECT chat_id FROM approvals WHERE status = 'pending')
          OR id IN (SELECT value FROM json_each(?))
        )
      `).all(projectId, JSON.stringify(include)) as Array<{ id: number }>;
      const rows = database.prepare(`
        SELECT c.*, ${chatRecentAt("c")} AS recent_at, CASE WHEN r.chat_id IS NULL THEN 0 ELSE 1 END AS rate_limit_waiting,
          CASE WHEN st.chat_id IS NOT NULL AND st.state <> 'fallback_tui' THEN 'app_server' ELSE 'tui' END AS interactive_transport,
          st.state AS transport_state, st.cohort AS transport_cohort
        FROM chats c LEFT JOIN rate_limit_waits r ON r.chat_id = c.id
        LEFT JOIN codex_structured_transports st ON st.chat_id = c.id
        WHERE c.id IN (SELECT value FROM json_each(?)) ORDER BY recent_at DESC
      `).all(JSON.stringify([...recent, ...always].map((row) => row.id))) as Array<Record<string, unknown>>;
      const { total } = database.prepare(`SELECT COUNT(*) AS total FROM chats WHERE ${listedWhere}`).get(projectId) as { total: number };
      const visible = listed(rows);
      response.json({ chats: visible, total: total - (rows.length - visible.length) });
      return;
    }
    // 위임으로 만든 자식 채팅은 목록에서만 빼고, 단건 조회는 origin을 보지 않는다.
    const chats = Number.isInteger(projectId) && projectId > 0
      ? database.prepare(`
        SELECT c.*, ${chatRecentAt("c")} AS recent_at, CASE WHEN r.chat_id IS NULL THEN 0 ELSE 1 END AS rate_limit_waiting,
          CASE WHEN st.chat_id IS NOT NULL AND st.state <> 'fallback_tui' THEN 'app_server' ELSE 'tui' END AS interactive_transport,
          st.state AS transport_state, st.cohort AS transport_cohort
        FROM chats c LEFT JOIN rate_limit_waits r ON r.chat_id = c.id
        LEFT JOIN codex_structured_transports st ON st.chat_id = c.id
        WHERE c.project_id = ? AND c.origin = 'user' AND c.delete_requested_at IS NULL ORDER BY recent_at DESC
      `).all(projectId)
      : database.prepare(`
        SELECT c.*, ${chatRecentAt("c")} AS recent_at, CASE WHEN r.chat_id IS NULL THEN 0 ELSE 1 END AS rate_limit_waiting,
          CASE WHEN st.chat_id IS NOT NULL AND st.state <> 'fallback_tui' THEN 'app_server' ELSE 'tui' END AS interactive_transport,
          st.state AS transport_state, st.cohort AS transport_cohort
        FROM chats c LEFT JOIN rate_limit_waits r ON r.chat_id = c.id
        LEFT JOIN codex_structured_transports st ON st.chat_id = c.id
        WHERE c.origin = 'user' AND c.delete_requested_at IS NULL ORDER BY recent_at DESC LIMIT 300
      `).all();
    const visible = listed(chats as Array<Record<string, unknown>>);
    logChatServer("chats:list", {
      userId: (request as AuthenticatedRequest).authUser?.id ?? null,
      projectId: Number.isInteger(projectId) && projectId > 0 ? projectId : null,
      count: visible.length,
      firstChatId: visible[0]?.id ?? null,
    });
    response.json({ chats: visible });
  });
  router.get("/chats/:id", (request, response, next) => {
    try {
      const chatId = Number(request.params.id);
      logChatServer("chats:get", { userId: (request as AuthenticatedRequest).authUser?.id ?? null, chatId });
      const chat = database.prepare(`
        SELECT c.*, CASE WHEN r.chat_id IS NULL THEN 0 ELSE 1 END AS rate_limit_waiting,
          CASE WHEN st.chat_id IS NOT NULL AND st.state <> 'fallback_tui' THEN 'app_server' ELSE 'tui' END AS interactive_transport,
          st.state AS transport_state, st.cohort AS transport_cohort
        FROM chats c LEFT JOIN rate_limit_waits r ON r.chat_id = c.id
        LEFT JOIN codex_structured_transports st ON st.chat_id = c.id
        WHERE c.id = ? AND c.delete_requested_at IS NULL
      `).get(chatId) as Record<string, unknown> | undefined;
      if (!chat) throw new TextError("채팅을 찾을 수 없습니다.");
      // 내부 모니터 세션만 단건 접근에서 막는다. 위임 채팅은 서브 에이전트 패널에서 열 수 있어야 한다.
      if (!visibleChats([chat], adapterById).length || (isLimitedViewer(request) && chat.origin !== "user")) throw new TextError("채팅을 찾을 수 없습니다.");
      response.json({ chat });
    } catch (error) {
      next(error);
    }
  });
  // 상태 오판정 조사 시 서버가 실제 판정에 쓴 현재 화면과 busy/ready/approval 결과를 한 파일로 보존한다.
  router.post("/chats/:id/terminal-snapshots", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const chatId = Number(request.params.id);
      if (!Number.isInteger(chatId) || chatId < 1) throw new TextError("유효한 채팅 번호가 필요합니다.");
      const snapshot = sessions.captureTerminalDiagnostic(chatId);
      const directory = terminalSnapshotDirectory(config, chatId);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.chmodSync(directory, 0o700);
      const filename = terminalSnapshotFilename(chatId, snapshot.capturedAt);
      const filePath = path.join(directory, filename);
      fs.writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      const storedPath = path.relative(config.rootDir, filePath);
      const downloadUrl = `/chats/${chatId}/terminal-snapshots/${filename}`;
      writeAudit(database, request.authUser!.id, "chat.terminal_snapshot", "chat", chatId, {
        filename,
        storedPath,
        capturedAt: snapshot.capturedAt,
        isBusy: snapshot.classification.isBusy,
        isReady: snapshot.classification.isReady,
        approvalRequestType: snapshot.classification.approval?.requestType ?? null,
      });
      response.status(201).json({
        snapshot: {
          filename,
          storedPath,
          capturedAt: snapshot.capturedAt,
          downloadUrl,
          classification: {
            isBusy: snapshot.classification.isBusy,
            isReady: snapshot.classification.isReady,
            approvalRequestType: snapshot.classification.approval?.requestType ?? null,
            permissionMode: snapshot.classification.permissionMode,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  });
  // 저장된 원문은 관리자에게만 첨부 다운로드로 제공하고 정적 파일 서버에는 노출하지 않는다.
  router.get("/chats/:id/terminal-snapshots/:filename", requireAdmin, (request, response, next) => {
    const chatId = Number(request.params.id);
    const filename = String(request.params.filename ?? "");
    if (!Number.isInteger(chatId) || chatId < 1 || filename !== safeBasename(filename)
      || !TERMINAL_SNAPSHOT_FILENAME_PATTERN.test(filename) || !filename.startsWith(`chat-${chatId}-`)) {
      response.status(404).json({ error: phrase("터미널 스냅샷을 찾을 수 없습니다.") });
      return;
    }
    const filePath = path.join(terminalSnapshotDirectory(config, chatId), filename);
    if (!fs.existsSync(filePath)) {
      response.status(404).json({ error: phrase("터미널 스냅샷을 찾을 수 없습니다.") });
      return;
    }
    response.download(filePath, filename, (error) => {
      if (error && !response.headersSent) next(error);
    });
  });
  router.get("/projects/:id/session-backups", requireRegularAccount, (request, response, next) => {
    try {
      if (!backups) throw new TextError("세션 백업 서비스가 준비되지 않았습니다.");
      response.json({ backups: backups.listProjectBackups(Number(request.params.id)) });
    } catch (error) {
      next(error);
    }
  });
  router.post("/session-backups/:id/restore", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!backups) throw new TextError("세션 백업 서비스가 준비되지 않았습니다.");
      const result = backups.restoreBackup(String(request.params.id), request.authUser!.id);
      response.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });
  router.delete("/session-backups/:id", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!backups) throw new TextError("세션 백업 서비스가 준비되지 않았습니다.");
      backups.deleteBackup(String(request.params.id), request.authUser!.id);
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
// 채팅 생성 시 고를 수 있는 preset 버전을 확정한다. 실행 중 preset이 바뀌어도 이미 시작한 작업이
// 흔들리지 않도록, 여기서 고른 버전의 설정 스냅샷을 채팅 행에 복사해 고정한다(14장).
function resolvePinnedPreset(
  database: AppDatabase,
  projectId: number,
  provider: Provider,
  body: { presetId?: unknown; presetVersionId?: unknown; taskKind?: unknown },
): { versionId: string; config: string; model: string | null } | null {
  const presetVersionId = typeof body.presetVersionId === "string" ? body.presetVersionId.trim() : "";
  const presetId = typeof body.presetId === "string" ? body.presetId.trim() : "";
  const taskKind = typeof body.taskKind === "string" ? body.taskKind.trim() : "";
  if (!presetVersionId && !presetId && !taskKind) return null;
  if (taskKind && !["analysis", "implementation", "high_risk", "operations"].includes(taskKind)) throw new TextError("유효한 작업 종류가 필요합니다.");
  const row = presetVersionId
    ? database.prepare(`
        SELECT v.id, v.config_snapshot_json AS config, p.project_id AS projectId
        FROM agent_preset_versions v JOIN agent_presets p ON p.id = v.preset_id
        WHERE v.id = ?
      `).get(presetVersionId) as { id: string; config: string; projectId: number } | undefined
    : presetId ? database.prepare(`
        SELECT v.id, v.config_snapshot_json AS config, p.project_id AS projectId
        FROM agent_presets p JOIN agent_preset_versions v ON v.preset_id = p.id AND v.version = p.active_version
        WHERE p.id = ?
      `).get(presetId) as { id: string; config: string; projectId: number } | undefined
      : database.prepare(`
        SELECT v.id, v.config_snapshot_json AS config, p.project_id AS projectId
        FROM agent_presets p JOIN agent_preset_versions v ON v.preset_id = p.id AND v.version = p.active_version
        WHERE p.project_id = ? AND p.task_kind = ? AND p.status = 'active'
        ORDER BY p.updated_at DESC LIMIT 1
      `).get(projectId, taskKind) as { id: string; config: string; projectId: number } | undefined;
  if (!row) throw new TextError("선택한 Agent preset 버전을 찾을 수 없습니다.");
  if (row.projectId !== projectId) throw new TextError("다른 프로젝트의 Agent preset은 사용할 수 없습니다.");
  const config = JSON.parse(row.config) as { runtime?: { provider?: string; model?: string | null } };
  if (config.runtime?.provider && config.runtime.provider !== provider) {
    throw new TextError("이 preset은 {only} 전용이라 {provider} 채팅에 쓸 수 없습니다.", { only: config.runtime.provider, provider });
  }
  return { versionId: row.id, config: row.config, model: config.runtime?.model ?? null };
}

  router.post("/chats", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.body?.projectId);
      const provider = request.body?.provider as Provider;
      const adapter = adapterById.get(provider);
      if (!Number.isInteger(projectId) || !adapter) throw new TextError("프로젝트와 공급자가 필요합니다.");
      assertProviderEnabled(database, provider, adapter.displayLabel);
      const project = database.prepare("SELECT path, projectless FROM projects WHERE id = ? AND active = 1").get(projectId) as { path: string; projectless: number } | undefined;
      if (!project) throw new TextError("프로젝트를 찾을 수 없습니다.");
      // 계정을 고르지 않았으면 그 공급자의 기본 계정(기존 ~/.claude·~/.codex 인증)으로 만든다.
      const account = accounts.requireForProvider(provider, request.body?.accountId != null ? Number(request.body.accountId) : null);
      const gitBranch = gitWorkspaces && !project.projectless ? await gitWorkspaces.projectBranch(projectId).catch(() => null) : null;
      const pinned = resolvePinnedPreset(database, projectId, provider, request.body ?? {});
      const chatId = createUserChat(database, sessions, {
        project: { id: projectId, ...project }, provider, label: adapter.displayLabel, accountId: account.id, gitBranch, preset: pinned,
      });
      logChatServer("chats:create", { userId: request.authUser!.id, projectId, provider, chatId });
      writeAudit(database, request.authUser!.id, "chat.create", "chat", chatId, { provider, projectId, profileVersionId: pinned?.versionId ?? null });
      response.status(201).json({ chat: database.prepare(`SELECT c.*,
        CASE WHEN st.chat_id IS NOT NULL AND st.state <> 'fallback_tui' THEN 'app_server' ELSE 'tui' END AS interactive_transport,
        st.state AS transport_state, st.cohort AS transport_cohort
        FROM chats c LEFT JOIN codex_structured_transports st ON st.chat_id=c.id WHERE c.id=?`).get(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // 이슈·브랜치로 작업을 시작할 때, 전용 worktree를 만들고 거기에 붙는 새 채팅을 함께 만든다.
  // 세션을 먼저 띄우면 실행 중 상태라 작업공간 전환이 막히므로, 채팅 행을 stopped로 만들어 worktree를
  // 붙인 다음 마지막에 세션을 시작한다.
  router.post("/chats/worktree", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!gitWorkspaces) throw new TextError("Git 작업공간 관리가 준비되지 않았습니다.");
      const projectId = Number(request.body?.projectId);
      const provider = request.body?.provider as Provider;
      const adapter = adapterById.get(provider);
      const branch = String(request.body?.branch ?? "").trim();
      const create = request.body?.create !== false;
      // 이미 존재하는 worktree 폴더를 지정하면 새로 만들지 않고 그 폴더에 채팅을 붙인다.
      // 앱 밖에서 만든 외부 worktree는 앱 관리 경로에 없어 브랜치만으로는 연결할 수 없기 때문이다.
      const worktreePath = String(request.body?.worktreePath ?? "").trim();
      if (!Number.isInteger(projectId) || !adapter) throw new TextError("프로젝트와 공급자가 필요합니다.");
      assertProviderEnabled(database, provider, adapter.displayLabel);
      if (!branch && !worktreePath) throw new TextError("브랜치 이름이 필요합니다.");
      const project = database.prepare("SELECT id FROM projects WHERE id = ? AND active = 1").get(projectId);
      if (!project) throw new TextError("프로젝트를 찾을 수 없습니다.");
      const title = typeof request.body?.title === "string" && request.body.title.trim()
        ? request.body.title.trim().slice(0, 120)
        : `${branch || path.basename(worktreePath)} 작업`;
      const account = accounts.requireForProvider(provider, request.body?.accountId != null ? Number(request.body.accountId) : null);
      const pinned = resolvePinnedPreset(database, projectId, provider, request.body ?? {});
      const placeholder = `pending_${crypto.randomUUID().replaceAll("-", "")}`;
      const result = database.prepare(`
        INSERT INTO chats(project_id, provider, account_id, tmux_name, status, title, preset_version_id, preset_config_json, model)
        VALUES (?, ?, ?, ?, 'stopped', ?, ?, ?, ?)
      `).run(projectId, provider, account.id, placeholder, title, pinned?.versionId ?? null, pinned?.config ?? null, pinned?.model ?? null);
      const chatId = Number(result.lastInsertRowid);
      database.prepare("UPDATE chats SET tmux_name = ? WHERE id = ?").run(`web_agent_manager_chat_${chatId}`, chatId);
      try {
        if (worktreePath) await gitWorkspaces.attachWorktree(projectId, chatId, worktreePath);
        else await gitWorkspaces.switchBranch(projectId, { chatId, branch, create, mode: "worktree" });
        gitWorkspaces.validateChatWorkspace(projectId, chatId);
      } catch (error) {
        // worktree를 못 만들면 빈 채팅만 남으므로 되돌린다.
        database.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
        throw error;
      }
      sessions.start(chatId, false);
      logChatServer("chats:create_worktree", { userId: request.authUser!.id, projectId, provider, chatId, branch, worktreePath: worktreePath || null });
      writeAudit(database, request.authUser!.id, "chat.create_worktree", "chat", chatId, {
        provider, projectId, branch, create, worktreePath: worktreePath || null, profileVersionId: pinned?.versionId ?? null,
      });
      response.status(201).json({ chat: database.prepare(`SELECT c.*,
        CASE WHEN st.chat_id IS NOT NULL AND st.state <> 'fallback_tui' THEN 'app_server' ELSE 'tui' END AS interactive_transport,
        st.state AS transport_state, st.cohort AS transport_cohort
        FROM chats c LEFT JOIN codex_structured_transports st ON st.chat_id=c.id WHERE c.id=?`).get(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // 켜 둔 대화가 다른 앱이나 터미널에도 열려 있는지 알려 준다(#296).
  router.get("/chats/:id/open-elsewhere", requireAdmin, (request, response, next) => {
    try { response.json({ elsewhere: sessions.openElsewhere(Number(request.params.id)) }); } catch (error) { next(error); }
  });
  // DB에 미러링하지 않고 매 요청 JSONL을 다시 읽어 응답한다(history-cache가 파일 변경 없으면 재파싱을 건너뜀).
  // before=<messageId>로 그 이전 구간을 커서 페이지네이션하여, 세션이 아무리 길어도 응답 크기를 제한한다.
  router.get("/chats/:id/messages", (request, response, next) => {
    try {
      const chatId = Number(request.params.id);
      const chat = database.prepare("SELECT provider, history_file, origin FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(chatId) as { provider: Provider; history_file: string | null; origin: string } | undefined;
      // 손님은 목록에 나오는 채팅만 본다. 위임·검사 채팅은 정식 계정이 서브 에이전트 화면에서 연다.
      if (!chat || (isLimitedViewer(request) && chat.origin !== "user")) throw new TextError("채팅을 찾을 수 없습니다.");
      const adapter = adapterById.get(chat.provider);
      const queuedPrompts = promptQueue ? promptQueue.list(chatId) : [];
      const cliQueue = sessions.cliQueue(chatId);
      const promptSuggestion = sessions.promptSuggestion(chatId);
      if (!chat.history_file || !adapter) {
        response.json({ messages: [], hasMore: false, queuedPrompts, cliQueue, promptSuggestion });
        return;
      }
      const all = historyCache.get(adapter, chat.history_file)?.messages ?? [];
      const limit = Math.min(MAX_MESSAGE_LIMIT, Math.max(1, Number(request.query.limit) || DEFAULT_MESSAGE_LIMIT));
      const before = typeof request.query.before === "string" ? request.query.before : "";
      let endIndex = all.length;
      if (before) {
        const cursor = all.findIndex((message) => message.id === before);
        if (cursor >= 0) endIndex = cursor;
      }
      let startIndex = Math.max(0, endIndex - limit);
      // 검색으로 찾은 글 주변(around)이나 그 뒤로 이어지는 구간(after)을 준다. 없는 글이면 최신 구간이다(#162).
      const at = (value: unknown): number => typeof value === "string" && value ? all.findIndex((message) => message.id === value) : -1;
      const around = at(request.query.around);
      const after = at(request.query.after);
      if (around >= 0) { startIndex = Math.max(0, around - Math.floor(limit / 2)); endIndex = Math.min(all.length, startIndex + limit); }
      else if (after >= 0) { startIndex = after + 1; endIndex = Math.min(all.length, startIndex + limit); }
      response.json({ messages: all.slice(startIndex, endIndex), hasMore: startIndex > 0, hasNewer: endIndex < all.length, ...(request.query.around ? { found: around >= 0 } : {}), queuedPrompts, cliQueue, promptSuggestion });
    } catch (error) {
      next(error);
    }
  });
  router.post("/chats/:id/messages", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const chatId = Number(request.params.id);
      const text = typeof request.body?.text === "string" ? request.body.text.trim() : "";
      if (!text || text.length > 100_000) throw new TextError("메시지는 1자 이상 100,000자 이하여야 합니다.");
      const idempotencyKey = requestIdempotencyKey(request);
      logChatServer("messages:send", { userId: request.authUser?.id ?? null, chatId, textLength: text.length });
      // 네트워크 유실로 같은 Idempotency-Key가 재전송된 경우, 즉시 전송·대기열 분기 전에 기존 접수를 먼저 돌려준다.
      if (taskLedgerEnabled) {
        const replayedReceipt = taskCommands.findExisting(chatId, text, request.authUser!, idempotencyKey);
        if (replayedReceipt) {
          response.status(202).json(replayedReceipt);
          return;
        }
      }
      if (promptQueue) {
        const replayedQueueItem = promptQueue.findByIdempotencyKey(chatId, text, request.authUser!, idempotencyKey);
        if (replayedQueueItem) {
          response.status(202).json({ accepted: true, queued: true, replayed: true, queueItem: replayedQueueItem, queuedPrompts: promptQueue.list(chatId) });
          return;
        }
      }
      // 작업 중인 채팅의 일반 후속 요청은 WAM 대기열에 담아 수정·취소·즉시 전송할 수 있게 한다.
      if (promptQueue && !text.startsWith("/") && request.body?.immediate !== true) {
        const chatRow = database.prepare("SELECT status, busy FROM chats WHERE id = ?").get(chatId) as { status: string; busy: number } | undefined;
        if (chatRow && chatRow.status === "running" && chatRow.busy === 1) {
          const { item: queueItem, replayed } = promptQueue.enqueueIdempotent(chatId, text, request.authUser!, idempotencyKey, false, Date.now());
          if (!replayed) {
            writeAudit(database, request.authUser!.id, "chat.prompt_queue_add", "chat", chatId, { entryId: queueItem.id, length: text.length });
          }
          response.status(202).json({ accepted: true, queued: true, replayed, queueItem, queuedPrompts: promptQueue.list(chatId) });
          return;
        }
        promptQueue.resumeAutoDrain(chatId);
      }
      const writtenAt = Date.now();
      if (!taskLedgerEnabled) {
        await sessions.sendPrompt(chatId, text, request.authUser!, { writtenAt });
        response.status(202).json({ accepted: true, ledgerEnabled: false });
        return;
      }
      const receipt = await taskCommands.receiveAndDispatch(
        chatId,
        text,
        request.authUser!,
        idempotencyKey,
        (commandId) => sessions.sendPrompt(chatId, text, request.authUser!, { trackedDelivery: true, commandId, writtenAt }),
        () => sessions.deliveryContext(chatId),
      );
      response.status(202).json(receipt);
    } catch (error) {
      next(error);
    }
  });
  router.get("/tasks/:id", (request, response, next) => {
    try {
      const detail = taskCommands.getTask(String(request.params.id), Number(request.query.after) || 0);
      if (isLimitedViewer(request) && !database.prepare("SELECT 1 FROM chats WHERE id = ? AND origin = 'user'").get((detail.task as { chat_id: number }).chat_id)) throw new TextError("작업을 찾을 수 없습니다.");
      response.json(detail);
    } catch (error) {
      next(error);
    }
  });
  router.post("/prompt-commands/:id/reconcile", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const resolution = request.body?.resolution;
      if (resolution !== "delivered" && resolution !== "failed") throw new TextError("resolution은 delivered 또는 failed여야 합니다.");
      const idempotencyKey = request.get("Idempotency-Key")?.trim() || crypto.randomUUID();
      const commandId = String(request.params.id);
      const receipt = taskCommands.reconcile(commandId, resolution, idempotencyKey);
      writeAudit(database, request.authUser!.id, "prompt.reconcile", "prompt_command", commandId, { resolution });
      response.json(receipt);
    } catch (error) {
      next(error);
    }
  });
  router.get("/admin/task-ledger-metrics", requireAdmin, (_request, response) => {
    response.json(taskCommands.metrics());
  });
  router.post("/chats/:id/model", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const modelIndex = Number(request.body?.modelIndex);
      const modelId = typeof request.body?.modelId === "string" && request.body.modelId.trim() ? request.body.modelId.trim() : null;
      const effortId = typeof request.body?.effortId === "string" && request.body.effortId.trim() ? request.body.effortId.trim() : null;
      // 메뉴 항목을 실제 이름으로 다시 찾을 때만 쓰는 보조 값이라 비정상적으로 긴 값은 버린다(#236).
      const rawLabel = typeof request.body?.modelLabel === "string" ? request.body.modelLabel.trim() : "";
      const modelLabel = rawLabel && rawLabel.length <= 200 ? rawLabel : null;
      await sessions.changeModel(Number(request.params.id), modelIndex, modelId, effortId, request.authUser!, modelLabel);
      response.status(202).json({ accepted: true });
    } catch (error) {
      next(error);
    }
  });
  router.post("/chats/:id/rename", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const name = typeof request.body?.name === "string" ? request.body.name : "";
      await sessions.renameSession(Number(request.params.id), name, request.authUser!);
      response.status(202).json({ accepted: true });
    } catch (error) {
      next(error);
    }
  });
  router.post("/chats/:id/attachments", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    const chatId = Number(request.params.id);
    let projectPath: string;
    let chatProjectId: number;
    try {
      const chat = database.prepare(`
        SELECT c.project_id, p.path AS project_path FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?
      `).get(chatId) as { project_id: number; project_path: string } | undefined;
      if (!chat) throw new TextError("채팅을 찾을 수 없습니다.");
      chatProjectId = chat.project_id;
      projectPath = fs.realpathSync(chat.project_path);
    } catch (error) {
      next(error);
      return;
    }
    try {
      const uploadRelativeDir = path.join(ATTACHMENTS_DIRNAME, String(chatId));
      const uploadDir = resolveProjectPath(projectPath, uploadRelativeDir, false);
      fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
      const actualUploadDir = resolveProjectPath(projectPath, uploadRelativeDir);
      const uploads: Array<{ name: string; path: string; size: number }> = [];
      void processMultipartFiles(request, {
        destinationDir: actualUploadDir,
        maxFileBytes: CHAT_ATTACHMENT_MAX_FILE_BYTES,
        maxTotalBytes: CHAT_ATTACHMENT_MAX_TOTAL_BYTES,
        maxFiles: CHAT_ATTACHMENT_MAX_FILES,
      }, async (stream, info, accountBytes) => {
        // 첨부 표시가 `[첨부: 경로]`라 이름의 대괄호는 표시를 깨뜨린다(#233).
        const original = safeBasename(info.filename || "붙여넣기").replaceAll("[", "(").replaceAll("]", ")");
        const filename = `${Date.now()}_${crypto.randomUUID().slice(0, 8)}_${original}`;
        const { size } = await streamToFile(stream, actualUploadDir, filename, {
          maxBytes: CHAT_ATTACHMENT_MAX_FILE_BYTES,
          accountBytes,
        });
        const relativePath = path.relative(projectPath, path.join(actualUploadDir, filename));
        const workspacePath = gitWorkspaces?.workspacePath(chatProjectId, chatId);
        if (workspacePath && workspacePath !== projectPath) {
          const workspaceUploadDir = resolveProjectPath(workspacePath, uploadRelativeDir, false);
          fs.mkdirSync(workspaceUploadDir, { recursive: true, mode: 0o700 });
          fs.copyFileSync(path.join(actualUploadDir, filename), resolveProjectPath(workspacePath, relativePath, false));
        }
        // 첨부 표시는 윈도우에서도 `/` 경로만 알아본다.
        uploads.push({ name: original, path: relativePath.split(path.sep).join("/"), size });
      }).then(() => {
        writeAudit(database, request.authUser!.id, "chat.attachment", "chat", chatId, { uploads });
        response.status(201).json({ uploads });
      }).catch(next);
    } catch (error) {
      next(error);
    }
  });
  // 종료된 채팅을 웹에서 다시 시작한다. 저장된 공급자 세션 ID가 있으면 이어서 재개한다.
  router.post("/chats/:id/start", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const chatId = Number(request.params.id);
      const chat = database.prepare("SELECT provider_session_id FROM chats WHERE id = ?").get(chatId) as { provider_session_id: string | null } | undefined;
      if (!chat) throw new TextError("채팅을 찾을 수 없습니다.");
      sessions.start(chatId, !!chat.provider_session_id, true);
      writeAudit(database, request.authUser!.id, "chat.start", "chat", chatId);
      response.status(202).json({ accepted: true });
    } catch (error) {
      next(error);
    }
  });
  router.post("/chats/:id/stop", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      await sessions.stop(Number(request.params.id), request.authUser!);
      onTerminalStopped?.();
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  // 대기 중인 후속 요청의 내용을 수정한다.
  router.patch("/chats/:id/queue/:entryId", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!promptQueue) throw new TextError("대기열 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const entryId = String(request.params.entryId ?? "").trim();
      const text = typeof request.body?.text === "string" ? request.body.text : "";
      const queueItem = promptQueue.update(chatId, entryId, text);
      writeAudit(database, request.authUser!.id, "chat.prompt_queue_edit", "chat", chatId, { entryId, length: queueItem.text.length });
      response.json({ queueItem, queuedPrompts: promptQueue.list(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // 대기 중인 후속 요청을 취소한다.
  router.delete("/chats/:id/queue/:entryId", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!promptQueue) throw new TextError("대기열 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const entryId = String(request.params.entryId ?? "").trim();
      promptQueue.cancel(chatId, entryId);
      writeAudit(database, request.authUser!.id, "chat.prompt_queue_cancel", "chat", chatId, { entryId });
      response.json({ queuedPrompts: promptQueue.list(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // 대기 중인 후속 요청을 이전 턴 종료를 기다리지 않고 즉시 전달한다.
  router.post("/chats/:id/queue/:entryId/send-now", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!promptQueue) throw new TextError("대기열 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const entryId = String(request.params.entryId ?? "").trim();
      const dispatched = await promptQueue.sendNow(chatId, entryId, request.authUser!);
      writeAudit(database, request.authUser!.id, "chat.prompt_queue_send_now", "chat", chatId, { entryId });
      response.status(202).json({ accepted: true, dispatched, queuedPrompts: promptQueue.list(chatId), cliQueue: sessions.cliQueue(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // 하던 작업을 멈추고 대기 요청 하나를 한 번에 보낸다(#157). 작업을 멈추므로 중단과 같은 권한이 필요하다.
  router.post("/chats/:id/queue/:entryId/interrupt-send", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!promptQueue) throw new TextError("대기열 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const entryId = String(request.params.entryId ?? "").trim();
      // 이미 나갔거나 취소된 요청 때문에 방금 시작한 작업을 멈추지 않도록 먼저 확인한다.
      const entry = promptQueue.list(chatId).find((item) => item.id === entryId);
      if (!entry || entry.status === "sending") {
        response.status(entry ? 409 : 404).json({ error: entry ? phrase("이미 전송 중인 요청입니다.") : phrase("대기 중인 요청을 찾을 수 없습니다.") });
        return;
      }
      const busy = (database.prepare("SELECT busy FROM chats WHERE id = ?").get(chatId) as { busy: number } | undefined)?.busy === 1;
      const viaCli = busy && sessions.supportsCliSendNow(chatId);
      if (busy && !viaCli) {
        // 멈춘 순간 다른 대기 요청이 먼저 나가지 않게 자동 전달을 잠시 세운다. 아래 sendNow가 다시 켠다.
        promptQueue.noteManualInterrupt(chatId);
        try { await sessions.interrupt(chatId, request.authUser!); } catch (error) { promptQueue.resumeAutoDrain(chatId); throw error; }
      }
      const queue = promptQueue;
      const dispatched = await sessions.withCliQueueHidden(chatId, async () => {
        const sent = await queue.sendNow(chatId, entryId, request.authUser!);
        writeAudit(database, request.authUser!.id, "chat.prompt_queue_interrupt_send", "chat", chatId, { entryId });
        if (viaCli && sent) await sessions.sendCliQueueNowWhenListed(chatId, request.authUser!);
        return sent;
      });
      response.status(202).json({ accepted: true, dispatched, queuedPrompts: promptQueue.list(chatId), cliQueue: sessions.cliQueue(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // CLI가 받아 둔 글을 하던 작업을 멈추고 바로 실행시킨다(#133). 작업을 멈추므로 중단과 같은 권한이 필요하다.
  router.post("/chats/:id/cli-queue/send-now", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const chatId = Number(request.params.id);
      await sessions.withCliQueueHidden(chatId, () => sessions.sendCliQueueNow(chatId, request.authUser!));
      response.status(202).json({ accepted: true, cliQueue: sessions.cliQueue(chatId) });
    } catch (error) {
      next(error);
    }
  });
  // 작업중인 응답을 ESC로 중단시킨다(터미널 자체는 유지, stop과 달리 세션을 끝내지 않는다).
  router.post("/chats/:id/interrupt", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const chatId = Number(request.params.id);
      promptQueue?.noteManualInterrupt(chatId);
      onInterrupted?.(chatId, request.authUser!);
      await sessions.interrupt(chatId, request.authUser!);
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  // Shift+Tab을 보내 Claude Code CLI의 기본·auto-accept edits·plan mode를 순환 전환한다.
  router.post("/chats/:id/mode-cycle", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      sessions.cycleMode(Number(request.params.id), request.authUser!);
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  // 공급자 네이티브 분기(Codex thread/fork, Claude·Grok --fork-session, Antigravity /fork)로 새 채팅을 만든다.
  router.post("/chats/:id/fork", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!branches) throw new TextError("대화 분기 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const turnId = typeof request.body?.turnId === "string" && request.body.turnId.trim() ? request.body.turnId.trim() : undefined;
      const title = typeof request.body?.title === "string" && request.body.title.trim() ? request.body.title.trim() : undefined;
      const startImmediately = request.body?.startImmediately !== false;
      const chat = await branches.forkChat(chatId, request.authUser!, { turnId, title, startImmediately });
      response.status(201).json({ chat });
    } catch (error) {
      next(error);
    }
  });
  // 이어받을 채팅의 공급자, 계정, 이어서 할 일을 읽는다.
  const continueOptions = (request: Request): ContinueChatOptions => {
    const instruction = typeof request.body?.instruction === "string" ? request.body.instruction : "";
    if (instruction.length > 20_000) throw new TextError("이어서 할 일은 20,000자 이하여야 합니다.");
    return { provider: request.body?.provider as Provider, accountId: request.body?.accountId != null ? Number(request.body.accountId) : null, instruction };
  };
  // 만드는 중인 이어하기. 다 만든 것은 첫 메시지와 함께 대기열에 남은 키로 찾는다.
  const continuing = new Map<string, { key: string; chatId: Promise<number> }>();
  // 같은 Idempotency-Key로 다시 온 이어하기에는 이미 만든 채팅을 돌려준다(#406). 키를 대기열에 남겨 서버를 다시 켠 뒤에도 알아본다.
  const continueOnce = async (request: AuthenticatedRequest, response: Response, asked: unknown[], create: () => { chat: ChatRecord; prompt: string } | Promise<{ chat: ChatRecord; prompt: string }>): Promise<void> => {
    const user = request.authUser!;
    const digest = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");
    const prefix = `chat-continue:${digest(requestIdempotencyKey(request))}:`;
    const key = prefix + digest(JSON.stringify([user.id, ...asked]));
    const known = continuing.get(prefix)
      ?? database.prepare("SELECT idempotency_key AS key, chat_id AS chatId FROM chat_prompt_queue WHERE idempotency_key LIKE ?").get(`${prefix}%`) as { key: string; chatId: number } | undefined;
    if (known && known.key !== key) throw new IdempotencyConflictError();
    // 이어받은 새 채팅의 첫 메시지는 대기열에 넣고 뒤에서 전달한다. 만들지 못하면 키가 남지 않아 다시 시도할 수 있다.
    const start = (): Promise<number> => {
      const chatId = Promise.resolve().then(create).then(({ chat, prompt }) => {
        const { item } = promptQueue!.enqueueIdempotent(chat.id, prompt, user, key);
        void promptQueue!.deliverFirst(chat.id, item.id).catch((error) => logChatServer("chats:continue-deliver-failed", { chatId: chat.id, error: String(error) }));
        return chat.id;
      }).finally(() => continuing.delete(prefix));
      continuing.set(prefix, { key, chatId });
      return chatId;
    };
    const chatId = await (known ? known.chatId : start());
    response.status(known ? 200 : 201).json({ chat: database.prepare("SELECT * FROM chats WHERE id = ?").get(chatId) });
  };
  // 지난 대화를 정리해 다른 계정·공급자의 새 채팅으로 이어받는다(#127).
  router.post("/chats/:id/continue", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!branches || !promptQueue) throw new TextError("이어하기 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const options = continueOptions(request);
      await continueOnce(request, response, [chatId, options], () => branches.continueChat(chatId, request.authUser!, options));
    } catch (error) {
      next(error);
    }
  });
  // 채팅을 다른 컴퓨터에서 이어간다(#406). 화면이 원래 컴퓨터에서 대화를 받아 고른 컴퓨터에 넘긴다.
  // 읽기만 하는 요청도 POST로 둔다. 이 기능을 모르는 옛 버전은 모르는 GET에 화면을 돌려주지만 POST에는 404로 답해 구분할 수 있다.
  router.post("/chats/:id/continuation", requireAdmin, async (request, response, next) => {
    try {
      if (!branches) throw new TextError("이어하기 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const continuation = request.body?.metaOnly === true ? await branches.exportChatMeta(chatId) : await branches.exportChat(chatId);
      response.json({ continuation });
    } catch (error) {
      next(error);
    }
  });
  router.post("/chats/continue/projects", requireAdmin, async (request, response, next) => {
    try {
      response.json({ projects: (await matchingProjects(database, request.body?.project)).map(({ id, name, path: folder }) => ({ id, name, path: folder })) });
    } catch (error) {
      next(error);
    }
  });
  router.post("/chats/continue", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!branches || !promptQueue) throw new TextError("이어하기 서비스가 준비되지 않았습니다.");
      const options = { ...continueOptions(request), projectId: Number(request.body?.projectId), computer: String(request.body?.computer ?? "") };
      const continuation = request.body?.continuation;
      // 다시 보낼 때 대화를 새로 받아 오므로 대화 내용은 견주지 않는다.
      await continueOnce(request, response, [continuation?.chatId, options], () => branches.receiveChat(continuation, request.authUser!, options));
    } catch (error) {
      next(error);
    }
  });
  // 공급자 네이티브 되감기(Codex thread/revert 또는 Claude /rewind · Antigravity Esc×2 피커)를 실행한다.
  router.post("/chats/:id/rewind", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      if (!branches) throw new TextError("대화 되감기 서비스가 준비되지 않았습니다.");
      const chatId = Number(request.params.id);
      const beforeTurnId = typeof request.body?.beforeTurnId === "string" && request.body.beforeTurnId.trim() ? request.body.beforeTurnId.trim() : undefined;
      const mode = request.body?.mode === "tui" || request.body?.mode === "revert" ? request.body.mode : undefined;
      const result = await branches.rewindChat(chatId, request.authUser!, { beforeTurnId, mode });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });
  router.post("/chats/:id/backup", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!backups) throw new TextError("세션 백업 서비스가 준비되지 않았습니다.");
      const backup = backups.backupChat(Number(request.params.id), request.authUser!.id);
      response.status(201).json({ backup });
    } catch (error) {
      next(error);
    }
  });
  // 삭제는 표시만 하고 바로 답한다. 백업과 정리는 ChatDeletionService가 뒤에서 마무리한다(#112).
  const requestDeletion = (request: AuthenticatedRequest, chatIds: unknown, backup: boolean, requestId?: unknown): number[] => {
    if (!chatDeletion) throw new TextError("채팅 삭제 서비스가 준비되지 않았습니다.");
    return chatDeletion.request(chatIds, backup, request.authUser!, requestId);
  };
  router.post("/chats/delete", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      response.status(202).json({ deletedIds: requestDeletion(request, request.body?.chatIds, request.body?.backup !== false, request.body?.requestId) });
    } catch (error) {
      next(error);
    }
  });
  router.delete("/chats/:id", requireAdmin, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!requestDeletion(request, [Number(request.params.id)], request.query.backup !== "0").length) throw new TextError("채팅을 찾을 수 없습니다.");
      response.status(202).json({ deleted: true });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
