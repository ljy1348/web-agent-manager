import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter, collectCodexRolloutDependencyPaths } from "../src/server/providers/codex";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { createProjectRouter } from "../src/server/routes/project-routes";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ChatDeletionService } from "../src/server/services/chat-deletion";
import { HistoryCache } from "../src/server/services/history-cache";
import { SessionBackupService } from "../src/server/services/session-backups";
import { SessionManager } from "../src/server/services/session-manager";

const DAY = 86_400_000;
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

// 실제 DB와 백업 서비스를 쓰고, 기록 폴더와 터미널·작업공간만 테스트용으로 바꾼다.
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-delete-")));
  const config = { rootDir: root, homeDir: root, dataDir: path.join(root, "data"), allowedRoots: [root], host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } } as AppConfig;
  const claudeDir = path.join(root, ".claude");
  const historyRoot = path.join(claudeDir, "projects");
  fs.mkdirSync(config.dataDir); fs.mkdirSync(historyRoot, { recursive: true });
  const database = openDatabase(config);
  cleanup.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', ?)").run(root);
  const wrap = (base: ProviderAdapter): ProviderAdapter => new Proxy(base, {
    get(target, property) {
      if (property === "historyRootFor") return () => historyRoot;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const adapters = [wrap(new ClaudeAdapter("", {})), wrap(new CodexAdapter())];
  const accounts = new AgentAccountService(config, database);
  const historyCache = new HistoryCache();
  const backups = new SessionBackupService(config, database, adapters, historyCache, accounts);
  const events: Array<{ type: string; payload: any }> = [];
  const realtime = { broadcast: (type: string, payload: unknown) => { events.push({ type, payload }); }, terminal: () => undefined, setTerminalHandlers: () => undefined };
  const stopped: number[] = [];
  const dirty = new Set<number>();
  const makeDeletion = () => new ChatDeletionService(database, backups, { stop: async (id) => { stopped.push(id); database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(id); } },
    { removeChatWorktree: async (id) => { if (dirty.has(id)) throw new Error("커밋하지 않은 변경이 있습니다."); return { worktreeRemoved: false, worktreePath: null, branch: null }; } }, realtime);
  let sequence = 0;
  // 기록 파일이 있는 채팅을 만든다. ageDays로 마지막 사용 시점을 정한다.
  const chat = ({ ageDays = 0, history = true, status = "stopped" } = {}) => {
    const session = `session-${++sequence}`;
    const file = path.join(historyRoot, `${session}.jsonl`);
    if (history) {
      fs.writeFileSync(file, JSON.stringify({ type: "user", sessionId: session, cwd: root, message: { content: `질문 ${sequence}` }, timestamp: "2026-11-01T00:00:00.000Z" }));
      const at = new Date(Date.now() - ageDays * DAY); fs.utimesSync(file, at, at);
    }
    const id = Number(database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file) VALUES (1, 'claude', ?, ?, ?, ?, ?)").run(session, session, status, session, file).lastInsertRowid);
    return { id, file, session };
  };
  const ids = () => (database.prepare("SELECT id FROM chats ORDER BY id").all() as Array<{ id: number }>).map((row) => row.id);
  return { root, config, claudeDir, database, adapters, accounts, historyCache, backups, realtime, events, stopped, dirty, makeDeletion, chat, ids };
}
const admin = { id: 1, username: "admin", role: "admin" } as never;

describe("채팅 삭제를 뒤에서 마무리(#112)", () => {
  it("이전 계정의 자동 백업 정리만 실패하면 삭제 성공을 유지하고 재시작 뒤 그 사본만 다시 지운다 (#402)", async () => {
    const value = fixture();
    const { backups, database, accounts, makeDeletion, events } = value;
    const { id, session, file } = value.chat({ ageDays: 25 });
    const first = accounts.defaultAccount("claude");
    const second = accounts.create("claude", "work");
    const manual = backups.backupChat(id, 1);
    fs.appendFileSync(file, "\n");
    const old = backups.backupChat(id, 1, true);
    database.prepare("UPDATE chats SET account_id = ?, provider_session_id = NULL, history_file = NULL").run(second.id);
    database.prepare("INSERT INTO chat_account_sessions(chat_id, account_id, provider, provider_session_id, history_file) VALUES (?, ?, 'claude', ?, ?)").run(id, first.id, session, file);
    const remove = fs.rmSync;
    const locked = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).endsWith(old.id)) throw new Error("잠김");
      remove(target, options);
    });
    const deletion = makeDeletion();
    try { deletion.request([id], false, admin); await deletion.settled(); } finally { locked.mockRestore(); deletion.close(); }
    expect(value.ids()).toEqual([]);
    expect.soft(events.some((event) => event.type === "chat_delete_failed")).toBe(false);
    expect.soft(database.prepare("SELECT 1 FROM audit_logs WHERE action = 'chat.delete_failed'").get()).toBeUndefined();
    const restored = backups.restoreBackup(manual.id, 1);
    const newer = backups.backupChat(Number(restored.chat.id), 1, true);
    const restarted = makeDeletion(); restarted.drain(); await restarted.settled(); restarted.close();
    expect(backups.listProjectBackups(1).map((item) => item.id).sort()).toEqual([manual.id, newer.id].sort());
  });

  it("접수한 뒤 다른 대화로 바뀌면 그 기록을 지우지 않는다 (#402)", async () => {
    const value = fixture(); const { id, file } = value.chat();
    const deletion = value.makeDeletion(); deletion.request([id], false, admin);
    value.database.exec("UPDATE chats SET provider_session_id = 'other'");
    await deletion.settled();
    expect(value.ids()).toEqual([id]); expect(fs.existsSync(file)).toBe(true);
    expect(value.events.find((event) => event.type === "chat_delete_failed")).toMatchObject({ payload: { message: expect.stringContaining("대화가 바뀌어") } });
  });

  it("접수한 뒤 대화 번호를 처음 알게 되거나 기록 파일의 자리만 바뀐 것은 같은 대화라 그대로 지운다 (#402)", async () => {
    const value = fixture(); const [fresh, moved] = [value.chat(), value.chat()];
    value.database.prepare("UPDATE chats SET provider_session_id = NULL, history_file = NULL WHERE id = ?").run(fresh.id);
    const target = `${moved.file}.moved.jsonl`;
    const deletion = value.makeDeletion(); deletion.request([fresh.id, moved.id], true, admin);
    value.database.prepare("UPDATE chats SET provider_session_id = ?, history_file = ? WHERE id = ?").run(fresh.session, fresh.file, fresh.id);
    fs.renameSync(moved.file, target); value.database.prepare("UPDATE chats SET history_file = ? WHERE id = ?").run(target, moved.id);
    await deletion.settled();
    expect(value.ids()).toEqual([]);
    expect([fresh.file, target].map((file) => fs.existsSync(file))).toEqual([false, false]);
    expect(value.backups.listProjectBackups(1).map((item) => item.providerSessionId).sort()).toEqual([fresh.session, moved.session].sort());
  });

  it("요청 즉시 숨기고, 기록이 없는 채팅은 백업 없이 지우며, 지우지 못한 채팅은 이유와 함께 되돌린다", async () => {
    const value = fixture();
    const [normal, noHistory, dirty, kept] = [value.chat({ status: "running" }), value.chat({ history: false }), value.chat(), value.chat()];
    value.dirty.add(dirty.id);
    const deletion = value.makeDeletion();
    const sessions = new SessionManager(value.database, value.adapters, value.realtime as never, { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: () => undefined } as never, { notify: async () => undefined }, value.accounts);
    const app = express(); app.use(express.json());
    app.use((request: any, _response, next) => { request.authUser = admin; request.trustedNetwork = true; next(); });
    app.use("/api", createProjectRouter(value.database, value.config, sessions, value.adapters, value.accounts, value.historyCache, value.backups, undefined, undefined, undefined, undefined, deletion));
    app.use(((error, _request, response, _next) => { response.status(400).json({ error: error.message }); }) as express.ErrorRequestHandler);
    const server = http.createServer(app).listen(0, "127.0.0.1"); await once(server, "listening");
    cleanup.push(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const list = async () => ((await (await fetch(`${base}/chats?projectId=1`)).json()) as { chats: Array<{ id: number; delete_error: string | null }> }).chats;

    const response = await fetch(`${base}/chats/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatIds: [normal.id, noHistory.id, dirty.id, normal.id, 9999], backup: true }) });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ deletedIds: [normal.id, noHistory.id, dirty.id] });
    expect(value.events.filter((event) => event.type === "chat_deleted").map((event) => event.payload.chatId)).toEqual([normal.id, noHistory.id, dirty.id]);

    await deletion.settled();
    expect(value.stopped).toEqual([normal.id]);
    expect(value.ids()).toEqual([dirty.id, kept.id]);
    expect(fs.existsSync(normal.file)).toBe(false);
    expect(value.backups.listProjectBackups(1).map((backup) => backup.originalChatId).sort()).toEqual([normal.id, dirty.id]);
    expect((await list()).find((chat) => chat.id === dirty.id)?.delete_error).toContain("커밋하지 않은 변경");
    expect(value.events).toContainEqual({ type: "chat_delete_failed", payload: { chatId: dirty.id, title: dirty.session, message: "커밋하지 않은 변경이 있습니다." } });
    expect(fs.existsSync(dirty.file)).toBe(true);

    // 변경을 정리하고 다시 지우면 이미 만든 백업을 재사용한다.
    value.dirty.clear();
    expect((await fetch(`${base}/chats/${dirty.id}`, { method: "DELETE" })).status).toBe(202);
    await deletion.settled();
    expect(value.ids()).toEqual([kept.id]);
    expect(value.backups.listProjectBackups(1)).toHaveLength(2);
    expect((await fetch(`${base}/chats/${dirty.id}`, { method: "DELETE" })).status).toBe(400);
    expect((await fetch(`${base}/chats/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatIds: ["1 OR 1=1"] }) })).status).toBe(400);
  });

  it("지우지 못해 되돌아온 채팅을, 늦게 도착한 같은 요청이 다시 지우지 않는다 (#308)", async () => {
    const value = fixture();
    const target = value.chat();
    value.dirty.add(target.id);
    const deletion = value.makeDeletion();
    expect(deletion.request([target.id], true, admin, "r1")).toEqual([target.id]);
    await deletion.settled();
    value.dirty.clear();
    // 그 사이 서버를 다시 켰어도 같다.
    const restarted = value.makeDeletion();
    expect(restarted.request([target.id], true, admin, "r1")).toEqual([target.id]);
    await restarted.settled();
    expect(value.ids()).toEqual([target.id]);
    // 사용자가 다시 누른 삭제는 새 요청이다.
    deletion.request([target.id], true, admin, "r2");
    await deletion.settled();
    expect(value.ids()).toEqual([]);
  });

  it("처리 전에 서버가 꺼져도 다음 시작 때 이어서 지우고, 그동안 목록·단건 조회·실행에서 숨긴다", async () => {
    const value = fixture();
    const target = value.chat();
    const first = value.makeDeletion();
    first.close();
    expect(first.request([target.id], true, admin)).toEqual([target.id]);
    expect(value.ids()).toEqual([target.id]);
    const sessions = new SessionManager(value.database, value.adapters, value.realtime as never, { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: () => undefined } as never, { notify: async () => undefined }, value.accounts);
    expect(() => sessions.start(target.id)).toThrow("삭제 중인 채팅");
    await expect(sessions.sendPrompt(target.id, "안녕", null)).rejects.toThrow("삭제 중인 채팅");
    const restarted = value.makeDeletion();
    restarted.drain();
    await restarted.settled();
    expect(value.ids()).toEqual([]);
    expect(value.backups.listProjectBackups(1)).toHaveLength(1);
  });

  it("기록 폴더 자체가 안 보이면 기록이 없다고 단정하지 않고 채팅을 남긴다", async () => {
    const value = fixture();
    const target = value.chat();
    fs.rmSync(value.claudeDir, { recursive: true });
    const deletion = value.makeDeletion();
    deletion.request([target.id], true, admin);
    await deletion.settled();
    expect(value.database.prepare("SELECT delete_requested_at AS at, delete_error AS error FROM chats").get()).toEqual({ at: null, error: "대화 기록 폴더를 찾을 수 없어 백업하지 못했습니다." });
  });
});

it("여러 채팅을 지우면 자동 백업까지 지운 뒤 한 번만 알려 검색 색인을 정리하게 한다 (#405)", async () => {
  const value = fixture(); const chats = [value.chat({ ageDays: 21 }), value.chat({ ageDays: 21 })]; await value.backups.backupExpiringClaudeChats();
  const left: number[] = [];
  const deletion = new ChatDeletionService(value.database, value.backups, { stop: async () => undefined }, undefined, value.realtime, () => { left.push(value.backups.listProjectBackups(1).length); });
  deletion.request(chats.map((chat) => chat.id), false, admin); await deletion.settled();
  expect(left).toEqual([0]);
});

describe("Claude 기록 자동 백업(#112)", () => {
  it("보관 기간의 3분의 2가 지난 채팅만 한 번 백업하고, 원본이 지워지면 복원할 수 있다", async () => {
    const value = fixture();
    const [old, recent] = [value.chat({ ageDays: 21 }), value.chat({ ageDays: 19 })];
    expect(await value.backups.backupExpiringClaudeChats()).toBe(1);
    expect(await value.backups.backupExpiringClaudeChats()).toBe(0);
    const [backup] = value.backups.listProjectBackups(1);
    expect(backup).toMatchObject({ originalChatId: old.id, auto: true, chatExists: true });

    // Claude Code가 원본을 지운 상황. 채팅은 남아 있어도 복원할 수 있어야 한다.
    fs.rmSync(old.file);
    expect(value.backups.listProjectBackups(1)[0].chatExists).toBe(false);
    expect(value.backups.restoreBackup(backup.id, 1).chat).toMatchObject({ id: old.id });
    expect(fs.readFileSync(old.file, "utf8")).toContain("질문 1");
    expect(value.ids()).toEqual([old.id, recent.id]);
  });

  it("다시 쓴 채팅은 새 사본으로 바꾸고, 백업 없이 삭제하면 자동 사본만 지운다", async () => {
    const value = fixture();
    const target = value.chat({ ageDays: 25 });
    await value.backups.backupExpiringClaudeChats();
    const first = value.backups.listProjectBackups(1)[0].id;
    // 자동 백업 뒤에 다시 쓰고, 그 뒤로 또 오래 쓰지 않은 상황.
    const later = new Date(Date.now() + DAY); fs.appendFileSync(target.file, "\n"); fs.utimesSync(target.file, later, later);
    const originalNow = Date.now;
    Date.now = () => originalNow() + 30 * DAY; cleanup.push(() => { Date.now = originalNow; });
    const manual = value.backups.backupChat(target.id, 1);
    fs.utimesSync(target.file, later, later);
    Date.now = originalNow;
    fs.writeFileSync(path.join(value.config.dataDir, "session-backups", manual.id, "metadata.json"), JSON.stringify({ ...manual, backedUpAt: "2026-01-01T00:00:00.000Z" }));
    expect(await value.backups.backupExpiringClaudeChats(Date.now() + 40 * DAY)).toBe(1);
    const current = value.backups.listProjectBackups(1).map((backup) => backup.id);
    expect(current).toHaveLength(2);
    expect(current).not.toContain(first);
    const deletion = value.makeDeletion();
    deletion.request([target.id], false, admin);
    await deletion.settled();
    expect(value.backups.listProjectBackups(1).map((backup) => backup.id)).toEqual([manual.id]);
  });

  it("Claude 설정의 보관 일수를 따른다", async () => {
    const value = fixture();
    value.chat({ ageDays: 8 });
    expect(await value.backups.backupExpiringClaudeChats()).toBe(0);
    fs.writeFileSync(path.join(value.claudeDir, "settings.json"), JSON.stringify({ cleanupPeriodDays: 10 }));
    expect(await value.backups.backupExpiringClaudeChats()).toBe(1);
  });
});

it("Codex 의존 관계는 파일 전체를 읽지 않고 첫 줄로 확인한다(#112)", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-rollout-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "sessions", "2026", "12", "01"); fs.mkdirSync(directory, { recursive: true });
  const parent = path.join(directory, "rollout-2026-12-01T00-00-00-11111111-1111-4111-8111-111111111111.jsonl");
  const child = path.join(directory, "rollout-2026-12-01T01-00-00-22222222-2222-4222-8222-222222222222.jsonl");
  fs.writeFileSync(parent, `${JSON.stringify({ type: "session_meta", payload: { id: "11111111-1111-4111-8111-111111111111" } })}\n`);
  // 첫 줄이 읽기 단위(64KB)보다 길어도 온전히 이어 붙인다. 한글이 경계에 걸려도 깨지면 안 된다.
  const meta = { type: "session_meta", payload: { id: "22222222-2222-4222-8222-222222222222", instructions: "가나다".repeat(40_000), history_base: { thread_id: "11111111-1111-4111-8111-111111111111" } } };
  fs.writeFileSync(child, `\n${JSON.stringify(meta)}\n${"x".repeat(1_000)}\n`);
  expect(collectCodexRolloutDependencyPaths(child)).toEqual([parent]);
  expect(collectCodexRolloutDependencyPaths(parent)).toEqual([]);
});
