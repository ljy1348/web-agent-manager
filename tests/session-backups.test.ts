import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { AppConfig } from "../src/server/core/config";
import type { Provider } from "../src/shared/types";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { CodexAdapter } from "../src/server/providers/codex";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { GrokAdapter } from "../src/server/providers/grok";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ChatSearchService } from "../src/server/services/chat-search";
import { openSearchDatabase, updateSearchIndex } from "../src/server/services/chat-search-index";
import { HistoryCache } from "../src/server/services/history-cache";
import { SessionBackupService } from "../src/server/services/session-backups";
import { TokenUsageLedger } from "../src/server/services/token-usage-ledger";
import { AgentAccountService } from "../src/server/services/agent-accounts";

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

// 테스트용 앱 설정과 SQLite DB를 만든다.
function createHarness(): { config: AppConfig; database: AppDatabase; projectPath: string; dataDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-backup-"));
  const dataDir = path.join(root, "data");
  const projectPath = path.join(root, "project");
  fs.mkdirSync(projectPath, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const config: AppConfig = {
    rootDir: root,
    homeDir: root,
    dataDir,
    host: "127.0.0.1",
    port: 0,
    publicUrl: "http://127.0.0.1:0",
    allowedRoots: [root],
    sessionTtlHours: 1,
    runtimeEnabled: false,
    slack: {},
    ntfy: { serverUrl: "https://ntfy.sh" },
  };
  const database = openDatabase(config);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'tester', 'hash', 'admin')").run();
  cleanup.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { config, database, projectPath, dataDir };
}

// 실제 파서를 쓰되 historyRoot만 테스트 폴더로 바꾼 어댑터를 만든다.
function testAdapter(base: ProviderAdapter, historyRoot: string): ProviderAdapter {
  const wrongProcessHomeRoot = path.join(historyRoot, "wrong-process-home");
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === "historyRoot") return wrongProcessHomeRoot;
      if (property === "historyRootFor") return () => historyRoot;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ProviderAdapter;
}

// 공급자별 세션 백업 서비스와 DB 레코드를 준비한다.
function prepareService(provider: Provider, separate = false) {
  const { config, database, projectPath, dataDir } = createHarness();
  const historyBase = fs.mkdtempSync(path.join(os.tmpdir(), `web-agent-manager-${provider}-history-`));
  cleanup.push(() => fs.rmSync(historyBase, { recursive: true, force: true }));
  const accounts = new AgentAccountService(config, database);
  const account = separate ? accounts.create(provider, "first") : accounts.defaultAccount(provider);
  const base = { codex: () => new CodexAdapter(), claude: () => new ClaudeAdapter("", {}), grok: () => new GrokAdapter({}), antigravity: () => new AntigravityAdapter() }[provider]();
  const historyRoot = separate ? base.historyRootFor(account.config_dir) : path.join(historyBase, "brain");
  fs.mkdirSync(historyRoot, { recursive: true });
  const adapter: ProviderAdapter = separate ? base : testAdapter(base, historyRoot);
  const historyCache = new HistoryCache();
  const tokenUsage = new TokenUsageLedger(database);
  const service = new SessionBackupService(config, database, [adapter], historyCache, accounts, tokenUsage);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('project', ?, 'manual')").run(projectPath);
  const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(projectPath) as { id: number };
  return { dataDir, database, projectPath, historyRoot, historyCache, service, tokenUsage, projectId: project.id, adapter, accounts, account };
}

// Codex JSONL fixture를 작성한다.
function writeCodexHistory(historyRoot: string, cwd: string): string {
  const dir = path.join(historyRoot, "2026", "07", "07");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "rollout.jsonl");
  const lines = [
    { type: "session_meta", payload: { id: "codex-session-1", cwd }, timestamp: "2026-07-07T00:00:00.000Z" },
    { type: "turn_context", payload: { model: "gpt-5.5", effort: "high" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "코덱스 백업 테스트" }] }, timestamp: "2026-07-07T00:00:01.000Z" },
    { type: "response_item", payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "복원 가능합니다." }] }, timestamp: "2026-07-07T00:00:02.000Z" },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 25, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 } } }, timestamp: "2026-07-07T00:00:03.000Z" },
  ];
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return file;
}

// agy의 대화 파일을 만든다. 새 컴퓨터의 대화 목록(conversation_summaries.db)에는 없으므로 작업 폴더는 이 파일에서 읽는다.
function openAgyConversation(target: string, cwd: string): Database.Database {
  const file = new Database(target); file.pragma("journal_mode = WAL");
  file.exec("CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (text TEXT); INSERT INTO steps VALUES ('처음'); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)");
  const uri = Buffer.from(pathToFileURL(cwd).href); const size = [...(uri.length < 128 ? [uri.length] : [(uri.length & 0x7f) | 0x80, uri.length >> 7])];
  file.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.concat([Buffer.from([0x0a, 0x7f, 0x0a, ...size]), uri, Buffer.from([0x1a, 0])]));
  return file;
}

// Claude JSONL fixture를 작성한다.
function writeClaudeHistory(historyRoot: string, cwd: string): string {
  const dir = path.join(historyRoot, "project");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "claude-session-1.jsonl");
  const lines = [
    { type: "user", sessionId: "claude-session-1", cwd, message: { content: "클로드 백업 테스트" }, timestamp: "2026-07-07T00:00:00.000Z" },
    { type: "assistant", sessionId: "claude-session-1", cwd, message: { content: [{ type: "text", text: "복원 가능합니다." }], model: "claude-sonnet-5", usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 30 } }, timestamp: "2026-07-07T00:00:01.000Z" },
  ];
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return file;
}

// 백업이 저장되는 폴더.
const root = (service: SessionBackupService): string => (service as unknown as { root: string }).root;

// 채팅 DB 레코드를 생성한다.
function insertChat(database: AppDatabase, projectId: number, provider: Provider, historyFile: string, sessionId: string): number {
  const result = database.prepare(`
    INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, model)
    VALUES (?, ?, ?, ?, 'stopped', ?, ?, ?)
  `).run(projectId, provider, sessionId, `tmux_${sessionId}_${Date.now()}`, `${provider} 세션`, historyFile, provider === "codex" ? "gpt-5.5 high" : "Sonnet 5");
  return Number(result.lastInsertRowid);
}

const PROVIDERS = ["claude", "codex", "grok", "antigravity"] as const;

// 백업의 설명 파일을 고친다. undefined를 주면 그 항목이 빠진다.
function editMetadata(root: string, id: string, change: Record<string, unknown>): void {
  const file = path.join(root, id, "metadata.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...change }));
}

// 백업과 대화 검색을 함께 준비한다. addChat은 공급자의 실제 기록 모양으로 채팅을 하나 만든다.
function prepareSearch(provider: Provider, separate = false) {
  const base = prepareService(provider, separate); const { database, projectPath, historyRoot, projectId, dataDir, adapter } = base;
  const addChat = (): { chatId: number; file: string; session: string } => {
    const id = "0c000000-0000-4000-8000-000000000001"; let file = ""; let session = id;
    if (provider === "claude") { file = writeClaudeHistory(historyRoot, projectPath); session = "claude-session-1"; }
    if (provider === "codex") { file = writeCodexHistory(historyRoot, projectPath); session = "codex-session-1"; }
    if (provider === "grok") {
      file = path.join(historyRoot, encodeURIComponent(projectPath), id, "chat_history.jsonl"); fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(file), "summary.json"), JSON.stringify({ info: { id, cwd: projectPath } }));
      fs.writeFileSync(file, [{ type: "user", content: "<user_query>그록 백업 테스트</user_query>" }, { type: "assistant", content: "복원 가능합니다." }].map((line) => JSON.stringify(line)).join("\n"));
    }
    if (provider === "antigravity") {
      const conversations = path.join(path.dirname(historyRoot), "conversations"); fs.mkdirSync(conversations); openAgyConversation(path.join(conversations, `${id}.db`), projectPath).close();
      file = path.join(historyRoot, id, ".system_generated", "logs", "transcript.jsonl"); fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "백업 테스트" }, { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "복원 가능합니다." }].map((line) => JSON.stringify({ created_at: "2026-12-26T00:00:00Z", ...line })).join("\n"));
    }
    const chatId = insertChat(database, projectId, provider, file, session);
    if (separate) database.prepare("UPDATE chats SET account_id = ? WHERE id = ?").run(base.account.id, chatId);
    return { chatId, file, session };
  };
  // 다른 계정으로 옮기고 원래 대화는 앞 계정에 남긴다.
  const switchAway = (chatId: number): void => {
    const next = base.accounts.create(provider, "second");
    database.prepare(`INSERT INTO chat_account_sessions(chat_id, account_id, provider, provider_session_id, history_file)
      SELECT id, account_id, provider, provider_session_id, history_file FROM chats WHERE id = ?`).run(chatId);
    database.prepare("UPDATE chats SET account_id = ?, provider_session_id = NULL, history_file = NULL WHERE id = ?").run(next.id, chatId);
  };
  const backupsRoot = path.join(dataDir, "session-backups"); const index = openSearchDatabase(path.join(dataDir, "chat-search.sqlite")); const search = new ChatSearchService(database, dataDir, projectPath);
  vi.spyOn(search, "refresh").mockImplementation(() => undefined); cleanup.push(() => { search.close(); index.close(); });
  const update = (reader: ProviderAdapter = adapter) => updateSearchIndex(database, index, [reader], () => 1e9, backupsRoot);
  const find = (backups = true) => search.search("복원 가능", { backups }).results;
  return { ...base, search, update, find, addChat, switchAway, backupsRoot };
}

describe("세션 백업/삭제/복원", () => {
  it.each(["claude", "codex", "grok"] as const)("%s 앞 계정의 대화는 원본이 있으면 가진 채팅을 열고, 없을 때만 새 채팅으로 복원한다 (#435)", (provider) => {
    const { service, addChat, switchAway, projectId, account, database } = prepareSearch(provider, true);
    const { chatId, file, session } = addChat();
    const backup = service.backupChat(chatId, 1);
    switchAway(chatId);
    expect.soft(service.listProjectBackups(projectId)[0].chatExists).toBe(true);
    // 새 채팅을 만들면 그 채팅이 대화를 가져가, 계정을 되돌려도 이어 갈 수 없다.
    expect(service.restoreBackup(backup.id, 1)).toMatchObject({ chat: { id: chatId }, resumable: true }); expect(service.sessionIds(chatId)).toEqual([session]); expect(database.prepare("SELECT COUNT(*) FROM chats").pluck().get()).toBe(1);
    fs.rmSync(file);
    const restored = service.restoreBackup(backup.id, 1).chat;
    expect(restored.id).not.toBe(chatId);
    expect.soft(restored).toMatchObject({ account_id: account.id }); expect.soft(fs.realpathSync(String(restored.history_file))).toBe(fs.realpathSync(file));
    expect.soft(service.sessionIds(chatId)).toEqual([]);
    service.deleteChat(chatId, 1);
    expect(fs.existsSync(file)).toBe(true);
    expect(database.prepare("SELECT id FROM chats WHERE provider_session_id = ?").pluck().get(session)).toBe(restored.id);
  });

  it.each(["claude", "codex", "grok"] as const)("%s 계정을 지우기 전에, 다른 계정으로 옮긴 채팅이 남겨 둔 대화를 백업하고 못 하면 지우지 않는다 (#435)", (provider) => {
    const { service, addChat, switchAway, accounts, account, database, projectId, update, find } = prepareSearch(provider, true);
    const { chatId, file, session } = addChat(); switchAway(chatId); expect([accounts.chatCount(account.id), accounts.savedConversationCount(account.id)]).toEqual([0, 1]);
    const backUp = (id: number): void => service.backupAccountConversations(id, 1);
    const broken = vi.spyOn(service as any, "backupConversation").mockImplementationOnce(() => { throw new Error("디스크가 가득 찼습니다."); });
    expect(() => accounts.remove(account.id, true, backUp)).toThrow("디스크가 가득"); broken.mockRestore(); expect(accounts.get(account.id)).toBeTruthy(); expect(fs.existsSync(file)).toBe(true); expect(service.sessionIds(chatId)).toEqual([session]);
    accounts.remove(account.id, true, backUp); expect(fs.existsSync(file)).toBe(false);
    const [backup] = service.listProjectBackups(projectId); expect(backup).toMatchObject({ providerSessionId: session, chatExists: false }); update(); expect(find()).toMatchObject([{ chatId: null, backup: { id: backup.id } }]);
  });

  it.each(["claude", "codex", "grok"] as const)("%s 앞 계정의 대화는 백업이 없어도 가진 채팅으로 찾고, 어느 계정의 대화인지 알린다 (#435)", (provider) => {
    const { addChat, switchAway, account, database, update, find, search } = prepareSearch(provider, true);
    const { chatId } = addChat(); switchAway(chatId); update(); expect(find()).toMatchObject([{ chatId, earlierAccount: account.label }]); expect(find()[0]!.backup).toBeUndefined();
    database.prepare("UPDATE chats SET title = '제목으로만 찾기'").run(); expect(search.search("제목으로만").results).toMatchObject([{ chatId, titleMatch: true, hits: [] }]);
    // 채팅을 지우는 중이면 앞 계정의 대화도 나오지 않는다.
    database.exec("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP"); expect(find()).toEqual([]);
  });

  it("백업한 계정을 지운 뒤에는 기본 계정으로 되돌린다 (#435)", () => {
    const { service, addChat, accounts, account, database } = prepareSearch("claude", true);
    const { chatId } = addChat(); const backup = service.backupChat(chatId, 1); service.deleteChat(chatId, 1);
    accounts.remove(account.id, true, (id) => service.backupAccountConversations(id, 1));
    // 시험이 실제 ~/.claude에 쓰지 않게, 기본 계정의 폴더를 임시 폴더로 바꿔 둔다.
    const base = accounts.defaultAccount("claude"); const home = path.join(path.dirname(account.config_dir!), "default");
    database.prepare("UPDATE agent_accounts SET config_dir = ? WHERE id = ?").run(home, base.id);
    const { chat } = service.restoreBackup(backup.id, 1);
    expect(chat).toMatchObject({ account_id: base.id }); expect(String(chat.history_file).startsWith(fs.realpathSync(home))).toBe(true);
  });

  it("삭제를 접수한 채팅의 이전 대화도 복원으로 빼내지 않는다 (#435)", () => {
    const { service, addChat, switchAway, database } = prepareSearch("grok", true);
    const { chatId } = addChat(); const backup = service.backupChat(chatId, 1);
    switchAway(chatId); database.exec("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP");
    expect(() => service.restoreBackup(backup.id, 1)).toThrow("삭제 중인 채팅");
    expect(service.sessionIds(chatId)).toEqual([backup.providerSessionId]);
  });

  it.each(["claude", "codex", "grok"] as const)("%s 앞 계정의 사용량은 백업과 재집계, 삭제 뒤에도 같은 계정에 남는다 (#435)", async (provider) => {
    const { service, addChat, switchAway, account, database } = prepareSearch(provider, true);
    const { chatId, file } = addChat();
    if (provider === "grok") fs.writeFileSync(path.join(path.dirname(file), "updates.jsonl"), JSON.stringify({
      timestamp: 1700000000, params: { update: { sessionUpdate: "turn_completed", prompt_id: "first", usage: { inputTokens: 10, outputTokens: 7 } } },
    }));
    switchAway(chatId); service.backupForDeletion(chatId, 1);
    // 재집계로도 살아 있는 대화를 지운 것으로 바꾸지 않는다.
    const usage = () => database.prepare("SELECT DISTINCT account_id, account_label, chat_deleted FROM token_usage_events").all();
    const row = { account_id: account.id, account_label: account.label, chat_deleted: 0 };
    expect.soft(usage()).toEqual([row]);
    await service.backfillTokenUsage(); expect.soft(usage()).toEqual([row]);
    service.deleteChat(chatId, 1); expect(usage()).toEqual([{ ...row, chat_deleted: 1 }]);
  });

  it.each(["claude", "grok", "antigravity"] as const)("%s 본문이 사라지고 딸린 파일만 남으면 백업 삭제를 보류한다 (#402)", (provider) => {
    const { service, addChat, historyRoot, database } = prepareSearch(provider);
    const { chatId, file, session } = addChat();
    const companion = provider === "antigravity" ? path.join(path.dirname(historyRoot), "conversations", session + ".db")
      : provider === "grok" ? path.join(path.dirname(file), "summary.json") : path.join(path.dirname(file), session, "result.txt");
    if (provider === "claude") { fs.mkdirSync(path.dirname(companion)); fs.writeFileSync(companion, "결과"); }
    fs.unlinkSync(file);
    expect(() => service.backupForDeletion(chatId, 1)).toThrow("딸린 파일만 남아");
    if (provider === "antigravity") {
      database.exec("UPDATE chats SET history_file = NULL");
      expect(() => service.backupForDeletion(chatId, 1)).toThrow("딸린 파일만 남아");
    }
    expect(fs.existsSync(companion)).toBe(true);
    service.deleteChat(chatId, 1);
    expect(fs.existsSync(companion)).toBe(false);
  });

  it.each(["claude", "grok", "antigravity"] as const)("%s 백업한 뒤 본문만 지워진 채 멈춘 삭제는 그 백업으로 이어서 마친다 (#402)", (provider) => {
    const { service, addChat, database, projectId } = prepareSearch(provider);
    const { chatId, file, session } = addChat();
    if (provider === "claude") { fs.mkdirSync(path.join(path.dirname(file), session)); fs.writeFileSync(path.join(path.dirname(file), session, "result.txt"), "결과"); }
    // 백업한 시각이 딸린 파일의 시각보다 뒤여야 한다.
    const old = new Date(Date.now() - 60_000);
    for (const item of [file, path.join(path.dirname(file), "summary.json"), path.join(path.dirname(file), session, "result.txt"), path.resolve(path.dirname(file), "../../../../conversations", `${session}.db`)]) if (fs.existsSync(item)) fs.utimesSync(item, old, old);
    const backup = service.backupForDeletion(chatId, 1)!;
    fs.unlinkSync(file);
    expect(service.backupForDeletion(chatId, 1)?.id).toBe(backup.id);
    service.deleteChat(chatId, 1);
    expect(database.prepare("SELECT 1 FROM chats").get()).toBeUndefined();
    expect(service.listProjectBackups(projectId).map((item) => item.id)).toEqual([backup.id]);
    expect(service.restoreBackup(backup.id, 1).resumable).toBe(true);
  });

  it("분기만 하고 쓰지 않은 agy 대화는 본문이 없어도 앞부분까지 백업하고 되돌린다 (#402)", () => {
    const { database, projectPath, historyRoot, service, projectId, adapter } = prepareService("antigravity"); const base = path.dirname(historyRoot);
    const [source, fork] = [1, 2].map((n) => `1a000000-0000-4000-8000-00000000000${n}`) as [string, string];
    const conversation = (id: string): string => path.join(base, "conversations", `${id}.db`); const transcript = (id: string): string => path.join(historyRoot, id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.join(base, "conversations")); fs.mkdirSync(path.dirname(transcript(source)), { recursive: true });
    fs.writeFileSync(transcript(source), JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n분기 전 질문\n</USER_REQUEST>", created_at: "2026-12-26T00:00:00Z" }));
    openAgyConversation(conversation(source), projectPath).close();
    const file = openAgyConversation(conversation(fork), projectPath);
    file.prepare("INSERT INTO parent_references VALUES (0, ?)").run(Buffer.concat([Buffer.from([0x10, 1, 0x32, source.length]), Buffer.from(source)])); file.close();
    const sourceChat = insertChat(database, projectId, "antigravity", transcript(source), source); const forkChat = insertChat(database, projectId, "antigravity", null as never, fork);
    // 원본 채팅은 이미 지웠고, 분기가 앞부분을 이어 써서 파일만 남아 있다. 분기를 지우면 그 파일까지 사라진다.
    service.deleteChat(sourceChat, 1);
    const backup = service.backupForDeletion(forkChat, 1)!;
    service.deleteChat(forkChat, 1);
    expect([conversation(source), transcript(source), conversation(fork)].map((item) => fs.existsSync(item))).toEqual([false, false, false]);
    const restored = service.restoreBackup(backup.id, 1);
    expect(restored.resumable).toBe(true);
    expect([transcript(fork), conversation(fork), transcript(source)].map((item) => fs.existsSync(item))).toEqual([false, true, true]);
    expect(adapter.readUnwrittenHistory!(transcript(fork))!.messages.map((message) => message.content)).toEqual(["분기 전 질문"]);
  });

  it.each(PROVIDERS)("%s 기록도 딸린 데이터도 없는 채팅은 백업을 골라도 지울 수 있다 (#402)", (provider) => {
    const { service, database, projectId, historyRoot } = prepareService(provider);
    const id = "empty";
    const file = provider === "grok" ? path.join(historyRoot, id, "chat_history.jsonl") : path.join(historyRoot, id + ".jsonl");
    fs.mkdirSync(path.join(historyRoot, id));
    const chatId = insertChat(database, projectId, provider, file, id);
    expect(service.backupForDeletion(chatId, 1)).toBeNull();
    service.deleteChat(chatId, 1);
    expect(database.prepare("SELECT 1 FROM chats").get()).toBeUndefined();
  });

  it("Grok 본문이 같아도 딸린 파일이 바뀌면 삭제 전에 새로 백업한다 (#402)", () => {
    const { service, addChat, backupsRoot } = prepareSearch("grok");
    const { chatId, file } = addChat(); fs.utimesSync(file, new Date(0), new Date(0));
    service.backupChat(chatId, 1);
    fs.writeFileSync(path.join(path.dirname(file), "updates.jsonl"), "새 내용");
    const backup = service.backupForDeletion(chatId, 1)!;
    expect(fs.readFileSync(path.join(backupsRoot, backup.id, "companions", path.basename(path.dirname(file)), "updates.jsonl"), "utf8")).toBe("새 내용");
  });

  it("Codex JSONL 세션을 백업하고 삭제한 뒤 복원한다", async () => {
    const { database, projectPath, historyRoot, historyCache, service, tokenUsage, projectId, adapter } = prepareService("codex");
    const historyFile = writeCodexHistory(historyRoot, projectPath);
    const chatId = insertChat(database, projectId, "codex", historyFile, "codex-session-1");

    const backup = service.backupChat(chatId, 1);
    expect(backup.provider).toBe("codex");
    expect(service.listProjectBackups(projectId)).toHaveLength(1);

    service.deleteChat(chatId, 1);
    expect(fs.existsSync(historyFile)).toBe(false);
    expect(database.prepare("SELECT id FROM chats WHERE id = ?").get(chatId)).toBeUndefined();
    const deletedUsage = tokenUsage.aggregate({ groupBy: "chat", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(deletedUsage.rows[0]).toMatchObject({ label: "codex 세션", totalTokens: 120, deleted: true });
    // 기능 도입 전 삭제를 흉내 내 원장을 비운 뒤에도 남아 있는 백업에서 다시 수집해야 한다.
    database.prepare("DELETE FROM token_usage_events").run();
    expect(await service.backfillTokenUsage()).toBe(1);
    const backfilledUsage = tokenUsage.aggregate({ groupBy: "chat", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(backfilledUsage.rows[0]).toMatchObject({ label: "codex 세션", totalTokens: 120, deleted: true });

    const restored = service.restoreBackup(backup.id, 1);
    expect(restored.chat.provider).toBe("codex");
    expect(restored.chat.provider_session_id).toBe("codex-session-1");
    const restoredSession = historyCache.get(adapter, String(restored.chat.history_file));
    expect(restoredSession?.messages.map((message) => message.content)).toContain("코덱스 백업 테스트");
  });

  it("이름을 바꾼 계정의 삭제된 채팅 기록은 백업에 적힌 예전 이름으로 되돌아가지 않는다 (#134)", async () => {
    const { database, projectPath, historyRoot, service, projectId } = prepareService("codex");
    const account = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'codex' AND is_default = 1").get() as { id: number };
    database.prepare("UPDATE agent_accounts SET label = '예전 이름' WHERE id = ?").run(account.id);
    const chatId = insertChat(database, projectId, "codex", writeCodexHistory(historyRoot, projectPath), "codex-session-1");
    database.prepare("UPDATE chats SET account_id = ? WHERE id = ?").run(account.id, chatId);
    service.backupChat(chatId, 1);
    service.deleteChat(chatId, 1);
    const labels = () => database.prepare("SELECT DISTINCT account_label FROM token_usage_events").all();
    expect(labels()).toEqual([{ account_label: "예전 이름" }]);
    database.prepare("UPDATE agent_accounts SET label = '새 이름' WHERE id = ?").run(account.id);
    expect(await service.backfillTokenUsage()).toBe(1);
    expect(labels()).toEqual([{ account_label: "새 이름" }]);
  });

  it("이미 합친 백업은 서버를 다시 켜도 읽지 않고, 내용이 바뀌면 다시 읽는다 (#205)", async () => {
    const { database, projectPath, historyRoot, service, projectId, adapter } = prepareService("codex");
    const chatId = insertChat(database, projectId, "codex", writeCodexHistory(historyRoot, projectPath), "codex-session-1");
    const backup = service.backupChat(chatId, 1);
    service.deleteChat(chatId, 1);
    let reads = 0; const parse = adapter.parseHistoryFile.bind(adapter);
    adapter.parseHistoryFile = (file) => { reads += 1; return parse(file); };
    expect([await service.backfillTokenUsage(), await service.backfillTokenUsage(), reads]).toEqual([1, 0, 1]);
    const file = path.join(root(service), backup.id, "session.jsonl"); const later = new Date(Date.now() + 60_000);
    fs.utimesSync(file, later, later);
    expect([await service.backfillTokenUsage(), reads]).toEqual([1, 2]);
    service.deleteBackup(backup.id, 1);
    expect(database.prepare("SELECT COUNT(*) AS count FROM backup_usage_files").get()).toEqual({ count: 0 });
  });

  it("프로젝트 없는 채팅은 복원한 뒤에도 전용 폴더에서 이어진다 (#104)", () => {
    const { database, projectPath, historyRoot, service, projectId } = prepareService("claude");
    const workspace = path.join(projectPath, "2026-12-22", "chat-1-abc");
    fs.mkdirSync(workspace, { recursive: true });
    database.prepare("UPDATE projects SET projectless = 1 WHERE id = ?").run(projectId);
    const chatId = insertChat(database, projectId, "claude", writeClaudeHistory(historyRoot, workspace), "claude-session-1");
    database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(workspace, chatId);
    const backup = service.backupChat(chatId, 1);
    service.deleteChat(chatId, 1);
    expect(service.restoreBackup(backup.id, 1).chat).toMatchObject({ project_id: projectId, worktree_path: workspace });
  });

  it("Claude JSONL 세션을 백업하고 삭제한 뒤 복원한다", () => {
    const { database, projectPath, historyRoot, historyCache, service, projectId, adapter } = prepareService("claude");
    const historyFile = writeClaudeHistory(historyRoot, projectPath);
    const chatId = insertChat(database, projectId, "claude", historyFile, "claude-session-1");

    const backup = service.backupChat(chatId, 1);
    expect(backup.provider).toBe("claude");
    expect(service.listProjectBackups(projectId)[0].chatExists).toBe(true);

    service.deleteChat(chatId, 1);
    expect(fs.existsSync(historyFile)).toBe(false);
    expect(database.prepare("SELECT id FROM chats WHERE id = ?").get(chatId)).toBeUndefined();

    const restored = service.restoreBackup(backup.id, 1);
    expect(restored.chat.provider).toBe("claude");
    expect(restored.chat.provider_session_id).toBe("claude-session-1");
    const restoredSession = historyCache.get(adapter, String(restored.chat.history_file));
    expect(restoredSession?.messages.map((message) => message.content)).toContain("클로드 백업 테스트");
  });

  // 기록 파일만 백업하면 글은 보여도 CLI가 앞 대화를 잇지 못했다(#247).
  it("읽기 전용으로 좁힌 채팅은 복원한 뒤에도 읽기 전용이고, 설정을 적지 않은 예전 백업이면 알린다", () => {
    const { database, projectPath, historyRoot, service, projectId, dataDir } = prepareService("codex");
    const chatId = insertChat(database, projectId, "codex", writeCodexHistory(historyRoot, projectPath), "codex-session-1");
    const readOnly = JSON.stringify({ taskKind: "analysis", permissions: { sandbox: "read-only" } });
    database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = ?").run(readOnly, chatId);
    const backup = service.backupChat(chatId, 1);
    // 기록을 다시 찾아 제한 없이 등록된 채팅 위에 복원해도 제한이 돌아온다.
    database.prepare("UPDATE chats SET preset_config_json = NULL WHERE id = ?").run(chatId);
    expect(service.restoreBackup(backup.id, 1)).toMatchObject({ permissionsUnknown: false, chat: { id: chatId, preset_config_json: readOnly } });
    service.deleteChat(chatId, 1);
    const restored = service.restoreBackup(backup.id, 1);
    expect(restored).toMatchObject({ permissionsUnknown: false, chat: { preset_config_json: readOnly } });

    service.deleteChat(Number(restored.chat.id), 1);
    const file = path.join(dataDir, "session-backups", backup.id, "metadata.json"); const { presetConfig: _config, ...old } = JSON.parse(fs.readFileSync(file, "utf8")); fs.writeFileSync(file, JSON.stringify(old));
    expect(service.restoreBackup(backup.id, 1)).toMatchObject({ permissionsUnknown: true, chat: { preset_config_json: null } });
  });

  it("Grok은 세션 폴더까지 백업해 새 컴퓨터에서도 이어진다", () => {
    const { database, projectPath, historyRoot, service, projectId, dataDir } = prepareService("grok");
    const id = "0a000000-0000-4000-8000-000000000001"; const folder = path.join(historyRoot, encodeURIComponent(projectPath), id);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "summary.json"), JSON.stringify({ info: { id, cwd: projectPath } }));
    fs.writeFileSync(path.join(folder, "chat_history.jsonl"), JSON.stringify({ type: "user", content: "<user_query>외울 낱말 고래</user_query>" }));
    fs.writeFileSync(path.join(folder, "updates.jsonl"), "맥락"); fs.writeFileSync(path.join(folder, "updates.jsonl.lock"), "");
    const chatId = insertChat(database, projectId, "grok", path.join(folder, "chat_history.jsonl"), id);
    const backup = service.backupChat(chatId, 1);
    service.deleteChat(chatId, 1);
    // 지우면 세션 폴더도 남지 않고, 되살리면 돌아온다(#402).
    expect(fs.existsSync(folder)).toBe(false);

    expect(service.restoreBackup(backup.id, 1)).toMatchObject({ resumable: true, chat: { provider_session_id: id } });
    expect(fs.readdirSync(folder).sort()).toEqual(["chat_history.jsonl", "summary.json", "updates.jsonl"]);

    // 세션 폴더 없이 만든 예전 백업은 다른 컴퓨터에서 되살릴 수 없는 이유를 알린다.
    fs.rmSync(folder, { recursive: true }); fs.rmSync(path.join(dataDir, "session-backups", backup.id, "companions"), { recursive: true });
    expect(() => service.restoreBackup(backup.id, 1)).toThrow("예전 방식의 백업");
  });

  it("agy는 분기 전 원래 대화까지 백업하고, 남아 있는 더 새 대화는 덮어쓰지 않는다", () => {
    const { database, projectPath, historyRoot, service, projectId, dataDir } = prepareService("antigravity");
    const [source, fork] = ["0b000000-0000-4000-8000-000000000001", "0b000000-0000-4000-8000-000000000002"];
    const base = path.dirname(historyRoot); const conversation = (id: string): string => path.join(base, "conversations", `${id}.db`);
    const transcript = (id: string): string => path.join(base, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.join(base, "conversations"), { recursive: true });
    for (const id of [source, fork]) {
      fs.mkdirSync(path.dirname(transcript(id)), { recursive: true });
      fs.writeFileSync(transcript(id), JSON.stringify({ step_index: id === fork ? 2 : 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "외울 낱말 고래", created_at: "2026-12-26T00:00:00Z" }));
      const file = openAgyConversation(conversation(id), projectPath);
      if (id === fork) file.prepare("INSERT INTO parent_references VALUES (0, ?)").run(Buffer.concat([Buffer.from([0x10, 1, 0x32, source.length]), Buffer.from(source)]));
      file.close();
    }
    const chatId = insertChat(database, projectId, "antigravity", transcript(fork), fork);
    const backup = service.backupChat(chatId, 1);
    service.deleteChat(chatId, 1);
    for (const file of [conversation(source), conversation(fork), path.join(base, "brain", source)]) fs.rmSync(file, { recursive: true, force: true });
    expect(service.restoreBackup(backup.id, 1).resumable).toBe(true);
    expect(fs.existsSync(transcript(source))).toBe(true);

    const newer = new Database(conversation(source)); newer.exec("UPDATE steps SET text = '더 새 말'"); newer.close();
    service.restoreBackup(backup.id, 1);
    const read = new Database(conversation(source), { readonly: true });
    expect(read.prepare("SELECT text FROM steps").get()).toEqual({ text: "더 새 말" });
    read.close();
    // 대화 파일 없이 만든 예전 백업은 글만 되살아난다고 알린다.
    fs.rmSync(path.join(dataDir, "session-backups", backup.id, "companions"), { recursive: true });
    for (const file of [conversation(fork), path.dirname(transcript(fork))]) fs.rmSync(file, { recursive: true });
    expect(service.restoreBackup(backup.id, 1).resumable).toBe(false);
  });

  it.each(["claude", "grok", "antigravity"] as const)("%s 채팅을 지우면 그 대화의 딸린 파일만 지우고 백업에서 되살린다 (#402)", (provider) => {
    const { database, projectPath, historyRoot, service, projectId } = prepareService(provider); const base = path.dirname(historyRoot);
    const [mine, other] = ["0d000000-0000-4000-8000-000000000001", "0d000000-0000-4000-8000-000000000002"];
    // 대화마다 기록 파일과 딸린 파일을 하나씩 만든다.
    const write = (id: string): { history: string; companion: string } => {
      const [history, companion] = provider === "claude" ? [path.join(historyRoot, "project", `${id}.jsonl`), path.join(historyRoot, "project", id, "tool-results", "a.txt")]
        : provider === "grok" ? [path.join(historyRoot, encodeURIComponent(projectPath), id, "chat_history.jsonl"), path.join(historyRoot, encodeURIComponent(projectPath), id, "summary.json")]
          : [path.join(historyRoot, id, ".system_generated", "logs", "transcript.jsonl"), path.join(base, "conversations", `${id}.db`)];
      for (const file of [history, companion]) fs.mkdirSync(path.dirname(file), { recursive: true });
      if (provider === "antigravity") openAgyConversation(companion, projectPath).close(); else fs.writeFileSync(companion, provider === "grok" ? JSON.stringify({ info: { id, cwd: projectPath } }) : "결과");
      fs.writeFileSync(history, JSON.stringify(provider === "claude" ? { type: "user", sessionId: id, cwd: projectPath, message: { content: "안녕" }, timestamp: "2026-07-07T00:00:00.000Z" }
        : provider === "grok" ? { type: "user", content: "<user_query>안녕</user_query>" } : { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "안녕", created_at: "2026-12-26T00:00:00Z" }));
      return { history, companion };
    };
    const [a, b] = [write(mine), write(other)];
    const chatId = insertChat(database, projectId, provider, a.history, mine); insertChat(database, projectId, provider, b.history, other);
    const backup = service.backupChat(chatId, 1); service.deleteChat(chatId, 1);
    expect([a.history, a.companion, b.history, b.companion].map((file) => fs.existsSync(file))).toEqual([false, false, true, true]);
    service.restoreBackup(backup.id, 1);
    expect([a.history, a.companion].map((file) => fs.existsSync(file))).toEqual([true, true]);
  });

  it("agy의 분기한 대화가 남아 있으면 원본을 남기고, 분기까지 지우면 함께 지운다 (#402)", () => {
    const { database, projectPath, historyRoot, service, projectId } = prepareService("antigravity"); const base = path.dirname(historyRoot);
    const [source, fork, locked] = ["0e000000-0000-4000-8000-000000000001", "0e000000-0000-4000-8000-000000000002", "0e000000-0000-4000-8000-000000000003"];
    const conversation = (id: string): string => path.join(base, "conversations", `${id}.db`); const transcript = (id: string): string => path.join(historyRoot, id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.join(base, "conversations"));
    const chats = [source, fork].map((id) => {
      fs.mkdirSync(path.dirname(transcript(id)), { recursive: true }); fs.writeFileSync(transcript(id), JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "안녕", created_at: "2026-12-26T00:00:00Z" }));
      const file = openAgyConversation(conversation(id), projectPath);
      // agy가 형식을 바꿔 단계를 읽지 못해도 원본의 ID가 있으면 분기로 본다.
      if (id === fork) file.prepare("INSERT INTO parent_references VALUES (0, ?)").run(Buffer.concat([Buffer.from([0x0f, 0x32, source.length]), Buffer.from(source)]));
      file.close(); return insertChat(database, projectId, "antigravity", transcript(id), id);
    });
    const left = (): boolean[] => [source, fork].flatMap((id) => [fs.existsSync(conversation(id)), fs.existsSync(transcript(id))]);
    service.deleteChat(chats[0]!, 1); expect(left()).toEqual([true, true, true, true]);
    // 열 수 없는 대화가 있으면 분기인지 알 수 없어 지우지 않는다. 깨진 파일은 막지 않는다.
    fs.mkdirSync(conversation(locked)); fs.writeFileSync(path.join(base, "conversations", "broken.db"), "깨진 파일");
    service.deleteChat(chats[1]!, 1); expect(left()).toEqual([true, true, true, true]);
    fs.rmdirSync(conversation(locked));
    const last = insertChat(database, projectId, "antigravity", transcript(fork), fork); service.deleteChat(last, 1);
    expect(left()).toEqual([false, false, false, false]);
  });

  it("기록이 이미 없어도 딸린 파일을 지우고, 기록 폴더가 없거나 남긴 원본을 정리하지 못해도 채팅은 지워진다 (#402)", () => {
    const { database, projectPath, historyRoot, service, projectId } = prepareService("antigravity"); const base = path.dirname(historyRoot); const ids = [1, 2, 3, 4].map((n) => `0f000000-0000-4000-8000-00000000000${n}`); const [source, fork, partial, lost] = ids as [string, string, string, string];
    const conversation = (id: string): string => path.join(base, "conversations", `${id}.db`); const transcript = (id: string): string => path.join(historyRoot, id, ".system_generated", "logs", "transcript.jsonl"); fs.mkdirSync(path.join(base, "conversations"));
    const write = (id: string, from?: string): void => { const file = openAgyConversation(conversation(id), projectPath); if (from) file.prepare("INSERT INTO parent_references VALUES (0, ?)").run(Buffer.concat([Buffer.from([0x10, 1, 0x32, from.length]), Buffer.from(from)])); file.close(); };
    const record = (id: string): void => { fs.mkdirSync(path.dirname(transcript(id)), { recursive: true }); fs.writeFileSync(transcript(id), JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "안녕", created_at: "2026-12-26T00:00:00Z" })); };
    const gone = (chatId: number): boolean => !database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId);
    // 분기만 하고 쓰지 않은 대화는 기록이 없다. 지우면 그 파일과 남겨 둔 원본까지 사라진다.
    write(source); record(source); write(fork, source); const sourceChat = insertChat(database, projectId, "antigravity", transcript(source), source); const forkChat = insertChat(database, projectId, "antigravity", null as never, fork);
    service.deleteChat(sourceChat, 1); expect(fs.existsSync(transcript(source))).toBe(true); service.deleteChat(forkChat, 1); expect([conversation(fork), conversation(source), transcript(source)].map((file) => fs.existsSync(file))).toEqual([false, false, false]);
    // 기록만 지워진 채 실패했던 대화를 다시 지운다.
    write(partial); const partialChat = insertChat(database, projectId, "antigravity", transcript(partial), partial); service.deleteChat(partialChat, 1); expect([gone(partialChat), fs.existsSync(conversation(partial))]).toEqual([true, false]);
    // 되돌린 분기를 다시 지우면 함께 돌아온 원본도 다시 정리한다.
    write(source); record(source); write(fork, source); record(fork); const again = insertChat(database, projectId, "antigravity", transcript(fork), fork); const backup = service.backupChat(again, 1); service.deleteChat(insertChat(database, projectId, "antigravity", transcript(source), source), 1); service.deleteChat(again, 1); expect(fs.existsSync(transcript(source))).toBe(false);
    const restored = service.restoreBackup(backup.id, 1).chat as { id: number }; expect(fs.existsSync(conversation(source))).toBe(true); service.deleteChat(restored.id, 1); expect([conversation(source), transcript(source)].map((file) => fs.existsSync(file))).toEqual([false, false]);
    // 대화 폴더를 읽을 수 없으면 분기가 있는지 알 수 없어 원본을 남긴다.
    fs.rmSync(path.join(base, "conversations"), { recursive: true }); fs.writeFileSync(path.join(base, "conversations"), "폴더가 아님"); record(lost); const kept = insertChat(database, projectId, "antigravity", transcript(lost), lost); service.deleteChat(kept, 1); expect([gone(kept), fs.existsSync(transcript(lost))]).toEqual([true, true]);
    fs.rmSync(historyRoot, { recursive: true }); const last = insertChat(database, projectId, "antigravity", transcript(partial), partial); service.deleteChat(last, 1); expect(gone(last)).toBe(true); expect(database.prepare("SELECT COUNT(*) FROM audit_logs WHERE action = 'chat.delete' AND target_id = ?").pluck().get(String(last))).toBe(1);
  });

  it.each(["claude", "codex"] as const)("계정을 바꿨던 %s 채팅을 지우면 앞 계정의 대화도 백업하고 지운다 (#435)", (provider) => {
    const { database, projectPath, historyRoot, service, projectId } = prepareService(provider);
    const earlier = provider === "claude" ? writeClaudeHistory(historyRoot, projectPath) : writeCodexHistory(historyRoot, projectPath); const session = `${provider}-session-1`;
    const now = path.join(path.dirname(earlier), "now.jsonl"); fs.writeFileSync(now, fs.readFileSync(earlier, "utf8").replaceAll(session, "now-1"));
    const chatId = insertChat(database, projectId, provider, now, "now-1"); const other = Number(database.prepare("INSERT INTO agent_accounts(provider, label, slug) VALUES (?, '둘째', 'second')").run(provider).lastInsertRowid);
    database.prepare("INSERT INTO chat_account_sessions(chat_id, account_id, provider, provider_session_id, history_file) VALUES (?, ?, ?, ?, ?)").run(chatId, other, provider, session, earlier);
    expect(service.sessionIds(chatId)).toEqual([session, "now-1"]);
    expect(service.backupForDeletion(chatId, 1)).toMatchObject({ providerSessionId: "now-1" }); expect(service.listProjectBackups(projectId).map((item) => item.providerSessionId).sort()).toEqual([session, "now-1"].sort());
    service.deleteChat(chatId, 1);
    expect([earlier, now].map((file) => fs.existsSync(file))).toEqual([false, false]); expect(database.prepare("SELECT COUNT(*) FROM chat_account_sessions").pluck().get()).toBe(0);
  });

  // 네 공급자의 실제 기록 모양으로, 지운 대화를 백업에서 찾고 되돌린 뒤 같은 글로 갈 수 있는지 본다(#405).
  it.each(PROVIDERS)("지운 %s 대화를 백업에서 찾고, 되돌리면 채팅으로 나온다 (#405)", (provider) => {
    const { service, projectId, search, update, find, addChat, backupsRoot } = prepareSearch(provider);
    const { chatId, file } = addChat();
    // 같은 초에 같은 내용을 백업하면 하나로 합쳐지므로 내용을 바꾼다.
    const old = service.backupChat(chatId, 1); fs.appendFileSync(file, "\n"); const latest = service.backupChat(chatId, 1);
    for (const [backup, at] of [[old, "2026-12-01T00:00:00.000Z"], [latest, "2026-12-02T00:00:00.000Z"]] as const) editMetadata(backupsRoot, backup.id, { backedUpAt: at });
    // 원본이 있으면 채팅으로만 나온다.
    expect(update()).toEqual({ chats: 1, failed: 0, skipped: 0 }); expect(find()).toEqual([expect.objectContaining({ chatId })]); expect(find()[0]!.backup).toBeUndefined();
    const { messageId } = find()[0]!.hits[0]!;
    const asBackup = (id: string, at: string) => [expect.objectContaining({ chatId: null, backup: { id, backedUpAt: at }, projectId, provider, hits: [expect.objectContaining({ messageId })] })];
    service.deleteChat(chatId, 1);
    // 지운 직후 다시 색인하기 전에도 백업으로 나온다.
    expect(find()).toEqual(asBackup(latest.id, "2026-12-02T00:00:00.000Z"));
    expect(update()).toEqual({ chats: 1, failed: 0, skipped: 0 }); expect(update()).toEqual({ chats: 0, failed: 0, skipped: 0 });
    expect(find()).toEqual(asBackup(latest.id, "2026-12-02T00:00:00.000Z"));
    // 되돌려 열 줄 모르는 옛 화면과 되돌릴 수 없는 계정에는 주지 않는다.
    expect(find(false)).toEqual([]);
    expect(search.search("복원 가능", { backups: true, projectId: projectId + 1 }).results).toEqual([]);
    // 되돌린 직후에도 끊기지 않고 채팅으로 나온다.
    const restored = service.restoreBackup(latest.id, 1).chat as { id: number };
    const asChat = [expect.objectContaining({ chatId: restored.id, hits: [expect.objectContaining({ messageId })] })];
    expect(find()).toEqual(asChat); expect(find()[0]!.backup).toBeUndefined(); update(); expect(find()).toEqual(asChat);
    // 최신 백업만 지우면 그 전 백업으로 나오고, 모두 지우면 색인을 고치기 전에도 나오지 않는다.
    service.deleteChat(restored.id, 1); service.deleteBackup(latest.id, 1);
    expect(find()).toEqual(asBackup(old.id, "2026-12-01T00:00:00.000Z"));
    service.deleteBackup(old.id, 1); expect(find()).toEqual([]);
  });

  it.each(PROVIDERS)("원본만 없어진 %s 채팅은 백업으로 보여주되, 위임·지운 프로젝트·지우는 중이면 백업도 숨긴다 (#405)", (provider) => {
    const { database, service, projectId, update, find, addChat } = prepareSearch(provider);
    const { chatId, file } = addChat(); const backup = service.backupChat(chatId, 1);
    fs.rmSync(file); update();
    expect(find().map((item) => item.backup?.id)).toEqual([backup.id]);
    // 되돌려야 읽을 수 있으므로 되돌릴 수 없는 계정에는 빈 채팅도 백업의 글도 보여주지 않는다.
    expect(find(false)).toEqual([]);
    for (const [hide, show] of [
      ["UPDATE chats SET origin = 'delegation'", "UPDATE chats SET origin = 'user'"],
      ["UPDATE projects SET active = 0", "UPDATE projects SET active = 1"],
      ["UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP", "UPDATE chats SET delete_requested_at = NULL"],
    ] as const) {
      database.exec(hide); expect.soft(find(), hide).toEqual([]);
      update(); expect.soft(find(), hide).toEqual([]);
      database.exec(show); update(); expect(find(), show).toHaveLength(1);
    }
    // 채팅까지 지워도 지운 프로젝트의 대화는 나오지 않는다.
    database.prepare("DELETE FROM chats WHERE id = ?").run(chatId); update(); expect(find()).toHaveLength(1);
    database.prepare("UPDATE projects SET active = 0 WHERE id = ?").run(projectId); expect(find()).toEqual([]);
  });

  it("검색한 뒤에 지우기 시작한 채팅은 되돌리지 않아, 이어지는 삭제가 되돌린 기록을 지우지 않는다 (#405)", () => {
    const { database, service, addChat } = prepareSearch("claude");
    const { chatId, file } = addChat(); const backup = service.backupChat(chatId, 1); fs.rmSync(file);
    database.exec("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP");
    expect(() => service.restoreBackup(backup.id, 1)).toThrow("삭제 중인 채팅입니다."); expect(fs.existsSync(file)).toBe(false);
  });

  it("위임 채팅의 백업에는 만든 쪽을 적어 채팅을 지운 뒤에도 거르고, 적기 전의 백업은 보여준다 (#405)", () => {
    const { database, service, update, find, addChat, backupsRoot } = prepareSearch("claude");
    const { chatId } = addChat(); database.exec("UPDATE chats SET origin = 'delegation'");
    const backup = service.backupChat(chatId, 1); service.deleteChat(chatId, 1);
    update(); expect(find()).toEqual([]);
    editMetadata(backupsRoot, backup.id, { origin: undefined }); update();
    expect(find().map((item) => item.backup?.id)).toEqual([backup.id]);
  });

  it("백업 폴더가 그대로면 검색할 때마다 다시 읽지 않고, 백업이 늘거나 줄면 바로 다시 읽는다 (#405)", () => {
    const { service, update, find, addChat, backupsRoot } = prepareSearch("claude");
    const { chatId } = addChat(); const backup = service.backupChat(chatId, 1); service.deleteChat(chatId, 1); update();
    const before = new Date(Date.now() - 60_000); fs.utimesSync(backupsRoot, before, before);
    expect(find()).toHaveLength(1);
    const list = vi.spyOn(fs, "readdirSync"); const read = vi.spyOn(fs, "readFileSync"); cleanup.push(() => { list.mockRestore(); read.mockRestore(); });
    expect(find()).toHaveLength(1); expect(find()).toHaveLength(1);
    expect([...list.mock.calls, ...read.mock.calls].filter(([file]) => String(file).startsWith(backupsRoot))).toEqual([]);
    service.deleteBackup(backup.id, 1); expect(find()).toEqual([]);
  });

  it.each(["grok", "antigravity"] as const)("%s 백업을 읽는 사본은 데이터 폴더 안에 두고, 꺼지며 남은 사본은 시작할 때 지운다 (#405)", (provider) => {
    const { service, update, addChat, adapter, search, backupsRoot, dataDir } = prepareSearch(provider);
    const { chatId } = addChat(); service.backupChat(chatId, 1); service.deleteChat(chatId, 1);
    const read: string[] = []; const parse = adapter.parseHistoryFile.bind(adapter);
    const watched = new Proxy(adapter, { get: (target, property) => property === "parseHistoryFile" ? (file: string) => { read.push(file); return parse(file); } : Reflect.get(target, property) });
    expect(update(watched)).toEqual({ chats: 1, failed: 0, skipped: 0 });
    expect(read).toHaveLength(1); expect(read[0]!.startsWith(dataDir + path.sep)).toBe(true); expect(fs.existsSync(read[0]!)).toBe(false);
    const left = path.join(`${backupsRoot}-reading`, "read-left"); fs.mkdirSync(left, { recursive: true }); fs.writeFileSync(path.join(left, "chat_history.jsonl"), "개인 대화");
    search.start(); expect(fs.existsSync(left)).toBe(false);
  });

  it("백업 사본만 지우고 원본 채팅은 건드리지 않는다", () => {
    const { database, projectPath, historyRoot, service, projectId } = prepareService("codex");
    const historyFile = writeCodexHistory(historyRoot, projectPath);
    const chatId = insertChat(database, projectId, "codex", historyFile, "codex-session-1");

    const backup = service.backupChat(chatId, 1);
    expect(service.listProjectBackups(projectId)).toHaveLength(1);

    service.deleteBackup(backup.id, 1);
    expect(service.listProjectBackups(projectId)).toHaveLength(0);
    // 원본 채팅·JSONL은 그대로 남아 있어야 한다.
    expect(fs.existsSync(historyFile)).toBe(true);
    expect(database.prepare("SELECT id FROM chats WHERE id = ?").get(chatId)).toBeDefined();
  });

  it("존재하지 않는 백업을 지우려 하면 실패한다", () => {
    const { service } = prepareService("codex");
    expect(() => service.deleteBackup("codex-nope", 1)).toThrow("세션 백업을 찾을 수 없습니다.");
  });
});
