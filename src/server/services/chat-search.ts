import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Provider } from "../../shared/types";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { openSearchDatabase, removeChatFromIndex, type SearchDatabase } from "./chat-search-index";
import { normalizeSearchText, searchExpression, searchSnippet, searchTerms } from "./chat-search-text";
import { backupOnlySessions, sessionKey } from "./session-backup-list";

const log = createLogger("chat-search");
const MAX_MATCHES = 300;
const MAX_CHATS = 30;
const HITS_PER_CHAT = 3;
// 검색할 때 이보다 오래된 색인이면 바뀐 대화를 다시 읽는다.
const REFRESH_AFTER_MS = 60_000;

export interface SearchHit { messageId: string; role: "user" | "assistant"; createdAt: string; snippet: string }
export interface SearchResult { chatId: number; title: string; provider: Provider; projectId: number; projectName: string; updatedAt: string; titleMatch: boolean; count: number; hits: SearchHit[]; backup?: { id: string; backedUpAt: string } }
export interface SearchResponse { terms: string[]; results: SearchResult[]; truncated: boolean; indexing: boolean; indexedAt: string | null }

interface ChatRow { history_file: string | null; id: number; title: string | null; provider: Provider; project_id: number; project_name: string; updated_at: string; provider_session_id?: string | null; backup?: { id: string; backedUpAt: string } }

// 지난 대화 내용에서 글을 찾는다. 색인은 별도 파일이고 원본은 공급자의 대화 기록이다(#162).
export class ChatSearchService {
  private index?: SearchDatabase;
  private worker?: ChildProcess;
  private startedAt = 0;
  private indexedAt: string | null = null;
  private readonly timers: NodeJS.Timeout[] = [];
  private closed = false;

  constructor(private readonly database: AppDatabase, private readonly dataDir: string, private readonly rootDir: string,
    // 채팅 목록에서 숨기는 기록은 검색에서도 뺀다.
    private readonly isHidden: (provider: Provider, historyFile: string) => boolean = () => false,
  ) {}

  // 서버가 바쁜 시작 직후를 피해 한 번, 그 뒤로는 30분마다 바뀐 대화를 색인한다.
  start(): void {
    this.timers.push(setTimeout(() => this.refresh(), 3 * 60_000), setInterval(() => this.refresh(), 30 * 60_000));
    for (const timer of this.timers) timer.unref();
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.worker?.kill();
    this.index?.close();
    this.index = undefined;
  }

  private get backupRoot(): string { return path.join(this.dataDir, "session-backups"); }

  // 백업으로만 남은 대화를 채팅과 같은 모양으로 바꾼다. 색인한 뒤에 나오고, 백업을 지우면 바로 빠진다(#405).
  private backupRows(backups: ReturnType<typeof backupOnlySessions>, projectId: number | null): ChatRow[] {
    const keys = new Map((this.open().prepare("SELECT id, key FROM backups").all() as Array<{ id: string; key: number }>).map((row) => [row.id, -row.key]));
    const projects = new Map((this.database.prepare("SELECT id, name, path FROM projects").all() as Array<{ id: number; name: string; path: string }>).map((project) => [project.path, project]));
    return [...backups.values()].flatMap((backup) => {
      const key = keys.get(backup.id); const project = projects.get(backup.projectPath);
      if (key === undefined || (projectId !== null && project?.id !== projectId)) return [];
      return [{ history_file: null, id: key, title: backup.title, provider: backup.provider, project_id: project?.id ?? 0, project_name: project?.name ?? backup.projectName ?? path.basename(backup.projectPath), updated_at: backup.updatedAt, backup: { id: backup.id, backedUpAt: backup.backedUpAt } }];
    });
  }

  private open(): SearchDatabase { return this.index ??= openSearchDatabase(path.join(this.dataDir, "chat-search.sqlite"), 200); }

  // 색인 프로세스를 하나만 띄운다. 이미 돌고 있거나 방금 끝났으면 그대로 둔다.
  refresh(minimumAgeMs = 0): void {
    if (this.closed || this.worker || Date.now() - this.startedAt < minimumAgeMs) return;
    this.startedAt = Date.now();
    const source = fileURLToPath(import.meta.url);
    const file = source.endsWith(".ts") ? path.join(path.dirname(source), "chat-search-worker.ts") : path.join(this.rootDir, "dist/server/src/server/services/chat-search-worker.js");
    // 비밀번호와 토큰이 든 환경변수는 넘기지 않는다. 공급자 기록 위치를 정하는 값만 준다.
    const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot", "USERPROFILE", "LANG", "CODEX_HOME", "CLAUDE_CONFIG_DIR"].flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
    // 먼저 열어 두어 파일 권한과 형식을 서버가 정한다.
    this.open();
    const worker = fork(file, [this.database.name, path.join(this.dataDir, "chat-search.sqlite"), this.backupRoot], { env, execArgv: ["--expose-gc", ...(file.endsWith(".ts") ? ["--import", "tsx"] : [])], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    this.worker = worker;
    let detail = "";
    worker.stderr?.on("data", (chunk) => { detail = `${detail}${chunk}`.slice(-1_000); });
    worker.on("message", (result: { chats: number; failed: number; skipped: number }) => {
      this.indexedAt = new Date().toISOString();
      if (result.chats || result.failed || result.skipped) log.info("indexed", { ...result, ms: Date.now() - this.startedAt });
    });
    worker.on("error", (error) => { detail ||= error.message; });
    worker.once("close", (code) => {
      if (this.worker === worker) this.worker = undefined;
      if (code && !this.closed) log.warn("index_failed", { code, detail: detail.trim() });
    });
  }

  // 지운 채팅의 글을 색인에서도 없앤다. 색인 중이라 잠겨 있으면 다음 색인이 없는 채팅을 정리한다.
  forget(chatId: number): void {
    try { removeChatFromIndex(this.open(), chatId); } catch (error) { log.info("forget_delayed", { chatId, error: String(error) }); }
  }

  search(query: string, options: { projectId?: number | null; backups?: boolean } = {}): SearchResponse {
    const terms = searchTerms(query);
    this.refresh(REFRESH_AFTER_MS);
    const state = { terms, indexing: Boolean(this.worker), indexedAt: this.indexedAt };
    if (!terms.length) return { ...state, results: [], truncated: false };
    const backups = options.backups ? backupOnlySessions(this.database, this.backupRoot) : null;
    // 지웠거나 숨긴 채팅이 나오지 않게 지금 있는 채팅으로만 거른다.
    const chats = new Map([...(this.database.prepare(`
      SELECT c.history_file, c.provider_session_id, c.id, c.title, c.provider, c.project_id, p.name AS project_name, c.updated_at FROM chats c JOIN projects p ON p.id = c.project_id
      WHERE c.origin = 'user' AND p.active = 1 AND c.delete_requested_at IS NULL AND (? IS NULL OR c.project_id = ?)
    `).all(options.projectId ?? null, options.projectId ?? null) as ChatRow[]).filter((chat) => !chat.history_file || !this.isHidden(chat.provider, chat.history_file))
      // 원본이 없는 채팅은 열어도 비어 있으므로 되돌릴 수 있는 백업을 대신 보여준다.
      .filter((chat) => !backups?.has(sessionKey(chat.provider, chat.provider_session_id ?? ""))), ...(backups ? this.backupRows(backups, options.projectId ?? null) : [])].map((chat) => [chat.id, chat]));
    const rows = this.open().prepare(`
      SELECT m.chat_id, m.message_id, m.role, m.created_at, m.text FROM grams JOIN messages m ON m.id = grams.rowid
      WHERE grams MATCH ? AND m.chat_id IN (SELECT value FROM json_each(?)) ORDER BY m.created_at DESC LIMIT ?
    `).all(searchExpression(terms), JSON.stringify([...chats.keys()]), MAX_MATCHES + 1) as Array<{ chat_id: number; message_id: string; role: "user" | "assistant"; created_at: string; text: string }>;
    const results = new Map<number, SearchResult>();
    const entry = (chat: ChatRow): SearchResult => {
      const found = results.get(chat.id) ?? { chatId: chat.id, title: chat.title || "제목 없음", provider: chat.provider, projectId: chat.project_id, projectName: chat.project_name, updatedAt: chat.updated_at, titleMatch: false, count: 0, hits: [], ...(chat.backup ? { backup: chat.backup } : {}) };
      results.set(chat.id, found);
      return found;
    };
    for (const row of rows.slice(0, MAX_MATCHES)) {
      // 조각만 이어지고 실제 글은 다른 경우(낱말 끝과 다음 낱말 처음)를 뺀다.
      const text = normalizeSearchText(row.text);
      if (!terms.every((term) => text.includes(term))) continue;
      const found = entry(chats.get(row.chat_id)!);
      found.count += 1;
      if (found.hits.length < HITS_PER_CHAT) found.hits.push({ messageId: row.message_id, role: row.role, createdAt: row.created_at, snippet: searchSnippet(row.text, terms) });
    }
    for (const chat of chats.values()) if (terms.every((term) => normalizeSearchText(chat.title ?? "").includes(term))) entry(chat).titleMatch = true;
    const ordered = [...results.values()].sort((left, right) => Number(right.titleMatch) - Number(left.titleMatch) || (right.hits[0]?.createdAt ?? "").localeCompare(left.hits[0]?.createdAt ?? ""));
    return { ...state, results: ordered.slice(0, MAX_CHATS), truncated: rows.length > MAX_MATCHES || ordered.length > MAX_CHATS };
  }
}
