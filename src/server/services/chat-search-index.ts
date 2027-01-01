import { hostAvailableMemory } from "../core/server-capacity";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Provider } from "../../shared/types";
import { currentRolloutFile } from "../providers/codex-rollout-file";
import type { HistoryMessage, HistorySession, ProviderAdapter } from "../providers/provider";
import { EXCLUDED_KINDS, messageText } from "./chat-continuation";
import { searchGrams } from "./chat-search-text";
import { backupOnlySessions, readBackupHistory, sessionKey } from "./session-backup-list";

// 저장 방식이 바뀌면 올린다. 색인은 언제든 대화 기록에서 다시 만들 수 있어 옛것은 버린다.
// 2: Grok 글에 색인한 때가 아니라 보낸 때를 적는다(#359).
const SCHEMA_VERSION = 2;
const MAX_TEXT = 20_000;
// 기록을 읽을 때 파일 크기의 몇 배까지 메모리를 쓰는지. 실제 기록으로 재어 여유 있게 잡았다.
const MEMORY_PER_BYTE = 4;
const LARGE_FILE = 5 * 1024 * 1024;

export type SearchDatabase = Database.Database;

// 색인 파일을 연다. 원본이 아니므로 손상됐거나 형식이 다르면 지우고 새로 만든다.
export function openSearchDatabase(file: string, waitMs = 10_000): SearchDatabase {
  const open = (): SearchDatabase => {
    const database = new Database(file);
    try {
      fs.chmodSync(file, 0o600);
      database.pragma("journal_mode = WAL");
      database.pragma("synchronous = NORMAL");
      database.pragma(`busy_timeout = ${waitMs}`);
      const version = database.pragma("user_version", { simple: true }) as number;
      if (version && version !== SCHEMA_VERSION) throw new Error("색인 형식이 다릅니다.");
      database.exec(`
        CREATE TABLE IF NOT EXISTS chats (chat_id INTEGER PRIMARY KEY, file TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, count INTEGER NOT NULL, last_id TEXT);
        CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, text TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS backups (key INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE);
        CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, id);
        CREATE VIRTUAL TABLE IF NOT EXISTS grams USING fts5(body, content='', contentless_delete=1, tokenize='ascii');
      `);
      if (!version) database.pragma(`user_version = ${SCHEMA_VERSION}`);
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  };
  try {
    return open();
  } catch {
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
    return open();
  }
}

function removeMessages(database: SearchDatabase, chatId: number, fromId = 0): void {
  database.prepare("DELETE FROM grams WHERE rowid IN (SELECT id FROM messages WHERE chat_id = ? AND id >= ?)").run(chatId, fromId);
  database.prepare("DELETE FROM messages WHERE chat_id = ? AND id >= ?").run(chatId, fromId);
}

// 지운 채팅의 글을 색인에서도 없앤다.
export function removeChatFromIndex(database: SearchDatabase, chatId: number): void {
  database.transaction(() => { removeMessages(database, chatId); database.prepare("DELETE FROM chats WHERE chat_id = ?").run(chatId); })();
}

// 사용자의 글과 답변만 찾는다. 도구 출력까지 넣으면 색인이 커지고 결과가 로그로 뒤덮인다.
function searchable(messages: HistoryMessage[]): Array<{ id: string; role: string; createdAt: string; text: string }> {
  return messages.flatMap((message) => {
    if ((message.role !== "user" && message.role !== "assistant") || EXCLUDED_KINDS.has(message.kind)) return [];
    const text = messageText(message).slice(0, MAX_TEXT);
    return text ? [{ id: message.id, role: message.role, createdAt: message.createdAt, text }] : [];
  });
}

// 채팅 하나를 색인한다. 대부분은 끝에 글이 늘기만 하므로 마지막으로 넣은 글부터 다시 넣는다.
export function indexChat(database: SearchDatabase, chatId: number, file: string, stat: { size: number; mtimeMs: number }, messages: HistoryMessage[]): number {
  const rows = searchable(messages);
  const known = database.prepare("SELECT count, last_id FROM chats WHERE chat_id = ?").get(chatId) as { count: number; last_id: string | null } | undefined;
  const append = known && known.count > 0 && rows[known.count - 1]?.id === known.last_id;
  const start = append ? known.count - 1 : 0;
  database.transaction(() => {
    if (append) removeMessages(database, chatId, (database.prepare("SELECT MAX(id) AS id FROM messages WHERE chat_id = ?").get(chatId) as { id: number }).id);
    else removeMessages(database, chatId);
    const insert = database.prepare("INSERT INTO messages(chat_id, message_id, role, created_at, text) VALUES (?, ?, ?, ?, ?)");
    const grams = database.prepare("INSERT INTO grams(rowid, body) VALUES (?, ?)");
    for (const row of rows.slice(start)) grams.run(insert.run(chatId, row.id, row.role, row.createdAt, row.text).lastInsertRowid, searchGrams(row.text));
    database.prepare(`INSERT INTO chats(chat_id, file, size, mtime, count, last_id) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET file = excluded.file, size = excluded.size, mtime = excluded.mtime, count = excluded.count, last_id = excluded.last_id`)
      .run(chatId, file, stat.size, stat.mtimeMs, rows.length, rows.at(-1)?.id ?? null);
  })();
  return rows.length - start;
}

interface SearchSource { key: number; file: () => string; read: (file: string) => HistorySession | null | undefined }

// 바뀐 대화만 다시 읽어 색인하고, 없어진 채팅은 뺀다. 읽지 못한 기록은 건너뛰고 다음에 다시 시도한다.
// 메모리가 모자라 서버까지 멈추지 않게, 남은 메모리로 읽기 어려운 큰 기록은 이번에는 넘긴다.
export function updateSearchIndex(main: Database.Database, index: SearchDatabase, adapters: ProviderAdapter[], availableMemory: () => number = hostAvailableMemory, backupRoot = ""): { chats: number; failed: number; skipped: number } {
  const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const backups = backupRoot ? backupOnlySessions(main, backupRoot) : new Map<string, never>();
  const chats = (main.prepare("SELECT id, provider, provider_session_id, history_file FROM chats WHERE origin = 'user' AND delete_requested_at IS NULL AND history_file IS NOT NULL ORDER BY updated_at DESC")
    .all() as Array<{ id: number; provider: Provider; provider_session_id: string | null; history_file: string }>).filter((chat) => !backups.has(sessionKey(chat.provider, chat.provider_session_id ?? "")));
  // 백업은 채팅 번호와 겹치지 않게 음수 번호로 색인한다(#405).
  const keep = new Set([...backups.values()].map((backup) => backup.id));
  for (const { id } of index.prepare("SELECT id FROM backups").all() as Array<{ id: string }>) if (!keep.has(id)) index.prepare("DELETE FROM backups WHERE id = ?").run(id);
  const backupKey = (id: string): number => {
    index.prepare("INSERT OR IGNORE INTO backups(id) VALUES (?)").run(id);
    return -(index.prepare("SELECT key FROM backups WHERE id = ?").get(id) as { key: number }).key;
  };
  const sources: SearchSource[] = [
    ...chats.map((chat): SearchSource => ({ key: chat.id, file: () => currentRolloutFile(chat.history_file), read: (file) => byId.get(chat.provider)?.parseHistoryFile(file) })),
    ...[...backups.values()].map((backup): SearchSource => ({ key: backupKey(backup.id), file: () => path.join(backupRoot, backup.id, "session.jsonl"), read: () => {
      const adapter = byId.get(backup.provider);
      return adapter && readBackupHistory(backupRoot, backup, adapter);
    } })),
  ];
  const wanted = new Set(sources.map((source) => source.key));
  for (const { chat_id: chatId } of index.prepare("SELECT chat_id FROM chats").all() as Array<{ chat_id: number }>) if (!wanted.has(chatId)) removeChatFromIndex(index, chatId);
  const seen = index.prepare("SELECT file, size, mtime FROM chats WHERE chat_id = ?");
  let updated = 0; let failed = 0; let skipped = 0;
  for (const source of sources) {
    try {
      const file = source.file();
      const stat = fs.statSync(file);
      const previous = seen.get(source.key) as { file: string; size: number; mtime: number } | undefined;
      if (previous && previous.file === file && previous.size === stat.size && previous.mtime === stat.mtimeMs) continue;
      // 앞에서 읽은 큰 기록이 메모리에 쌓이지 않게 비우고 시작한다.
      if (stat.size > LARGE_FILE) globalThis.gc?.();
      if (stat.size * MEMORY_PER_BYTE > availableMemory()) { skipped += 1; continue; }
      const session = source.read(file);
      // 대화가 없는 기록도 적어 두어 바뀌기 전에는 다시 읽지 않는다.
      indexChat(index, source.key, file, stat, session?.messages ?? []);
      if (!session) continue;
      updated += 1;
    } catch {
      failed += 1;
    }
  }
  return { chats: updated, failed, skipped };
}
