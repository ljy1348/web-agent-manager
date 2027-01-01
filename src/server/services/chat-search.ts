import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Provider } from "../../shared/types";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { openSearchDatabase, type SearchDatabase } from "./chat-search-index";
import { normalizeSearchText, searchExpression, searchSnippet, searchTerms } from "./chat-search-text";
import { clearBackupReads, visibleConversations, type VisibleConversation } from "./session-backup-list";

const log = createLogger("chat-search");
const MAX_MATCHES = 300;
const MAX_CHATS = 30;
const HITS_PER_CHAT = 3;
// 검색할 때 이보다 오래된 색인이면 바뀐 대화를 다시 읽는다.
const REFRESH_AFTER_MS = 60_000;

export interface SearchHit { messageId: string; role: "user" | "assistant"; createdAt: string; snippet: string }
// 백업으로만 남아 채팅 행이 없으면 chatId가 null이다.
export interface SearchResult { chatId: number | null; title: string; provider: Provider; projectId: number | null; projectName: string; updatedAt: string; titleMatch: boolean; count: number; hits: SearchHit[]; backup?: { id: string; backedUpAt: string }; earlierAccount?: string }
export interface SearchResponse { terms: string[]; results: SearchResult[]; truncated: boolean; indexing: boolean; indexedAt: string | null }

// 지난 대화 내용에서 글을 찾는다. 색인은 별도 파일이고 원본은 공급자의 대화 기록이다(#162).
export class ChatSearchService {
  private index?: SearchDatabase;
  private worker?: ChildProcess;
  // 색인하는 사이에 또 청하면 끝난 뒤 한 번 더 돈다.
  private again = false;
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
    clearBackupReads(this.backupRoot);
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

  private open(): SearchDatabase { return this.index ??= openSearchDatabase(path.join(this.dataDir, "chat-search.sqlite"), 200); }

  // 다른 프로세스가 색인을 쓰는 중이라 열지 못하면 null이다. 다음 검색이나 갱신 때 다시 연다.
  private openIfFree(): SearchDatabase | null {
    try { return this.open(); } catch (error) { if (/^SQLITE_(?:BUSY|LOCKED)/.test((error as { code?: string }).code ?? "")) return null; throw error; }
  }

  // 색인 프로세스를 하나만 띄운다. 방금 돌았으면 그대로 둔다. 채팅을 지운 뒤에도 불러 지운 글을 색인에서 뺀다.
  refresh(minimumAgeMs = 0): void {
    if (this.closed || Date.now() - this.startedAt < minimumAgeMs) return;
    if (this.worker) { this.again ||= !minimumAgeMs; return; }
    // 먼저 열어 두어 파일 권한과 형식을 서버가 정한다.
    if (!this.openIfFree()) return;
    this.startedAt = Date.now();
    const source = fileURLToPath(import.meta.url);
    const file = source.endsWith(".ts") ? path.join(path.dirname(source), "chat-search-worker.ts") : path.join(this.rootDir, "dist/server/src/server/services/chat-search-worker.js");
    // 비밀번호와 토큰이 든 환경변수는 넘기지 않는다. 공급자 기록 위치를 정하는 값만 준다.
    const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot", "USERPROFILE", "LANG", "CODEX_HOME", "CLAUDE_CONFIG_DIR"].flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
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
      clearBackupReads(this.backupRoot);
      if (code && !this.closed) log.warn("index_failed", { code, detail: detail.trim() });
      if (this.again) { this.again = false; this.refresh(); }
    });
  }

  // 글을 찾는다. backups는 백업을 되돌릴 수 있는 사람이 청할 때만 켠다. 끄면 백업으로만 보이는 대화를 뺀다.
  search(query: string, options: { projectId?: number | null; backups?: boolean } = {}): SearchResponse {
    const terms = searchTerms(query);
    this.refresh(REFRESH_AFTER_MS);
    const state = { terms, indexing: Boolean(this.worker), indexedAt: this.indexedAt };
    if (!terms.length) return { ...state, results: [], truncated: false };
    // 색인에 글이 남아 있어도 지금 보이는 대화만 찾는다.
    const visible = new Map([...visibleConversations(this.database, this.backupRoot, this.isHidden)].filter(([, item]) =>
      (options.backups || !item.backup) && (!options.projectId || item.projectId === options.projectId)));
    const index = this.openIfFree(); if (!index) return { ...state, indexing: true, results: [], truncated: false };
    const rows = index.prepare(`
      SELECT c.session, m.message_id, m.role, m.created_at, m.text FROM grams JOIN messages m ON m.id = grams.rowid JOIN chats c ON c.chat_id = m.chat_id
      WHERE grams MATCH ? AND c.session IN (SELECT value FROM json_each(?)) ORDER BY m.created_at DESC LIMIT ?
    `).all(searchExpression(terms), JSON.stringify([...visible.keys()]), MAX_MATCHES + 1) as Array<{ session: string; message_id: string; role: "user" | "assistant"; created_at: string; text: string }>;
    const results = new Map<string, SearchResult>();
    const entry = (item: VisibleConversation): SearchResult => {
      const found = results.get(item.key) ?? { chatId: item.chatId, title: item.title || "제목 없음", provider: item.provider, projectId: item.projectId, projectName: item.projectName, updatedAt: item.updatedAt, titleMatch: false, count: 0, hits: [], ...(item.backup ? { backup: { id: item.backup.id, backedUpAt: item.backup.backedUpAt } } : {}), ...(item.earlierAccount === undefined ? {} : { earlierAccount: item.earlierAccount }) };
      results.set(item.key, found);
      return found;
    };
    for (const row of rows.slice(0, MAX_MATCHES)) {
      // 조각만 이어지고 실제 글은 다른 경우(낱말 끝과 다음 낱말 처음)를 뺀다.
      const text = normalizeSearchText(row.text);
      if (!terms.every((term) => text.includes(term))) continue;
      const found = entry(visible.get(row.session)!);
      found.count += 1;
      if (found.hits.length < HITS_PER_CHAT) found.hits.push({ messageId: row.message_id, role: row.role, createdAt: row.created_at, snippet: searchSnippet(row.text, terms) });
    }
    // 앞 계정의 대화는 제목이 지금 채팅과 같아 글이 맞을 때만 보인다.
    for (const item of visible.values()) if (item.earlierAccount === undefined && terms.every((term) => normalizeSearchText(item.title ?? "").includes(term))) entry(item).titleMatch = true;
    const ordered = [...results.values()].sort((left, right) => Number(right.titleMatch) - Number(left.titleMatch) || (right.hits[0]?.createdAt ?? "").localeCompare(left.hits[0]?.createdAt ?? ""));
    return { ...state, results: ordered.slice(0, MAX_CHATS), truncated: rows.length > MAX_MATCHES || ordered.length > MAX_CHATS };
  }
}
