import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/server/core/database";
import type { AppConfig } from "../src/server/core/config";
import Database from "better-sqlite3";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ApprovalService } from "../src/server/services/approval";
import { HistoryCache } from "../src/server/services/history-cache";
import { HistorySynchronizer } from "../src/server/services/history-sync";
import type { Notifier } from "../src/server/services/notifier";
import type { RealtimeHub } from "../src/server/services/realtime";

const roots: string[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-23T10:00:00.000Z")); });
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// 다른 앱이 쓰는 기록 파일을 흉내 낸다. 쓸 때마다 가짜 시계의 현재 시각을 수정 시각으로 남긴다.
const FILES = {
  claude: ["projects", "p/s1.jsonl"], codex: ["sessions", "2026/12/23/rollout-2026-12-23T10-00-00-s1.jsonl"],
  grok: ["sessions", "p/s1/chat_history.jsonl"], antigravity: ["brain", "s1/.system_generated/logs/transcript.jsonl"],
};
function setup(provider: keyof typeof FILES) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-external-"))); roots.push(root);
  const project = path.join(root, "project"); const config = path.join(root, `.${provider}`);
  const file = path.join(config, ...FILES[provider]);
  for (const dir of [project, path.dirname(file), path.join(root, "data"), path.join(config, "sessions")]) fs.mkdirSync(dir, { recursive: true });
  const appConfig = { rootDir: root, homeDir: root, dataDir: path.join(root, "data"), projectsDir: path.join(root, "Projects"), allowedRoots: [root], showExternalChats: true } as unknown as AppConfig;
  const database = openDatabase(appConfig); const events: unknown[] = [];
  const realtime = { broadcast: (type: string, payload: unknown) => { if (type === "chat_external_busy") events.push(payload); } } as unknown as RealtimeHub;
  const notifications: Notifier = { notify: async () => undefined };
  const adapter = provider === "claude" ? new ClaudeAdapter("", {}) : provider === "codex" ? new CodexAdapter() : provider === "grok" ? new GrokAdapter() : new AntigravityAdapter();
  const historyRoot = path.join(config, FILES[provider][0]!);
  Object.assign(adapter, { historyRoot, ...(provider === "antigravity" ? { historyRootsFor: () => [historyRoot] } : {}) });
  const createSync = () => new HistorySynchronizer(appConfig, database, [adapter], realtime, notifications, new HistoryCache(), new ApprovalService(appConfig, database, realtime, notifications), new AgentAccountService(appConfig, database));
  const appendTo = (target: string, ...records: object[]) => {
    const now = new Date();
    fs.appendFileSync(target, records.map((record) => `${JSON.stringify({ timestamp: now.toISOString(), sessionId: "s1", cwd: project, ...record })}\n`).join(""));
    fs.utimesSync(target, now, now);
  };
  const append = (...records: object[]) => appendTo(file, ...records);
  const beside = (name: string, ...records: object[]) => appendTo(path.join(path.dirname(file), name), ...records);
  const state = () => database.prepare("SELECT status, busy, external_busy AS external FROM chats").get();
  const cli = (status: string, pid = process.pid) => fs.writeFileSync(path.join(config, "sessions/1.json"), JSON.stringify({ pid, sessionId: "s1", status, startedAt: 1 }));
  return { database, createSync, append, beside, state, cli, events, project, config, file };
}
const later = (seconds: number): void => { vi.setSystemTime(Date.now() + seconds * 1000); };
const OFF = { status: "stopped", busy: 0, external: 0 }; const ON = { ...OFF, external: 1 };

const user = (content: string) => ({ type: "user", uuid: `u-${content}`, message: { role: "user", content } });
const answer = (text: string, stop: string) => ({ type: "assistant", uuid: `a-${text}`, message: { id: `m-${text}`, role: "assistant", stop_reason: stop, content: [{ type: "text", text }] } });
const codexMeta = { type: "session_meta", payload: { id: "s1" } };
const codexUser = (id: string) => ({ type: "response_item", payload: { type: "message", id, role: "user", content: [{ type: "input_text", text: `질문 ${id}` }] } });
const codexEvent = (type: string) => ({ type: "event_msg", payload: { type } });

describe("다른 앱에서 작업 중인 대화 (#151)", () => {
  it("Codex 앱이 답변하는 동안만 작업 중으로 보이고 WAM의 작업 상태는 바꾸지 않는다", () => {
    const { createSync, append, state, events } = setup("codex");
    const sync = createSync(); later(1);
    append({ ...codexMeta, payload: { ...codexMeta.payload, cwd: path.join(roots[0]!, "project") } }, codexEvent("task_started"), codexUser("1"));
    sync.syncAll(true);
    expect(state()).toEqual(ON);
    later(2); append(codexEvent("task_complete")); sync.syncActive(true);
    expect(state()).toEqual(OFF);
    later(60); append(codexEvent("task_started"), codexUser("2")); sync.syncActive(true);
    expect(state()).toEqual(ON);
    expect(events).toEqual([{ chatId: 1, busy: true }, { chatId: 1, busy: false }, { chatId: 1, busy: true }]);
  });

  it("Grok은 본문이 멈춰도 옆 파일에 기록이 이어지면 작업 중이고, 턴 종료 기록이 오면 끝난다", () => {
    const { createSync, append, beside, state, project, file } = setup("grok");
    fs.writeFileSync(path.join(path.dirname(file), "summary.json"), JSON.stringify({ info: { id: "s1", cwd: project }, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), current_model_id: "grok-4.6" }));
    const sync = createSync(); later(1);
    beside("events.jsonl", { ts: new Date().toISOString(), type: "turn_started" });
    append({ type: "user", content: [{ type: "text", text: "<user_query>\n질문\n</user_query>" }], prompt_index: 0 });
    sync.syncAll(true); expect(state()).toEqual(ON);
    // 본문은 그대로인데 옆 파일만 늘어난다.
    later(9 * 60); beside("updates.jsonl", { method: "session/update", params: {} }); sync.syncAll(true);
    later(9 * 60); sync.syncActive(true); expect(state()).toEqual(ON);
    beside("events.jsonl", { ts: new Date().toISOString(), type: "turn_ended" }); sync.syncActive(true);
    expect(state()).toEqual(OFF);
  });

  it("agy는 답변하는 동안 작업 중이고, 기록 없이 취소돼도 요약 DB가 유휴로 바뀌면 끝난다", () => {
    const { createSync, append, state, project, config } = setup("antigravity");
    const summaries = new Database(path.join(config, "conversation_summaries.db"));
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, parent_conversation_id TEXT, last_modified_time TEXT)");
    summaries.prepare("INSERT INTO conversation_summaries VALUES ('s1', '제목', ?, 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-23 09:00:00.000000000+00:00')").run(JSON.stringify([`file://${project}`]));
    const step = (type: string, extra: object) => ({ type, status: "DONE", created_at: new Date().toISOString(), ...extra });
    const sync = createSync(); later(10);
    append(step("USER_INPUT", { step_index: 0, source: "USER_EXPLICIT", content: "<USER_REQUEST>\n질문\n</USER_REQUEST>" }), step("PLANNER_RESPONSE", { step_index: 1, source: "MODEL", tool_calls: [{ name: "run_command", args: {} }] }));
    sync.syncAll(true); expect(state()).toEqual(ON);
    later(5);
    summaries.prepare("UPDATE conversation_summaries SET last_modified_time = ?").run(new Date().toISOString().replace("T", " ").replace("Z", "000000+00:00")); summaries.close();
    sync.syncActive(true); expect(state()).toEqual(OFF);
    later(30); append(step("USER_INPUT", { step_index: 2, source: "USER_EXPLICIT", content: "<USER_REQUEST>\n다시\n</USER_REQUEST>" })); sync.syncActive(true);
    expect(state()).toEqual(ON);
    later(5); append(step("PLANNER_RESPONSE", { step_index: 3, source: "MODEL", content: "답변" })); sync.syncActive(true);
    expect(state()).toEqual(OFF);
  });

  it("앱이 답변 도중 꺼져 기록이 10분 넘게 멈추면 작업 중을 거둔다", () => {
    const { createSync, append, state } = setup("claude");
    const sync = createSync(); later(1); append(user("질문"), answer("확인합니다", "tool_use")); sync.syncAll(true);
    expect(state()).toEqual(ON);
    later(9 * 60); sync.syncActive(true); expect(state()).toEqual(ON);
    later(2 * 60); sync.syncActive(true); expect(state()).toEqual(OFF);
  });

  it("Claude는 살아 있는 CLI가 남긴 상태를 우선하고, 죽은 CLI의 상태는 보지 않는다", () => {
    const { createSync, append, state, cli } = setup("claude");
    append(user("질문")); later(20 * 60);
    const sync = createSync(); sync.syncAll(true);
    expect(state()).toEqual(OFF);
    cli("busy"); sync.syncActive(true); expect(state()).toEqual(ON);
    cli("idle"); sync.syncActive(true); expect(state()).toEqual(OFF);
    cli("busy", 2 ** 30); sync.syncActive(true); expect(state()).toEqual(OFF);
  });

  it("답변이 끝났거나 사용자가 멈춘 대화는 작업 중이 아니다", () => {
    for (const last of [answer("끝", "end_turn"), user("[Request interrupted by user]")]) {
      const { createSync, append, state } = setup("claude");
      const sync = createSync(); later(1); append(user("질문"), last); sync.syncAll(true);
      expect(state()).toEqual(OFF);
    }
  });

  it("Codex 앱의 답변이 끝나면 완료 시각을 알리고, 답변 없이 끝난 턴은 알리지 않는다 (#197)", () => {
    const { createSync, append, state, events } = setup("codex");
    const reply = { type: "response_item", payload: { type: "message", id: "r1", role: "assistant", content: [{ type: "output_text", text: "답변" }] } };
    const sync = createSync(); later(1);
    append({ ...codexMeta, payload: { ...codexMeta.payload, cwd: path.join(roots[0]!, "project") } }, codexEvent("task_started"), codexUser("1")); sync.syncAll(true);
    later(2); append(reply, codexEvent("task_complete")); sync.syncActive(true);
    expect(state()).toEqual(OFF);
    expect(events.at(-1)).toEqual({ chatId: 1, busy: false, doneAt: "2026-12-23T10:00:03.000Z" });
    later(60); append(codexEvent("task_started"), codexUser("2")); sync.syncActive(true);
    later(2); append(codexEvent("task_complete")); sync.syncActive(true);
    expect(events.at(-1)).toEqual({ chatId: 1, busy: false });
  });

  it("앱에서 끝난 답변만 완료 시각을 남기고, WAM에서 켜면 지운다 (#197)", () => {
    const { database, createSync, append } = setup("claude");
    const doneAt = () => (database.prepare("SELECT external_done_at AS at FROM chats").get() as { at: string | null }).at;
    const sync = createSync(); later(1); append(user("예전 질문"), answer("예전 답변", "end_turn")); sync.syncAll(false);
    // 서버를 켤 때 읽은 지난 답변은 방금 끝난 것이 아니다.
    expect(doneAt()).toBeNull();
    later(60); append(user("질문")); sync.syncActive(true);
    later(10); append(answer("끝", "end_turn")); sync.syncActive(true);
    expect(doneAt()).toBe(new Date().toISOString());
    database.prepare("UPDATE chats SET status = 'running'").run(); sync.syncActive(true);
    expect(doneAt()).toBeNull();
    // WAM에서 끝낸 답변은 앱 완료가 아니다.
    later(10); append(user("WAM 질문"), answer("WAM 답변", "end_turn")); sync.syncActive(true);
    database.prepare("UPDATE chats SET status = 'stopped'").run(); later(10); sync.syncActive(true);
    expect(doneAt()).toBeNull();
    later(60); append(user("다시 앱에서")); sync.syncActive(true);
    later(5); append(user("[Request interrupted by user]")); sync.syncActive(true);
    expect(doneAt()).toBeNull();
  });

  it("WAM에서 답변 도중 끈 채팅은 작업 중으로 보지 않고, 그 뒤 앱에서 이어 쓰면 보인다", () => {
    const { database, createSync, append, state } = setup("claude");
    const sync = createSync(); later(1); append(user("질문")); sync.syncAll(true);
    database.prepare("UPDATE chats SET status = 'running'").run();
    later(2); append(answer("확인합니다", "tool_use")); sync.syncActive(true);
    expect(state()).toEqual({ status: "running", busy: 1, external: 0 });
    database.prepare("UPDATE chats SET status = 'stopped'").run();
    later(2); append(answer("마저 씀", "tool_use")); sync.syncActive(true);
    expect(state()).toEqual(OFF);
    later(60); append(user("앱에서 이어서")); sync.syncActive(true);
    expect(state()).toEqual(ON);
  });

  it("서버를 다시 켜면 표시를 지우고 다시 확인하며, 지워진 채팅에는 신호를 되풀이하지 않는다", () => {
    const { database, createSync, append, state, events } = setup("claude");
    const first = createSync(); later(1); append(user("질문")); first.syncAll(true);
    expect(state()).toEqual(ON);
    const second = createSync(); second.start(); second.stop();
    expect(state()).toEqual(OFF);
    later(1); append(answer("계속", "tool_use")); second.syncActive(true);
    expect(state()).toEqual(ON);
    const sent = events.length;
    database.prepare("DELETE FROM chats").run();
    second.syncActive(true); second.syncActive(true);
    expect(events).toHaveLength(sent);
  });
});
