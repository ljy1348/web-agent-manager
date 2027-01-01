import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { Provider } from "../../shared/types";
import { chatConversations } from "../core/database";
import { currentRolloutFile } from "../providers/codex-rollout-file";
import type { HistorySession, ProviderAdapter } from "../providers/provider";
import type { ChatBackupMetadata } from "./session-backups";
import { restoreCompanions, sessionCompanions } from "./session-companions";

// 백업 폴더의 설명 파일을 읽는다. 망가졌거나 모르는 형식이면 null이다.
export function readBackupMetadata(root: string, id: string): ChatBackupMetadata | null {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(root, id, "metadata.json"), "utf8")) as ChatBackupMetadata;
    return metadata.version === 1 && metadata.id === id ? metadata : null;
  } catch {
    return null;
  }
}

export const sessionKey = (provider: string, sessionId: string): string => `${provider}:${sessionId}`;

// 채팅이 가리키는 원본 기록이 남아 있는지 본다. 기록이 아직 없는 새 채팅은 남아 있는 것으로 본다.
const hasOriginal = (historyFile: string | null): boolean => !historyFile || fs.existsSync(currentRolloutFile(historyFile));

// 대화를 가진 채팅과 원본 기록이 모두 있는지 확인한다. 원본만 지워진 대화는 백업에서 복원할 수 있어야 한다(#112).
export function sessionExists(database: Database.Database, provider: Provider, sessionId: string): boolean {
  const [owner] = chatConversations(database, { provider, sessionId });
  return !!owner && hasOriginal(owner.history_file);
}

// all은 모든 백업, latest는 대화마다 되돌릴 수 있는 마지막 백업이다.
interface BackupFolder { all: ChatBackupMetadata[]; latest: Map<string, ChatBackupMetadata> }
const folders = new Map<string, BackupFolder & { changedAt: number; readAt: number }>();
// 폴더의 시각을 성기게 적는 파일 시스템이 있어, 막 바뀐 폴더에서 읽은 목록은 다시 쓰지 않는다.
const SETTLED_MS = 2_000;

// 백업 폴더의 목록을 읽는다. 백업을 만들거나 지우면 폴더의 시각이 바뀌므로 그대로면 앞서 읽은 것을 쓴다(#405).
export function readBackupFolder(root: string): BackupFolder {
  const changedAt = fs.statSync(root, { throwIfNoEntry: false })?.mtimeMs;
  if (changedAt === undefined) return { all: [], latest: new Map() };
  const known = folders.get(root);
  if (known && known.changedAt === changedAt && known.readAt - changedAt > SETTLED_MS) return known;
  const readAt = Date.now();
  const all = fs.readdirSync(root).flatMap((id) => readBackupMetadata(root, id) ?? []);
  const latest = new Map<string, ChatBackupMetadata>();
  for (const metadata of all) {
    const key = sessionKey(metadata.provider, metadata.providerSessionId);
    if (metadata.backedUpAt > (latest.get(key)?.backedUpAt ?? "") && fs.existsSync(path.join(root, metadata.id, "session.jsonl"))) latest.set(key, metadata);
  }
  const folder = { all, latest, changedAt, readAt };
  folders.set(root, folder);
  return folder;
}

// 검색에 보일 대화. backup이 있으면 원본이 없어 백업으로 보이고, chatId는 채팅 행이 남아 있을 때만 있다.
// earlierAccount는 채팅이 다른 계정으로 옮기기 전에 나눈 대화의 계정 이름이다(#435). 채팅을 열어도 그 글로는 갈 수 없다.
export interface VisibleConversation { key: string; provider: Provider; title: string | null; chatId: number | null; historyFile: string | null; projectId: number | null; projectName: string; updatedAt: string; backup: ChatBackupMetadata | null; earlierAccount?: string }

interface ConversationRow { id: number; active: number; account_label: string | null; provider: Provider; provider_session_id: string | null; title: string | null; history_file: string | null; updated_at: string; project_id: number; project_name: string; visible: number }

// 대화마다 채팅으로 보일지, 백업으로 보일지, 보이지 않을지를 정한다. 색인과 검색이 함께 쓴다(#405).
// 채팅 행이 남아 있으면 백업에도 그 채팅의 조건(위임, 지운 프로젝트, 지우는 중)을 그대로 적용한다.
// isHidden은 기록을 통째로 읽을 수 있어, 앞서 읽은 결과를 기억하는 서버만 넘긴다.
export function visibleConversations(database: Database.Database, root: string, isHidden: (provider: Provider, historyFile: string) => boolean = () => false): Map<string, VisibleConversation> {
  const orphans = new Map(readBackupFolder(root).latest);
  const result = new Map<string, VisibleConversation>();
  const rows = database.prepare(`SELECT c.id, s.active, a.label AS account_label, s.provider, s.provider_session_id, c.title, s.history_file, c.updated_at, c.project_id, p.name AS project_name,
    (c.origin = 'user' AND c.delete_requested_at IS NULL AND p.active = 1) AS visible
    FROM chat_conversations s JOIN chats c ON c.id = s.chat_id JOIN projects p ON p.id = c.project_id LEFT JOIN agent_accounts a ON a.id = s.account_id ORDER BY c.updated_at DESC`).all() as ConversationRow[];
  for (const row of rows) {
    // 세션 번호를 아직 모르는 채팅은 채팅 번호로 구분한다.
    const key = row.provider_session_id ? sessionKey(row.provider, row.provider_session_id) : `chat:${row.id}`;
    const saved = orphans.get(key);
    orphans.delete(key);
    if (!row.visible) continue;
    // 원본이 없는 채팅은 열어도 비어 있으므로 되돌릴 수 있는 백업을 대신 보여준다.
    const backup = saved && !hasOriginal(row.history_file) ? saved : null;
    if (!backup && row.history_file && isHidden(row.provider, row.history_file)) continue;
    result.set(key, { key, provider: row.provider, title: row.title, chatId: row.id, historyFile: row.history_file, projectId: row.project_id, projectName: row.project_name, updatedAt: row.updated_at, backup, ...(row.active ? {} : { earlierAccount: row.account_label ?? "" }) });
  }
  const projects = new Map((database.prepare("SELECT id, name, path, active FROM projects").all() as Array<{ id: number; name: string; path: string; active: number }>).map((project) => [project.path, project]));
  for (const [key, backup] of orphans) {
    const project = projects.get(backup.projectPath);
    // origin은 #589부터 적는다. 그 전에 만든 백업은 위임인지 알 수 없어 보여준다.
    if ((backup.origin ?? "user") !== "user" || project?.active === 0) continue;
    result.set(key, { key, provider: backup.provider, title: backup.title, chatId: null, historyFile: null, projectId: project?.id ?? null, projectName: project?.name ?? backup.projectName ?? path.basename(backup.projectPath), updatedAt: backup.updatedAt, backup });
  }
  return result;
}

// 백업을 읽는 동안 쓰는 사본을 두는 곳. 개인 대화가 데이터 폴더 밖에 남지 않게 한다.
const readingRoot = (root: string): string => `${root}-reading`;

// 색인 프로세스가 도중에 꺼져 남긴 사본을 지운다. 색인이 돌지 않을 때만 부른다.
export function clearBackupReads(root: string): void {
  try { fs.rmSync(readingRoot(root), { recursive: true, force: true }); } catch { /* 윈도우에서 파일이 잠겨 있으면 다음 색인 뒤에 다시 지운다. */ }
}

// 백업한 대화를 읽는다. Grok과 agy는 정해진 폴더 모양이어야 읽히므로 임시 폴더에 되돌린 모양을 만들어 읽고 지운다.
export function readBackupHistory(root: string, metadata: ChatBackupMetadata, adapter: ProviderAdapter): HistorySession | null {
  const directory = path.join(root, metadata.id);
  const file = path.join(directory, "session.jsonl");
  if (metadata.provider !== "grok" && metadata.provider !== "antigravity") return adapter.parseHistoryFile(file);
  fs.mkdirSync(readingRoot(root), { recursive: true, mode: 0o700 });
  const temporary = fs.mkdtempSync(path.join(readingRoot(root), "read-"));
  try {
    // agy는 기록이 brain 폴더 아래에 있어야 읽고, 대화 파일은 그 옆에 있다.
    const target = path.resolve(temporary, "brain", metadata.historyRelativePath);
    if (!target.startsWith(path.join(temporary, "brain") + path.sep)) return null;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    restoreCompanions(sessionCompanions(metadata.provider, target, metadata.providerSessionId), path.join(directory, "companions"));
    return adapter.parseHistoryFile(target);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
