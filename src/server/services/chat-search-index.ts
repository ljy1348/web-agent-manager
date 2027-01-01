import { hostAvailableMemory } from "../core/server-capacity";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { currentRolloutFile } from "../providers/codex-rollout-file";
import type { HistoryMessage, ProviderAdapter } from "../providers/provider";
import { EXCLUDED_KINDS, messageText } from "./chat-continuation";
import { searchGrams } from "./chat-search-text";
import { readBackupHistory, visibleConversations, type VisibleConversation } from "./session-backup-list";

// 저장 방식이 바뀌면 올린다. 색인은 언제든 대화 기록에서 다시 만들 수 있어 옛것은 버린다.
// 2: Grok 글에 색인한 때가 아니라 보낸 때를 적는다(#359).
// 3: 채팅 번호 대신 대화(공급자:세션)로 구분한다. 2에서는 글을 그대로 두고 이름만 붙인다(#405).
const SCHEMA_VERSION = 3;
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
      if (version === 2) database.exec(`BEGIN IMMEDIATE; ALTER TABLE chats ADD COLUMN session TEXT; DROP TABLE IF EXISTS backups; PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`);
      else if (version && version !== SCHEMA_VERSION) throw new Error("색인 형식이 다릅니다.");
      database.exec(`
        CREATE TABLE IF NOT EXISTS chats (chat_id INTEGER PRIMARY KEY, session TEXT, file TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, count INTEGER NOT NULL, last_id TEXT);
        CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, text TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS chats_session ON chats(session);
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
  } catch (error) {
    // 다른 프로세스가 쓰는 중이라 열지 못한 것은 손상이 아니다. 지우면 모든 대화를 다시 읽어야 한다(#405).
    if (/^SQLITE_(?:BUSY|LOCKED)/.test((error as { code?: string }).code ?? "")) throw error;
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
    return open();
  }
}

function removeMessages(database: SearchDatabase, chatId: number, fromId = 0): void {
  database.prepare("DELETE FROM grams WHERE rowid IN (SELECT id FROM messages WHERE chat_id = ? AND id >= ?)").run(chatId, fromId);
  database.prepare("DELETE FROM messages WHERE chat_id = ? AND id >= ?").run(chatId, fromId);
}

// 보이지 않게 된 대화의 글을 색인에서 뺀다. 채팅 번호로만 적힌 옛 색인에는 대화 이름을 붙여 다시 읽지 않게 한다.
function matchIndex(database: SearchDatabase, visible: Map<string, VisibleConversation>): void {
  const byChat = new Map([...visible.values()].map((item) => [item.chatId, item.key]));
  const rename = database.prepare("UPDATE chats SET session = ? WHERE chat_id = ?");
  const remove = database.prepare("DELETE FROM chats WHERE chat_id = ?");
  database.transaction(() => {
    for (const { chat_id: chatId, session } of database.prepare("SELECT chat_id, session FROM chats").all() as Array<{ chat_id: number; session: string | null }>) {
      const key = session ?? byChat.get(chatId);
      if (!key || !visible.has(key)) { removeMessages(database, chatId); remove.run(chatId); }
      else if (!session) rename.run(key, chatId);
    }
  })();
}

// 사용자의 글과 답변만 찾는다. 도구 출력까지 넣으면 색인이 커지고 결과가 로그로 뒤덮인다.
function searchable(messages: HistoryMessage[]): Array<{ id: string; role: string; createdAt: string; text: string }> {
  return messages.flatMap((message) => {
    if ((message.role !== "user" && message.role !== "assistant") || EXCLUDED_KINDS.has(message.kind)) return [];
    const text = messageText(message).slice(0, MAX_TEXT);
    return text ? [{ id: message.id, role: message.role, createdAt: message.createdAt, text }] : [];
  });
}

// 대화 하나를 색인한다. 대부분은 끝에 글이 늘기만 하므로 마지막으로 넣은 글부터 다시 넣는다.
function indexConversation(database: SearchDatabase, key: string, file: string, stat: { size: number; mtimeMs: number }, messages: HistoryMessage[]): void {
  const rows = searchable(messages);
  database.transaction(() => {
    database.prepare("INSERT OR IGNORE INTO chats(session, file, size, mtime, count) VALUES (?, '', 0, 0, 0)").run(key);
    const { chat_id: chatId, count, last_id: lastId } = database.prepare("SELECT chat_id, count, last_id FROM chats WHERE session = ?").get(key) as { chat_id: number; count: number; last_id: string | null };
    const append = count > 0 && rows[count - 1]?.id === lastId;
    removeMessages(database, chatId, append ? (database.prepare("SELECT MAX(id) AS id FROM messages WHERE chat_id = ?").get(chatId) as { id: number }).id : 0);
    const insert = database.prepare("INSERT INTO messages(chat_id, message_id, role, created_at, text) VALUES (?, ?, ?, ?, ?)");
    const grams = database.prepare("INSERT INTO grams(rowid, body) VALUES (?, ?)");
    for (const row of rows.slice(append ? count - 1 : 0)) grams.run(insert.run(chatId, row.id, row.role, row.createdAt, row.text).lastInsertRowid, searchGrams(row.text));
    database.prepare("UPDATE chats SET file = ?, size = ?, mtime = ?, count = ?, last_id = ? WHERE chat_id = ?").run(file, stat.size, stat.mtimeMs, rows.length, rows.at(-1)?.id ?? null, chatId);
  })();
}

// 바뀐 대화만 다시 읽어 색인하고, 보이지 않는 대화는 뺀다. 읽지 못한 기록은 건너뛰고 다음에 다시 시도한다.
// 메모리가 모자라 서버까지 멈추지 않게, 남은 메모리로 읽기 어려운 큰 기록은 이번에는 넘긴다.
export function updateSearchIndex(main: Database.Database, index: SearchDatabase, adapters: ProviderAdapter[], availableMemory: () => number = hostAvailableMemory, backupRoot = ""): { chats: number; failed: number; skipped: number } {
  const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const visible = visibleConversations(main, backupRoot);
  matchIndex(index, visible);
  const seen = index.prepare("SELECT file, size, mtime FROM chats WHERE session = ?");
  let updated = 0; let failed = 0; let skipped = 0;
  for (const { key, provider, historyFile, backup } of visible.values()) {
    if (!backup && !historyFile) continue;
    try {
      const file = backup ? path.join(backupRoot, backup.id, "session.jsonl") : currentRolloutFile(historyFile!);
      const stat = fs.statSync(file);
      const previous = seen.get(key) as { file: string; size: number; mtime: number } | undefined;
      if (previous && previous.file === file && previous.size === stat.size && previous.mtime === stat.mtimeMs) continue;
      // 앞에서 읽은 큰 기록이 메모리에 쌓이지 않게 비우고 시작한다.
      if (stat.size > LARGE_FILE) globalThis.gc?.();
      if (stat.size * MEMORY_PER_BYTE > availableMemory()) { skipped += 1; continue; }
      const adapter = byId.get(provider);
      const session = adapter && (backup ? readBackupHistory(backupRoot, backup, adapter) : adapter.parseHistoryFile(file));
      // 대화가 없는 기록도 적어 두어 바뀌기 전에는 다시 읽지 않는다.
      indexConversation(index, key, file, stat, session?.messages ?? []);
      if (!session) continue;
      updated += 1;
    } catch {
      failed += 1;
    }
  }
  return { chats: updated, failed, skipped };
}
