import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import { assertAllowedPath, canonicalPath } from "../core/security";
import { writeAudit } from "../core/audit";
import type { Provider } from "../../shared/types";
import type { ProviderAdapter, HistorySession } from "../providers/provider";
import { collectCodexRolloutDependencyPaths, materializeCodexRolloutContent } from "../providers/codex";
import { currentRolloutFile, isCompressedRollout, plainRolloutPath, readRollout } from "../providers/codex-rollout-file";
import type { HistoryCache } from "./history-cache";
import { backupCompanions, canResumeSession, restoreCompanions, sessionCompanions } from "./session-companions";
import { tokenUsageSnapshotForChat, type TokenUsageLedger, type TokenUsageSnapshot } from "./token-usage-ledger";
import type { AgentAccountService } from "./agent-accounts";
import { createLogger } from "../core/logger";
import { restMs } from "../core/startup-progress";
import { historyReaderFingerprint } from "./history-file-states";
import { TextError } from "../core/text-error";

const log = createLogger("session-backups");

interface ChatBackupMetadata {
  version: 1;
  id: string;
  provider: Provider;
  providerSessionId: string;
  title: string;
  projectPath: string;
  projectName?: string;
  projectId?: number;
  // 프로젝트 없는 채팅의 전용 폴더. 복원한 뒤 이 폴더에서 이어 실행해야 한다(#104).
  workspacePath?: string | null;
  accountId?: number | null;
  accountLabel?: string | null;
  historyRelativePath: string;
  model: string | null;
  originalChatId: number;
  backedUpAt: string;
  createdAt: string;
  updatedAt: string;
  // Claude Code가 오래된 기록을 지우기 전에 WAM이 만든 백업(#112).
  auto?: true;
  // 채팅의 권한 설정(읽기 전용 등). 이 항목이 없으면 권한을 적기 전에 만든 백업이다.
  presetConfig?: string | null;
  presetVersionId?: string | null;
}

export interface SessionBackupSummary extends ChatBackupMetadata {
  chatExists: boolean;
}

interface ChatWithProject {
  id: number;
  project_id: number;
  provider: Provider;
  provider_session_id: string | null;
  tmux_name: string;
  status: string;
  title: string;
  history_file: string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
  project_path: string;
  project_name: string;
  projectless: number;
  worktree_path: string | null;
  account_id: number | null;
  account_label: string | null;
  preset_config_json: string | null;
  preset_version_id: string | null;
}

// 파일명이 경로 구분자로 해석되지 않도록 백업 ID 형식을 제한한다.
function assertBackupId(id: string): string {
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new TextError("백업 ID 형식이 올바르지 않습니다.");
  return id;
}

// 대상 경로가 루트 내부에 있는지 확인한다.
function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new TextError("세션 기록 경로가 허용 범위를 벗어났습니다.");
}

// Claude Code 설정의 기록 보관 일수를 읽는다. 설정이 없으면 CLI 기본값인 30일이다.
function claudeRetentionDays(configDir: string): number {
  try {
    const days = (JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8")) as { cleanupPeriodDays?: unknown }).cleanupPeriodDays;
    return typeof days === "number" && days >= 0 ? days : 30;
  } catch {
    return 30;
  }
}

// 파일이 이미 있으면 기존 기록을 덮어쓰지 않는 복원 경로를 만든다.
function availableRestorePath(target: string, backupId: string): string {
  if (!fs.existsSync(target)) return target;
  const parsed = path.parse(target);
  for (let index = 1; index < 100; index += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name}.restored-${backupId}-${index}${parsed.ext || ".jsonl"}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new TextError("복원 파일명을 만들 수 없습니다.");
}

// 세션 JSONL과 채팅 메타데이터를 앱 데이터 디렉터리에 백업·복원한다.
export class SessionBackupService {
  private readonly adapters: Map<Provider, ProviderAdapter>;
  private readonly root: string;

  constructor(
    private readonly config: AppConfig,
    private readonly database: AppDatabase,
    adapters: ProviderAdapter[],
    private readonly historyCache: HistoryCache,
    private readonly accounts: AgentAccountService,
    private readonly tokenUsage?: TokenUsageLedger,
  ) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    this.root = path.join(config.dataDir, "session-backups");
  }

  // 선택 채팅의 공급자 JSONL과 메타데이터를 백업한다. auto면 자동 백업으로 표시한다.
  backupChat(chatId: number, userId: number | null, auto = false): SessionBackupSummary {
    const chat = this.getChat(chatId);
    if (!chat.provider_session_id || !chat.history_file) throw new TextError("백업할 세션 기록이 아직 없습니다.");
    const adapter = this.getAdapter(chat.provider);
    const root = this.historyRootFor(chat.provider, chat.account_id, adapter);
    const historyFile = fs.realpathSync(chat.history_file);
    assertInside(root, historyFile);
    const stat = fs.statSync(historyFile);
    const hash = crypto.createHash("sha256").update(`${chat.provider}:${chat.provider_session_id}:${Date.now()}:${stat.size}`).digest("hex").slice(0, 16);
    const timestamp = new Date().toISOString();
    const id = `${chat.provider}-${timestamp.replace(/[-:.TZ]/g, "").slice(0, 14)}-${hash}`;
    const directory = this.backupDir(id);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const metadata: ChatBackupMetadata = {
      version: 1,
      id,
      provider: chat.provider,
      providerSessionId: chat.provider_session_id,
      title: chat.title,
      projectPath: chat.project_path,
      projectName: chat.project_name,
      projectId: chat.project_id,
      ...(chat.projectless ? { workspacePath: chat.worktree_path } : {}),
      accountId: chat.account_id,
      accountLabel: chat.account_label,
      historyRelativePath: path.relative(root, plainRolloutPath(historyFile)),
      model: chat.model,
      originalChatId: chat.id,
      backedUpAt: timestamp,
      createdAt: chat.created_at,
      updatedAt: chat.updated_at,
      ...(auto ? { auto: true as const } : {}),
      presetConfig: chat.preset_config_json,
      presetVersionId: chat.preset_version_id,
    };
    const materialized = chat.provider === "codex" ? materializeCodexRolloutContent(historyFile) : null;
    if (materialized !== null) {
      fs.writeFileSync(path.join(directory, "session.jsonl"), materialized, { mode: 0o600 });
    } else if (isCompressedRollout(historyFile)) {
      fs.writeFileSync(path.join(directory, "session.jsonl"), readRollout(historyFile), { mode: 0o600 });
    } else {
      fs.copyFileSync(historyFile, path.join(directory, "session.jsonl"));
    }
    backupCompanions(sessionCompanions(chat.provider, historyFile, chat.provider_session_id), historyFile, path.join(directory, "companions"));
    fs.writeFileSync(path.join(directory, "metadata.json"), JSON.stringify(metadata, null, 2), { mode: 0o600 });
    this.recordChatUsage(chat, false);
    writeAudit(this.database, userId, auto ? "chat.auto_backup" : "chat.backup", "chat", chatId, { backupId: id, provider: chat.provider });
    return { ...metadata, chatExists: true };
  }

  // 삭제 직전에 백업한다. 백업할 기록이 없으면 null이고, 마지막 대화 뒤에 만든 백업이 이미 있으면 다시 만들지 않는다(#112).
  backupForDeletion(chatId: number, userId: number | null): SessionBackupSummary | null {
    const chat = this.getChat(chatId);
    if (!chat.provider_session_id || !chat.history_file) return null;
    // 기록 폴더 자체가 안 보이면(연결 끊긴 디스크 등) 기록이 지워진 것으로 단정하지 않는다.
    try { this.historyRootFor(chat.provider, chat.account_id, this.getAdapter(chat.provider)); } catch { throw new TextError("대화 기록 폴더를 찾을 수 없어 백업하지 못했습니다."); }
    if (!fs.existsSync(chat.history_file)) return null;
    return this.currentBackup(chat, this.backupsBySession()) ?? this.backupChat(chatId, userId);
  }

  // Claude Code는 보관 기간(기본 30일)이 지난 기록을 지운다. 그 3분의 2가 지나도록 쓰지 않은 채팅을 미리 백업한다(#112).
  async backupExpiringClaudeChats(now = Date.now()): Promise<number> {
    const chats = this.database.prepare("SELECT id FROM chats WHERE provider = 'claude' AND provider_session_id IS NOT NULL AND history_file IS NOT NULL AND delete_requested_at IS NULL")
      .all() as Array<{ id: number }>;
    const existing = this.backupsBySession();
    let created = 0;
    for (const { id } of chats) {
      try {
        const chat = this.getChat(id);
        const modified = fs.statSync(chat.history_file!, { throwIfNoEntry: false })?.mtimeMs;
        if (modified === undefined) continue;
        const configDir = path.dirname(this.historyRootFor("claude", chat.account_id, this.getAdapter("claude")));
        if (now - modified < claudeRetentionDays(configDir) * 86_400_000 * 2 / 3 || this.currentBackup(chat, existing)) continue;
        const backup = this.backupChat(id, null, true);
        this.deleteAutoBackups(chat.provider, chat.provider_session_id!, backup.id);
        created += 1;
      } catch (error) {
        log.warn("오래된 Claude 채팅을 자동 백업하지 못했습니다", { chatId: id, error });
      }
      // 큰 기록이 이어져도 다른 요청이 처리될 틈을 준다.
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (created) log.info("오래된 Claude 채팅을 자동 백업했습니다", { created });
    return created;
  }

  // 한 세션의 자동 백업만 지운다. 사용자가 직접 만든 백업은 건드리지 않는다.
  deleteAutoBackups(provider: string, sessionId: string, exceptId?: string): void {
    for (const metadata of this.backupsBySession().get(`${provider}:${sessionId}`) ?? []) {
      if (metadata.auto && metadata.id !== exceptId) fs.rmSync(this.backupDir(metadata.id), { recursive: true, force: true });
    }
  }

  // 모든 백업의 메타데이터를 세션별로 묶는다.
  private backupsBySession(): Map<string, ChatBackupMetadata[]> {
    const result = new Map<string, ChatBackupMetadata[]>();
    if (!fs.existsSync(this.root)) return result;
    for (const name of fs.readdirSync(this.root)) {
      const metadata = this.readMetadata(name);
      if (!metadata) continue;
      const key = `${metadata.provider}:${metadata.providerSessionId}`;
      result.set(key, [...result.get(key) ?? [], metadata]);
    }
    return result;
  }

  // 원본 기록이 마지막으로 바뀐 뒤에 만든, 파일까지 온전한 백업을 찾는다.
  private currentBackup(chat: ChatWithProject, existing: Map<string, ChatBackupMetadata[]>): SessionBackupSummary | null {
    const modified = fs.statSync(chat.history_file!).mtimeMs;
    const found = existing.get(`${chat.provider}:${chat.provider_session_id}`)?.find((metadata) =>
      Date.parse(metadata.backedUpAt) > modified && fs.existsSync(path.join(this.backupDir(metadata.id), "session.jsonl")));
    return found ? { ...found, chatExists: true } : null;
  }

  // 프로젝트 경로에 속한 세션 백업 목록을 최신순으로 반환한다.
  listProjectBackups(projectId: number): SessionBackupSummary[] {
    const project = this.database.prepare("SELECT path FROM projects WHERE id = ?").get(projectId) as { path: string } | undefined;
    if (!project) throw new TextError("프로젝트를 찾을 수 없습니다.");
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => this.readMetadata(entry.name))
      .filter((metadata): metadata is ChatBackupMetadata => !!metadata && metadata.projectPath === project.path)
      .map((metadata) => ({ ...metadata, chatExists: this.chatExists(metadata.provider, metadata.providerSessionId) }))
      .sort((a, b) => b.backedUpAt.localeCompare(a.backedUpAt));
  }

  // 백업 JSONL과 딸린 파일을 공급자 기록 저장소에 되돌리고 채팅 메타데이터를 복원한다. resumable이 false면 AI가 앞 대화를 기억하지 못한다.
  restoreBackup(backupId: string, userId: number): { chat: Record<string, unknown>; backup: SessionBackupSummary; resumable: boolean; permissionsUnknown: boolean } {
    const id = assertBackupId(backupId);
    const metadata = this.requireMetadata(id);
    const adapter = this.getAdapter(metadata.provider);
    const backupFile = path.join(this.backupDir(id), "session.jsonl");
    if (!fs.existsSync(backupFile)) throw new TextError("백업 세션 파일을 찾을 수 없습니다.");
    const projectPath = assertAllowedPath(metadata.projectPath, this.config.allowedRoots);
    if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) throw new TextError("복원할 프로젝트 경로가 없습니다.");
    const root = this.historyRootFor(metadata.provider, metadata.accountId ?? null, adapter, true);
    const relative = metadata.historyRelativePath || `${metadata.provider}/restored-${id}.jsonl`;
    const wanted = path.resolve(root, relative);
    assertInside(root, wanted);
    // Grok과 agy는 정해진 파일 이름만 읽으므로, 기록이 남아 있으면 더 새 그 파일을 그대로 쓴다.
    const reuse = (metadata.provider === "grok" || metadata.provider === "antigravity") && fs.existsSync(wanted);
    const target = reuse ? wanted : availableRestorePath(wanted, id);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (!reuse) fs.copyFileSync(backupFile, target);
    // Grok은 기록을 읽을 때 함께 둔 파일(summary.json)도 보므로 먼저 되돌린다.
    const companions = path.join(this.backupDir(id), "companions");
    const restored = restoreCompanions(sessionCompanions(metadata.provider, target, metadata.providerSessionId), companions);
    this.historyCache.invalidate(target);
    const session = adapter.parseHistoryFile(target);
    if (!session || session.provider !== metadata.provider || session.sessionId !== metadata.providerSessionId) {
      for (const file of [...(reuse ? [] : [target]), ...restored]) fs.rmSync(file, { force: true });
      // Grok과 agy는 대화 파일을 함께 담기 전의 백업을 다른 컴퓨터에서 되살릴 수 없다(#247).
      const incomplete = (metadata.provider === "grok" || metadata.provider === "antigravity") && !fs.existsSync(companions);
      throw incomplete ? new TextError("예전 방식의 백업이라 이 컴퓨터에서 대화를 되살릴 파일이 없습니다. 백업한 컴퓨터에서 복원해 다시 백업하세요.") : new TextError("백업 세션 기록을 해석할 수 없습니다.");
    }
    const chat = this.upsertRestoredChat(session, metadata, target, projectPath);
    this.database.prepare(
      "DELETE FROM retained_deleted_sessions WHERE provider = ? AND provider_session_id = ?",
    ).run(metadata.provider, metadata.providerSessionId);
    const snapshot = tokenUsageSnapshotForChat(this.database, Number(chat.id));
    if (snapshot) this.tokenUsage?.recordSession(session, snapshot);
    writeAudit(this.database, userId, "chat.restore", "chat", Number(chat.id), { backupId: id, provider: metadata.provider });
    return { chat: chat as Record<string, unknown>, backup: { ...metadata, chatExists: true }, resumable: canResumeSession(metadata.provider, target, metadata.providerSessionId), permissionsUnknown: metadata.presetConfig === undefined && !chat.preset_config_json };
  }

  // 백업 디렉터리(JSONL 사본·메타데이터)를 삭제한다. 원본 채팅·공급자 기록은 건드리지 않는다.
  deleteBackup(backupId: string, userId: number): void {
    const id = assertBackupId(backupId);
    const metadata = this.requireMetadata(id);
    fs.rmSync(this.backupDir(id), { recursive: true, force: true });
    this.database.prepare("DELETE FROM backup_usage_files WHERE backup_id = ?").run(id);
    writeAudit(this.database, userId, "chat.backup_delete", "chat", metadata.originalChatId, { backupId: id, provider: metadata.provider });
  }

  // 채팅 메타데이터와 원본 공급자 JSONL을 삭제한다.
  // 단, 살아있는 다른 Codex 분기 채팅이 history_base로 참조 중인 기반 롤아웃은 디스크에 보존해
  // 분기 대화 상속이 깨지지 않게 하고, history-sync 재등록만 차단한다.
  deleteChat(chatId: number, userId: number | null): void {
    const chat = this.getChat(chatId);
    const adapter = this.getAdapter(chat.provider);
    this.recordChatUsage(chat, true);
    this.tokenUsage?.markChatDeleted(chatId);
    let retainedBaseRollout = false;
    if (chat.history_file && fs.existsSync(chat.history_file)) {
      const root = this.historyRootFor(chat.provider, chat.account_id, adapter);
      const historyFile = fs.realpathSync(chat.history_file);
      assertInside(root, historyFile);
      if (chat.provider === "codex" && this.isCodexRolloutReferencedByOtherChats(chatId, historyFile)) {
        retainedBaseRollout = true;
        if (chat.provider_session_id) {
          this.database.prepare(`
            INSERT OR REPLACE INTO retained_deleted_sessions(provider, provider_session_id, history_file, deleted_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
          `).run(chat.provider, chat.provider_session_id, historyFile);
        }
      } else {
        fs.rmSync(historyFile, { force: true });
      }
      this.historyCache.invalidate(historyFile);
    }
    // 되감기(thread/revert) 이후 디스크에 남아 있을 수 있는 이전 롤아웃 파일이 삭제된 Codex 세션을
    // 재등록하거나 빈 채팅에 덮어쓰지 않도록 세션 톰스톤을 남긴다.
    if (chat.provider === "codex" && chat.provider_session_id && !retainedBaseRollout) {
      this.database.prepare(`
        INSERT OR REPLACE INTO retained_deleted_sessions(provider, provider_session_id, history_file, deleted_at)
        VALUES (?, ?, '', CURRENT_TIMESTAMP)
      `).run(chat.provider, chat.provider_session_id);
    }
    this.database.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
    if (chat.provider === "codex" && !retainedBaseRollout) {
      this.cleanupUnreferencedRetainedCodexBases(adapter, chat.account_id);
    }
    writeAudit(this.database, userId, "chat.delete", "chat", chatId, {
      provider: chat.provider,
      providerSessionId: chat.provider_session_id,
      ...(retainedBaseRollout ? { retainedBaseRollout: true } : {}),
    });
  }

  private referencedCodexBasePaths(excludeChatId?: number): Set<string> {
    const rows = (excludeChatId === undefined
      ? this.database.prepare("SELECT history_file FROM chats WHERE provider = 'codex' AND history_file IS NOT NULL").all()
      : this.database.prepare("SELECT history_file FROM chats WHERE provider = 'codex' AND id != ? AND history_file IS NOT NULL").all(excludeChatId)
    ) as Array<{ history_file: string }>;
    const referenced = new Set<string>();
    for (const row of rows) {
      const historyFile = row.history_file && currentRolloutFile(row.history_file);
      if (!historyFile || !fs.existsSync(historyFile)) continue;
      for (const dep of collectCodexRolloutDependencyPaths(historyFile)) {
        referenced.add(dep);
      }
    }
    return referenced;
  }

  private isCodexRolloutReferencedByOtherChats(chatId: number, historyFile: string): boolean {
    return this.referencedCodexBasePaths(chatId).has(canonicalPath(historyFile));
  }

  // 삭제된 원본 채팅의 기반 롤아웃 중 이제 어떤 살아있는 분기 채팅도 참조하지 않는 파일을 정리한다.
  private cleanupUnreferencedRetainedCodexBases(adapter: ProviderAdapter, accountId: number | null | undefined): void {
    const retainedRows = this.database.prepare(
      "SELECT provider_session_id, history_file FROM retained_deleted_sessions WHERE provider = 'codex' AND history_file <> ''",
    ).all() as Array<{ provider_session_id: string; history_file: string }>;
    if (!retainedRows.length) return;
    const stillReferenced = this.referencedCodexBasePaths();
    let root: string | null = null;
    try {
      root = this.historyRootFor("codex", accountId, adapter);
    } catch {
      root = null;
    }
    for (const row of retainedRows) {
      row.history_file = currentRolloutFile(row.history_file);
      if (!fs.existsSync(row.history_file)) {
        this.database.prepare(
          "UPDATE retained_deleted_sessions SET history_file = '' WHERE provider = 'codex' AND provider_session_id = ?",
        ).run(row.provider_session_id);
        continue;
      }
      let targetKey: string;
      try {
        targetKey = canonicalPath(row.history_file);
      } catch {
        this.database.prepare(
          "UPDATE retained_deleted_sessions SET history_file = '' WHERE provider = 'codex' AND provider_session_id = ?",
        ).run(row.provider_session_id);
        continue;
      }
      if (stillReferenced.has(targetKey)) continue;
      let removedOrMissing = false;
      if (root) {
        try {
          const actual = fs.realpathSync(row.history_file);
          assertInside(root, actual);
          fs.rmSync(actual, { force: true });
          this.historyCache.invalidate(actual);
          removedOrMissing = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            removedOrMissing = true;
          }
        }
      }
      if (removedOrMissing) {
        this.database.prepare(
          "UPDATE retained_deleted_sessions SET history_file = '' WHERE provider = 'codex' AND provider_session_id = ?",
        ).run(row.provider_session_id);
      }
    }
  }

  private getChat(chatId: number): ChatWithProject {
    const chat = this.database.prepare(`
      SELECT c.*, p.path AS project_path, p.name AS project_name, p.projectless, a.label AS account_label
      FROM chats c JOIN projects p ON p.id = c.project_id
      LEFT JOIN agent_accounts a ON a.id = c.account_id
      WHERE c.id = ?
    `).get(chatId) as ChatWithProject | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.");
    // Codex가 방금 압축한 기록을 없는 것으로 보고 백업 없이 지우지 않게 현재 파일을 가리킨다(#146).
    if (chat.history_file) chat.history_file = currentRolloutFile(chat.history_file);
    return chat;
  }

  private getAdapter(provider: Provider): ProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    return adapter;
  }

  // 서버 프로세스의 HOME이 아니라 채팅에 연결된 CLI 계정의 설정 디렉터리를 기준으로 기록 루트를
  // 계산한다. 기본 Codex는 설치 사용자 ~/.codex를 명시적으로 쓰므로 둘이 다를 수 있다.
  private historyRootFor(provider: Provider, accountId: number | null | undefined, adapter: ProviderAdapter, create = false): string {
    const account = this.accounts.resolveForChat(provider, accountId);
    const candidate = adapter.historyRootFor(this.accounts.cliConfigDir(account));
    if (create) fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
    return fs.realpathSync(candidate);
  }

  private backupDir(id: string): string {
    return path.join(this.root, assertBackupId(id));
  }

  private readMetadata(id: string): ChatBackupMetadata | null {
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(this.backupDir(id), "metadata.json"), "utf8")) as ChatBackupMetadata;
      return metadata.version === 1 && metadata.id === id ? metadata : null;
    } catch {
      return null;
    }
  }

  private requireMetadata(id: string): ChatBackupMetadata {
    const metadata = this.readMetadata(id);
    if (!metadata) throw new TextError("세션 백업을 찾을 수 없습니다.");
    return metadata;
  }

  // 채팅과 원본 기록이 모두 있는지 확인한다. 원본만 지워진 채팅은 백업에서 복원할 수 있어야 한다(#112).
  private chatExists(provider: Provider, sessionId: string): boolean {
    const row = this.database.prepare("SELECT history_file FROM chats WHERE provider = ? AND provider_session_id = ?").get(provider, sessionId) as { history_file: string | null } | undefined;
    return !!row && (!row.history_file || fs.existsSync(row.history_file));
  }

  // 남아 있는 모든 백업 JSONL을 읽어 과거 삭제 채팅의 토큰 이벤트를 원장에 역수집한다.
  // 이미 합친 백업은 파일·읽는 방법·계정 이름 등이 그대로면 다시 읽지 않고, 읽은 뒤에는 다른 요청에 차례를 넘긴다(#205).
  async backfillTokenUsage(): Promise<number> {
    if (!this.tokenUsage || !fs.existsSync(this.root)) return 0;
    let recorded = 0;
    const reader = historyReaderFingerprint();
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const metadata = this.readMetadata(entry.name);
        // 자동 백업은 원본이 있을 때 이미 집계한 내용이라 다시 읽지 않는다.
        if (!metadata || metadata.auto) continue;
        const file = path.join(this.backupDir(entry.name), "session.jsonl");
        if (!fs.existsSync(file)) continue;
        const currentChat = this.database.prepare("SELECT id FROM chats WHERE provider = ? AND provider_session_id = ?")
          .get(metadata.provider, metadata.providerSessionId) as { id: number } | undefined;
        const currentSnapshot = currentChat ? tokenUsageSnapshotForChat(this.database, currentChat.id) : null;
        const project = this.database.prepare("SELECT id, name FROM projects WHERE path = ?").get(metadata.projectPath) as { id: number; name: string } | undefined;
        // 백업 뒤에 계정 이름이 바뀌었을 수 있어, 계정이 남아 있으면 지금 이름을 쓴다(#134).
        const account = (metadata.accountId
          ? this.database.prepare("SELECT id, label FROM agent_accounts WHERE id = ?").get(metadata.accountId)
          : this.database.prepare("SELECT id, label FROM agent_accounts WHERE provider = ? AND is_default = 1").get(metadata.provider)) as { id: number; label: string } | undefined;
        const snapshot: TokenUsageSnapshot = currentSnapshot ?? {
          accountId: metadata.accountId ?? account?.id ?? null,
          accountLabel: account?.label ?? metadata.accountLabel ?? null,
          projectId: metadata.projectId ?? project?.id ?? null,
          projectName: metadata.projectName ?? project?.name ?? path.basename(metadata.projectPath),
          projectPath: metadata.projectPath,
          chatId: metadata.originalChatId,
          chatTitle: metadata.title,
          model: metadata.model,
          chatDeleted: true,
        };
        const stat = fs.statSync(file);
        const signature = [reader, stat.size, stat.mtimeMs, JSON.stringify(snapshot)].join(":");
        const known = this.database.prepare("SELECT signature FROM backup_usage_files WHERE backup_id = ?").get(entry.name) as { signature: string } | undefined;
        if (known?.signature === signature) continue;
        const startedAt = performance.now();
        const session = this.getAdapter(metadata.provider).parseHistoryFile(file);
        if (session) recorded += this.tokenUsage.recordSession(session, snapshot);
        this.database.prepare("INSERT INTO backup_usage_files(backup_id, signature) VALUES (?, ?) ON CONFLICT(backup_id) DO UPDATE SET signature = excluded.signature").run(entry.name, signature);
        const rest = restMs(performance.now() - startedAt);
        await new Promise((resolve) => setTimeout(resolve, rest).unref());
        // 쉬는 사이에 서버가 꺼졌으면 멈춘다.
        if (!this.database.open) return recorded;
      } catch {
        // 손상되거나 지원하지 않는 예전 백업 하나 때문에 서버 시작 전체가 실패하지 않게 건너뛴다.
      }
    }
    return recorded;
  }

  // 삭제·백업 직전 현재 JSONL을 다시 파싱해 최신 토큰 이벤트를 빠짐없이 보존한다.
  private recordChatUsage(chat: ChatWithProject, chatDeleted: boolean): void {
    if (!this.tokenUsage || !chat.history_file || !fs.existsSync(chat.history_file)) return;
    const session = this.historyCache.get(this.getAdapter(chat.provider), chat.history_file);
    const snapshot = tokenUsageSnapshotForChat(this.database, chat.id, chatDeleted);
    if (session && snapshot) this.tokenUsage.recordSession(session, snapshot);
  }

  private upsertRestoredChat(session: HistorySession, metadata: ChatBackupMetadata, historyFile: string, projectPath: string): Record<string, unknown> {
    this.database.prepare(`
      INSERT INTO projects(name, path, source, updated_at)
      VALUES (?, ?, 'discovered', CURRENT_TIMESTAMP)
      ON CONFLICT(path) DO UPDATE SET active = 1, updated_at = CURRENT_TIMESTAMP
    `).run(path.basename(projectPath), projectPath);
    const project = this.database.prepare("SELECT id, projectless FROM projects WHERE path = ?").get(projectPath) as { id: number; projectless: number };
    const existing = this.database.prepare("SELECT id FROM chats WHERE provider = ? AND provider_session_id = ?").get(session.provider, session.sessionId) as { id: number } | undefined;
    const title = session.title || metadata.title;
    const model = session.model ?? metadata.model;
    const updatedAt = session.updatedAt || metadata.updatedAt;
    // 읽기 전용처럼 좁혀 둔 채팅이 복원한 뒤 제한 없이 실행되지 않게 한다.
    const preset = metadata.presetConfig ?? null;
    const presetVersion = preset && this.database.prepare("SELECT 1 FROM agent_preset_versions WHERE id = ?").get(metadata.presetVersionId ?? "") ? metadata.presetVersionId : null;
    if (existing) {
      this.database.prepare("UPDATE chats SET preset_config_json = ?, preset_version_id = ? WHERE id = ? AND preset_config_json IS NULL").run(preset, presetVersion, existing.id);
      this.database.prepare(`
        UPDATE chats SET project_id = ?, title = ?, history_file = ?, model = ?, status = 'stopped', last_error = NULL, last_error_text = NULL, updated_at = ?
        WHERE id = ?
      `).run(project.id, title, historyFile, model, updatedAt, existing.id);
      return this.database.prepare("SELECT * FROM chats WHERE id = ?").get(existing.id) as Record<string, unknown>;
    }
    const tmuxName = this.nextTmuxName(`web_agent_manager_restored_${crypto.createHash("sha256").update(`${session.provider}:${session.sessionId}`).digest("hex").slice(0, 16)}`);
    const result = this.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, model, worktree_path, created_at, updated_at, preset_config_json, preset_version_id)
      VALUES (?, ?, ?, ?, 'stopped', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(project.id, session.provider, session.sessionId, tmuxName, title, historyFile, model, project.projectless ? metadata.workspacePath ?? null : null, session.createdAt || metadata.createdAt, updatedAt, preset, presetVersion);
    return this.database.prepare("SELECT * FROM chats WHERE id = ?").get(Number(result.lastInsertRowid)) as Record<string, unknown>;
  }

  private nextTmuxName(base: string): string {
    let name = base;
    let index = 1;
    while (this.database.prepare("SELECT id FROM chats WHERE tmux_name = ?").get(name)) {
      name = `${base}_${index}`;
      index += 1;
    }
    return name;
  }
}
