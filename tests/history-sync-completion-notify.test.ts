import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { AppConfig } from "../src/server/core/config";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { completionExcerpt, HistorySynchronizer, isOpenSourceDelegation } from "../src/server/services/history-sync";
import { HistoryCache } from "../src/server/services/history-cache";
import { noteLimitSeen, settleTurns } from "../src/server/services/turn-results";
import { ApprovalService } from "../src/server/services/approval";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { HistorySession, ProviderAdapter } from "../src/server/providers/provider";
import type { RealtimeHub } from "../src/server/services/realtime";
import type { NotificationPresentation, Notifier } from "../src/server/services/notifier";

const temporaryDirs: string[] = [];

function makeDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirs.push(directory);
  return fs.realpathSync(directory);
}

afterEach(() => {
  while (temporaryDirs.length) fs.rmSync(temporaryDirs.pop()!, { recursive: true, force: true });
});

// 완료 알림을 유발하는 Claude 세션 JSONL을 쓴다. 위임 created_at과 턴 시각을 비교하므로 현재 시각을 쓴다.
function writeClaudeSession(historyRoot: string, sessionId: string, cwd: string, ended: boolean, request = "요청"): string {
  const file = path.join(historyRoot, `${sessionId}.jsonl`);
  // 답을 마친 뒤 한도 안내가 덧붙는지 3초를 보므로(#400), 이미 그만큼 지난 기록으로 만든다.
  const started = new Date(Date.now() - 7_000).toISOString();
  const lines: unknown[] = [
    { type: "user", sessionId, cwd, message: { content: request }, timestamp: started },
  ];
  if (ended) {
    lines.push({
      type: "assistant",
      sessionId,
      cwd,
      message: { content: [{ type: "text", text: "완료" }], stop_reason: "end_turn" },
      timestamp: new Date(Date.now() - 5_000).toISOString(),
    });
  }
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

// 미뤄 둔 알림을 after만큼 지난 때에 확인한다.
function flush(sync: HistorySynchronizer, after = 0): void {
  const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + after);
  const inner = sync as unknown as { database: AppDatabase; sendCompletions(): void };
  try { settleTurns(inner.database); inner.sendCompletions(); } finally { clock.mockRestore(); }
}

function buildSynchronizer(cwd: string, historyRoot = makeDir("wam-notify-history-"), hookObserver?: { recordPollingTurnEnd(provider: string, chatId: number): void }) {
  const dataDir = makeDir("wam-notify-data-");
  const config = { dataDir, allowedRoots: [cwd], publicUrl: "http://127.0.0.1" } as unknown as AppConfig;
  const database = openDatabase(config);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'manual')").run(cwd);
  const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(cwd) as { id: number };
  const sent: Array<{ eventId: string; eventType: string; text: string; presentation?: NotificationPresentation }> = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const realtime = { broadcast: (type: string, payload: Record<string, unknown>) => { events.push({ type, payload }); } } as unknown as RealtimeHub;
  const notifications: Notifier = {
    notify: async (eventId, eventType, text, presentation) => { sent.push({ eventId, eventType, text, presentation }); },
  };
  const adapter = new ClaudeAdapter("", {});
  (adapter as { historyRoot: string }).historyRoot = historyRoot;
  const approvals = new ApprovalService(config, database, realtime, notifications);
  const accounts = new AgentAccountService(config, database);
  const sync = new HistorySynchronizer(config, database, [adapter], realtime, notifications, new HistoryCache(), approvals, accounts, undefined, hookObserver);
  return { database, sync, historyRoot, projectId: project.id, sent, events };
}

// 실행 중인 채팅을 넣고 식별자를 반환한다.
function insertChat(database: AppDatabase, options: {
  projectId: number;
  sessionId: string;
  historyFile: string;
  origin?: "user" | "delegation";
  busy?: number;
}): number {
  const result = database.prepare(`
    INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, busy, origin)
    VALUES (?, 'claude', ?, ?, 'running', '알림 테스트', ?, ?, ?)
  `).run(
    options.projectId,
    options.sessionId,
    `wam_notify_${options.sessionId}_${process.pid}_${Math.random()}`,
    options.historyFile,
    options.busy ?? 0,
    options.origin ?? "user",
  );
  return Number(result.lastInsertRowid);
}

function insertChild(database: AppDatabase, projectId: number, busy = 1): number {
  const result = database.prepare(`
    INSERT INTO chats(project_id, provider, tmux_name, status, title, busy, origin)
    VALUES (?, 'codex', ?, 'running', '자식', ?, 'delegation')
  `).run(projectId, `wam_notify_child_${process.pid}_${Math.random()}`, busy);
  return Number(result.lastInsertRowid);
}

function insertDelegation(database: AppDatabase, sourceChatId: number, targetChatId: number): string {
  const id = crypto.randomUUID();
  database.prepare(`
    INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status, baseline_message_count)
    VALUES (?, ?, ?, ?, '위임', 'sent', 0)
  `).run(id, `key-${id}`, sourceChatId, targetChatId);
  return id;
}

function completedEvents(events: Array<{ type: string; payload: Record<string, unknown> }>) {
  return events.filter((event) => event.type === "task_completed");
}

describe("한도 안내 뒤 정상 종료한 Claude 채팅 (#220)", () => {
  const notice = "Usage limit reached · set to continue automatically at ";
  const clock = (offsetMinutes: number): string => new Date(Date.now() + offsetMinutes * 60_000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(" ", "").toLowerCase();

  it("CLI가 남긴 안내를 보면 리밋 대기를 요청하고, 새 말이 있거나 시각이 지났으면 하지 않는다", () => {
    const cwd = makeDir("wam-limit-cwd-");
    const { database, sync, historyRoot, projectId } = buildSynchronizer(cwd);
    const seen: Array<[number, string]> = [];
    sync.onLimitNotice = (chatId, text) => seen.push([chatId, text]);
    const file = writeClaudeSession(historyRoot, "limit", cwd, true);
    const chatId = insertChat(database, { projectId, sessionId: "limit", historyFile: file, busy: 1 });
    sync.syncActive(true);
    expect(seen).toEqual([]);
    const add = (...lines: unknown[]): void => { fs.appendFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join("")); sync.forgetHistoryFile(file); sync.syncActive(true); };
    const informational = (uuid: string, content: string, timestamp = new Date().toISOString()) => ({ type: "system", subtype: "informational", uuid, sessionId: "limit", cwd, content, timestamp });
    // 답변이 같은 문구를 인용한 것은 한도 안내가 아니다.
    add({ type: "assistant", uuid: "a1", sessionId: "limit", cwd, timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: `${notice}${clock(60)}` }], stop_reason: "end_turn" } });
    add(informational("n1", `${notice}${clock(-5)}`, new Date(Date.now() - 30 * 60_000).toISOString()));
    add(informational("n2", `${notice}${clock(60)}`), { type: "user", uuid: "u2", sessionId: "limit", cwd, timestamp: new Date().toISOString(), message: { content: "계속" } });
    expect(seen).toEqual([]);
    const text = `Usage limit reached again · set to continue automatically at ${clock(60)}`;
    add(informational("n3", text));
    expect(seen).toEqual([[chatId, text]]);
    database.close();
  });
});

describe("히스토리 동기화 완료 알림 게이트", () => {
  it("위임으로 만든 채팅은 푸시·task_completed를 보내지 않는다", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const { database, sync, historyRoot, projectId, sent, events } = buildSynchronizer(cwd);
    const sessionId = "delegated-child";
    const file = writeClaudeSession(historyRoot, sessionId, cwd, true);
    insertChat(database, { projectId, sessionId, historyFile: file, origin: "delegation" });
    sync.syncAll(true);
    expect(sent).toEqual([]);
    expect(completedEvents(events)).toEqual([]);
    database.close();
  });

  it("미완료 위임이 있으면 부모 완료 알림을 보류한다", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const { database, sync, historyRoot, projectId, sent, events } = buildSynchronizer(cwd);
    const sessionId = "parent-hold";
    const file = writeClaudeSession(historyRoot, sessionId, cwd, true);
    const parentId = insertChat(database, { projectId, sessionId, historyFile: file });
    const childId = insertChild(database, projectId, 1);
    insertDelegation(database, parentId, childId);
    sync.syncAll(true);
    expect(sent).toEqual([]);
    expect(completedEvents(events)).toEqual([]);
    database.close();
  });

  it("마지막 위임이 끝나면 보류했던 부모 알림을 한 번만 보낸다", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const { database, sync, historyRoot, projectId, sent, events } = buildSynchronizer(cwd);
    const sessionId = "parent-flush";
    const file = writeClaudeSession(historyRoot, sessionId, cwd, true);
    const parentId = insertChat(database, { projectId, sessionId, historyFile: file });
    const firstChild = insertChild(database, projectId, 1);
    const secondChild = insertChild(database, projectId, 1);
    insertDelegation(database, parentId, firstChild);
    insertDelegation(database, parentId, secondChild);
    sync.syncAll(true);
    expect(sent).toHaveLength(0);

    database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(firstChild);
    sync.syncAll(true);
    expect(sent).toHaveLength(0);

    database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(secondChild);
    sync.syncAll(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ eventType: "task_completed" });
    expect(sent[0].text).toContain("AI 작업이 완료되었습니다.");
    expect(sent[0].text).not.toContain("실패");
    expect(completedEvents(events)).toHaveLength(1);
    expect(completedEvents(events)[0].payload).toMatchObject({ chatId: parentId, provider: "claude" });
    database.close();
  });

  it("위임이 실패로 끝나도 보류를 풀고 실패 문구를 붙인다", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const { database, sync, historyRoot, projectId, sent } = buildSynchronizer(cwd);
    const sessionId = "parent-fail";
    const file = writeClaudeSession(historyRoot, sessionId, cwd, true);
    const parentId = insertChat(database, { projectId, sessionId, historyFile: file });
    const childId = insertChild(database, projectId, 1);
    const delegationId = insertDelegation(database, parentId, childId);
    sync.syncAll(true);
    expect(sent).toHaveLength(0);

    database.prepare("UPDATE delegations SET status = 'failed', error = '대상 종료' WHERE id = ?").run(delegationId);
    database.prepare("UPDATE chats SET busy = 0, status = 'error' WHERE id = ?").run(childId);
    sync.syncAll(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("위임 작업 1건 중 1건이 실패했습니다.");
    database.close();
  });

  // 검사 채팅의 질문에 에이전트가 답했을 뿐인데 사용자에게 완료 알림이 갔다(#257).
  it("자식 채팅의 질문에 답하고 끝난 턴은 알리지 않고, 답하지 않은 질문이 남았으면 알린다 (#257)", () => {
    for (const [origin, answered] of [["remote", true], ["remote", false], ["local", true], ["local", false]] as const) {
      const cwd = makeDir("wam-notify-cwd-"); const { database, sync, historyRoot, projectId, sent, events } = buildSynchronizer(cwd);
      const question = crypto.randomUUID(); const sessionId = `asked-${origin}-${answered}`;
      const who = origin === "remote" ? "맥미니 컴퓨터에서 작업하는" : "작업을 맡긴";
      const file = writeClaudeSession(historyRoot, sessionId, cwd, true, `[WAM 위임] ${who} 자식 채팅 #56(확인)이 질문하고 답을 기다립니다.\n\n질문: 무엇을 할까요?\n\nweb_agent_manager_answer_question 도구로 답하세요(questionId: ${question}).`);
      const chatId = insertChat(database, { projectId, sessionId, historyFile: file });
      if (origin === "remote") {
        database.prepare("INSERT INTO remote_delegations(id, idempotency_key, source_chat_id, node_id, node_name, prompt, request_json, status, question_id, created_at, updated_at) VALUES ('r1', 'r1', ?, 'n', '맥미니', '일', '{}', 'sent', ?, '2026-12-26', '2026-12-26')").run(chatId, answered ? null : question);
      } else {
        const delegation = insertDelegation(database, chatId, insertChild(database, projectId, 0));
        database.prepare("INSERT INTO delegation_questions(id, delegation_id, question, status, created_at) VALUES (?, ?, '무엇을 할까요?', ?, '2026-12-26')").run(question, delegation, answered ? "answered" : "open");
      }
      sync.syncAll(true);
      expect([sent.length, completedEvents(events).length]).toEqual(answered ? [0, 0] : [1, 1]);
      database.close();
    }
  });

  it("위임이 없는 일반 채팅은 기존과 같이 즉시 완료 알림을 보낸다", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const { database, sync, historyRoot, projectId, sent, events } = buildSynchronizer(cwd);
    const sessionId = "plain-chat";
    const file = writeClaudeSession(historyRoot, sessionId, cwd, true);
    const chatId = insertChat(database, { projectId, sessionId, historyFile: file });
    sync.syncAll(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].eventType).toBe("task_completed");
    expect(sent[0].text).toBe(
      `AI 작업이 완료되었습니다.\n공급자: claude\n프로젝트: ${path.basename(cwd)}\nhttp://127.0.0.1/?chat=${chatId}`,
    );
    expect(completedEvents(events)).toEqual([
      { type: "task_completed", payload: { chatId, provider: "claude", title: expect.any(String) } },
    ]);
    database.close();
  });

  it("네 공급자 모두 정상으로 끝나면 완료, 오류로 끝나면 이유를 알리고, 멈췄거나 한도에 걸렸으면 완료로 알리지 않는다 (#400)", () => {
    const at = "2026-12-31T00:00:00.000Z"; const said = (role: string, kind: string, content: string, index: number) => ({ id: `${index}-${content}`, role, kind, content, createdAt: at });
    const claude = (kind: string, content: string) => ({ messages: [said("user", "text", "요청", 0), said("assistant", "text", "진행 글", 1), said(kind === "text" ? "user" : "assistant", kind, content, 2)] });
    const other = (extra: Partial<HistorySession>, error = "") => ({ turnEndedAt: at, messages: [said("user", "text", "요청", 0), said("assistant", "text", "진행 글", 1), ...(error ? [said("system", "error", error, 2)] : [])], ...extra });
    const cases: Array<[string, ProviderAdapter, Record<"done" | "failed" | "stopped" | "limited", object>]> = [
      ["claude", new ClaudeAdapter("", {}), { done: claude("turn_end", "끝"), failed: claude("turn_error", "API Error: 500"), stopped: claude("text", "[Request interrupted by user]"), limited: claude("turn_error", "You've hit your weekly limit · resets Dec 31, 7am") }],
      ...([["codex", new CodexAdapter()], ["grok", new GrokAdapter()], ["antigravity", new AntigravityAdapter()]] as Array<[string, ProviderAdapter]>).map(([name, adapter]) => [name, adapter, {
        done: other({}), failed: name === "grok" ? other({ turnFailed: true }) : other({}, "API Error: 500"), stopped: other({ turnInterrupted: true }), limited: other({ limitNotice: "한도" }, "한도"),
      }] as [string, ProviderAdapter, Record<"done" | "failed" | "stopped" | "limited", object>]),
    ];
    for (const [provider, adapter, ends] of cases) for (const [name, session] of Object.entries(ends)) {
      const cwd = makeDir("wam-notify-cwd-"); const { database, sync, projectId, sent, events } = buildSynchronizer(cwd); const sessionId = `${provider}-${name}`;
      database.prepare("UPDATE chats SET provider = ? WHERE id = ?").run(provider, insertChat(database, { projectId, sessionId, historyFile: path.join(cwd, "h") }));
      const { id } = database.prepare("SELECT id FROM agent_accounts WHERE provider = ? ORDER BY id LIMIT 1").get(provider) as { id: number };
      (sync as unknown as { persist(...args: unknown[]): void }).persist(adapter, { provider, sessionId, cwd, title: "제목", historyFile: path.join(cwd, "h"), createdAt: at, updatedAt: at, ...session }, true, id);
      // Grok·agy는 한도인지 화면으로 확인할 시간을 둔다.
      flush(sync, 6_000);
      const expected = name === "done" ? ["task_completed"] : name === "failed" ? ["task_failed"] : [];
      expect(sent.map((item) => item.eventType), `${provider} ${name}`).toEqual(expected);
      expect(events.filter(({ type }) => type.startsWith("task_")).map(({ type }) => type), `${provider} ${name}`).toEqual(expected);
      if (name === "failed") expect(sent[0].presentation?.push?.body, provider).toContain(provider === "grok" ? "오류로 끝남: CLI가" : "오류로 끝남: API Error: 500");
      database.close();
    }
  });

  it("한도를 화면에만 알리는 Grok·agy는 잠시 기다렸다가 알리고, 그사이 한도로 밝혀지면 알리지 않는다 (#400)", () => {
    for (const adapter of [new GrokAdapter(), new AntigravityAdapter()]) for (const end of [{}, { turnFailed: true }]) for (const limited of [false, true]) {
      const cwd = makeDir("wam-notify-cwd-"); const { database, sync, projectId, sent } = buildSynchronizer(cwd); const sessionId = `${adapter.id}-${limited}`; const at = new Date().toISOString();
      const chatId = insertChat(database, { projectId, sessionId, historyFile: path.join(cwd, "h") }); database.prepare("UPDATE chats SET provider = ? WHERE id = ?").run(adapter.id, chatId);
      const { id } = database.prepare("SELECT id FROM agent_accounts WHERE provider = ? ORDER BY id LIMIT 1").get(adapter.id) as { id: number };
      const messages = [{ id: "0", role: "user", kind: "text", content: "요청", createdAt: at }, { id: "1", role: "assistant", kind: "text", content: "먼저 보겠습니다", createdAt: at }];
      (sync as unknown as { persist(...args: unknown[]): void }).persist(adapter, { provider: adapter.id, sessionId, cwd, title: "제목", historyFile: path.join(cwd, "h"), createdAt: at, updatedAt: at, turnEndedAt: at, messages, ...end }, true, id);
      flush(sync); expect(sent, sessionId).toEqual([]);
      if (limited) noteLimitSeen(database, chatId, "한도");
      flush(sync, 6_000); flush(sync, 6_000);
      expect(sent.map((item) => item.eventType), sessionId).toEqual(limited ? [] : ["turnFailed" in end ? "task_failed" : "task_completed"]); database.close();
    }
  });

  it("agy가 오류 뒤에 스스로 이어 가면 알리지 않고, 쉬게 됐을 때만 오류로 끝난 것으로 알린다 (#400)", () => {
    const cwd = makeDir("wam-notify-cwd-"); const { database, sync, projectId, sent } = buildSynchronizer(cwd); const adapter = new AntigravityAdapter();
    const base = makeDir("agy-app-data-"); const logs = path.join(base, "brain", "conv-1", ".system_generated", "logs"); fs.mkdirSync(logs, { recursive: true }); const file = path.join(logs, "transcript.jsonl");
    const summaries = new Database(path.join(base, "conversation_summaries.db"));
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, parent_conversation_id TEXT, last_modified_time TEXT)");
    summaries.prepare("INSERT INTO conversation_summaries VALUES ('conv-1', '', ?, 'CASCADE_RUN_STATUS_RUNNING', 1, '', '2026-12-17 09:54:02+00:00')").run(JSON.stringify([pathToFileURL(cwd).href]));
    const write = (...records: object[]): void => fs.appendFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const failed = (step: number, second: string): object => ({ step_index: step, type: "ERROR_MESSAGE", status: "DONE", created_at: `2026-12-17T09:54:${second}Z`, error: "invalid tool call" });
    database.prepare("UPDATE chats SET provider = 'antigravity' WHERE id = ?").run(insertChat(database, { projectId, sessionId: "conv-1", historyFile: file }));
    const { id } = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'antigravity' LIMIT 1").get() as { id: number };
    const poll = (): string[] => { (sync as unknown as { syncFile(...args: unknown[]): void }).syncFile(adapter, id, file, true); return sent.map((item) => item.eventType); };
    write({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-17T09:54:02Z", content: "<USER_REQUEST>\n요청\n</USER_REQUEST>" }, failed(1, "05")); expect(poll()).toEqual([]);
    write({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-17T09:54:07Z", content: "도구를 고쳐 부릅니다", tool_calls: [{ name: "run_command", args: {} }] }, failed(3, "09")); expect(poll()).toEqual([]);
    // 요약 DB가 바뀌기 바로 전에 다른 곳이 기록을 읽어 두어도 끝을 놓치지 않는다.
    write(failed(4, "09")); const { historyCache } = sync as unknown as { historyCache: HistoryCache }; expect(historyCache.get(adapter, file)?.turnEndedAt).toBeNull();
    summaries.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0, last_modified_time = '2026-12-17 09:54:10+00:00'").run(); summaries.close();
    expect(poll()).toEqual([]); flush(sync, 6_000); expect(poll()).toEqual(["task_failed"]); flush(sync, 6_000); expect(poll()).toEqual(["task_failed"]); database.close();
  });

  it("Grok이 답 없이 오류로 끝나도 채팅이 읽는 기록에 턴의 끝이 보인다 (#400)", () => {
    const cwd = makeDir("wam-notify-cwd-"); const { database, sync, projectId, sent } = buildSynchronizer(cwd); const adapter = new GrokAdapter();
    const folder = path.join(makeDir("wam-grok-"), "grok-1"); fs.mkdirSync(folder); const file = path.join(folder, "chat_history.jsonl"); const events = path.join(folder, "events.jsonl");
    fs.writeFileSync(path.join(folder, "summary.json"), JSON.stringify({ info: { id: "grok-1", cwd }, created_at: "2026-12-31T00:00:00Z" }));
    fs.writeFileSync(file, `${JSON.stringify({ type: "user", content: [{ type: "text", text: "<user_query>\n요청\n</user_query>" }], prompt_index: 0 })}\n${JSON.stringify({ type: "assistant", content: "먼저 보겠습니다" })}\n`);
    fs.writeFileSync(events, `${JSON.stringify({ type: "turn_started", ts: "2026-12-31T00:00:01Z" })}\n`);
    database.prepare("UPDATE chats SET provider = 'grok' WHERE id = ?").run(insertChat(database, { projectId, sessionId: "grok-1", historyFile: file }));
    const { id } = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'grok' LIMIT 1").get() as { id: number };
    const inner = sync as unknown as { syncFile(...args: unknown[]): void; historyCache: HistoryCache }; const poll = (): void => { for (const item of [file, events]) inner.syncFile(adapter, id, item, true); };
    poll(); expect(inner.historyCache.get(adapter, file)?.turnEndedAt).toBeNull();
    fs.appendFileSync(events, `${JSON.stringify({ type: "turn_ended", ts: "2026-12-31T00:00:05Z", outcome: "error" })}\n`); poll();
    expect(inner.historyCache.get(adapter, file)).toMatchObject({ turnEndedAt: "2026-12-31T00:00:05Z", turnFailed: true }); expect(sent).toEqual([]);
    flush(sync, 6_000); expect(sent.map((item) => item.eventType)).toEqual(["task_failed"]);
    database.close();
  });

  it("자식을 기다리며 미뤄 둔 완료는 다음 턴을 멈추거나 한도에 걸리면 보내지 않는다 (#400)", () => {
    for (const [type, content] of [["user", "[Request interrupted by user]"], ["assistant", "You've hit your weekly limit · resets Dec 31, 7am"]]) {
      const cwd = makeDir("wam-notify-cwd-"); const { database, sync, historyRoot, projectId, sent } = buildSynchronizer(cwd); const file = writeClaudeSession(historyRoot, "held", cwd, true);
      const parentId = insertChat(database, { projectId, sessionId: "held", historyFile: file }); const childId = insertChild(database, projectId, 1); insertDelegation(database, parentId, childId);
      sync.syncAll(true); expect(sent).toEqual([]);
      const record = (kind: string, message: object, extra: object = {}): string => `${JSON.stringify({ type: kind, sessionId: "held", cwd, message, timestamp: new Date().toISOString(), ...extra })}\n`;
      fs.appendFileSync(file, record("user", { content: "이어서" }) + (type === "user" ? record("user", { content: [{ type: "text", text: content }] }) : record("assistant", { content: [{ type: "text", text: content }], stop_reason: "stop_sequence" }, { isApiErrorMessage: true, error: "rate_limit" })));
      sync.syncAll(true); database.prepare("UPDATE chats SET busy = 0").run(); sync.syncAll(true);
      expect(sent.map((item) => item.eventType), type).toEqual([]); database.close();
    }
  });

  it("취약점을 고치는 동안에는 회차마다 완료를 알리지 않는다 (#403)", () => {
    const cwd = makeDir("wam-notify-cwd-"); const { database, sync, historyRoot, projectId, sent } = buildSynchronizer(cwd);
    const chatId = insertChat(database, { projectId, sessionId: "fixing", historyFile: writeClaudeSession(historyRoot, "fixing", cwd, true) });
    database.prepare("INSERT INTO security_scans(id, chat_id, settings_json, phase, created_at) VALUES ('s', ?, '{}', 'fix', 'x')").run(chatId);
    sync.syncAll(true); expect(sent).toEqual([]);
    database.close();
  });

  it("앱 푸시는 채팅 번호·바꾼 제목·공급자·응답 앞부분으로 만들고 채팅 ID를 싣는다(#128)", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const { database, sync, historyRoot, projectId, sent } = buildSynchronizer(cwd);
    const file = writeClaudeSession(historyRoot, "push-chat", cwd, true);
    const chatId = insertChat(database, { projectId, sessionId: "push-chat", historyFile: file });
    database.prepare("UPDATE chats SET title = '지문 본인 확인 작업', title_source = 'manual' WHERE id = ?").run(chatId);
    sync.syncAll(true);
    expect(sent[0].presentation).toEqual({ push: { title: `#${chatId} · 지문 본인 확인 작업`, body: "Claude · 완료", chatId } });
    database.close();
  });

  it("응답 앞부분은 도구 호출·진행 설명을 건너뛴 마지막 본문을 한 줄로 120자에서 자른다", () => {
    const message = (kind: string, content: string, role: "assistant" | "user" = "assistant") => ({ id: kind, role, kind, content, createdAt: "" });
    const long = `첫 줄\n\n${"가".repeat(200)}`;
    expect(completionExcerpt([message("text", long), message("tool_call", "도구"), message("progress_update", "진행")])).toBe(`첫 줄 ${"가".repeat(116)}…`);
    expect(completionExcerpt([message("turn_end", "  짧은   답변 "), message("text", "질문", "user")])).toBe("짧은 답변");
    expect(completionExcerpt([message("tool_result", "결과")])).toBe("");
  });

  it("부모가 보류 중 새 턴을 돌리면 이전 보류를 새 완료로 갈아 끼운다", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const { database, sync, historyRoot, projectId, sent } = buildSynchronizer(cwd);
    const sessionId = "parent-new-turn";
    const file = writeClaudeSession(historyRoot, sessionId, cwd, true);
    const parentId = insertChat(database, { projectId, sessionId, historyFile: file });
    const childId = insertChild(database, projectId, 1);
    insertDelegation(database, parentId, childId);
    sync.syncAll(true);
    expect(sent).toHaveLength(0);

    fs.appendFileSync(file, `${JSON.stringify({
      type: "user",
      sessionId,
      cwd,
      message: { content: "이어서" },
      timestamp: new Date(Date.now() - 4_500).toISOString(),
    })}\n`);
    sync.syncAll(true);
    expect(sent).toHaveLength(0);

    fs.appendFileSync(file, `${JSON.stringify({
      type: "assistant",
      sessionId,
      cwd,
      message: { content: [{ type: "text", text: "두번째 완료" }], stop_reason: "end_turn" },
      timestamp: new Date(Date.now() - 4_000).toISOString(),
    })}\n`);
    sync.syncAll(true);
    expect(sent).toHaveLength(0);

    database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(childId);
    sync.syncAll(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].eventId).toContain("parent-new-turn");
    database.close();
  });

  it("재시작 뒤에는 미완료 위임이 남아 있으면 보류를 다시 잡고 나중에 한 번 보낸다", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const historyRoot = makeDir("wam-notify-history-");
    const first = buildSynchronizer(cwd, historyRoot);
    const sessionId = "parent-restart";
    const file = writeClaudeSession(historyRoot, sessionId, cwd, true);
    const parentId = insertChat(first.database, { projectId: first.projectId, sessionId, historyFile: file });
    const childId = insertChild(first.database, first.projectId, 1);
    insertDelegation(first.database, parentId, childId);
    first.sync.syncAll(true);
    expect(first.sent).toHaveLength(0);

    const second = buildSynchronizer(cwd, historyRoot);
    const resumedParent = insertChat(second.database, { projectId: second.projectId, sessionId, historyFile: file });
    const resumedChild = insertChild(second.database, second.projectId, 1);
    insertDelegation(second.database, resumedParent, resumedChild);
    second.sync.syncAll(false);
    expect(second.sent).toHaveLength(0);

    second.database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(resumedChild);
    second.sync.syncAll(true);
    expect(second.sent).toHaveLength(1);
    first.database.close();
    second.database.close();
  });
});

describe("위임 미완료 판정", () => {
  it("실패했거나 대상이 한가하면 열린 위임이 아니다", () => {
    expect(isOpenSourceDelegation({
      id: "a", status: "failed", completed_at: null, created_at: "2026-08-21 00:00:00", busy: 1, chatStatus: "running",
    })).toBe(false);
    expect(isOpenSourceDelegation({
      id: "b", status: "sent", completed_at: "2026-08-21 00:00:01", created_at: "2026-08-21 00:00:00", busy: 1, chatStatus: "running",
    })).toBe(false);
    expect(isOpenSourceDelegation({
      id: "c", status: "sent", completed_at: null, created_at: "2026-08-21 00:00:00", busy: 0, chatStatus: "running",
    })).toBe(false);
    expect(isOpenSourceDelegation({
      id: "d", status: "sent", completed_at: null, created_at: "2026-08-21 00:00:00", busy: 1, chatStatus: "running",
    })).toBe(true);
    expect(isOpenSourceDelegation({
      id: "e", status: "pending", completed_at: null, created_at: "2026-08-21 00:00:00", busy: 0, chatStatus: "starting",
    })).toBe(true);
  });

  it("실시간 주기에서 찾은 실행 중 채팅의 턴 종료만 훅 관찰기에 알린다(#93)", () => {
    const cwd = makeDir("wam-notify-cwd-");
    const observed: Array<[string, number]> = [];
    const observer = { recordPollingTurnEnd: (provider: string, chatId: number) => { observed.push([provider, chatId]); } };
    const startup = buildSynchronizer(cwd, undefined, observer);
    const startupFile = writeClaudeSession(startup.historyRoot, "startup-scan", cwd, true);
    insertChat(startup.database, { projectId: startup.projectId, sessionId: "startup-scan", historyFile: startupFile });
    startup.sync.syncAll(false);
    expect(observed).toEqual([]); // 서버 시작 스캔의 과거 턴은 세지 않는다.
    startup.database.close();

    const live = buildSynchronizer(cwd, undefined, observer);
    const liveFile = writeClaudeSession(live.historyRoot, "live-turn", cwd, true);
    const chatId = insertChat(live.database, { projectId: live.projectId, sessionId: "live-turn", historyFile: liveFile, busy: 1 });
    live.sync.syncAll(true);
    expect(observed).toEqual([["claude", chatId]]);
    live.database.close();
  });
});
