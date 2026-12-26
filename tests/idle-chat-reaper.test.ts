import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { IdleChatReaper } from "../src/server/services/idle-chat-reaper";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-08-06T12:00:00.000Z");
const cleanup: string[] = [];

// 실제 스키마가 적용된 임시 데이터베이스를 연다.
function createDatabase(): AppDatabase {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-"));
  cleanup.push(dataDir);
  return openDatabase({
    rootDir: dataDir, dataDir, homeDir: dataDir, host: "127.0.0.1", port: 0, publicUrl: "",
    allowedRoots: ["/"], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
  });
}

// 프로젝트 하나와 지정한 상태의 채팅을 만든다.
function seedChat(database: AppDatabase, options: {
  hoursIdle: number;
  status?: string;
  busy?: number;
  historyFile?: string | null;
  updatedAtLiteral?: string;
  lastUserActivityAt?: string | null;
}): number {
  const projectRow = database.prepare("SELECT id FROM projects WHERE path = '/tmp/idle-test'").get() as { id: number } | undefined;
  const projectId = projectRow?.id ?? Number(database.prepare("INSERT INTO projects(name, path) VALUES ('테스트', '/tmp/idle-test')").run().lastInsertRowid);
  const updatedAt = options.updatedAtLiteral ?? new Date(NOW - options.hoursIdle * HOUR).toISOString();
  const result = database.prepare(`
    INSERT INTO chats(project_id, provider, tmux_name, status, title, busy, history_file, updated_at, last_user_activity_at)
    VALUES (?, 'claude', ?, ?, '테스트 채팅', ?, ?, ?, ?)
  `).run(
    projectId,
    `tmux_${Math.random().toString(36).slice(2)}`,
    options.status ?? "running",
    options.busy ?? 0,
    options.historyFile ?? null,
    updatedAt,
    options.lastUserActivityAt ?? null,
  );
  return Number(result.lastInsertRowid);
}

// 위임으로 만들어진 서브에이전트 채팅과 그 위임 기록을 만든다.
function seedDelegationChat(database: AppDatabase, options: {
  minutesIdle: number;
  completed: boolean;
  busy?: number;
  status?: string;
}): number {
  const chatId = seedChat(database, {
    hoursIdle: options.minutesIdle / 60,
    busy: options.busy ?? 0,
    status: options.status,
  });
  database.prepare("UPDATE chats SET origin = 'delegation' WHERE id = ?").run(chatId);
  database.prepare(`
    INSERT INTO delegations(id, idempotency_key, depth, target_chat_id, prompt, status, baseline_message_count, completed_at)
    VALUES (?, ?, 0, ?, '작업', 'sent', 0, ?)
  `).run(`del-${chatId}`, `key-${chatId}`, chatId, options.completed ? new Date(NOW).toISOString() : null);
  return chatId;
}

// 지정 시각의 항목 한 줄이 든 기록 파일을 만든다. 파일 수정 시각은 판정에 쓰지 않으므로 현재로 둔다(#175).
function writeHistory(file: string, at: Date, key: "timestamp" | "ts" = "timestamp"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", [key]: at.toISOString() })}\n`);
}

// 종료 호출을 기록하는 reaper를 만든다.
function createReaper(database: AppDatabase): { reaper: IdleChatReaper; stopped: number[] } {
  const stopped: number[] = [];
  const reaper = new IdleChatReaper(database, async (chatId) => { stopped.push(chatId); }, () => NOW);
  return { reaper, stopped };
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("유휴 채팅 자동 종료", () => {
  it("기준 시간을 넘긴 실행 중 채팅만 종료한다", async () => {
    const database = createDatabase();
    const idle = seedChat(database, { hoursIdle: 30 });
    seedChat(database, { hoursIdle: 3 });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([idle]);
    database.close();
  });

  it("작업 중·리밋 대기·승인 대기 채팅은 아무리 오래됐어도 종료하지 않는다", async () => {
    const database = createDatabase();
    seedChat(database, { hoursIdle: 100, busy: 1 });
    const waiting = seedChat(database, { hoursIdle: 100 });
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, 'claude')").run(waiting);
    const approving = seedChat(database, { hoursIdle: 100 });
    database.prepare(`
      INSERT INTO approvals(id, chat_id, provider, request_type, request_payload, status)
      VALUES ('a1', ?, 'claude', 'permission', '{}', 'pending')
    `).run(approving);
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(0);
    expect(stopped).toEqual([]);
    database.close();
  });

  it("이미 멈춘 채팅과 시작·종료 진행 중인 채팅은 대상에서 뺀다", async () => {
    const database = createDatabase();
    for (const status of ["stopped", "starting", "resuming", "stopping", "error"]) {
      seedChat(database, { hoursIdle: 100, status });
    }
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(0);
    expect(stopped).toEqual([]);
    database.close();
  });

  it("입력 준비 시간 초과로 error가 됐어도 터미널이 살아 있으면 기준 시간 뒤 종료한다", async () => {
    // waitUntilReady 시간 초과는 상태만 error로 바꾸고 tmux를 남겨, running만 보면 영영 정리되지 않았다(#172).
    const database = createDatabase();
    const alive = seedChat(database, { hoursIdle: 30, status: "error" });
    seedChat(database, { hoursIdle: 30, status: "error" });
    seedChat(database, { hoursIdle: 3, status: "error" });
    const stopped: number[] = [];
    const reaper = new IdleChatReaper(database, async (chatId) => { stopped.push(chatId); }, () => NOW, (chatId) => chatId === alive);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([alive]);
    database.close();
  });

  it("터미널이 살아 있는 error 위임 채팅은 위임 유예 뒤 정리한다", async () => {
    const database = createDatabase();
    const failed = seedDelegationChat(database, { minutesIdle: 40, completed: false, status: "error" });
    database.prepare("UPDATE delegations SET status = 'failed' WHERE target_chat_id = ?").run(failed);
    const stopped: number[] = [];
    const reaper = new IdleChatReaper(database, async (chatId) => { stopped.push(chatId); }, () => NOW, () => true);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([failed]);
    database.close();
  });

  it("기록 파일 수정 시각만 최근이고 안의 마지막 항목이 오래됐으면 종료한다", async () => {
    // 실행 중 Claude가 새 줄 없이 파일 수정 시각만 갱신해 며칠 논 채팅이 살아 있는 것으로 보였다(#175).
    const database = createDatabase();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-touched-"));
    cleanup.push(dataDir);
    const historyFile = path.join(dataDir, "session.jsonl");
    writeHistory(historyFile, new Date(NOW - 100 * HOUR));
    fs.utimesSync(historyFile, new Date(NOW), new Date(NOW));
    const chatId = seedChat(database, { hoursIdle: 0, historyFile });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([chatId]);
    database.close();
  });

  it("시각이 없는 Grok chat_history.jsonl은 같은 폴더 events.jsonl의 마지막 시각을 본다", async () => {
    const database = createDatabase();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-grok-"));
    cleanup.push(dataDir);
    const historyFile = path.join(dataDir, "chat_history.jsonl");
    fs.writeFileSync(historyFile, `${JSON.stringify({ type: "user", content: "질문" })}\n`);
    writeHistory(path.join(dataDir, "events.jsonl"), new Date(NOW - HOUR), "ts");
    const recent = seedChat(database, { hoursIdle: 100, historyFile });
    const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-grok-old-"));
    cleanup.push(oldDir);
    const oldHistory = path.join(oldDir, "chat_history.jsonl");
    fs.writeFileSync(oldHistory, `${JSON.stringify({ type: "user", content: "질문" })}\n`);
    writeHistory(path.join(oldDir, "events.jsonl"), new Date(NOW - 30 * HOUR), "ts");
    const old = seedChat(database, { hoursIdle: 0, historyFile: oldHistory });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([old]);
    expect(stopped).not.toContain(recent);
    database.close();
  });

  it("DB 시각이 오래됐어도 기록 파일이 최근이면 살아 있는 것으로 본다", async () => {
    const database = createDatabase();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-file-"));
    cleanup.push(dataDir);
    const historyFile = path.join(dataDir, "session.jsonl");
    const recent = new Date(NOW - HOUR);
    writeHistory(historyFile, recent);
    seedChat(database, { hoursIdle: 100, historyFile });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(0);
    expect(stopped).toEqual([]);
    database.close();
  });

  it("서버 재시작으로 DB 시각만 새로 찍혀도 기록 파일이 오래됐으면 종료한다", async () => {
    // 재시작 시 restore()가 setStatus로 updated_at을 현재 시각으로 덮어쓴다. 그 값을 활동으로 인정하면
    // 재시작을 반복하는 동안 자동 종료가 영영 발동하지 않아, 실제 대화가 기록되는 JSONL을 기준으로 본다.
    const database = createDatabase();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-restart-"));
    cleanup.push(dataDir);
    const historyFile = path.join(dataDir, "session.jsonl");
    const old = new Date(NOW - 30 * HOUR);
    writeHistory(historyFile, old);
    const chatId = seedChat(database, { hoursIdle: 0, historyFile });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([chatId]);
    database.close();
  });

  it("JSONL이 오래됐어도 사용자가 웹에서 방금 보낸 시각이 있으면 종료하지 않는다", async () => {
    const database = createDatabase();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-user-activity-"));
    cleanup.push(dataDir);
    const historyFile = path.join(dataDir, "session.jsonl");
    const old = new Date(NOW - 30 * HOUR);
    writeHistory(historyFile, old);
    seedChat(database, {
      hoursIdle: 30,
      historyFile,
      lastUserActivityAt: new Date(NOW - HOUR).toISOString(),
    });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(0);
    expect(stopped).toEqual([]);
    database.close();
  });

  it("후보 수집 뒤 웹 활동이 생긴 채팅은 stop 직전에 다시 확인해 건너뛴다", async () => {
    const database = createDatabase();
    seedChat(database, { hoursIdle: 30 });
    seedChat(database, { hoursIdle: 30 });
    const stopped: number[] = [];
    const reaper = new IdleChatReaper(database, async (chatId) => {
      stopped.push(chatId);
      database.prepare("UPDATE chats SET last_user_activity_at = ? WHERE id != ?").run(new Date(NOW).toISOString(), chatId);
    }, () => NOW);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toHaveLength(1);
    database.close();
  });

  it("감사 로그에는 stop이 JSONL을 바꾸기 전 실제 판정 시각을 남긴다", async () => {
    const database = createDatabase();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-idle-audit-time-"));
    cleanup.push(dataDir);
    const historyFile = path.join(dataDir, "session.jsonl");
    const old = new Date(NOW - 30 * HOUR);
    writeHistory(historyFile, old);
    const chatId = seedChat(database, { hoursIdle: 30, historyFile });
    const reaper = new IdleChatReaper(database, async () => {
      fs.appendFileSync(historyFile, `${JSON.stringify({ type: "user", timestamp: new Date(NOW).toISOString() })}\n`);
    }, () => NOW);

    expect(await reaper.sweep()).toBe(1);
    const row = database.prepare("SELECT details FROM audit_logs WHERE action = 'chat.idle_auto_stop' AND target_id = ?").get(String(chatId)) as { details: string };
    expect(JSON.parse(row.details).lastActivityAt).toBe(old.toISOString());
    database.close();
  });

  it("맡긴 위임이 끝난 서브에이전트 채팅은 기준 시간을 기다리지 않고 정리한다", async () => {
    const database = createDatabase();
    // 완료 시점에는 닫지 않으므로 주기 스윕이 유예 뒤에 닫아야 한다. 유예 안의 채팅은 후속 작업을 받을 수 있게 둔다(#100).
    seedDelegationChat(database, { minutesIdle: 20, completed: true });
    const done = seedDelegationChat(database, { minutesIdle: 40, completed: true });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([done]);
    database.close();
  });

  it("미확정 위임만 있고 대상이 놀고 있으면 유예 후 정리한다", async () => {
    const database = createDatabase();
    const idleOpen = seedDelegationChat(database, { minutesIdle: 40, completed: false });
    seedDelegationChat(database, { minutesIdle: 1, completed: true });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([idleOpen]);
    database.close();
  });

  it("대상이 실제로 일하는 중이면 미확정 위임이 정리를 막는다", async () => {
    const database = createDatabase();
    seedDelegationChat(database, { minutesIdle: 40, completed: false, busy: 1 });
    seedDelegationChat(database, { minutesIdle: 40, completed: false, status: "starting" });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(0);
    expect(stopped).toEqual([]);
    database.close();
  });

  it("진행 중인 토론의 참가자는 다른 참가자를 기다리는 동안 정리하지 않는다", async () => {
    const database = createDatabase();
    const participant = seedDelegationChat(database, { minutesIdle: 40, completed: true });
    database.prepare("INSERT INTO discussions(id, topic, max_rounds, created_at) VALUES ('d1', '주제', 3, '2026-08-06T11:00:00.000Z')").run();
    database.prepare("INSERT INTO discussion_participants(discussion_id, seat, provider, chat_id) VALUES ('d1', 0, 'claude', ?)").run(participant);
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(0);
    database.prepare("UPDATE discussions SET status = 'completed'").run();
    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([participant]);
    database.close();
  });

  it("나눠 맡긴 작업의 결과를 기다리는 부모 채팅은 닫지 않고, 알린 뒤에는 닫는다 #170", async () => {
    const database = createDatabase();
    const parent = seedChat(database, { hoursIdle: 40 });
    const { reaper, stopped } = createReaper(database);
    database.prepare("INSERT INTO orchestrations(id, source_chat_id, project_id, title, status, created_at) SELECT 'o1', id, project_id, '묶음', 'running', '2026-08-04T00:00:00.000Z' FROM chats WHERE id = ?").run(parent);
    database.prepare("INSERT INTO orchestration_tasks(orchestration_id, key, position, title, prompt, depends_json, options_json, status) VALUES ('o1', 'a', 0, '작업', '작업', '[]', '{}', 'running')").run();
    const set = (sql: string): unknown => database.prepare(sql).run();

    // 도중에 꺼도 하던 작업이 있으면 기다린다.
    expect(await reaper.sweep()).toBe(0);
    // 켜져 있고 다음 작업을 기다리는 중이다.
    set("UPDATE chats SET orchestration_enabled = 1");
    set("UPDATE orchestration_tasks SET status = 'waiting'");
    expect(await reaper.sweep()).toBe(0);
    // 끝났지만 아직 결과를 전하지 못했다.
    set("UPDATE orchestrations SET status = 'completed'");
    expect(await reaper.sweep()).toBe(0);
    set("UPDATE orchestrations SET reported_at = '2026-08-06T11:00:00.000Z'");
    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([parent]);
    database.close();
  });

  it("막혔다고 알렸거나 꺼진 채 시작할 작업만 남은 묶음은 채팅을 붙잡지 않는다 #170", async () => {
    for (const change of ["UPDATE orchestrations SET stall_notified_at = '2026-08-06T11:00:00.000Z'", "UPDATE chats SET orchestration_enabled = 0"]) {
      const database = createDatabase();
      const parent = seedChat(database, { hoursIdle: 40 });
      const { reaper } = createReaper(database);
      database.prepare("UPDATE chats SET orchestration_enabled = 1").run();
      database.prepare("INSERT INTO orchestrations(id, source_chat_id, project_id, title, status, created_at) SELECT 'o1', id, project_id, '묶음', 'running', '2026-08-04T00:00:00.000Z' FROM chats WHERE id = ?").run(parent);
      database.prepare("INSERT INTO orchestration_tasks(orchestration_id, key, position, title, prompt, depends_json, options_json, status) VALUES ('o1', 'a', 0, '작업', '작업', '[]', '{}', 'waiting')").run();
      expect(await reaper.sweep()).toBe(0);
      database.prepare(change).run();
      expect(await reaper.sweep()).toBe(1);
      database.close();
    }
  });

  it("사람이 쓰기 시작해 승격된 채팅은 서브에이전트 규칙으로 정리하지 않는다", async () => {
    const database = createDatabase();
    const promoted = seedDelegationChat(database, { minutesIdle: 40, completed: true });
    database.prepare("UPDATE chats SET origin = 'user' WHERE id = ?").run(promoted);
    const { reaper, stopped } = createReaper(database);

    // origin이 user면 짧은 유예가 아니라 기존 기준 시간(24시간) 규칙만 적용된다.
    expect(await reaper.sweep()).toBe(0);
    expect(stopped).toEqual([]);
    database.close();
  });

  it("SQLite CURRENT_TIMESTAMP 형식(UTC)도 시간대 오차 없이 해석한다", async () => {
    const database = createDatabase();
    // 30시간 전을 SQLite 기본 형식으로 저장한다. UTC로 해석해야만 기준 시간을 넘긴 것으로 판정된다.
    const literal = new Date(NOW - 30 * HOUR).toISOString().replace("T", " ").slice(0, 19);
    const idle = seedChat(database, { hoursIdle: 0, updatedAtLiteral: literal });
    const { reaper, stopped } = createReaper(database);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([idle]);
    database.close();
  });

  it("정책을 끄면 아무 것도 종료하지 않는다", async () => {
    const database = createDatabase();
    seedChat(database, { hoursIdle: 100 });
    const { reaper, stopped } = createReaper(database);
    reaper.updateSettings(false, 24);

    expect(await reaper.sweep()).toBe(0);
    expect(stopped).toEqual([]);
    database.close();
  });

  it("저장한 기준 시간을 적용하고 허용 범위를 벗어난 값은 거부한다", async () => {
    const database = createDatabase();
    seedChat(database, { hoursIdle: 5 });
    const { reaper, stopped } = createReaper(database);

    expect(reaper.settings()).toEqual({ enabled: true, timeoutHours: 24 });
    reaper.updateSettings(true, 3);
    expect(await reaper.sweep()).toBe(1);
    expect(stopped.length).toBe(1);
    expect(() => reaper.updateSettings(true, 0)).toThrow("기준 시간");
    expect(() => reaper.updateSettings(true, 100_000)).toThrow("기준 시간");
    database.close();
  });

  it("한 채팅 종료가 실패해도 나머지는 계속 정리한다", async () => {
    const database = createDatabase();
    const failing = seedChat(database, { hoursIdle: 40 });
    const ok = seedChat(database, { hoursIdle: 40 });
    const stopped: number[] = [];
    const reaper = new IdleChatReaper(database, async (chatId) => {
      if (chatId === failing) throw new Error("tmux 종료 실패");
      stopped.push(chatId);
    }, () => NOW);

    expect(await reaper.sweep()).toBe(1);
    expect(stopped).toEqual([ok]);
    database.close();
  });

  it("종료한 채팅을 감사 로그에 시스템 주체로 남긴다", async () => {
    const database = createDatabase();
    const idle = seedChat(database, { hoursIdle: 40 });
    const { reaper } = createReaper(database);

    await reaper.sweep();

    const log = database.prepare("SELECT user_id AS userId, action, target_id AS targetId FROM audit_logs WHERE action = 'chat.idle_auto_stop'").get() as { userId: number | null; action: string; targetId: string };
    expect(log).toMatchObject({ userId: null, action: "chat.idle_auto_stop", targetId: String(idle) });
    database.close();
  });
});
