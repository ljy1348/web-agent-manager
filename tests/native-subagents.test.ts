import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { createAgentDelegationRouter } from "../src/server/routes/agent-delegation-routes";
import { NativeSubagentService } from "../src/server/services/native-subagents";
import type { ChatRecord, Provider } from "../src/shared/types";
import { mergeWorkingSubagentCounts, nativeSubagentActivity } from "../src/client/components/SubagentManager";

const temporaryRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(dir);
  return dir;
}

function createAdapters(): ProviderAdapter[] {
  return [
    new ClaudeAdapter("", {}),
    new CodexAdapter(),
    new AntigravityAdapter(),
    new GrokAdapter(),
  ];
}

function makeChat(overrides: Partial<ChatRecord>): ChatRecord {
  return {
    id: 1,
    project_id: 1,
    provider: "claude",
    account_id: null,
    provider_session_id: "sess-1",
    tmux_name: "chat-1",
    status: "running",
    title: "테스트 채팅",
    history_file: null,
    git_branch: null,
    worktree_path: null,
    last_error: null,
    busy: 0,
    last_user_activity_at: null,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function createTestDb(root: string): AppDatabase {
  return openDatabase({
    rootDir: root,
    dataDir: root,
    homeDir: root,
    host: "127.0.0.1",
    port: 0,
    publicUrl: "",
    allowedRoots: ["/"],
    sessionTtlHours: 1,
    runtimeEnabled: false,
    slack: {},
    ntfy: { serverUrl: "https://ntfy.sh" },
  });
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("NativeSubagentService", () => {
  it("Claude subagents/*.jsonl + meta.json을 수집하고 대화를 파싱한다", () => {
    const root = makeTempDir("wam-native-claude-");
    const sessionId = "claude-parent-1";
    const parentFile = path.join(root, `${sessionId}.jsonl`);
    fs.writeFileSync(parentFile, "");
    const subDir = path.join(root, sessionId, "subagents");
    fs.mkdirSync(subDir, { recursive: true });

    const subJsonl = path.join(subDir, "agent-abc123.jsonl");
    fs.writeFileSync(subJsonl, [
      JSON.stringify({ type: "user", uuid: "u1", sessionId, cwd: root, timestamp: "2026-12-20T01:00:00Z", message: { role: "user", content: "코드베이스 탐색해줘" } }),
      JSON.stringify({ type: "assistant", uuid: "a1", sessionId, cwd: root, timestamp: "2026-12-20T01:00:05Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "탐색 완료했습니다." }] } }),
    ].join("\n"));
    fs.writeFileSync(path.join(subDir, "agent-abc123.meta.json"), JSON.stringify({
      agentType: "explore",
      description: "코드베이스 구조 조사",
      model: "claude-haiku-5-5",
      spawnDepth: 1,
      requestShape: "background",
      finished: false,
    }));

    const service = new NativeSubagentService(createAdapters());
    const chat = makeChat({ provider: "claude", provider_session_id: sessionId, history_file: parentFile, busy: 1 });
    const list = service.listForChat(chat);
    expect(list.swarm).toBeNull();
    expect(list.subagents).toHaveLength(1);
    expect(list.subagents[0]).toMatchObject({
      id: "claude:abc123",
      provider: "claude",
      kind: "subagent",
      role: "explore",
      title: "코드베이스 구조 조사",
      model: "claude-haiku-5-5",
      status: "working",
      hasTranscript: true,
    });

    const detail = service.readDetail(chat, "claude:abc123");
    expect(detail?.messages.map((m) => m.content)).toEqual(["코드베이스 탐색해줘", "탐색 완료했습니다."]);
    expect(service.readDetail(chat, "claude:../../etc/passwd")).toBeNull();
  });

  it("완료 기록이 없는 Claude 백그라운드 작업은 부모가 쉬고 있어도 기록이 답변으로 끝나기 전까지 작업 중이다", () => {
    const root = makeTempDir("wam-native-claude-background-");
    const sessionId = "claude-parent-bg";
    const parentFile = path.join(root, `${sessionId}.jsonl`);
    fs.writeFileSync(parentFile, "");
    const subDir = path.join(root, sessionId, "subagents");
    fs.mkdirSync(subDir, { recursive: true });
    const file = path.join(subDir, "agent-review1.jsonl");
    const user = { type: "user", message: { role: "user", content: "리뷰해줘" } };
    const call = { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } };
    const result = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
    const partial = { type: "assistant", message: { role: "assistant", stop_reason: null, content: [{ type: "text", text: "확인 중" }] } };
    const answer = { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "문제 없습니다." }] } };
    const request = { type: "api-request", id: "r1" };
    // 기록 내용·부모 상태·기록이 멈춘 시간(분)·완료 기록 여부에 따른 판정을 본다. 부모는 항상 쉬는 중(busy 0)이다.
    const statusOf = (records: unknown[], idleMinutes: number, chat: Partial<ChatRecord> = {}, finished?: boolean) => {
      fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n"));
      fs.writeFileSync(path.join(subDir, "agent-review1.meta.json"), JSON.stringify({ description: "/code-review", requestShape: "background", finished }));
      const at = new Date(Date.now() - idleMinutes * 60_000);
      fs.utimesSync(file, at, at);
      return new NativeSubagentService(createAdapters()).listForChat(makeChat({ provider: "claude", provider_session_id: sessionId, history_file: parentFile, busy: 0, ...chat })).subagents[0].status;
    };

    for (const records of [[user], [user, call], [user, call, result, request], [user, partial]]) expect(statusOf(records, 5)).toBe("working");
    expect(statusOf([user, call, result, answer, request], 0)).toBe("completed");
    expect(statusOf([user, call, result], 0, {}, true)).toBe("completed");
    // 강제 종료돼 답변 없이 멈춘 기록은 한도가 지나거나 채팅이 꺼지면 작업 중으로 남기지 않는다.
    expect(statusOf([user, call], 16)).toBe("completed");
    expect(statusOf([user, call], 0, { status: "stopped" })).toBe("completed");
  });

  it("Codex state_*.sqlite thread_spawn_edges와 경로 밖 rollout_path 차단을 처리한다", () => {
    const root = makeTempDir("wam-native-codex-");
    const codexHome = path.join(root, ".codex");
    const sessDir = path.join(codexHome, "sessions", "2026", "12", "20");
    fs.mkdirSync(sessDir, { recursive: true });
    const parentFile = path.join(sessDir, "rollout-parent.jsonl");
    const childFile = path.join(sessDir, "rollout-child.jsonl");
    const outsideFile = path.join(root, "outside-secret.jsonl");
    fs.writeFileSync(parentFile, "");
    fs.writeFileSync(outsideFile, "secret");
    fs.writeFileSync(childFile, [
      JSON.stringify({ timestamp: "2026-12-20T01:00:00Z", type: "session_meta", payload: { id: "child-1", cwd: root, base_instructions: { text: "x".repeat(24 * 1024) }, source: { subagent: { thread_spawn: { parent_thread_id: "codex-parent", depth: 1, agent_role: "reviewer" } } } } }),
      JSON.stringify({ timestamp: "2026-12-20T01:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "리뷰해줘" }] } }),
      JSON.stringify({ timestamp: "2026-12-20T01:00:02Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "문제 없습니다." }] } }),
    ].join("\n"));

    const stateDb = new Database(path.join(codexHome, "state_5.sqlite"));
    stateDb.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, agent_nickname TEXT, agent_role TEXT, agent_path TEXT);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL);
    `);
    stateDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "child-1", childFile, 1797750000, 1797750060, "{}", "코드 리뷰 워커", "rev-1", "reviewer", "/root/reviewer",
    );
    stateDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "child-escape", outsideFile, 1797750000, 1797750060, "{}", "탈출 시도", null, null, null,
    );
    stateDb.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)").run("codex-parent", "child-1", "running");
    stateDb.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)").run("codex-parent", "child-escape", "completed");
    stateDb.close();

    const codexAdapter = new CodexAdapter();
    expect(codexAdapter.isHiddenHistoryFile(childFile)).toBe(true);
    fs.writeFileSync(parentFile, JSON.stringify({ timestamp: "2026-12-20T01:00:00Z", type: "session_meta", payload: { id: "codex-parent", cwd: root, source: "cli" } }) + "\n");
    expect(codexAdapter.isHiddenHistoryFile(parentFile)).toBe(false);

    const service = new NativeSubagentService(createAdapters(), { homeDir: root });
    const chat = makeChat({ provider: "codex", provider_session_id: "codex-parent", history_file: parentFile });
    const list = service.listForChat(chat);
    expect(list.subagents).toHaveLength(2);
    const valid = list.subagents.find((s) => s.id === "codex:child-1");
    const escaped = list.subagents.find((s) => s.id === "codex:child-escape");
    expect(valid).toMatchObject({ role: "reviewer", title: "코드 리뷰 워커", status: "working", hasTranscript: true });
    expect(escaped?.hasTranscript).toBe(false);

    const detail = service.readDetail(chat, "codex:child-1");
    expect(detail?.messages.some((m) => m.content.includes("문제 없습니다."))).toBe(true);
    expect(service.readDetail(chat, "codex:child-escape")?.messages).toEqual([]);
  });

  it("Codex 연결 값이 계속 open이어도 자식 기록의 마지막 턴으로 작업 중과 완료를 가른다", () => {
    const root = makeTempDir("wam-native-codex-open-");
    const codexHome = path.join(root, ".codex");
    const sessDir = path.join(codexHome, "sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    const parentFile = path.join(sessDir, "rollout-parent.jsonl");
    const childFile = path.join(sessDir, "rollout-child.jsonl");
    fs.writeFileSync(parentFile, "");
    const stateDb = new Database(path.join(codexHome, "state_5.sqlite"));
    stateDb.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, agent_nickname TEXT, agent_role TEXT, agent_path TEXT);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL);
    `);
    stateDb.prepare("INSERT INTO threads VALUES ('child-1', ?, 1797750000, 1797750060, '{}', '테스트 실행', null, null, null)").run(childFile);
    stateDb.prepare("INSERT INTO thread_spawn_edges VALUES ('codex-parent', 'child-1', 'open')").run();
    stateDb.close();
    // 실제 기록처럼 자식은 부모 턴을 이어받아 중단 기록 하나를 남긴 뒤 자기 턴을 시작한다.
    const statusOf = (events: string[], idleMinutes = 0, chat: Partial<ChatRecord> = {}) => {
      fs.writeFileSync(childFile, events.map((type) => JSON.stringify({ type: "event_msg", payload: { type } })).join("\n"));
      const at = new Date(Date.now() - idleMinutes * 60_000);
      fs.utimesSync(childFile, at, at);
      return new NativeSubagentService(createAdapters(), { homeDir: root }).listForChat(makeChat({ provider: "codex", provider_session_id: "codex-parent", history_file: parentFile, busy: 0, ...chat })).subagents[0].status;
    };
    expect(statusOf(["task_started", "turn_aborted", "task_started"], 5)).toBe("working");
    expect(statusOf(["task_started", "task_complete"])).toBe("completed");
    expect(statusOf(["task_started", "turn_aborted"])).toBe("stopped");
    expect(statusOf(["task_started"], 16)).toBe("stopped");
    expect(statusOf(["task_started"], 0, { status: "stopped" })).toBe("stopped");
  });

  // #230: 자식을 찾느라 같은 날짜의 기록을 몇 초마다 모두 끝까지 읽어 서버가 멈췄다.
  it("Codex 날짜 폴더의 기록은 첫 줄만, 파일마다 한 번만 읽는다", () => {
    const root = makeTempDir("wam-native-codex-scan-");
    const dir = path.join(root, ".codex", "sessions", "2026", "12", "25");
    fs.mkdirSync(dir, { recursive: true });
    const meta = (id: string, source: unknown) => `${JSON.stringify({ type: "session_meta", payload: { id, source, base_instructions: { text: "가".repeat(60_000) } } })}\n`;
    const parentFile = path.join(dir, "rollout-parent.jsonl");
    fs.writeFileSync(parentFile, meta("codex-parent", "cli"));
    for (let index = 0; index < 20; index += 1) fs.writeFileSync(path.join(dir, `rollout-other-${index}.jsonl`), meta(`other-${index}`, "cli") + `${"x".repeat(1024)}\n`.repeat(2048));
    fs.writeFileSync(path.join(dir, "rollout-child.jsonl"), meta("child-1", { subagent: { thread_spawn: { parent_thread_id: "codex-parent", depth: 1, agent_nickname: "검토자" } } }) + `${JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } })}\n`);
    const writing = path.join(dir, "rollout-writing.jsonl");
    fs.writeFileSync(writing, '{"type":"session_meta"');

    const list = (sessionId = "codex-parent") => new NativeSubagentService(createAdapters(), { homeDir: root }).listForChat(makeChat({ provider: "codex", provider_session_id: sessionId, history_file: parentFile })).subagents;
    const read = vi.spyOn(fs, "readSync");
    const whole = vi.spyOn(fs, "readFileSync");
    const bytes = () => read.mock.results.reduce((sum, result) => sum + (typeof result.value === "number" ? result.value : 0), 0);
    try {
      expect(list().map((item) => [item.title, item.status])).toEqual([["검토자", "completed"]]);
      expect(whole).not.toHaveBeenCalled();
      expect(bytes()).toBeLessThan(22 * 5 * 64 * 1024);
      read.mockClear();
      // 다른 채팅이 같은 폴더를 봐도 확인한 기록은 다시 열지 않고, 쓰는 중이던 기록만 다시 본다.
      expect(list("another-parent")).toEqual([]);
      expect(read.mock.calls.length).toBeLessThanOrEqual(2);
      fs.writeFileSync(writing, meta("child-2", { subagent: { thread_spawn: { parent_thread_id: "codex-parent", depth: 1, agent_nickname: "늦은 자식" } } }));
      expect(list().map((item) => item.title).sort()).toEqual(["검토자", "늦은 자식"]);
    } finally {
      read.mockRestore();
      whole.mockRestore();
    }
  });

  it("Antigravity INVOKE_SUBAGENT와 Swarm(members/plan/board)을 함께 수집한다", () => {
    const root = makeTempDir("wam-native-agy-");
    const appDataDir = path.join(root, ".gemini", "antigravity-cli");
    const brainRoot = path.join(appDataDir, "brain");
    const parentId = "parent-conv";
    const childId = "child-sub";
    const workerId = "worker-conv";

    const parentLogs = path.join(brainRoot, parentId, ".system_generated", "logs");
    const swarmDir = path.join(brainRoot, parentId, ".system_generated", "swarm");
    const childLogs = path.join(brainRoot, childId, ".system_generated", "logs");
    const workerLogs = path.join(brainRoot, workerId, ".system_generated", "logs");
    fs.mkdirSync(parentLogs, { recursive: true });
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.mkdirSync(childLogs, { recursive: true });
    fs.mkdirSync(workerLogs, { recursive: true });

    const parentTranscript = path.join(parentLogs, "transcript.jsonl");
    fs.writeFileSync(parentTranscript, [
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Code Researcher\"", TypeName: "\"research\"", Model: "\"flash\"", Prompt: "\"조사해줘\"" } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", created_at: "2026-12-20T02:00:00Z", content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}` }),
    ].join("\n"));

    const sumDb = new Database(path.join(appDataDir, "conversation_summaries.db"));
    sumDb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, parent_conversation_id TEXT, last_modified_time TEXT)`);
    sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, '', '[]', 'CASCADE_RUN_STATUS_IDLE', 0, ?, '2026-12-20T02:00:06Z')").run(childId, parentId);
    sumDb.close();

    fs.writeFileSync(path.join(childLogs, "transcript.jsonl"), [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-20T02:00:01Z", content: "<USER_REQUEST>\n조사해줘\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-20T02:00:05Z", content: "조사 결과입니다." }),
    ].join("\n"));

    fs.writeFileSync(path.join(workerLogs, "transcript.jsonl"), [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-20T02:01:00Z", content: "@parser parser.ts 수정" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-20T02:01:10Z", content: "[done] 수정 완료" }),
    ].join("\n"));

    fs.writeFileSync(path.join(swarmDir, "members.json"), JSON.stringify({
      title: "파서 리팩토링 스웜",
      members: {
        coordinator: { conversation_id: parentId },
        parser: { conversation_id: workerId, model: "gemini-4-neon-high", role: "parser", state: "working" },
      },
    }));
    fs.writeFileSync(path.join(swarmDir, "plan.json"), JSON.stringify({
      goal: { title: "파서 구조 개선", line: "파서와 테스트를 병렬 정리" },
      tasks: { parser: "parser.ts 정리" },
      threads: [{ id: "t1", title: "코어 파서", goal: "테스트 통과", tasks: ["parser"] }],
    }));
    fs.writeFileSync(path.join(swarmDir, "board.jsonl"), [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@parser 작업 시작", time: "2026-12-20T02:01:00Z" }),
      JSON.stringify({ seq: 2, agent: "parser", text: "[done] 완료했습니다", time: "2026-12-20T02:01:12Z" }),
    ].join("\n"));

    const service = new NativeSubagentService(createAdapters());
    const chat = makeChat({ provider: "antigravity", provider_session_id: parentId, history_file: parentTranscript });
    const list = service.listForChat(chat);

    expect(list.swarm).toMatchObject({
      title: "파서 리팩토링 스웜",
      goalTitle: "파서 구조 개선",
      memberCount: 1,
      workingCount: 1,
    });
    expect(list.swarm?.boardMessages).toHaveLength(2);
    expect(list.subagents).toHaveLength(2);
    expect(list.subagents.find((s) => s.id === "agy-swarm:parser")).toMatchObject({
      kind: "swarm",
      title: "parser.ts 정리",
      model: "gemini-4-neon-high",
      status: "working",
    });
    expect(list.subagents.find((s) => s.id === `agy:${childId}`)).toMatchObject({
      kind: "subagent",
      role: "Code Researcher",
      title: "Code Researcher",
      model: "flash",
      status: "completed",
      hasTranscript: true,
    });

    // conversation_summaries.db 없이도 폴백 파서로 워커 대화를 읽는다.
    const workerDetail = service.readDetail(chat, "agy-swarm:parser");
    expect(workerDetail?.messages.map((m) => m.content)).toEqual(["@parser parser.ts 수정", "[done] 수정 완료"]);
  });

  it("Grok subagents meta.json과 output.json을 수집해 상세 출력을 돌려준다", () => {
    const root = makeTempDir("wam-native-grok-");
    const sessDir = path.join(root, "%2Ftmp%2Fproj", "grok-parent");
    const subDir = path.join(sessDir, "subagents", "sub-1");
    fs.mkdirSync(subDir, { recursive: true });
    const historyFile = path.join(sessDir, "chat_history.jsonl");
    fs.writeFileSync(historyFile, "");
    fs.writeFileSync(path.join(subDir, "meta.json"), JSON.stringify({
      subagent_id: "sub-1",
      parent_session_id: "grok-parent",
      child_session_id: "sub-1",
      subagent_type: "explore",
      description: "보안 점검",
      prompt: "JWT 검증 로직 점검",
    }));
    fs.writeFileSync(path.join(subDir, "output.json"), JSON.stringify({
      schema_version: 1,
      output: "# 점검 결과\n이상 없음",
    }));

    const service = new NativeSubagentService(createAdapters());
    const chat = makeChat({ provider: "grok", provider_session_id: "grok-parent", history_file: historyFile });
    const list = service.listForChat(chat);
    expect(list.subagents).toHaveLength(1);
    expect(list.subagents[0]).toMatchObject({ id: "grok:sub-1", role: "explore", title: "보안 점검", status: "completed" });

    const detail = service.readDetail(chat, "grok:sub-1");
    expect(detail?.finalOutput).toContain("이상 없음");
    expect(detail?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("API 라우트가 네이티브 서브에이전트 목록·상세와 진행 중 배지 합산을 반환한다", async () => {
    const root = makeTempDir("wam-native-route-");
    const database = createTestDb(root);
    const parentFile = path.join(root, "sess-route.jsonl");
    fs.writeFileSync(parentFile, "");
    const subDir = path.join(root, "sess-route", "subagents");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "agent-w1.jsonl"), JSON.stringify({
      type: "user", uuid: "u1", sessionId: "sess-route", cwd: root, timestamp: "2026-12-20T01:00:00Z", message: { role: "user", content: "작업" },
    }));
    fs.writeFileSync(path.join(subDir, "agent-w1.meta.json"), JSON.stringify({
      agentType: "coder", description: "구현 중", finished: false,
    }));

    const childFile = path.join(root, "sess-route-child.jsonl");
    fs.writeFileSync(childFile, "");
    const childSubDir = path.join(root, "sess-route-child", "subagents");
    fs.mkdirSync(childSubDir, { recursive: true });
    fs.writeFileSync(path.join(childSubDir, "agent-c1.jsonl"), JSON.stringify({
      type: "user", uuid: "u2", sessionId: "sess-route-child", cwd: root, timestamp: "2026-12-20T01:01:00Z", message: { role: "user", content: "자식 작업" },
    }));
    fs.writeFileSync(path.join(childSubDir, "agent-c1.meta.json"), JSON.stringify({
      agentType: "explore", description: "위임 내부 탐색", finished: true,
    }));

    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(root);
    database.prepare("INSERT INTO chats(id, project_id, provider, provider_session_id, tmux_name, status, title, history_file, busy) VALUES (1, 1, 'claude', 'sess-route', 'chat-1', 'running', '부모', ?, 1)").run(parentFile);
    database.prepare("INSERT INTO chats(id, project_id, provider, provider_session_id, tmux_name, status, title, history_file, origin) VALUES (2, 1, 'claude', 'sess-route-child', 'chat-2', 'running', '위임 자식', ?, 'delegation')").run(childFile);
    database.prepare("INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status) VALUES ('del-1', 'k-1', 1, 2, '작업 위임', 'sent')").run();

    const nativeService = new NativeSubagentService(createAdapters(), { homeDir: root });
    const app = express();
    app.use(express.json());
    app.use((req: AuthenticatedRequest, _res, next) => {
      req.authUser = { id: 1, username: "admin", role: "admin" };
      next();
    });
    app.use(createAgentDelegationRouter(database, { execute: async () => ({}) } as never, nativeService));

    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const badgeRes = await fetch(`${baseUrl}/projects/1/agent-delegations`);
    const badgeJson = await badgeRes.json() as { nativeWorkingByChatId: Record<string, number> };
    expect(badgeJson.nativeWorkingByChatId).toEqual({ "1": 1 });

    const listRes = await fetch(`${baseUrl}/chats/1/subagents`);
    const listJson = await listRes.json() as {
      nativeSubagents: Array<{ id: string }>;
      delegations: Array<{ target_chat_id: number; target_native_subagents: Array<{ id: string }> }>;
    };
    expect(listJson.nativeSubagents.map((s) => s.id)).toEqual(["claude:w1"]);
    expect(listJson.delegations[0]?.target_native_subagents.map((s) => s.id)).toEqual(["claude:c1"]);

    const detailRes = await fetch(`${baseUrl}/chats/1/subagents/native/${encodeURIComponent("claude:w1")}`);
    expect(detailRes.status).toBe(200);
    const detailJson = await detailRes.json() as { messages: Array<{ content: string }> };
    expect(detailJson.messages[0]?.content).toBe("작업");

    const missingRes = await fetch(`${baseUrl}/chats/1/subagents/native/unknown`);
    expect(missingRes.status).toBe(404);

    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
    database.close();
  });

  it("클라이언트 배지 합산과 상태 라벨 헬퍼가 정확히 동작한다", () => {
    expect(mergeWorkingSubagentCounts({ 10: 2 }, { 10: 1, 20: 3, 30: 0 })).toEqual({ 10: 3, 20: 3 });
    expect(nativeSubagentActivity("working")).toEqual({ label: "작업 중", className: "working" });
    expect(nativeSubagentActivity("waiting")).toEqual({ label: "대기 중", className: "idle" });
    expect(nativeSubagentActivity("completed")).toEqual({ label: "완료", className: "completed" });
    expect(nativeSubagentActivity("stopped")).toEqual({ label: "종료됨", className: "stopped" });
    expect(nativeSubagentActivity("error")).toEqual({ label: "오류", className: "error" });
  });
});
