import crypto from "node:crypto";
import fs from "node:fs";
import Database from "better-sqlite3";
import { createLogger } from "../core/logger";
import type { HistoryMessage, HistorySession } from "../providers/provider";
import { historyReaderFingerprint } from "./history-file-states";
import { TextError } from "../core/text-error";

const log = createLogger("history-messages");
// 저장 방식이 바뀌면 올린다.
const FORMAT = 1;
// 화면과 동기화가 늘 보는 최근 글은 본문까지 메모리에 둔다.
const RECENT_MESSAGES = 200;
// 대화 하나가 쓰는 행 번호 구간. 번호만으로 순서대로 이어 읽는다.
const ROWS = 2 ** 24;
const TAIL_BYTES = 4096;
// 방금 버린 대화를 아직 읽고 있을 수 있어 잠시 뒤에 지운다.
const PURGE_AFTER_MS = 60_000;

export interface FilePosition { mtimeMs: number; size: number; tail: string }
export interface StoredSession extends FilePosition { document: number; session: HistorySession }

const CONTENT: PropertyDescriptor = { enumerable: true, configurable: true, get(this: StoredMessage) { return StoredMessage.read(this); } };

// 본문은 DB에 두고 읽을 때 꺼내는 글. 펼치거나 JSON으로 바꾸면 보통 글과 똑같이 본문이 들어간다.
class StoredMessage implements HistoryMessage {
  declare id: string;
  declare role: HistoryMessage["role"];
  declare kind: string;
  declare createdAt: string;
  declare readonly content: string;
  #store: HistoryMessageStore;
  #row: number;

  constructor(store: HistoryMessageStore, row: number, meta: Omit<HistoryMessage, "content">) {
    this.#store = store;
    this.#row = row;
    Object.assign(this, meta);
    Object.defineProperty(this, "content", CONTENT);
  }

  static read(message: StoredMessage): string { return message.#store.content(message.#row); }
  static is(message: HistoryMessage): boolean { return #store in message; }
}

// 본문을 메모리에 들고 있지 않은 글인지.
export function isStoredMessage(message: HistoryMessage): boolean { return StoredMessage.is(message); }

// 읽은 자리 바로 앞 내용의 지문. 달라졌으면 파일이 이어 써진 것이 아니라 고쳐진 것이다.
export function historyTail(file: string, size: number): string {
  const descriptor = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(descriptor, buffer, 0, buffer.length, size - buffer.length);
    return crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16);
  } finally {
    fs.closeSync(descriptor);
  }
}

function metaOf({ content: _content, ...meta }: HistoryMessage): Omit<HistoryMessage, "content"> { return meta; }

// 큰 대화의 본문을 보관하는 사본(#210). 원본은 CLI가 쓰는 기록 파일이라 언제든 지우고 다시 만들 수 있다.
// 한 번이라도 읽거나 쓰지 못하면 사본을 버리고, 그 뒤로는 사본 없이 동작한다.
export class HistoryMessageStore {
  private database: Database.Database | null = null;
  private readonly statements = new Map<string, Database.Statement>();
  private purgeTimer?: NodeJS.Timeout;

  constructor(private readonly file: string, private readonly reader = historyReaderFingerprint()) {
    try {
      this.database = this.open();
    } catch {
      this.removeFiles();
      try { this.database = this.open(); } catch (error) { this.fail(error); }
    }
  }

  get available(): boolean { return this.database !== null; }

  // 형식이나 기록을 읽는 코드가 다르면 던져서 새로 만들게 한다.
  private open(): Database.Database {
    const database = new Database(this.file);
    try {
      fs.chmodSync(this.file, 0o600);
      database.pragma("journal_mode = WAL");
      database.pragma("synchronous = NORMAL");
      database.pragma("journal_size_limit = 16777216");
      database.exec(`
        CREATE TABLE IF NOT EXISTS info (version TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS documents (id INTEGER PRIMARY KEY AUTOINCREMENT, file TEXT UNIQUE, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, tail TEXT NOT NULL, session TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, meta TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS contents (id INTEGER PRIMARY KEY, text TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      `);
      const version = `${FORMAT}:${this.reader}`;
      const known = database.prepare("SELECT version FROM info").pluck().get() as string | undefined;
      if (known !== undefined && known !== version) throw new Error("다른 버전이 만든 사본입니다.");
      if (known === undefined) database.prepare("INSERT INTO info(version) VALUES (?)").run(version);
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private removeFiles(): void {
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${this.file}${suffix}`, { force: true });
  }

  private fail(error: unknown): void {
    log.warn("disabled", { error: error instanceof Error ? error.message : String(error) });
    this.close();
    try { this.removeFiles(); } catch { /* 지우지 못해도 다음에 켤 때 다시 확인한다. */ }
  }

  private sql(text: string): Database.Statement {
    if (!this.database) throw new Error("대화 사본을 쓸 수 없습니다.");
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, statement = this.database.prepare(text));
    return statement;
  }

  // 사본에 문제가 생겨도 대화는 기록 파일에서 읽을 수 있으므로 오류를 넘기지 않는다.
  private attempt<T>(work: () => T): T | null {
    if (!this.database) return null;
    try { return work(); } catch (error) { this.fail(error); return null; }
  }

  // 글 하나의 본문. 사본이 깨졌으면 빈 글로 보이지 않게 오류를 내고, 다음 조회부터는 기록 파일을 읽는다.
  content(row: number): string {
    const text = this.attempt(() => {
      const found = this.sql("SELECT text FROM contents WHERE id = ?").pluck().get(row) as string | undefined;
      if (found === undefined) throw new Error("사본에 글이 없습니다.");
      return found;
    });
    if (text === null) throw new TextError("대화를 다시 읽어야 합니다. 잠시 후 다시 시도해주세요.");
    return text;
  }

  load(file: string): StoredSession | null {
    return this.attempt(() => {
      const row = this.sql("SELECT id, mtime_ms AS mtimeMs, size, tail, session FROM documents WHERE file = ?").get(file) as (FilePosition & { id: number; session: string }) | undefined;
      if (!row) return null;
      const range = [row.id * ROWS, (row.id + 1) * ROWS];
      const list = <T>(table: string, column: string): T[] =>
        JSON.parse(`[${(this.sql(`SELECT ${column} FROM ${table} WHERE id >= ? AND id < ? ORDER BY id`).pluck().all(...range) as string[]).join(",")}]`) as T[];
      const metas = list<Omit<HistoryMessage, "content">>("messages", "meta");
      const recent = metas.length - RECENT_MESSAGES;
      const messages = metas.map((meta, index): HistoryMessage => index < recent
        ? new StoredMessage(this, range[0]! + index, meta) : { ...meta, content: this.content(range[0]! + index) });
      return { document: row.id, mtimeMs: row.mtimeMs, size: row.size, tail: row.tail, session: { ...JSON.parse(row.session) as HistorySession, messages, tokenEvents: list("events", "value") } };
    });
  }

  // 달라진 글만 적고, 오래된 글의 본문을 메모리에서 내려놓는다. previous는 같은 파일을 직전에 저장한 결과다.
  save(file: string, position: FilePosition, session: HistorySession, previous?: { document: number; session: HistorySession }): number | null {
    return this.attempt(() => this.database!.transaction(() => {
      const events = session.tokenEvents ?? [];
      const { messages, tokenEvents: _events, ...rest } = session;
      const base = previous && previous.session.messages.length <= messages.length ? previous : undefined;
      let document = base?.document ?? 0;
      const values = [position.mtimeMs, position.size, position.tail, JSON.stringify(rest)];
      if (base) this.sql("UPDATE documents SET mtime_ms = ?, size = ?, tail = ?, session = ? WHERE id = ?").run(...values, document);
      else {
        this.forget(file);
        document = Number(this.sql("INSERT INTO documents(mtime_ms, size, tail, session, file) VALUES (?, ?, ?, ?, ?)").run(...values, file).lastInsertRowid);
      }
      const start = document * ROWS;
      const known = base?.session.messages ?? [];
      messages.forEach((message, index) => {
        if (message === known[index]) return;
        this.sql("INSERT OR REPLACE INTO messages(id, meta) VALUES (?, ?)").run(start + index, JSON.stringify(metaOf(message)));
        // 이미 적은 글은 토큰 합계만 바뀐다. 본문은 그대로다.
        if (index >= known.length) this.sql("INSERT INTO contents(id, text) VALUES (?, ?)").run(start + index, message.content);
      });
      const knownEvents = base?.session.tokenEvents ?? [];
      events.forEach((event, index) => {
        if (event !== knownEvents[index]) this.sql("INSERT OR REPLACE INTO events(id, value) VALUES (?, ?)").run(start + index, JSON.stringify(event));
      });
      for (let index = messages.length - RECENT_MESSAGES - 1; index >= 0; index -= 1) {
        const message = messages[index]!;
        if (!StoredMessage.is(message)) messages[index] = new StoredMessage(this, start + index, metaOf(message));
      }
      return document;
    })());
  }

  // 지웠거나 새로 읽은 대화의 사본을 찾지 못하게 하고 곧 지운다.
  forget(file: string): void {
    this.attempt(() => {
      if (this.sql("UPDATE documents SET file = NULL WHERE file = ?").run(file).changes) this.schedulePurge();
    });
  }

  // 켤 때 한 번, 원본이 없어진 대화의 사본을 지운다.
  prune(): void {
    this.attempt(() => {
      for (const file of this.sql("SELECT file FROM documents WHERE file IS NOT NULL").pluck().all() as string[]) if (!fs.existsSync(file)) this.forget(file);
      this.purge();
    });
  }

  private schedulePurge(): void {
    this.purgeTimer ??= setTimeout(() => this.purge(), PURGE_AFTER_MS).unref();
  }

  private purge(): void {
    clearTimeout(this.purgeTimer);
    this.purgeTimer = undefined;
    this.attempt(() => this.database!.transaction(() => {
      for (const id of this.sql("SELECT id FROM documents WHERE file IS NULL").pluck().all() as number[]) {
        for (const table of ["messages", "contents", "events"]) this.sql(`DELETE FROM ${table} WHERE id >= ? AND id < ?`).run(id * ROWS, (id + 1) * ROWS);
        this.sql("DELETE FROM documents WHERE id = ?").run(id);
      }
    })());
  }

  close(): void {
    clearTimeout(this.purgeTimer);
    this.purgeTimer = undefined;
    this.statements.clear();
    this.database?.close();
    this.database = null;
  }
}
