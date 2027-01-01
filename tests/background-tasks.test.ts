import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withBackgroundWork } from "../src/client/lib/approvals";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ApprovalService } from "../src/server/services/approval";
import { HistoryCache } from "../src/server/services/history-cache";
import { HistorySynchronizer } from "../src/server/services/history-sync";
import type { Notifier } from "../src/server/services/notifier";
import type { RealtimeHub } from "../src/server/services/realtime";

const roots: string[] = [];
const START = Date.parse("2026-12-22T01:00:00.000Z");
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

function makeDir(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-background-")));
  roots.push(directory);
  return directory;
}

const jsonl = (records: unknown[]) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

afterEach(() => {
  vi.useRealTimers();
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

// Claude가 실제로 남기는 기록 모양.
const claude = {
  user: (cwd: string, content: string, seconds: number) => ({ type: "user", uuid: `u${seconds}`, sessionId: "s1", cwd, timestamp: at(seconds), message: { role: "user", content } }),
  answer: (cwd: string, text: string, seconds: number) => ({ type: "assistant", uuid: `a${seconds}`, sessionId: "s1", cwd, timestamp: at(seconds), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } }),
  result: (cwd: string, toolUseResult: unknown, seconds: number, content = "ok") => ({ type: "user", uuid: `r${seconds}`, sessionId: "s1", cwd, timestamp: at(seconds), toolUseResult, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${seconds}`, content }] } }),
  finished: (id: string, seconds: number) => ({ type: "queue-operation", operation: "enqueue", sessionId: "s1", timestamp: at(seconds), content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` }),
};

describe("뒤에서 도는 작업 기록 읽기", () => {
  it("Claude는 서브 에이전트·백그라운드 스킬의 시작과 종료를 짝짓고, 뒤에 띄운 명령과 도구 출력에 섞인 태그는 무시한다", () => {
    const cwd = makeDir();
    const file = path.join(cwd, "s1.jsonl");
    const adapter = new ClaudeAdapter("", {});
    const head = [
      claude.user(cwd, "테스트 돌려줘", 0),
      claude.result(cwd, { backgroundTaskId: "b1" }, 1),
      claude.result(cwd, { isAsync: true, agentId: "a1", status: "async_launched" }, 2),
      claude.result(cwd, { isAsync: true, agentId: "a2", status: "async_launched" }, 3),
      { type: "system", subtype: "local_command", sessionId: "s1", cwd, timestamp: at(4), content: "<local-command-stdout>Running</local-command-stdout>\n<forked-skill-launch>{\"agentId\":\"f1\",\"skillName\":\"code-review\"}</forked-skill-launch>" },
      claude.result(cwd, { stdout: "" }, 5, "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>"),
    ];
    fs.writeFileSync(file, jsonl(head));
    const session = adapter.parseHistoryFile(file)!;
    expect(session.backgroundTasks).toEqual([
      { id: "a1", startedAt: at(2) }, { id: "a2", startedAt: at(3) }, { id: "f1", startedAt: at(4) },
    ]);
    // 새로 추가된 줄만 읽어도 이어서 짝짓고, TaskStop으로 멈춘 서브 에이전트도 끝난 것으로 본다.
    const appended = adapter.appendHistoryLines(file, session, [claude.finished("b1", 6), claude.finished("f1", 7), claude.result(cwd, { task_id: "a2", message: "stopped" }, 8)].map((record) => JSON.stringify(record)))!;
    expect(appended.backgroundTasks!.map((task) => task.id)).toEqual(["a1"]);
    expect(appended.backgroundEndedAt).toBe(at(8));
  });

  it("Codex는 부모가 답변을 끝낸 뒤 완료된 자식까지 짝짓는다", () => {
    const cwd = makeDir();
    const file = path.join(cwd, "rollout-1.jsonl");
    const activity = (kind: string, seconds: number) => ({ type: "event_msg", timestamp: at(seconds), payload: { type: "item_completed", item: { type: "SubAgentActivity", kind, agent_thread_id: "child-1" } } });
    const head = [
      { type: "session_meta", timestamp: at(0), payload: { id: "p1", cwd, timestamp: at(0) } },
      { type: "response_item", timestamp: at(0), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "맡겨줘" }] } },
      activity("started", 1),
      { type: "event_msg", timestamp: at(2), payload: { type: "task_complete" } },
    ];
    fs.writeFileSync(file, jsonl(head));
    const adapter = new CodexAdapter();
    const session = adapter.parseHistoryFile(file)!;
    expect(session.turnEndedAt).toBe(at(2));
    expect(session.backgroundTasks).toEqual([{ id: "child-1", startedAt: at(1) }]);
    const appended = adapter.appendHistoryLines(file, session, [JSON.stringify(activity("completed", 60))])!;
    expect(appended).toMatchObject({ backgroundTasks: [], backgroundEndedAt: at(60) });
  });

  it("Antigravity는 서브 에이전트만 작업으로 세고, 명령은 화면용으로 따로 남긴다", () => {
    const root = makeDir();
    const logs = path.join(root, "brain", "c1", ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    const database = new Database(path.join(root, "conversation_summaries.db"));
    database.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, parent_conversation_id TEXT, last_modified_time TEXT)");
    database.prepare("INSERT INTO conversation_summaries VALUES ('c1', '대화', ?, 'CASCADE_RUN_STATUS_IDLE', 1, '', '2026-12-22 01:00:05+00:00')").run(JSON.stringify([pathToFileURL(root).href]));
    const message = (sender: string, content: string) => `<SYSTEM_MESSAGE>\n[Message] timestamp=${at(9)} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`;
    const steps: Array<[string, string, string]> = [
      ["USER_INPUT", "DONE", "<USER_REQUEST>\n테스트 돌려줘\n</USER_REQUEST>"],
      ["GENERIC", "RUNNING", "Created At: x\nTool is running as a background task with task id: c1/task-2\nTask Description: npm test"],
      ["GENERIC", "RUNNING", "Created At: x\nTool is running as a background task with task id: c1/task-3\nTask Description: sleep"],
      ["INVOKE_SUBAGENT", "DONE", "Created the following subagents:\n{\n  \"conversationId\": \"child-1\"\n}"],
      ["PLANNER_RESPONSE", "DONE", "기다리는 중입니다."],
      ["SYSTEM_MESSAGE", "DONE", message("c1/task-2", "Background command is still running after 60s: npm test")],
      ["SYSTEM_MESSAGE", "DONE", message("c1/task-3", "Task id \"c1/task-3\" finished with result: ok")],
    ];
    const file = path.join(logs, "transcript.jsonl");
    const write = (list: typeof steps) => fs.writeFileSync(file, jsonl(list.map(([type, status, content], index) => ({ step_index: index, type, status, content, created_at: at(index) }))));
    write(steps);
    const adapter = new AntigravityAdapter();
    expect(adapter.parseHistoryFile(file)).toMatchObject({ backgroundTasks: [{ id: "child-1" }], backgroundEndedAt: null, backgroundCommands: [{ id: "c1/task-2", label: "npm test", startedAt: at(1) }] });
    // 타이머는 맡긴 문구를 보내고 끝난다(#137).
    write([...steps, ["SYSTEM_MESSAGE", "DONE", message("c1/task-2", "Check CI status")]]);
    expect(adapter.parseHistoryFile(file)?.backgroundCommands).toEqual([]);
    expect(adapter.hasRunningBackgroundWork(file)).toBe(true);
    write([...steps, ["SYSTEM_MESSAGE", "DONE", message("child-1", "DONE")]]);
    expect(adapter.parseHistoryFile(file)).toMatchObject({ backgroundTasks: [], backgroundEndedAt: at(7) });
    write([...steps, ["SYSTEM_MESSAGE", "DONE", message("system", "[Notice] All your subagents and background tasks have been stopped due to server restart")]]);
    expect(adapter.parseHistoryFile(file)).toMatchObject({ backgroundTasks: [], backgroundCommands: [] });
    database.close();
  });

  it("Grok은 updates.jsonl의 서브 에이전트 시작과 종료를 짝짓는다", () => {
    const directory = makeDir();
    fs.writeFileSync(path.join(directory, "summary.json"), JSON.stringify({ info: { id: "g1", cwd: directory } }));
    fs.writeFileSync(path.join(directory, "chat_history.jsonl"), jsonl([{ type: "user", prompt_index: 0, content: "<user_query>\n빌드해줘\n</user_query>" }]));
    const update = (seconds: number, value: Record<string, unknown>) => ({ timestamp: START / 1_000 + seconds, method: "_x.ai/session/update", params: { sessionId: "g1", update: value } });
    fs.writeFileSync(path.join(directory, "updates.jsonl"), jsonl([
      update(1, { sessionUpdate: "task_backgrounded", task_id: "t1", command: "npm run build" }),
      update(2, { sessionUpdate: "subagent_spawned", subagent_id: "g-child" }),
      update(3, { sessionUpdate: "subagent_spawned", subagent_id: "g-done" }),
      update(4, { sessionUpdate: "subagent_finished", subagent_id: "g-done" }),
    ]));
    const session = new GrokAdapter().parseHistoryFile(path.join(directory, "chat_history.jsonl"));
    expect(session).toMatchObject({ backgroundTasks: [{ id: "g-child", startedAt: at(2) }], backgroundEndedAt: at(4), backgroundCommands: [{ id: "t1", label: "npm run build", startedAt: at(1) }] });
    const commandsAfter = (value: Record<string, unknown>) => {
      fs.writeFileSync(path.join(directory, "updates.jsonl"), jsonl([update(1, { sessionUpdate: "task_backgrounded", task_id: "t1", command: "npm run build" }), update(5, value)]));
      return new GrokAdapter().parseHistoryFile(path.join(directory, "chat_history.jsonl"))?.backgroundCommands;
    };
    expect(commandsAfter({ sessionUpdate: "task_completed", task_snapshot: { task_id: "t1" } })).toEqual([]);
    expect(commandsAfter({ sessionUpdate: "background_tasks", tasks: [] })).toEqual([]);
  });
});

describe("뒤에서 서브 에이전트가 도는 동안의 완료 알림", () => {
  // 시각을 직접 움직이며 실제 동기화 코드로 알림이 나가는지 본다.
  function build(adapter: ProviderAdapter = new ClaudeAdapter("", {})) {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    const cwd = makeDir();
    const historyRoot = makeDir();
    const config = { dataDir: makeDir(), allowedRoots: [cwd], publicUrl: "http://127.0.0.1" } as unknown as AppConfig;
    const database = openDatabase(config);
    database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'manual')").run(cwd);
    const file = path.join(historyRoot, "s1.jsonl");
    database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, busy) SELECT id, 'claude', 's1', 'wam_background', 'running', '알림', ?, 0 FROM projects WHERE path = ?").run(file, cwd);
    const chatId = (database.prepare("SELECT id FROM chats").get() as { id: number }).id;
    (adapter as { historyRoot: string }).historyRoot = historyRoot;
    const sent: string[] = [];
    const notifier: Notifier = { notify: async (_id, _type, text) => { sent.push(text); } };
    const realtime = { broadcast: () => undefined } as unknown as RealtimeHub;
    const sync = new HistorySynchronizer(config, database, [adapter], realtime, notifier, new HistoryCache(), new ApprovalService(config, database, realtime, notifier), new AgentAccountService(config, database));
    let records: unknown[] = [];
    // 주어진 시각으로 옮겨 기록을 덧붙이고 한 번 동기화한다.
    const step = (seconds: number, ...added: unknown[]) => {
      vi.setSystemTime(START + seconds * 1_000);
      if (added.length) { records = [...records, ...added]; fs.writeFileSync(file, jsonl(records)); }
      sync.syncAll(true);
    };
    return { cwd, chatId, database, sync, sent, step };
  }

  it("작업이 끝나고 후속 답변까지 나온 뒤 한 번만 보낸다", () => {
    const { cwd, database, sync, sent, step } = build();
    step(1, claude.user(cwd, "테스트 돌려줘", 0), claude.result(cwd, { isAsync: true, agentId: "b1" }, 1));
    step(2, claude.answer(cwd, "테스트 결과를 기다립니다.", 2));
    step(120);
    expect(sent).toEqual([]);
    expect(sync.hasBackgroundWork()).toBe(true);
    // 종료 직후 CLI가 새 턴을 시작하기 전의 짧은 틈에도 보내지 않는다.
    step(130, claude.finished("b1", 130));
    expect(sent).toEqual([]);
    step(131, claude.user(cwd, "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>", 131));
    step(170, claude.answer(cwd, "모두 통과했습니다.", 170));
    step(200);
    expect(sent).toHaveLength(1);
    expect(sync.hasBackgroundWork()).toBe(false);
    database.close();
  });

  it("작업이 끝났는데 후속 답변이 없으면 잠시 뒤 보낸다", () => {
    const { cwd, database, sent, step } = build();
    step(2, claude.user(cwd, "맡겨줘", 0), claude.result(cwd, { isAsync: true, agentId: "a1" }, 1), claude.answer(cwd, "맡겼습니다.", 2));
    step(60, claude.finished("a1", 60));
    expect(sent).toEqual([]);
    step(75);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain("계속 돌고");
    database.close();
  });

  it("뒤에 띄운 명령은 기다리지 않고 바로 알린다", () => {
    const { cwd, database, sent, step } = build();
    step(2, claude.user(cwd, "서버 띄워줘", 0), claude.result(cwd, { backgroundTaskId: "dev" }, 1), claude.answer(cwd, "띄웠습니다.", 2));
    step(5);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain("계속 돌고");
    database.close();
  });

  it("종료 기록이 없는 서브 에이전트는 60분까지만 기다리고, 그 뒤 턴은 바로 알린다", () => {
    const { cwd, database, sent, step } = build();
    step(2, claude.user(cwd, "맡겨줘", 0), claude.result(cwd, { isAsync: true, agentId: "lost" }, 1), claude.answer(cwd, "맡겼습니다.", 2));
    step(59 * 60);
    expect(sent).toEqual([]);
    step(61 * 60);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("뒤에서 1개 작업이 계속 돌고 있습니다.");
    step(62 * 60, claude.user(cwd, "고쳐줘", 62 * 60 - 1), claude.answer(cwd, "고쳤습니다.", 62 * 60));
    step(62 * 60 + 3);
    expect(sent).toHaveLength(2);
    database.close();
  });

  it("뒤에서 도는 작업이 없으면 한도 안내가 덧붙는지 3초만 보고 보낸다 (#400)", () => {
    const { cwd, database, sent, step } = build();
    step(2, claude.user(cwd, "질문", 0), claude.answer(cwd, "답변", 2));
    expect(sent).toEqual([]);
    step(5);
    expect(sent).toHaveLength(1);
    database.close();
  });

  it("공급자가 다 쉬는 중이라고 알려주면 종료 기록이 없어도 기다리지 않는다", () => {
    const adapter = Object.assign(new ClaudeAdapter("", {}), { hasRunningBackgroundWork: () => false });
    const { cwd, database, sent, step } = build(adapter);
    step(2, claude.user(cwd, "질문", 0), claude.result(cwd, { isAsync: true, agentId: "b1" }, 1), claude.answer(cwd, "답변", 2));
    step(5);
    expect(sent).toHaveLength(1);
    database.close();
  });
});

it("대기 중인 채팅만 뒤에서 작업중으로 바꿔 표시한다", () => {
  const idle = { label: "대기중", className: "idle" };
  expect(withBackgroundWork(idle, 3)).toEqual({ label: "뒤에서 작업중 3", className: "background" });
  expect(withBackgroundWork(idle)).toBe(idle);
  for (const className of ["working", "needs-approval", "stopped", "error"]) expect(withBackgroundWork({ label: "x", className }, 1).className).toBe(className);
});
