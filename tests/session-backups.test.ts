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
function prepareService(provider: Provider) {
  const { config, database, projectPath, dataDir } = createHarness();
  const historyBase = fs.mkdtempSync(path.join(os.tmpdir(), `web-agent-manager-${provider}-history-`));
  cleanup.push(() => fs.rmSync(historyBase, { recursive: true, force: true }));
  const historyRoot = path.join(historyBase, "brain");
  fs.mkdirSync(historyRoot);
  const adapter = testAdapter({ codex: () => new CodexAdapter(), claude: () => new ClaudeAdapter("", {}), grok: () => new GrokAdapter({}), antigravity: () => new AntigravityAdapter() }[provider](), historyRoot);
  const historyCache = new HistoryCache();
  const tokenUsage = new TokenUsageLedger(database);
  const accounts = new AgentAccountService(config, database);
  const service = new SessionBackupService(config, database, [adapter], historyCache, accounts, tokenUsage);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('project', ?, 'manual')").run(projectPath);
  const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(projectPath) as { id: number };
  return { dataDir, database, projectPath, historyRoot, historyCache, service, tokenUsage, projectId: project.id, adapter };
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
  `).run(projectId, provider, sessionId, `tmux_${provider}`, `${provider} 세션`, historyFile, provider === "codex" ? "gpt-5.5 high" : "Sonnet 5");
  return Number(result.lastInsertRowid);
}

describe("세션 백업/삭제/복원", () => {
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
    service.deleteChat(chatId, 1); fs.rmSync(folder, { recursive: true });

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

  // 네 공급자의 실제 기록 모양으로, 지운 대화를 백업에서 찾고 되돌린 뒤 같은 글로 갈 수 있는지 본다(#405).
  it.each(["claude", "codex", "grok", "antigravity"] as const)("지운 %s 대화를 백업에서 찾고, 되돌리면 채팅으로 나온다 (#405)", (provider) => {
    const { database, projectPath, historyRoot, service, projectId, dataDir, adapter } = prepareService(provider);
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
    const root = path.join(dataDir, "session-backups"); const index = openSearchDatabase(path.join(dataDir, "chat-search.sqlite")); const search = new ChatSearchService(database, dataDir, projectPath);
    vi.spyOn(search, "refresh").mockImplementation(() => undefined); cleanup.push(() => { search.close(); index.close(); });
    const update = (): unknown => updateSearchIndex(database, index, [adapter], () => 1e9, root); const find = (backups = true) => search.search("복원 가능", { backups }).results;
    const chatId = insertChat(database, projectId, provider, file, session);
    // 같은 초에 같은 내용을 백업하면 하나로 합쳐지므로 내용을 바꾼다.
    const old = service.backupChat(chatId, 1); fs.appendFileSync(file, "\n"); const latest = service.backupChat(chatId, 1);
    for (const [backup, at] of [[old, "2026-12-01T00:00:00.000Z"], [latest, "2026-12-02T00:00:00.000Z"]] as const) {
      const metadata = path.join(root, backup.id, "metadata.json"); fs.writeFileSync(metadata, JSON.stringify({ ...JSON.parse(fs.readFileSync(metadata, "utf8")), backedUpAt: at }));
    }
    // 원본이 있으면 채팅으로만 나온다.
    expect(update()).toEqual({ chats: 1, failed: 0, skipped: 0 }); expect(find()).toEqual([expect.objectContaining({ chatId })]); expect(find()[0]!.backup).toBeUndefined();
    const { messageId } = find()[0]!.hits[0]!;
    service.deleteChat(chatId, 1); fs.rmSync(file, { force: true });
    expect(update()).toEqual({ chats: 1, failed: 0, skipped: 0 }); expect(update()).toEqual({ chats: 0, failed: 0, skipped: 0 });
    expect(find()).toEqual([expect.objectContaining({ backup: { id: latest.id, backedUpAt: "2026-12-02T00:00:00.000Z" }, projectId, provider, hits: [expect.objectContaining({ messageId })] })]);
    // 되돌려 열 줄 모르는 옛 화면과 손님에게는 주지 않는다.
    expect(find(false)).toEqual([]);
    expect(search.search("복원 가능", { backups: true, projectId: projectId + 1 }).results).toEqual([]);
    const restored = service.restoreBackup(latest.id, 1).chat as { id: number };
    expect(find().filter((item) => item.backup)).toEqual([]); update();
    expect(find()).toEqual([expect.objectContaining({ chatId: restored.id, hits: [expect.objectContaining({ messageId })] })]);
    // 백업을 지우면 색인을 고치기 전에도 나오지 않는다.
    service.deleteChat(restored.id, 1); fs.rmSync(file, { force: true }); update(); expect(find()).toHaveLength(1);
    service.deleteBackup(old.id, 1); service.deleteBackup(latest.id, 1); expect(find()).toEqual([]);
  });

  it("채팅은 남았는데 원본 기록만 없으면 빈 채팅 대신 백업을 보여준다 (#405)", () => {
    const { database, projectPath, historyRoot, service, projectId, dataDir, adapter } = prepareService("claude");
    const file = writeClaudeHistory(historyRoot, projectPath); const root = path.join(dataDir, "session-backups");
    const index = openSearchDatabase(path.join(dataDir, "chat-search.sqlite")); const search = new ChatSearchService(database, dataDir, projectPath);
    vi.spyOn(search, "refresh").mockImplementation(() => undefined); cleanup.push(() => { search.close(); index.close(); });
    const backup = service.backupChat(insertChat(database, projectId, "claude", file, "claude-session-1"), 1); updateSearchIndex(database, index, [adapter], () => 1e9, root);
    fs.rmSync(file); updateSearchIndex(database, index, [adapter], () => 1e9, root);
    expect(search.search("복원 가능", { backups: true }).results.map((item) => item.backup?.id)).toEqual([backup.id]);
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
