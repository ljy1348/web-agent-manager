import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import type { HistoryMessage, ProviderAdapter } from "../src/server/providers/provider";
import { ChatSearchService } from "../src/server/services/chat-search";
import { openSearchDatabase, updateSearchIndex } from "../src/server/services/chat-search-index";
import { searchExpression, searchGrams, searchSnippet, searchTerms } from "../src/server/services/chat-search-text";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-search-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
  main.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?), (2, '다른 일', ?)").run(root, path.join(root, "b"));
  const index = openSearchDatabase(path.join(root, "chat-search.sqlite"));
  const service = new ChatSearchService(main, root, root);
  vi.spyOn(service, "refresh").mockImplementation(() => undefined);
  cleanups.push(() => { service.close(); index.close(); main.close(); });
  const histories = new Map<string, HistoryMessage[]>();
  const parse = vi.fn((file: string) => { const messages = histories.get(file); if (!messages) throw new Error("깨진 기록"); return { messages }; });
  const adapters = ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, parseHistoryFile: parse })) as unknown as ProviderAdapter[];
  let clock = 0;
  const write = (id: number, contents: Array<[HistoryMessage["role"], string, string?]>): void => {
    const file = path.join(root, `${id}.jsonl`);
    histories.set(file, contents.map(([role, content, kind], order) => ({ id: `m${order}`, role, kind: kind ?? "message", content, createdAt: `2026-12-${String(10 + id)}T00:00:${String(order).padStart(2, "0")}.000Z` })));
    fs.writeFileSync(file, "x".repeat(++clock));
  };
  const chat = (id: number, provider: string, title: string, contents: Array<[HistoryMessage["role"], string, string?]>, extra: { project?: number; origin?: string } = {}): void => {
    main.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, origin) VALUES (?, ?, ?, ?, 'stopped', ?, ?, ?)").run(id, extra.project ?? 1, provider, `t${id}`, title, path.join(root, `${id}.jsonl`), extra.origin ?? "user");
    write(id, contents);
  };
  // 색인에 남아 있는 그 채팅의 글 수
  const stored = (id: number): number => (index.prepare("SELECT COUNT(*) AS n FROM messages JOIN chats USING (chat_id) WHERE session = ?").get(`chat:${id}`) as { n: number }).n;
  return { root, main, index, service, adapters, parse, chat, write, stored, update: () => updateSearchIndex(main, index, adapters) };
}

describe("지난 대화 검색 (#162)", () => {
  it("두 글자 한국어, 영문 대소문자, 문장부호를 부분 일치로 찾고 도구 출력은 뺀다", () => {
    const { chat, service, update } = setup();
    chat(1, "claude", "첫 채팅", [["user", "운영배포를 해줘"], ["assistant", "Nginx.conf를 고쳤습니다\n[도구: Bash]\n비밀출력값"], ["tool", "도구결과", "tool_result"]]);
    chat(2, "codex", "둘째", [["user", "배포"], ["assistant", "이슈 #162 확인"]]);
    chat(3, "grok", "셋째", [["user", "로그 확인"]]);
    chat(4, "antigravity", "넷째", [["assistant", "NGINX 설정"]]);
    expect(update()).toEqual({ chats: 4, failed: 0, skipped: 0 });
    const ids = (query: string): Array<number | null> => service.search(query).results.map((item) => item.chatId).sort();
    expect(ids("배포")).toEqual([1, 2]);
    expect(ids("nginx")).toEqual([1, 4]);
    expect(ids("nginx.conf")).toEqual([1]);
    expect(ids("#162")).toEqual([2]);
    expect(ids("배포 해줘")).toEqual([1]);
    expect(ids("비밀출력값")).toEqual([]);
    expect(ids("도구결과")).toEqual([]);
    expect(ids("배")).toEqual([]);
    expect(ids("\" OR 1")).toEqual([]);
    // 자모로 나뉜 글자(맥에서 복사한 글)로도 찾는다.
    expect(ids("배포".normalize("NFD"))).toEqual([1, 2]);
    expect(service.search("배포").results.find((item) => item.chatId === 1)).toMatchObject({ projectName: "demo", count: 1, hits: [{ messageId: "m0", role: "user", snippet: "운영배포를 해줘" }] });
  });

  it("낱말 끝과 다음 낱말 처음이 이어져 보이는 글은 결과에서 뺀다", () => {
    const { chat, service, update } = setup();
    chat(1, "claude", "a", [["user", "이것은 테스 스트라이크"]]);
    update();
    expect(service.search("테스트").results).toEqual([]);
  });

  it("바뀐 대화만 다시 읽고, 늘어난 글과 고쳐진 마지막 글과 되감은 기록을 반영한다", () => {
    const { chat, write, service, update, parse, stored } = setup();
    chat(1, "claude", "a", [["user", "사과"], ["assistant", "바나"]]);
    chat(2, "codex", "b", [["user", "포도"]]);
    update(); update();
    expect(parse).toHaveBeenCalledTimes(2);
    write(1, [["user", "사과"], ["assistant", "바나나 완성"], ["user", "수박"]]);
    expect(update()).toEqual({ chats: 1, failed: 0, skipped: 0 });
    expect(service.search("바나나").results).toHaveLength(1);
    expect(service.search("수박").results).toHaveLength(1);
    expect(stored(1)).toBe(3);
    write(1, [["user", "사과"]]);
    update();
    expect(service.search("수박").results).toEqual([]);
    expect(stored(1)).toBe(1);
  });

  it("지운 채팅은 바로 빠지고 색인에서도 사라지며, 위임 채팅은 넣지 않는다", () => {
    const { chat, main, service, update, index, stored } = setup();
    chat(1, "claude", "a", [["user", "비밀 계획"]]);
    chat(2, "codex", "b", [["user", "비밀 계획"]], { origin: "delegation" });
    chat(3, "codex", "c", [["user", "비밀 계획"]], { project: 2 });
    update();
    expect(service.search("계획").results.map((item) => item.chatId)).toEqual([3, 1]);
    expect(service.search("계획", { projectId: 1 }).results.map((item) => item.chatId)).toEqual([1]);
    main.prepare("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP WHERE id = 1").run();
    expect(service.search("계획").results.map((item) => item.chatId)).toEqual([3]);
    update();
    expect(stored(1)).toBe(0);
    main.prepare("DELETE FROM chats WHERE id = 3").run();
    update();
    expect(index.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
  });

  it("제목이 맞는 채팅을 먼저 보여주고, 읽지 못한 기록이 있어도 나머지를 색인한다", () => {
    const { root, chat, main, service, update } = setup();
    chat(5, "claude", "평범한 제목", [["user", "결제 오류"]]);
    chat(1, "claude", "결제 정리", [["user", "안녕하세요"]]);
    main.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file) VALUES (9, 1, 'codex', 't9', 'stopped', 'x', ?)").run(path.join(root, "broken.jsonl"));
    fs.writeFileSync(path.join(root, "broken.jsonl"), "x");
    expect(update()).toEqual({ chats: 2, failed: 1, skipped: 0 });
    expect(service.search("결제").results.map((item) => [item.chatId, item.titleMatch])).toEqual([[1, true], [5, false]]);
  });

  it("대화가 없는 기록은 바뀌기 전까지 다시 읽지 않는다", () => {
    const { main, index, chat, parse } = setup();
    chat(1, "grok", "a", [["user", "아무 글"]]);
    parse.mockReturnValue(null as never);
    const adapters = [{ id: "grok", parseHistoryFile: parse }] as unknown as ProviderAdapter[];
    updateSearchIndex(main, index, adapters); updateSearchIndex(main, index, adapters);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("남은 메모리로 읽기 어려운 기록은 넘기고 여유가 생기면 색인한다", () => {
    const { main, index, adapters, chat, service, parse } = setup();
    chat(1, "claude", "a", [["user", "커다란 기록"]]);
    expect(updateSearchIndex(main, index, adapters, () => 1)).toEqual({ chats: 0, failed: 0, skipped: 1 });
    expect(parse).not.toHaveBeenCalled();
    expect(updateSearchIndex(main, index, adapters, () => 1e9)).toEqual({ chats: 1, failed: 0, skipped: 0 });
    expect(service.search("커다란").results).toHaveLength(1);
  });

  it("목록에서 숨기는 기록은 검색에서도 뺀다", () => {
    const { root, main, chat, update } = setup();
    chat(1, "claude", "숨긴 채팅", [["user", "자동 요약"]]);
    chat(2, "codex", "보이는 채팅", [["user", "자동 요약"]]);
    update();
    const service = new ChatSearchService(main, root, root, (provider) => provider === "claude");
    vi.spyOn(service, "refresh").mockImplementation(() => undefined);
    cleanups.push(() => service.close());
    expect(service.search("요약").results.map((item) => item.chatId)).toEqual([2]);
    expect(service.search("숨긴").results).toEqual([]);
  });

  it("채팅 번호로 적힌 앞 버전의 색인은 기록을 다시 읽지 않고 이어 쓴다 (#405)", () => {
    const { root, main, adapters, parse, chat } = setup();
    chat(7, "codex", "a", [["user", "예전 색인"]]); chat(8, "claude", "b", [["user", "지운 채팅"]]);
    main.prepare("UPDATE chats SET provider_session_id = 's7' WHERE id = 7").run();
    // 버전 2가 만든 색인. 채팅 번호가 행 번호이고, 백업은 음수 번호로 적었다.
    const file = path.join(root, "old.sqlite"); const old = new Database(file); const seen = fs.statSync(path.join(root, "7.jsonl"));
    old.exec(`CREATE TABLE chats (chat_id INTEGER PRIMARY KEY, file TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, count INTEGER NOT NULL, last_id TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE backups (key INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE); INSERT INTO backups(id) VALUES ('b');
      CREATE VIRTUAL TABLE grams USING fts5(body, content='', contentless_delete=1, tokenize='ascii'); PRAGMA user_version = 2`);
    for (const [id, text] of [[7, "예전 색인"], [8, "지운 채팅"], [-1, "예전 백업"]] as const) {
      old.prepare("INSERT INTO chats VALUES (?, ?, ?, ?, 1, 'm0')").run(id, path.join(root, `${id}.jsonl`), seen.size, seen.mtimeMs);
      old.prepare("INSERT INTO grams(rowid, body) VALUES (?, ?)").run(old.prepare("INSERT INTO messages(chat_id, message_id, role, created_at, text) VALUES (?, 'm0', 'user', '2026-12-17', ?)").run(id, text).lastInsertRowid, searchGrams(text));
    }
    old.close(); main.prepare("DELETE FROM chats WHERE id = 8").run();
    const index = openSearchDatabase(file); cleanups.push(() => index.close());
    expect(updateSearchIndex(main, index, adapters)).toEqual({ chats: 0, failed: 0, skipped: 0 });
    expect(parse).not.toHaveBeenCalled();
    expect(index.prepare("SELECT session, text FROM messages JOIN chats USING (chat_id)").all()).toEqual([{ session: "codex:s7", text: "예전 색인" }]);
  });

  it("형식이 다르거나 깨진 색인은 버리고 새로 만들며, 다른 사용자가 읽지 못하게 한다", () => {
    const { root } = setup();
    const file = path.join(root, "other.sqlite");
    fs.writeFileSync(file, "깨진 파일".repeat(500));
    const database = openSearchDatabase(file);
    expect(database.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    database.close();
  });

  it("다른 프로세스가 쓰는 중이라 열지 못한 색인은 지우지 않는다 (#405)", () => {
    const { root } = setup(); const file = path.join(root, "busy.sqlite"); const writer = new Database(file); writer.exec("CREATE TABLE chats (chat_id INTEGER PRIMARY KEY, file TEXT); INSERT INTO chats VALUES (1, 'a'); PRAGMA user_version = 2; PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
    expect(() => openSearchDatabase(file, 50)).toThrow(/locked/); writer.exec("COMMIT"); expect(writer.prepare("SELECT COUNT(*) FROM chats").pluck().get()).toBe(1); writer.close();
    const index = openSearchDatabase(file, 50); expect(index.prepare("SELECT chat_id FROM chats").pluck().all()).toEqual([1]); index.close();
  });

  it("찾은 곳 주변을 잘라 보여준다", () => {
    const snippet = searchSnippet(`${"앞 ".repeat(200)}찾는말${" 뒤".repeat(200)}`, ["찾는말"], 80);
    expect(snippet).toContain("찾는말");
    expect(snippet.startsWith("…") && snippet.endsWith("…")).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(82);
    expect(searchGrams("a 가나다")).toBe(searchExpression(searchTerms("가나다")).replaceAll("\"", ""));
  });

  it("별도 프로세스가 실제 Claude 기록을 색인한다", async () => {
    const { root, main } = setup();
    const file = path.join(root, "session.jsonl");
    fs.writeFileSync(file, [
      { type: "user", uuid: "u1", sessionId: "s", cwd: root, timestamp: "2026-12-24T00:00:00.000Z", message: { role: "user", content: "로그인 화면 고쳐줘" } },
      { type: "assistant", uuid: "a1", sessionId: "s", cwd: root, timestamp: "2026-12-24T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "고쳤습니다" }] } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    main.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file) VALUES (1, 1, 'claude', 't1', 'stopped', 'x', ?)").run(file);
    const service = new ChatSearchService(main, root, root);
    cleanups.push(() => service.close());
    service.refresh();
    await vi.waitFor(() => { const found = service.search("로그인"); expect(found.indexing).toBe(false); expect(found.results).toHaveLength(1); }, { timeout: 20_000, interval: 100 });
    expect(service.search("고쳤습").results[0]!.hits[0]).toMatchObject({ messageId: expect.any(String), role: "assistant" });
    // 색인하는 사이에 채팅을 지웠으면 끝난 뒤 한 번 더 돌아 지운 글을 뺀다.
    const count = new Database(path.join(root, "chat-search.sqlite"), { readonly: true }); cleanups.push(() => count.close());
    fs.appendFileSync(file, "\n"); service.refresh();
    main.prepare("DELETE FROM chats").run(); service.refresh();
    await vi.waitFor(() => { expect(service.search("로그인").indexing).toBe(false); expect(count.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 }); }, { timeout: 20_000, interval: 100 });
  }, 60_000);
});
