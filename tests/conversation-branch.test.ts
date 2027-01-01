import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { GrokAdapter } from "../src/server/providers/grok";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { HistoryCache } from "../src/server/services/history-cache";
import { ConversationBranchService, type ConversationBranchSessionController } from "../src/server/services/conversation-branch";
import { HistorySynchronizer } from "../src/server/services/history-sync";
import { SessionBackupService } from "../src/server/services/session-backups";
import { createProjectRouter } from "../src/server/routes/project-routes";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-branch-test-"));
  const projectDir = path.join(dir, "workspace");
  fs.mkdirSync(projectDir, { recursive: true });
  tempDirs.push(dir);
  const config = {
    dataDir: dir,
    homeDir: dir,
    allowedRoots: [dir],
  } as unknown as AppConfig;
  const database = openDatabase(config);
  const projectId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('demo', ?, 'manual')").run(projectDir).lastInsertRowid);
  const userId = Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('admin', 'x', 'admin')").run().lastInsertRowid);
  const user = { id: userId, username: "admin", role: "admin" as const };
  const adapters = [new CodexAdapter(), new ClaudeAdapter("", {}), new AntigravityAdapter(), new GrokAdapter()];
  const accounts = new AgentAccountService(config, database);
  const historyCache = new HistoryCache();
  const broadcasts: Array<{ type: string; payload: unknown }> = [];
  const realtime = { broadcast: (type: string, payload: unknown) => broadcasts.push({ type, payload }) };
  const calls = {
    started: [] as Array<{ chatId: number; resume?: boolean }>,
    forked: [] as Array<{ chatId: number; sourceSessionId: string; newSessionId?: string }>,
    stopped: [] as number[],
    rewindTui: [] as number[],
    rpc: [] as Array<{ method: string; params?: Record<string, unknown> }>,
  };
  let attachedIds = new Set<number>();
  let forkError = "";
  const sessions: ConversationBranchSessionController = {
    isAttached: (chatId) => attachedIds.has(chatId),
    start: (chatId, resume) => {
      calls.started.push({ chatId, resume });
      attachedIds.add(chatId);
      database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(chatId);
    },
    startForked: (chatId, sourceSessionId, newSessionId) => {
      if (forkError) return Promise.reject(new Error(forkError));
      calls.forked.push({ chatId, sourceSessionId, newSessionId });
      attachedIds.add(chatId);
      database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(chatId);
    },
    stop: async (chatId) => {
      calls.stopped.push(chatId);
      attachedIds.delete(chatId);
      database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(chatId);
    },
    triggerRewindTui: async (chatId) => {
      calls.rewindTui.push(chatId);
      const chat = database.prepare("SELECT provider FROM chats WHERE id = ?").get(chatId) as { provider: string };
      return chat.provider === "claude" ? "slash_rewind" : "double_escape";
    },
  };
  const connectCodex = vi.fn(async () => ({
    request: async (method: string, params?: Record<string, unknown>) => {
      calls.rpc.push({ method, params });
      if (method === "thread/fork") {
        return { thread: { id: "codex-forked-thread-99", path: path.join(dir, "forked-rollout.jsonl") } };
      }
      if (method === "thread/resume") return { thread: { id: params?.threadId } };
      if (method === "thread/revert") return { thread: { id: params?.threadId, path: path.join(dir, "reverted-rollout.jsonl") } };
      return {};
    },
    close: vi.fn(),
  }));
  const service = new ConversationBranchService(database, adapters, accounts, sessions, historyCache, realtime, connectCodex);
  return { dir, projectDir, config, database, projectId, user, adapters, accounts, historyCache, broadcasts, calls, attachedIds, service, failFork: (message: string) => { forkError = message; } };
}

describe("ConversationBranchService (네이티브 Fork · Rewind)", () => {
  it("Codex rollout JSONL에서 각 메시지의 turnId를 파싱하고 증분 파싱에서도 유지한다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-codex-turn-"));
    tempDirs.push(dir);
    const rollout = path.join(dir, "rollout-2026-12-20T10-00-00-sess-1.jsonl");
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: "sess-1", cwd: dir, timestamp: "2026-12-20T10:00:00Z" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-001" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-20T10:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "첫 질문" }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-20T10:00:02Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "첫 답변" }] } }),
    ];
    fs.writeFileSync(rollout, `${lines.join("\n")}\n`);

    const adapter = new CodexAdapter();
    const parsed = adapter.parseHistoryFile(rollout);
    expect(parsed?.messages.map((m) => ({ role: m.role, content: m.content, turnId: m.turnId }))).toEqual([
      { role: "user", content: "첫 질문", turnId: "turn-001" },
      { role: "assistant", content: "첫 답변", turnId: "turn-001" },
    ]);

    const moreLines = [
      JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-002", model: "gpt-5.4" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-20T10:01:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "둘째 질문" }] } }),
    ];
    fs.appendFileSync(rollout, `${moreLines.join("\n")}\n`);
    const appended = adapter.appendHistoryLines(rollout, parsed!, moreLines);
    expect(appended?.messages.at(-1)?.turnId).toBe("turn-002");

    // Codex 0.179+ Copy-on-Write(history_base) 분기 롤아웃이 부모 기록을 end_byte_offset까지 정확히 복원하는지 검증한다.
    const cutoffOffset = Buffer.byteLength(`${lines.join("\n")}\n`, "utf8");
    const forkedRollout = path.join(dir, "rollout-2026-12-21T00-52-42-sess-forked.jsonl");
    const forkedLines = [
      JSON.stringify({
        type: "session_meta",
        ordinal: 10,
        payload: {
          id: "sess-forked",
          cwd: dir,
          timestamp: "2026-12-21T00:52:42Z",
          history_base: { thread_id: "sess-1", end_byte_offset: cutoffOffset, end_ordinal_exclusive: 10 },
        },
      }),
    ];
    fs.writeFileSync(forkedRollout, `${forkedLines.join("\n")}\n`);
    const forkedParsed = adapter.parseHistoryFile(forkedRollout);
    expect(forkedParsed?.sessionId).toBe("sess-forked");
    expect(forkedParsed?.messages.map((m) => ({ role: m.role, content: m.content, turnId: m.turnId }))).toEqual([
      { role: "user", content: "첫 질문", turnId: "turn-001" },
      { role: "assistant", content: "첫 답변", turnId: "turn-001" },
    ]);
  });

  it("Codex 채팅은 thread/fork(lastTurnId 포함)와 thread/revert(beforeTurnId)를 네이티브 RPC로 실행한다", async () => {
    const env = createTestEnv();
    const chatId = Number(env.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, busy)
      VALUES (?, 'codex', 'codex-thread-1', 'web_agent_manager_chat_1', 'running', '원본 코덱스', 0)
    `).run(env.projectId).lastInsertRowid);
    env.attachedIds.add(chatId);

    const forked = await env.service.forkChat(chatId, env.user, { turnId: "turn-002" });
    expect(forked.provider).toBe("codex");
    expect(forked.provider_session_id).toBe("codex-forked-thread-99");
    expect(forked.title).toBe("원본 코덱스 (분기)");
    expect(env.calls.rpc[0]).toEqual({
      method: "thread/fork",
      params: { threadId: "codex-thread-1", cwd: env.projectDir, lastTurnId: "turn-002" },
    });
    expect(env.calls.started).toEqual([{ chatId: forked.id, resume: true }]);

    const rewound = await env.service.rewindChat(chatId, env.user, { beforeTurnId: "turn-002", mode: "revert" });
    expect(rewound).toEqual({ rewound: true, mode: "revert", chatId, beforeTurnId: "turn-002" });
    // 실행 중이던 Codex 채팅은 stale TUI 덮어쓰기를 막기 위해 정지 → revert → 재시작한다.
    expect(env.calls.stopped).toEqual([chatId]);
    expect(env.calls.rpc.slice(2)).toEqual([
      { method: "thread/resume", params: { threadId: "codex-thread-1", cwd: env.projectDir } },
      { method: "thread/revert", params: { threadId: "codex-thread-1", beforeTurnId: "turn-002" } },
      { method: "thread/unsubscribe", params: { threadId: "codex-thread-1" } },
    ]);
    expect(env.calls.started.at(-1)).toEqual({ chatId, resume: true });
    expect(env.broadcasts).toContainEqual({ type: "history_updated", payload: { chatId, replace: true } });
    env.database.close();
  });

  it("Claude는 --fork-session과 /rewind TUI 트리거를, Antigravity는 화면 분기와 Esc×2 피커를 실행한다", async () => {
    const env = createTestEnv();
    const claudeChatId = Number(env.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, busy)
      VALUES (?, 'claude', 'claude-sess-1', 'web_agent_manager_chat_10', 'running', '클로드 대화', 0)
    `).run(env.projectId).lastInsertRowid);
    const agyChatId = Number(env.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, busy)
      VALUES (?, 'antigravity', 'agy-sess-1', 'web_agent_manager_chat_11', 'running', 'AGY 대화', 0)
    `).run(env.projectId).lastInsertRowid);

    const forkedClaude = await env.service.forkChat(claudeChatId, env.user);
    expect(forkedClaude.provider).toBe("claude");
    expect(forkedClaude.provider_session_id).toBeTruthy();
    expect(forkedClaude.provider_session_id).not.toBe("claude-sess-1");
    expect(env.calls.forked).toHaveLength(1);
    expect(env.calls.forked[0]).toMatchObject({ chatId: forkedClaude.id, sourceSessionId: "claude-sess-1" });

    // Claude launch 인자 검증
    const claudeLaunch = new ClaudeAdapter("/tmp/settings.json", {}).createForkLaunch(env.projectDir, "claude-sess-1", "new-uuid-1");
    expect(claudeLaunch.args).toContain("--resume");
    expect(claudeLaunch.args).toContain("--fork-session");
    expect(claudeLaunch.args).toContain("--session-id");

    // Claude /rewind TUI & Antigravity Esc×2
    const claudeRewind = await env.service.rewindChat(claudeChatId, env.user, { mode: "tui" });
    expect(claudeRewind).toMatchObject({ rewound: true, mode: "tui", trigger: "slash_rewind", openTerminal: true });
    const agyRewind = await env.service.rewindChat(agyChatId, env.user, { mode: "tui" });
    expect(agyRewind).toMatchObject({ rewound: true, mode: "tui", trigger: "double_escape", openTerminal: true });

    // Antigravity는 화면에 `/fork`를 넣어 분기한다. 실패하면 만들던 채팅을 남기지 않는다(#231).
    const agyFork = await env.service.forkChat(agyChatId, env.user);
    expect(agyFork).toMatchObject({ provider: "antigravity", title: "AGY 대화 (분기)" });
    expect(env.calls.forked.at(-1)).toMatchObject({ chatId: agyFork.id, sourceSessionId: "agy-sess-1", newSessionId: undefined });
    const before = env.database.prepare("SELECT COUNT(*) AS count FROM chats").get();
    env.failFork("분기하지 않았습니다");
    await expect(env.service.forkChat(agyChatId, env.user)).rejects.toThrow("분기하지 않았습니다");
    expect(env.database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual(before);

    // HTTP 라우트 통합 확인 (POST /chats/:id/fork, POST /chats/:id/rewind)
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { authUser: typeof env.user }).authUser = env.user;
      next();
    });
    app.use(createProjectRouter(env.database, env.config, {} as never, env.adapters, env.accounts, env.historyCache, undefined, undefined, undefined, undefined, env.service));
    app.use((error: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error.statusCode ?? 400).json({ error: error.message });
    });
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/chats/${claudeChatId}/rewind`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "tui" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ rewound: true, mode: "tui", openTerminal: true });
    } finally {
      server.close();
      env.database.close();
    }
  });

  it("Codex history_base는 state SQLite의 정상 경로를 직접 조회하고 codexHome 외부 경로는 거부한다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-codex-base-test-"));
    tempDirs.push(dir);
    const codexHome = path.join(dir, ".codex");
    const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "21");
    const customArchiveDir = path.join(codexHome, "custom-archive");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(customArchiveDir, { recursive: true });

    // sessions 디렉터리 밖에 있지만 codexHome 안의 정상 파일 -> SQLite 경로로만 찾을 수 있어야 한다.
    const baseFile = path.join(customArchiveDir, "rollout-base.jsonl");
    const baseLines = [
      JSON.stringify({ timestamp: "2026-12-21T00:00:00.000Z", type: "session_meta", payload: { id: "base-thread-1", cwd: "/work" } }),
      JSON.stringify({ timestamp: "2026-12-21T00:00:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-base-1" } }),
      JSON.stringify({ timestamp: "2026-12-21T00:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "부모 원본 질문" }] } }),
      JSON.stringify({ timestamp: "2026-12-21T00:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "부모 원본 응답" }] } }),
    ].join("\n") + "\n";
    fs.writeFileSync(baseFile, baseLines, "utf8");

    // codexHome 바깥의 파일 -> 절대 읽으면 안 된다.
    const outsideFile = path.join(dir, "outside-secret.jsonl");
    fs.writeFileSync(outsideFile, [
      JSON.stringify({ timestamp: "2026-12-21T00:00:00.000Z", type: "session_meta", payload: { id: "outside-thread", cwd: "/work" } }),
      JSON.stringify({ timestamp: "2026-12-21T00:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "외부 비밀 메시지" }] } }),
    ].join("\n") + "\n", "utf8");

    const stateDb = new Database(path.join(codexHome, "state_5.sqlite"));
    stateDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
    stateDb.prepare("INSERT INTO threads(id, rollout_path) VALUES (?, ?)").run("base-thread-1", baseFile);
    stateDb.prepare("INSERT INTO threads(id, rollout_path) VALUES (?, ?)").run("outside-thread", outsideFile);
    stateDb.close();

    const childOk = path.join(sessionsDir, "rollout-2026-12-21T00-01-00-child-ok.jsonl");
    fs.writeFileSync(childOk, JSON.stringify({
      timestamp: "2026-12-21T00:01:00.000Z",
      type: "session_meta",
      payload: {
        id: "child-ok",
        cwd: "/work",
        history_base: { thread_id: "base-thread-1", end_byte_offset: Buffer.byteLength(baseLines, "utf8"), end_ordinal_exclusive: 4 },
      },
    }) + "\n", "utf8");

    const childEscape = path.join(sessionsDir, "rollout-2026-12-21T00-01-00-child-escape.jsonl");
    fs.writeFileSync(childEscape, JSON.stringify({
      timestamp: "2026-12-21T00:01:00.000Z",
      type: "session_meta",
      payload: {
        id: "child-escape",
        cwd: "/work",
        history_base: { thread_id: "outside-thread", end_byte_offset: 10000, end_ordinal_exclusive: 10 },
      },
    }) + "\n", "utf8");

    const adapter = new CodexAdapter([codexHome]);
    const okParsed = adapter.parseHistoryFile(childOk);
    expect(okParsed?.messages.map((m) => m.content)).toEqual(["부모 원본 질문", "부모 원본 응답"]);

    const escapeParsed = adapter.parseHistoryFile(childEscape);
    expect(escapeParsed?.messages).toEqual([]);
  });

  it("Codex 분기 원본 채팅 삭제 시 살아있는 분기가 참조하는 기반 롤아웃을 보존하고, 분기 백업은 자립형으로 저장하며 마지막 분기 삭제 시 정리한다", () => {
    const env = createTestEnv();
    const codexHome = path.join(env.dir, ".codex");
    const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "21");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const adapter = new CodexAdapter([codexHome]);

    const baseFile = path.join(sessionsDir, "rollout-2026-12-21T00-00-00-source-thread.jsonl");
    const baseLines = [
      JSON.stringify({ timestamp: "2026-12-21T00:00:00.000Z", type: "session_meta", payload: { id: "source-thread", cwd: env.projectDir } }),
      JSON.stringify({ timestamp: "2026-12-21T00:00:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }),
      JSON.stringify({ timestamp: "2026-12-21T00:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "상속될 원본 질문" }] } }),
      JSON.stringify({ timestamp: "2026-12-21T00:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "상속될 원본 답변" }] } }),
    ].join("\n") + "\n";
    fs.writeFileSync(baseFile, baseLines, "utf8");

    const forkFile = path.join(sessionsDir, "rollout-2026-12-21T00-01-00-fork-thread.jsonl");
    const forkLines = [
      JSON.stringify({
        timestamp: "2026-12-21T00:01:00.000Z",
        type: "session_meta",
        payload: {
          id: "fork-thread",
          cwd: env.projectDir,
          history_base: { thread_id: "source-thread", end_byte_offset: Buffer.byteLength(baseLines, "utf8"), end_ordinal_exclusive: 4 },
        },
      }),
      JSON.stringify({ timestamp: "2026-12-21T00:01:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "분기 후 질문" }] } }),
    ].join("\n") + "\n";
    fs.writeFileSync(forkFile, forkLines, "utf8");

    const sourceChatId = Number(env.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, busy)
      VALUES (?, 'codex', 'source-thread', 'web_agent_manager_chat_src', 'stopped', '원본', ?, 0)
    `).run(env.projectId, baseFile).lastInsertRowid);
    const forkChatId = Number(env.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, busy)
      VALUES (?, 'codex', 'fork-thread', 'web_agent_manager_chat_frk', 'stopped', '분기', ?, 0)
    `).run(env.projectId, forkFile).lastInsertRowid);

    const backups = new SessionBackupService(env.config, env.database, [adapter], env.historyCache, env.accounts);

    // 1) 분기 채팅 백업은 history_base 의존 없이 자립형 JSONL로 저장된다.
    const backup = backups.backupChat(forkChatId, env.user.id);
    const backupFile = path.join(env.dir, "session-backups", backup.id, "session.jsonl");
    const backupText = fs.readFileSync(backupFile, "utf8");
    expect(backupText).not.toContain("history_base");
    expect(backupText).toContain("상속될 원본 질문");
    expect(backupText).toContain("분기 후 질문");

    // 2) 원본 채팅을 삭제해도 살아있는 분기 채팅이 참조하므로 기반 롤아웃 파일이 보존되고 retained_deleted_sessions에 기록된다.
    backups.deleteChat(sourceChatId, env.user.id);
    expect(fs.existsSync(baseFile)).toBe(true);
    expect(env.database.prepare("SELECT 1 FROM retained_deleted_sessions WHERE provider = 'codex' AND provider_session_id = 'source-thread'").get()).toBeTruthy();
    const forkAfterSourceDelete = adapter.parseHistoryFile(forkFile);
    expect(forkAfterSourceDelete?.messages.map((m) => m.content)).toEqual(["상속될 원본 질문", "상속될 원본 답변", "분기 후 질문"]);

    // 3) 마지막 분기 채팅까지 삭제되면 더 이상 참조되지 않는 보존 롤아웃 파일도 함께 정리되고 세션 톰스톤만 남는다.
    backups.deleteChat(forkChatId, env.user.id);
    expect(fs.existsSync(forkFile)).toBe(false);
    expect(fs.existsSync(baseFile)).toBe(false);
    expect(env.database.prepare("SELECT history_file FROM retained_deleted_sessions WHERE provider = 'codex' AND provider_session_id = 'source-thread'").get()).toEqual({ history_file: "" });

    // 4) 원본·분기 파일이 모두 사라진 뒤에도 분기 백업에서 복원하면 상속 대화 전체가 그대로 살아난다.
    const restored = backups.restoreBackup(backup.id, env.user.id);
    const restoredChat = env.database.prepare("SELECT history_file FROM chats WHERE id = ?").get(Number(restored.chat.id)) as { history_file: string };
    const restoredParsed = adapter.parseHistoryFile(restoredChat.history_file);
    expect(restoredParsed?.messages.map((m) => m.content)).toEqual(["상속될 원본 질문", "상속될 원본 답변", "분기 후 질문"]);
    env.database.close();
  });

  it("삭제가 중간에 실패해 목록으로 돌아온 채팅의 대화는, 그것을 이어 쓰던 분기를 지워도 남는다 (#435)", () => {
    const env = createTestEnv(); const codexHome = path.join(env.dir, ".codex"); const sessions = path.join(codexHome, "sessions", "2026", "12", "21"); fs.mkdirSync(sessions, { recursive: true }); const adapter = new CodexAdapter([codexHome]);
    const write = (id: string, base?: object): string => { const file = path.join(sessions, `rollout-2026-12-21T00-00-00-${id}.jsonl`); fs.writeFileSync(file, `${[{ type: "session_meta", payload: { id, cwd: env.projectDir, ...base } }, { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: id }] } }].map((line) => JSON.stringify({ timestamp: "2026-12-21T00:00:00.000Z", ...line })).join("\n")}\n`); return file; };
    const saved = write("saved"); const now = write("now"); const fork = write("fork", { history_base: { thread_id: "saved", end_byte_offset: fs.statSync(saved).size, end_ordinal_exclusive: 2 } });
    const chat = (session: string, file: string): number => Number(env.database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file) VALUES (?, 'codex', ?, ?, 'stopped', 't', ?)").run(env.projectId, session, `t-${session}`, file).lastInsertRowid);
    const first = chat("now", now); const second = chat("fork", fork); const base = env.accounts.defaultAccount("codex").id;
    env.database.prepare("INSERT INTO chat_account_sessions(chat_id, account_id, provider, provider_session_id, history_file) VALUES (?, ?, 'codex', 'saved', ?)").run(first, base, saved);
    const backups = new SessionBackupService(env.config, env.database, [adapter], env.historyCache, env.accounts);
    // 윈도우에서 파일이 잠겨 지금 대화를 지우지 못했다. 분기가 이어 쓰는 앞 대화는 이미 남기기로 한 뒤다.
    const locked = vi.spyOn(backups as any, "removeRecord").mockImplementationOnce(() => { throw new Error("EBUSY"); }); expect(() => backups.deleteChat(first, env.user.id)).toThrow("EBUSY"); locked.mockRestore(); expect(backups.sessionIds(first)).toEqual(["saved", "now"]);
    backups.deleteChat(second, env.user.id); expect([saved, now, fork].map((file) => fs.existsSync(file))).toEqual([true, true, false]);
    // 다시 지우면 모두 정리된다.
    backups.deleteChat(first, env.user.id); expect([saved, now].map((file) => fs.existsSync(file))).toEqual([false, false]); env.database.close();
  });

  it("10단 연속 Codex 분기 체인에서도 최초 대화를 보존하고, 톰스톤 원본은 같은 프로젝트의 빈 채팅을 덮어쓰지 않는다", () => {
    const env = createTestEnv();
    const codexHome = path.join(env.dir, ".codex");
    const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "21");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const adapter = new CodexAdapter([codexHome]);

    // 10단 연속 history_base 체인 생성 (depth 0 -> depth 10)
    let prevThreadId: string | null = null;
    let prevBytes = 0;
    let latestFile = "";
    for (let depth = 0; depth <= 10; depth += 1) {
      const threadId = `chain-thread-${depth}`;
      const file = path.join(sessionsDir, `rollout-2026-12-21T00-00-${String(depth).padStart(2, "0")}-${threadId}.jsonl`);
      const metaPayload: Record<string, unknown> = { id: threadId, cwd: env.projectDir };
      if (prevThreadId) {
        metaPayload.history_base = { thread_id: prevThreadId, end_byte_offset: prevBytes, end_ordinal_exclusive: 100 };
      }
      const content = [
        JSON.stringify({ timestamp: `2026-12-21T00:00:${String(depth).padStart(2, "0")}.000Z`, type: "session_meta", payload: metaPayload }),
        JSON.stringify({ timestamp: `2026-12-21T00:00:${String(depth).padStart(2, "0")}.500Z`, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `깊이-${depth}` }] } }),
      ].join("\n") + "\n";
      fs.writeFileSync(file, content, "utf8");
      prevThreadId = threadId;
      prevBytes = Buffer.byteLength(content, "utf8");
      latestFile = file;
    }

    const parsedDeep = adapter.parseHistoryFile(latestFile);
    expect(parsedDeep?.messages.map((m) => m.content)).toEqual(
      Array.from({ length: 11 }, (_, index) => `깊이-${index}`),
    );

    // 톰스톤 등록된 원본 세션이 같은 프로젝트의 빈 채팅(provider_session_id IS NULL)을 덮어쓰지 않아야 한다.
    const rootFile = path.join(sessionsDir, "rollout-2026-12-21T00-00-00-chain-thread-0.jsonl");
    env.database.prepare(`
      INSERT INTO retained_deleted_sessions(provider, provider_session_id, history_file)
      VALUES ('codex', 'chain-thread-0', ?)
    `).run(rootFile);
    const emptyChatId = Number(env.database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, busy)
      VALUES (?, 'codex', NULL, 'web_agent_manager_empty_chat', 'stopped', '빈 채팅', 0)
    `).run(env.projectId).lastInsertRowid);

    const sync = new HistorySynchronizer(
      env.config,
      env.database,
      [adapter],
      { broadcast: () => undefined } as never,
      { notify: async () => undefined } as never,
      env.historyCache,
      { closeCompletedClaudeApprovals: () => undefined } as never,
      {
        list: () => [{ id: 1, provider: "codex", label: "default", is_default: 1 }],
        cliConfigDir: () => codexHome,
      } as unknown as AgentAccountService,
    );
    const rootSession = adapter.parseHistoryFile(rootFile)!;
    (sync as unknown as { persist: (a: CodexAdapter, s: typeof rootSession, n: boolean, acc: number) => void }).persist(adapter, rootSession, false, 1);

    const emptyChat = env.database.prepare("SELECT provider_session_id, history_file FROM chats WHERE id = ?").get(emptyChatId) as { provider_session_id: string | null; history_file: string | null };
    expect(emptyChat.provider_session_id).toBeNull();
    expect(emptyChat.history_file).toBeNull();

    // 부모의 token_count 이벤트는 분기 채팅의 tokenEvents 원장에 중복 집계되지 않고, 분기 후 새 호출만 집계된다.
    const parentTokenFile = path.join(sessionsDir, "rollout-2026-12-21T00-02-00-token-parent.jsonl");
    const parentTokenContent = [
      JSON.stringify({ timestamp: "2026-12-21T00:02:00.000Z", type: "session_meta", payload: { id: "token-parent", cwd: env.projectDir } }),
      JSON.stringify({ timestamp: "2026-12-21T00:02:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "원본 질문" }] } }),
      JSON.stringify({ timestamp: "2026-12-21T00:02:02.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "원본 답변" }] } }),
      JSON.stringify({ timestamp: "2026-12-21T00:02:03.000Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 60, output_tokens: 40, total_tokens: 100 }, last_token_usage: { input_tokens: 60, output_tokens: 40, total_tokens: 100 } } } }),
    ].join("\n") + "\n";
    fs.writeFileSync(parentTokenFile, parentTokenContent, "utf8");

    const forkTokenFile = path.join(sessionsDir, "rollout-2026-12-21T00-03-00-token-fork.jsonl");
    fs.writeFileSync(forkTokenFile, [
      JSON.stringify({
        timestamp: "2026-12-21T00:03:00.000Z",
        type: "session_meta",
        payload: {
          id: "token-fork",
          cwd: env.projectDir,
          history_base: { thread_id: "token-parent", end_byte_offset: Buffer.byteLength(parentTokenContent, "utf8"), end_ordinal_exclusive: 10 },
        },
      }),
    ].join("\n") + "\n", "utf8");

    const parentParsed = adapter.parseHistoryFile(parentTokenFile)!;
    const forkParsed = adapter.parseHistoryFile(forkTokenFile)!;
    expect(parentParsed.tokenEvents).toHaveLength(1);
    expect(forkParsed.messages.map((m) => m.content)).toEqual(["원본 질문", "원본 답변"]);
    expect(forkParsed.tokenEvents).toEqual([]);

    // 증분 파싱 경계에서 task_started가 메시지보다 먼저 읽혀도 다음 메시지에 새 turnId가 정확히 적용된다.
    const incFile = path.join(sessionsDir, "rollout-2026-12-21T00-04-00-inc-turn.jsonl");
    fs.writeFileSync(incFile, [
      JSON.stringify({ timestamp: "2026-12-21T00:04:00.000Z", type: "session_meta", payload: { id: "inc-turn", cwd: env.projectDir } }),
      JSON.stringify({ timestamp: "2026-12-21T00:04:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }),
      JSON.stringify({ timestamp: "2026-12-21T00:04:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "첫 번째 질문" }] } }),
      JSON.stringify({ timestamp: "2026-12-21T00:04:03.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } }),
    ].join("\n") + "\n", "utf8");
    const firstPass = adapter.parseHistoryFile(incFile)!;
    expect(firstPass.currentTurnId).toBe("turn-2");
    const secondLine = JSON.stringify({ timestamp: "2026-12-21T00:04:04.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "두 번째 질문" }] } });
    fs.appendFileSync(incFile, `${secondLine}\n`, "utf8");
    const secondPass = adapter.appendHistoryLines(incFile, firstPass, [secondLine])!;
    expect(secondPass.messages.map((m) => ({ content: m.content, turnId: m.turnId }))).toEqual([
      { content: "첫 번째 질문", turnId: "turn-1" },
      { content: "두 번째 질문", turnId: "turn-2" },
    ]);
    env.database.close();
  });
});
