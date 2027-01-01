import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../core/config";
import { chatConversations, type AppDatabase } from "../core/database";
import { assertAllowedPath, canonicalPath, isInsideRoot } from "../core/security";
import { writeAudit } from "../core/audit";
import type { Provider } from "../../shared/types";
import type { ProviderAdapter, HistorySession } from "../providers/provider";
import { collectCodexRolloutDependencyPaths, materializeCodexRolloutContent } from "../providers/codex";
import { currentRolloutFile, isCompressedRollout, plainRolloutPath, readRollout } from "../providers/codex-rollout-file";
import { agyAppDataDir, agyTranscriptFile, hasAgyFork } from "../providers/antigravity-fork";
import type { HistoryCache } from "./history-cache";
import { readBackupFolder, readBackupHistory, readBackupMetadata, sessionExists, sessionKey } from "./session-backup-list";
import { backupCompanions, canResumeSession, companionsBackedUp, hasCompanionData, ownedCompanions, restoreCompanions, sessionCompanions } from "./session-companions";
import { tokenUsageSnapshotForChat, type TokenUsageLedger, type TokenUsageSnapshot } from "./token-usage-ledger";
import type { AgentAccountService } from "./agent-accounts";
import { createLogger } from "../core/logger";
import { restMs } from "../core/startup-progress";
import { historyReaderFingerprint } from "./history-file-states";
import { TextError } from "../core/text-error";

const log = createLogger("session-backups");

// 지웠다는 표시가 있어도 아직 채팅이 가진 대화는 정리하지 않는다.
const UNOWNED = "NOT EXISTS (SELECT 1 FROM chat_conversations c WHERE c.provider = retained_deleted_sessions.provider AND c.provider_session_id = retained_deleted_sessions.provider_session_id)";

export interface ChatBackupMetadata {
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
  // 채팅을 만든 쪽. 채팅을 지운 뒤에도 위임한 대화를 검색에서 거른다. #405 전에 만든 백업에는 없다.
  origin?: "user" | "delegation";
  backedUpAt: string;
  createdAt: string;
  updatedAt: string;
  // Claude Code가 오래된 기록을 지우기 전에 WAM이 만든 백업(#112).
  auto?: true;
  // 채팅의 권한 설정(읽기 전용 등). 이 항목이 없으면 권한을 적기 전에 만든 백업이다.
  presetConfig?: string | null;
  presetVersionId?: string | null;
  orchestrationNotifiedAt?: string | null;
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
  delete_backup: number | null;
  title: string;
  origin: "user" | "delegation";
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
  orchestration_notified_at: string | null;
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
    return this.backupConversation(this.conversations(chatId).at(-1)!, userId, auto);
  }

  // 채팅의 대화 하나를 백업한다.
  private backupConversation(chat: ChatWithProject, userId: number | null, auto = false): SessionBackupSummary {
    const adapter = this.getAdapter(chat.provider);
    const historyFile = this.recordFile(chat, adapter, true);
    const stat = historyFile ? fs.statSync(historyFile, { throwIfNoEntry: false }) : undefined;
    // 분기만 하고 쓰지 않은 agy 대화는 본문이 없어도 앞부분이 원래 대화에 있다(#231). 본문을 비워 두고 딸린 파일을 담는다.
    if (!chat.provider_session_id || !historyFile || (!stat && !adapter.readUnwrittenHistory?.(historyFile))) throw new TextError("백업할 세션 기록이 아직 없습니다.");
    const root = this.historyRootFor(chat.provider, chat.account_id, adapter);
    const hash = crypto.createHash("sha256").update(`${chat.provider}:${chat.provider_session_id}:${Date.now()}:${stat?.size ?? 0}`).digest("hex").slice(0, 16);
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
      origin: chat.origin,
      backedUpAt: timestamp,
      createdAt: chat.created_at,
      updatedAt: chat.updated_at,
      ...(auto ? { auto: true as const } : {}),
      presetConfig: chat.preset_config_json,
      presetVersionId: chat.preset_version_id,
      orchestrationNotifiedAt: chat.orchestration_notified_at,
    };
    const materialized = !stat ? "" : chat.provider === "codex" ? materializeCodexRolloutContent(historyFile) : null;
    if (materialized !== null) {
      fs.writeFileSync(path.join(directory, "session.jsonl"), materialized, { mode: 0o600 });
    } else if (isCompressedRollout(historyFile)) {
      fs.writeFileSync(path.join(directory, "session.jsonl"), readRollout(historyFile), { mode: 0o600 });
    } else {
      fs.copyFileSync(historyFile, path.join(directory, "session.jsonl"));
    }
    backupCompanions(sessionCompanions(chat.provider, historyFile, chat.provider_session_id), historyFile, path.join(directory, "companions"));
    fs.writeFileSync(path.join(directory, "metadata.json"), JSON.stringify(metadata, null, 2), { mode: 0o600 });
    this.recordChatUsage(chat);
    writeAudit(this.database, userId, auto ? "chat.auto_backup" : "chat.backup", "chat", chat.id, { backupId: id, provider: chat.provider });
    return { ...metadata, chatExists: true };
  }

  // 삭제 직전에 백업한다. 백업할 기록이 없으면 null이고, 마지막 대화 뒤에 만든 백업이 이미 있으면 다시 만들지 않는다(#112).
  // 계정을 바꾸기 전에 하던 대화도 함께 백업하고, 지금 대화의 백업을 돌려준다(#435).
  backupForDeletion(chatId: number, userId: number | null): SessionBackupSummary | null {
    return this.conversations(chatId).map((chat) => this.backupBeforeDeletion(chat, userId)).at(-1) ?? null;
  }

  // 계정을 지우기 전에, 다른 계정으로 옮긴 채팅이 그 계정에 남겨 둔 대화를 백업한다(#435). 하나라도 백업하지 못하면 던져서 계정을 지우지 않게 한다.
  backupAccountConversations(accountId: number, userId: number | null): void {
    const saved = this.database.prepare("SELECT chat_id AS chatId, provider_session_id AS sessionId FROM chat_conversations WHERE account_id = ? AND active = 0").all(accountId) as Array<{ chatId: number; sessionId: string }>;
    for (const { chatId, sessionId } of saved) this.backupBeforeDeletion(this.conversations(chatId).find((chat) => chat.provider_session_id === sessionId)!, userId);
  }

  // 이 채팅에서 나눈 대화들. 계정을 바꾸기 전에 하던 대화가 먼저이고 지금 대화가 마지막이다(#435).
  private conversations(chatId: number): ChatWithProject[] {
    const chat = this.database.prepare(`
      SELECT c.*, p.path AS project_path, p.name AS project_name, p.projectless
      FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?
    `).get(chatId) as ChatWithProject | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.");
    return chatConversations(this.database, { chatId }).map((row) => ({
      ...chat, ...row, history_file: row.history_file && currentRolloutFile(row.history_file),
    }));
  }

  // 이 채팅에서 나눈 대화들의 세션 ID
  sessionIds(chatId: number): string[] {
    return chatConversations(this.database, { chatId }).flatMap((chat) => chat.provider_session_id ?? []);
  }

  // 삭제와 같은 경로 계산을 써서 기록이 없어진 대화와 처음부터 비어 있던 채팅을 구별한다.
  private backupBeforeDeletion(chat: ChatWithProject, userId: number | null): SessionBackupSummary | null {
    const adapter = this.getAdapter(chat.provider);
    const file = this.recordFile(chat, adapter, true);
    if (!file) return null;
    const written = fs.existsSync(file);
    if (!written && !ownedCompanions(chat.provider, file, chat.provider_session_id ?? "").some(hasCompanionData)) return null;
    chat.history_file = file;
    // 앞서 지우다 만 대화는 본문이 없어도, 그때 만든 백업에 남은 파일이 다 들어 있으면 이어서 지운다.
    const kept = chat.provider_session_id ? this.currentBackup(chat, this.backupsBySession()) : null;
    if (kept) return kept;
    if (!written && !adapter.readUnwrittenHistory?.(file)) throw new TextError("대화 기록이 없고 딸린 파일만 남아 백업하지 못했습니다. 백업 없이 삭제하면 남은 파일도 함께 지워집니다.");
    return this.backupConversation(chat, userId);
  }

  // Claude Code는 보관 기간(기본 30일)이 지난 기록을 지운다. 그 3분의 2가 지나도록 쓰지 않은 채팅을 미리 백업한다(#112).
  async backupExpiringClaudeChats(now = Date.now()): Promise<number> {
    const chats = this.database.prepare(`SELECT s.chat_id AS id, s.provider_session_id AS sessionId FROM chat_conversations s JOIN chats c ON c.id = s.chat_id
      WHERE s.provider = 'claude' AND s.provider_session_id IS NOT NULL AND s.history_file IS NOT NULL AND c.delete_requested_at IS NULL`)
      .all() as Array<{ id: number; sessionId: string }>;
    const existing = this.backupsBySession();
    let created = 0;
    for (const { id, sessionId } of chats) {
      try {
        const chat = this.conversations(id).find((item) => item.provider_session_id === sessionId);
        if (!chat?.history_file) continue;
        const modified = fs.statSync(chat.history_file, { throwIfNoEntry: false })?.mtimeMs;
        if (modified === undefined) continue;
        const configDir = path.dirname(this.historyRootFor("claude", chat.account_id, this.getAdapter("claude")));
        if (now - modified < claudeRetentionDays(configDir) * 86_400_000 * 2 / 3 || this.currentBackup(chat, existing)) continue;
        const backup = this.backupConversation(chat, null, true);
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
      if (metadata.auto && metadata.id !== exceptId) this.removeAutoBackup(metadata.id);
    }
  }

  // 정리 대상으로 확정한 사본 한 개만 지운다. 중간에 설명 파일이 먼저 지워져도 다시 시도할 수 있다.
  removeAutoBackup(id: string): void {
    fs.rmSync(this.backupDir(id), { recursive: true, force: true });
  }

  // 모든 백업의 메타데이터를 세션별로 묶는다.
  private backupsBySession(): Map<string, ChatBackupMetadata[]> {
    const result = new Map<string, ChatBackupMetadata[]>();
    for (const metadata of readBackupFolder(this.root).all) {
      const key = sessionKey(metadata.provider, metadata.providerSessionId);
      result.set(key, [...result.get(key) ?? [], metadata]);
    }
    return result;
  }

  // 원본 기록이 마지막으로 바뀐 뒤에 만든, 파일까지 온전한 백업을 찾는다.
  private currentBackup(chat: ChatWithProject, existing: Map<string, ChatBackupMetadata[]>): SessionBackupSummary | null {
    const modified = fs.statSync(chat.history_file!, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const found = existing.get(sessionKey(chat.provider, chat.provider_session_id!))?.find((metadata) => {
      const at = Date.parse(metadata.backedUpAt);
      const directory = this.backupDir(metadata.id);
      return at > modified && fs.statSync(path.join(directory, "session.jsonl"), { throwIfNoEntry: false })?.isFile()
        && companionsBackedUp(sessionCompanions(chat.provider, chat.history_file!, chat.provider_session_id!), chat.history_file!, path.join(directory, "companions"), at);
    });
    return found ? { ...found, chatExists: true } : null;
  }

  // 프로젝트 경로에 속한 세션 백업 목록을 최신순으로 반환한다.
  listProjectBackups(projectId: number): SessionBackupSummary[] {
    const project = this.database.prepare("SELECT path FROM projects WHERE id = ?").get(projectId) as { path: string } | undefined;
    if (!project) throw new TextError("프로젝트를 찾을 수 없습니다.");
    return readBackupFolder(this.root).all.filter((metadata) => metadata.projectPath === project.path)
      .map((metadata) => ({ ...metadata, chatExists: sessionExists(this.database, metadata.provider, metadata.providerSessionId) }))
      .sort((a, b) => b.backedUpAt.localeCompare(a.backedUpAt));
  }

  // 백업 JSONL과 딸린 파일을 공급자 기록 저장소에 되돌리고 채팅 메타데이터를 복원한다. resumable이 false면 AI가 앞 대화를 기억하지 못한다.
  restoreBackup(backupId: string, userId: number): { chat: Record<string, unknown>; backup: SessionBackupSummary; resumable: boolean; permissionsUnknown: boolean } {
    const id = assertBackupId(backupId);
    const metadata = this.requireMetadata(id);
    // 지우는 중인 채팅에 되돌리면 이어지는 삭제가 되돌린 기록까지 지운다(#405).
    const [owner] = chatConversations(this.database, { provider: metadata.provider, sessionId: metadata.providerSessionId });
    if (owner && this.database.prepare("SELECT 1 FROM chats WHERE id = ? AND delete_requested_at IS NOT NULL").get(owner.chat_id)) throw new TextError("삭제 중인 채팅입니다.");
    // 계정을 바꾼 채팅이 적어 둔 대화이고 원본도 있으면 되돌릴 것이 없다. 새 채팅을 만들면 그 채팅이 대화를 잃는다(#435).
    if (owner && !owner.active && sessionExists(this.database, metadata.provider, metadata.providerSessionId)) {
      const chat = this.database.prepare("SELECT * FROM chats WHERE id = ?").get(owner.chat_id) as Record<string, unknown>;
      return { chat, backup: { ...metadata, chatExists: true }, resumable: canResumeSession(metadata.provider, currentRolloutFile(owner.history_file!), metadata.providerSessionId), permissionsUnknown: false };
    }
    const adapter = this.getAdapter(metadata.provider);
    const backupFile = path.join(this.backupDir(id), "session.jsonl");
    if (!fs.existsSync(backupFile)) throw new TextError("백업 세션 파일을 찾을 수 없습니다.");
    const projectPath = assertAllowedPath(metadata.projectPath, this.config.allowedRoots);
    if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) throw new TextError("복원할 프로젝트 경로가 없습니다.");
    // 백업한 계정을 그사이 지웠으면 기본 계정으로 되돌린다.
    const account = this.accounts.resolveForChat(metadata.provider, owner?.account_id ?? metadata.accountId);
    const root = this.historyRootFor(metadata.provider, account.id, adapter, true);
    const relative = metadata.historyRelativePath || `${metadata.provider}/restored-${id}.jsonl`;
    const wanted = path.resolve(root, relative);
    assertInside(root, wanted);
    const reuse = (metadata.provider === "grok" || metadata.provider === "antigravity") && fs.existsSync(wanted);
    const target = reuse ? wanted : availableRestorePath(wanted, id);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    // 쓰지 않은 분기는 본문 없이 되돌린다. 빈 기록 파일을 만들면 CLI가 쓰던 모양과 달라진다.
    const unwritten = adapter.readUnwrittenHistory && !fs.statSync(backupFile).size;
    if (!reuse && !unwritten) fs.copyFileSync(backupFile, target);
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
    const chat = this.database.transaction(() => this.upsertRestoredChat(session, metadata, target, projectPath, account.id,
      owner?.active ? owner.chat_id : undefined, owner ? owner.orchestration_notified_at : metadata.orchestrationNotifiedAt ?? null))();
    this.database.prepare(
      "DELETE FROM retained_deleted_sessions WHERE provider = ? AND provider_session_id = ?",
    ).run(metadata.provider, metadata.providerSessionId);
    // 분기한 대화를 되돌리면 이미 지운 원본의 파일도 함께 돌아온다. 분기를 다시 지울 때 정리하게 적어 둔다.
    if (metadata.provider === "antigravity") for (const entry of sessionCompanions("antigravity", target, metadata.providerSessionId)!.entries) {
      const [folder, source] = entry.split(path.sep); if (folder !== "brain" || source === metadata.providerSessionId) continue;
      this.database.prepare("UPDATE retained_deleted_sessions SET history_file = ? WHERE provider = 'antigravity' AND provider_session_id = ? AND history_file = ''").run(agyTranscriptFile(agyAppDataDir(target), source), source);
    }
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

  // 채팅 메타데이터와 원본 기록, 그 대화만 쓰는 딸린 파일을 삭제한다(#402).
  // 단, 분기한 다른 대화(Codex, agy)가 이어 쓰는 원본은 디스크에 보존해 분기 대화 상속이 깨지지 않게 하고,
  // history-sync 재등록만 차단한다. 분기한 대화까지 지우면 그때 정리한다.
  deleteChat(chatId: number, userId: number | null): void {
    const conversations = this.conversations(chatId); const chat = conversations.at(-1)!;
    const adapter = this.getAdapter(chat.provider);
    // 백업 없이 지우기로 했으면 자동으로 만들어 둔 사본도 남기지 않는다. 지울 번호를 정해 두어, 늦게 지워도 나중에 복원한 대화의 새 백업은 건드리지 않는다.
    const ids = new Set(conversations.map((item) => item.provider_session_id));
    const cleanup = chat.delete_backup === 0 ? readBackupFolder(this.root).all.filter((copy) => copy.auto && copy.provider === chat.provider && ids.has(copy.providerSessionId)) : [];
    for (const item of conversations) this.recordChatUsage(item);
    const removed = conversations.map((item) => ({ item, kept: this.removeConversation(item, adapter) }));
    const retainedBaseRollout = removed.at(-1)!.kept !== null;
    this.database.transaction(() => {
      // 지웠다는 표시는 채팅과 함께 적는다. 먼저 적으면 중간에 실패한 채팅이 아직 가진 대화를 나중의 정리가 지운다(#435).
      // 되감기(thread/revert)로 남은 Codex의 이전 롤아웃도 이 표시가 있어야 다시 등록되거나 빈 채팅에 붙지 않는다.
      for (const { item, kept } of removed) if (item.provider_session_id && (kept !== null || item.provider === "codex")) this.database.prepare(`
        INSERT OR REPLACE INTO retained_deleted_sessions(provider, provider_session_id, history_file, deleted_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      `).run(item.provider, item.provider_session_id, kept ?? "");
      for (const copy of cleanup) this.database.prepare("INSERT OR IGNORE INTO pending_auto_backup_cleanup(backup_id) VALUES (?)").run(copy.id);
      this.tokenUsage?.markChatDeleted(chatId);
      this.database.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
      writeAudit(this.database, userId, "chat.delete", "chat", chatId, {
        provider: chat.provider, providerSessionId: chat.provider_session_id,
        ...(retainedBaseRollout ? { retainedBaseRollout: true } : {}),
      });
    })();
    // 채팅은 이미 지웠다. 남겨 둔 다른 원본을 정리하지 못해도 이 삭제는 끝난 것이고, 다음에 지울 때 다시 정리한다.
    for (const { account_id: accountId } of conversations) try {
      if (chat.provider === "codex") this.cleanupUnreferencedRetainedCodexBases(adapter, accountId);
      if (chat.provider === "antigravity") this.cleanupRetainedAgySources(this.historyRootFor("antigravity", accountId, adapter));
    } catch (error) { log.warn("남겨 둔 원본 대화를 정리하지 못했습니다", { provider: chat.provider, error: String(error) }); }
  }

  // 대화 하나의 기록과 딸린 파일을 지운다. 분기한 다른 대화가 이어 써서 남겼으면 그 파일을, 아니면 null을 돌려준다.
  private removeConversation(chat: ChatWithProject, adapter: ProviderAdapter): string | null {
    // 기록이 없어도 딸린 파일이 남아 있을 수 있다. 앞서 지우다 만 것이나, 분기만 하고 쓰지 않은 agy 대화다.
    const historyFile = this.recordFile(chat, adapter);
    if (!historyFile) return null;
    const kept = chat.provider === "codex" ? this.isCodexRolloutReferencedByOtherChats(chat.id, historyFile)
      : chat.provider === "antigravity" && hasAgyFork(agyAppDataDir(historyFile), chat.provider_session_id ?? "");
    if (!kept) this.removeRecord(chat.provider, historyFile, chat.provider_session_id);
    this.historyCache.invalidate(historyFile);
    return kept ? historyFile : null;
  }

  // 이 채팅의 기록이 있거나 있던 자리. 기록 폴더가 아예 없거나 찾을 자리를 모르면 null이다.
  private recordFile(chat: ChatWithProject, adapter: ProviderAdapter, backup = false): string | null {
    if (!chat.history_file && (chat.provider !== "antigravity" || !/^\w[\w-]*$/.test(chat.provider_session_id ?? ""))) return null;
    let root: string;
    try { root = this.historyRootFor(chat.provider, chat.account_id, adapter); } catch (error) {
      // 기록 경로가 있으면 연결 끊긴 디스크를 빈 대화로 단정하지 않는다.
      if (backup && chat.history_file) throw new TextError("대화 기록 폴더를 찾을 수 없어 백업하지 못했습니다.");
      if (chat.history_file && fs.existsSync(chat.history_file)) throw error;
      return null;
    }
    const wanted = chat.history_file ?? agyTranscriptFile(path.dirname(root), chat.provider_session_id!);
    // Codex는 본문이 없으면 정리할 파일도 없다.
    if (chat.provider === "codex" && !fs.statSync(wanted, { throwIfNoEntry: false })) return null;
    // 없는 파일은 남아 있는 가장 가까운 폴더까지만 실제 경로로 바꾼다.
    let found = wanted; while (!fs.existsSync(found) && path.dirname(found) !== found) found = path.dirname(found);
    const actual = path.join(fs.realpathSync(found), path.relative(found, wanted));
    assertInside(root, actual); return actual;
  }

  // 기록과 그 대화만 쓰는 딸린 파일을 지운다. 윈도우에서 막 끝난 CLI가 파일을 놓는 동안은 잠시 다시 해 본다.
  private removeRecord(provider: Provider, historyFile: string, sessionId: string | null): void {
    for (const target of [...ownedCompanions(provider, historyFile, sessionId ?? ""), historyFile]) fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  // 지웠지만 분기한 대화 때문에 남겨 둔 agy 원본 가운데 이제 아무도 쓰지 않는 것을 지운다. 분기가 이어져 있으면 뒤에서부터 풀린다.
  private cleanupRetainedAgySources(root: string): void {
    const rows = this.database.prepare(`SELECT provider_session_id AS id, history_file AS file FROM retained_deleted_sessions WHERE provider = 'antigravity' AND history_file <> '' AND ${UNOWNED}`).all() as Array<{ id: string; file: string }>;
    for (let pending = rows.filter(({ file }) => isInsideRoot(file, root)), removed = true; removed;) {
      const free = pending.filter(({ id, file }) => !hasAgyFork(agyAppDataDir(file), id));
      for (const { id, file } of free) {
        this.removeRecord("antigravity", file, id);
        this.historyCache.invalidate(file);
        this.database.prepare("UPDATE retained_deleted_sessions SET history_file = '' WHERE provider = 'antigravity' AND provider_session_id = ?").run(id);
      }
      pending = pending.filter((row) => !free.includes(row));
      removed = free.length > 0;
    }
  }

  private referencedCodexBasePaths(excludeChatId?: number): Set<string> {
    const rows = this.database.prepare(`SELECT history_file FROM chat_conversations
      WHERE provider = 'codex' AND chat_id IS NOT @id AND history_file IS NOT NULL`).all({ id: excludeChatId ?? null }) as Array<{ history_file: string }>;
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
      `SELECT provider_session_id, history_file FROM retained_deleted_sessions WHERE provider = 'codex' AND history_file <> '' AND ${UNOWNED}`,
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
    return /^[a-z0-9_-]+$/i.test(id) ? readBackupMetadata(this.root, id) : null;
  }

  private requireMetadata(id: string): ChatBackupMetadata {
    const metadata = this.readMetadata(id);
    if (!metadata) throw new TextError("세션 백업을 찾을 수 없습니다.");
    return metadata;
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
        const [owner] = chatConversations(this.database, { provider: metadata.provider, sessionId: metadata.providerSessionId });
        const currentSnapshot = owner ? tokenUsageSnapshotForChat(this.database, owner.chat_id, false, metadata.providerSessionId) : null;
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
        const session = readBackupHistory(this.root, metadata, this.getAdapter(metadata.provider));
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
  private recordChatUsage(chat: ChatWithProject): void {
    if (!this.tokenUsage || !chat.history_file || !fs.existsSync(chat.history_file)) return;
    const session = this.historyCache.get(this.getAdapter(chat.provider), chat.history_file);
    if (!session || session.sessionId !== chat.provider_session_id) return;
    const snapshot = tokenUsageSnapshotForChat(this.database, chat.id, false, session.sessionId);
    if (snapshot) this.tokenUsage.recordSession(session, snapshot);
  }

  // 기존 활성 채팅을 갱신하거나 이전 계정의 대화를 새 채팅으로 넘긴다.
  private upsertRestoredChat(session: HistorySession, metadata: ChatBackupMetadata, historyFile: string, projectPath: string,
    accountId: number, existingId: number | undefined, notifiedAt: string | null): Record<string, unknown> {
    this.database.prepare(`
      INSERT INTO projects(name, path, source, updated_at)
      VALUES (?, ?, 'discovered', CURRENT_TIMESTAMP)
      ON CONFLICT(path) DO UPDATE SET active = 1, updated_at = CURRENT_TIMESTAMP
    `).run(path.basename(projectPath), projectPath);
    const project = this.database.prepare("SELECT id, projectless FROM projects WHERE path = ?").get(projectPath) as { id: number; projectless: number };
    const title = session.title || metadata.title;
    const model = session.model ?? metadata.model;
    const updatedAt = session.updatedAt || metadata.updatedAt;
    // 읽기 전용처럼 좁혀 둔 채팅이 복원한 뒤 제한 없이 실행되지 않게 한다.
    const preset = metadata.presetConfig ?? null;
    const presetVersion = preset && this.database.prepare("SELECT 1 FROM agent_preset_versions WHERE id = ?").get(metadata.presetVersionId ?? "") ? metadata.presetVersionId : null;
    if (existingId) {
      this.database.prepare("UPDATE chats SET preset_config_json = ?, preset_version_id = ? WHERE id = ? AND preset_config_json IS NULL").run(preset, presetVersion, existingId);
      this.database.prepare(`
        UPDATE chats SET project_id = ?, account_id = ?, title = ?, history_file = ?, model = ?, status = 'stopped', last_error = NULL, last_error_text = NULL, updated_at = ?
        WHERE id = ?
      `).run(project.id, accountId, title, historyFile, model, updatedAt, existingId);
      return this.database.prepare("SELECT * FROM chats WHERE id = ?").get(existingId) as Record<string, unknown>;
    }
    const tmuxName = this.nextTmuxName(`web_agent_manager_restored_${crypto.createHash("sha256").update(`${session.provider}:${session.sessionId}`).digest("hex").slice(0, 16)}`);
    const result = this.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, model, worktree_path, created_at, updated_at, preset_config_json, preset_version_id, account_id, orchestration_notified_at)
      VALUES (?, ?, ?, ?, 'stopped', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(project.id, session.provider, session.sessionId, tmuxName, title, historyFile, model, project.projectless ? metadata.workspacePath ?? null : null, session.createdAt || metadata.createdAt, updatedAt, preset, presetVersion, accountId, notifiedAt);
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
