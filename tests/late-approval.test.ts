import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { setChatBusy } from "../src/server/core/chat-busy";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createOperationsRouter } from "../src/server/routes/operations-routes";
import { ApprovalService } from "../src/server/services/approval";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { LateAnswerService } from "../src/server/services/late-answers";
import { NotificationHub, SendLater } from "../src/server/services/notifier";
import { PROVIDER_IDS } from "../src/shared/providers";

const MINUTE = 60_000;
const admin = { id: 1, username: "admin", role: "admin" as const };
const closers: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  while (closers.length) closers.pop()!();
});

// 공급자마다 채팅이 하나씩 있는 임시 서버를 만든다. restart는 같은 DB로 서버를 다시 켠 것과 같다.
function world() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-late-"));
  process.env.WEB_AGENT_MANAGER_DATA_DIR = dataDir;
  const config = loadConfig();
  const database: AppDatabase = openDatabase(config);
  closers.push(() => { database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin'); INSERT INTO projects(id, name, path) VALUES (1, 'p', '/tmp/p')");
  const chats = Object.fromEntries(PROVIDER_IDS.map((provider, index) => {
    database.prepare("INSERT INTO chats(id, project_id, provider, provider_session_id, tmux_name, status, title) VALUES (?, 1, ?, ?, ?, 'running', 't')").run(index + 1, provider, `s-${provider}`, `tmux-${provider}`);
    return [provider, index + 1];
  })) as Record<(typeof PROVIDER_IDS)[number], number>;
  const notify = vi.fn(async (..._event: any[]): Promise<void> => undefined);
  const start = () => new ApprovalService(config, database, { broadcast: () => undefined } as never, { notify });
  const card = () => database.prepare("SELECT * FROM approvals ORDER BY rowid DESC LIMIT 1").get() as Record<string, any>;
  return { database, chats, notify, start, card, approvals: start() };
}
type World = ReturnType<typeof world>;

// 카드가 뜰 때까지 기다려 그 번호를 돌려준다. except는 앞서 본 카드다.
const opened = (w: World, except?: string) => vi.waitFor((): string => { const card = w.card(); expect(card?.status).toBe("pending"); expect(card.id).not.toBe(except); return card.id; });
const ask = (w: World, provider: (typeof PROVIDER_IDS)[number], hook = {}) => w.approvals.handleOutsideAccess(provider, w.chats[provider], { tool_name: "Read", tool_input: { file_path: "/etc/hosts" }, outside: ["/etc/hosts"] }, hook);

describe("답을 기다리는 시간이 지난 권한 요청 (#432)", () => {
  it("네 공급자 모두 한 시간을 기다리고, 지나면 거부가 아니라 아직 답이 없다고 알린다", async () => {
    for (const provider of PROVIDER_IDS) {
      const w = world(); vi.useFakeTimers();
      const asked = ask(w, provider);
      await vi.advanceTimersByTimeAsync(59 * MINUTE);
      expect(w.card().status, provider).toBe("pending");
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      const answer = await asked;
      expect(answer, provider).toMatchObject({ decision: "deny", expired: true });
      expect(answer.reason).toContain("아직 없습니다"); expect(answer.reason).not.toContain("사용자가 권한을 거부");
      expect(w.card()).toMatchObject({ status: "expired", decision: "expired", decided_by: null });
      expect(w.database.prepare("SELECT action FROM audit_logs WHERE target_type = 'approval'").all()).toEqual([{ action: "approval.expire" }]);
      vi.useRealTimers();
    }
  });

  it("Claude와 Codex의 권한 훅도 허용하지 않고 같은 글을 돌려준다", async () => {
    const w = world(); vi.useFakeTimers();
    const input = { tool_name: "Bash", tool_input: { command: "npm publish" } };
    const asked = [w.approvals.handleClaudeHook(input, w.chats.claude), w.approvals.handleCodexHook(input, w.chats.codex)];
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    for (const answer of await Promise.all(asked)) expect(answer).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny", message: expect.stringContaining("아직 없습니다") } } });
  });

  it("늦게 누른 허용은 받지 않고, 실행되지 않은 요청을 허용한 것으로 남기지 않는다", async () => {
    const w = world(); vi.useFakeTimers();
    const asked = ask(w, "claude"); await vi.advanceTimersByTimeAsync(61 * MINUTE); await asked;
    const { id } = w.card();
    for (const decision of ["accept", "acceptForSession", "decline"] as const) expect(() => w.approvals.decide(id, decision, admin)).toThrow("다시 묻기");
    expect(() => w.approvals.acceptAllFolders(id, admin)).toThrow();
    expect(w.card().status).toBe("expired");
    expect(w.database.prepare("SELECT allow_outside FROM chats WHERE id = ?").get(w.chats.claude)).toEqual({ allow_outside: 0 });
    w.approvals.dismiss(id, admin);
    expect(w.card().status).not.toBe("expired");
  });

  it("시간이 다 되기 전에 한 번만 더 알리고, 답한 요청은 알리지 않는다", async () => {
    const w = world(); vi.useFakeTimers();
    const reminders = () => w.notify.mock.calls.filter(([, type]) => type === "approval_reminder");
    void ask(w, "grok"); const id = await opened(w);
    await vi.advanceTimersByTimeAsync(49 * MINUTE); expect(reminders()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(reminders()).toHaveLength(1);
    const [eventId, , text, presentation] = reminders()[0];
    expect(eventId).toBe(`approval-reminder:${id}`); expect(text).toContain("10분");
    expect(presentation.stillNeeded()).toBe(true);
    w.approvals.decide(id, "accept", admin);
    expect(presentation.stillNeeded()).toBe(false);
    void ask(w, "codex"); w.approvals.decide(await opened(w, id), "accept", admin);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(reminders()).toHaveLength(1);
  });

  it("알림 전송에 실패해 다시 보낼 때, 그 사이 답한 요청은 보내지 않는다", async () => {
    const w = world(); vi.useFakeTimers(); const send = vi.fn(async () => { throw new SendLater("잠시 안 됨"); });
    w.notify.mockImplementation((...event) => hub.notify(...(event as Parameters<NotificationHub["notify"]>))); const hub = new NotificationHub([{ notify: send }]);
    void ask(w, "claude"); const id = await opened(w);
    await vi.advanceTimersByTimeAsync(MINUTE); expect(send).toHaveBeenCalledTimes(2);
    w.approvals.decide(id, "accept", admin);
    await vi.advanceTimersByTimeAsync(120 * MINUTE); expect(send).toHaveBeenCalledTimes(2);
  });

  it("설정한 시간을 쓰고, 기다리는 중에 바꿔도 따른다", async () => {
    const w = world(); vi.useFakeTimers();
    const asked = ask(w, "codex"); await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(Date.parse(w.approvals.progress(w.card() as never).expires_at!) - Date.now()).toBe(55 * MINUTE);
    w.database.exec("INSERT OR REPLACE INTO cli_prompt_automation_settings(id, approval_wait_minutes) VALUES (1, 10)");
    await vi.advanceTimersByTimeAsync(4 * MINUTE); expect(w.card().status).toBe("pending");
    await vi.advanceTimersByTimeAsync(2 * MINUTE); expect((await asked).expired).toBe(true);
  });

  it("CLI가 훅을 끊기 전에 먼저 답한다. 다시 연결해도 처음 정한 때를 넘기지 않는다", async () => {
    const w = world(); vi.useFakeTimers();
    const startedAt = Date.now(); const deadline = startedAt + 9 * MINUTE;
    const gone = new AbortController();
    void ask(w, "antigravity", { startedAt, deadline, signal: gone.signal });
    await vi.advanceTimersByTimeAsync(6 * MINUTE); gone.abort();
    const again = ask(w, "antigravity", { startedAt, deadline });
    let answeredAt = 0; void again.then(() => { answeredAt = Date.now(); });
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(answeredAt).toBeGreaterThan(startedAt + 8 * MINUTE); expect(answeredAt).toBeLessThan(deadline);
    expect((await again).expired).toBe(true);
    expect(w.database.prepare("SELECT COUNT(*) AS count FROM approvals").get()).toEqual({ count: 1 });
  });

  it("물어본 훅의 연결이 끊기면 허용을 받지 않고, 다시 물어 오지 않으면 카드를 닫는다", async () => {
    const w = world(); vi.useFakeTimers();
    const gone = new AbortController();
    void ask(w, "claude", { startedAt: Date.now(), signal: gone.signal }); const id = await opened(w);
    gone.abort();
    expect(() => w.approvals.decide(id, "accept", admin)).toThrow("연결이 끊겨");
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(w.card().status).not.toBe("pending"); expect(w.card().status).not.toBe("accepted");
  });

  it("서버를 다시 켜면 같은 훅은 떠 있던 카드를 이어 쓰고, 새로 물은 것은 새 카드로 묻는다", async () => {
    const w = world(); const startedAt = Date.now();
    void ask(w, "claude", { startedAt }); const first = await opened(w);
    w.approvals = w.start();
    expect(() => w.approvals.decide(first, "accept", admin)).toThrow("연결이 끊겨");
    const again = ask(w, "claude", { startedAt });
    await vi.waitFor(() => w.approvals.decide(first, "accept", admin)); expect((await again).decision).toBe("allow");
    expect(w.database.prepare("SELECT COUNT(*) AS count FROM approvals").get()).toEqual({ count: 1 });

    void ask(w, "codex", { startedAt }); const second = await opened(w, first);
    w.approvals = w.start();
    void ask(w, "codex", { startedAt: Date.now() + 5_000 });
    await opened(w, second);
    expect(w.database.prepare("SELECT COUNT(*) AS count FROM approvals WHERE status = 'pending'").get()).toEqual({ count: 1 });
  });

  it("Codex app-server의 요청은 시간을 두지 않고 기다린다", async () => {
    const w = world(); vi.useFakeTimers();
    const asked = w.approvals.awaitCodexAppServerDecision({ requestId: 1, chatId: w.chats.codex, requestType: "command_execution", threadId: "s-codex", turnId: "t", itemId: "i", availableDecisions: ["accept", "decline"], detail: { command: "npm test" } });
    await vi.advanceTimersByTimeAsync(25 * 60 * MINUTE);
    expect(w.card().status).toBe("pending"); expect(w.approvals.progress(w.card() as never)).toEqual({});
    w.approvals.closeChatApprovals(w.chats.codex, "끝", "app_server_"); await expect(asked).resolves.toBe("decline");
  });
});

describe("늦은 답으로 채팅 이어 가기 (#432)", () => {
  // 한 시간 전에 시간이 지난 요청과, 쉬는 채팅에만 보내는 대기열을 만든다.
  function late(w = world()) {
    const chatId = w.chats.claude; const sent: string[] = [];
    w.database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload, status, decision, resolved_at) VALUES ('late', ?, 'claude', 'permission', '{\"tool_name\":\"Bash\"}', 'expired', 'expired', datetime('now', '-1 hour'))").run(chatId);
    let before = async (): Promise<void> => undefined;
    const start = () => {
      const queue = new ChatPromptQueueService(w.database, { broadcast: () => undefined }, async (_chatId, text) => text, { autoDrainDelayMs: 5, sendIfAllowed: async (id, text, allowed) => {
        if ((w.database.prepare("SELECT busy FROM chats WHERE id = ?").get(id) as { busy: number }).busy) return false;
        await before();
        if (!allowed()) return false;
        sent.push(text); return true;
      } });
      closers.push(() => queue.close());
      const approvals = w.start(); approvals.setLateAnswers(new LateAnswerService(w.database, queue));
      return { queue, approvals, state: () => approvals.progress(w.card() as never).late_state };
    };
    return { ...w, chatId, sent, start, beforeSend: (action: () => void | Promise<void>) => { before = async () => { await action(); }; }, row: () => w.database.prepare("SELECT status FROM chat_prompt_queue WHERE idempotency_key LIKE 'late-answer:%'").get() as { status: string } | undefined };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

  it("다시 묻기를 누르면 한 번만 보내고, 서버를 다시 켜도 또 보내지 않는다", async () => {
    const w = late(); const first = w.start();
    expect(first.state()).toBe("open");
    first.approvals.askAgain("late", admin);
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    expect(w.sent[0]).toContain("Bash"); expect(w.sent[0]).toContain("허용이 아");
    expect(first.state()).toBe("sent"); expect(() => first.approvals.askAgain("late", admin)).toThrow("이미 다시 묻기로");
    const second = w.start(); second.queue.scheduleDrain(w.chatId, 0); await settle();
    expect(second.state()).toBe("sent"); expect(w.sent).toHaveLength(1);
    // 옛 요청은 허용되지 않은 채로 남는다.
    expect(w.card()).toMatchObject({ status: "expired", decision: "expired" });
  });

  it("화면은 결정과 같은 주소로 다시 묻기를 부르고, 목록에서 지금 상태를 본다", async () => {
    const w = late(); const { approvals } = w.start(); const app = express();
    app.use(express.json(), (request, _response, next) => { (request as AuthenticatedRequest).authUser = admin; next(); });
    app.use(createOperationsRouter(w.database, approvals, {} as never, {} as never, {} as never, {} as never, [], {} as never));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening"); closers.push(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/approvals`;
    const states = async () => ((await (await fetch(url)).json()) as { approvals: Array<Record<string, unknown>> }).approvals.map((item) => [item.status, item.late_state]);
    expect(await states()).toEqual([["expired", "open"]]);
    expect((await fetch(`${url}/late/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "askAgain" }) })).status).toBe(204);
    await vi.waitFor(async () => expect(await states()).toEqual([["expired", "sent"]]));
    expect(w.database.prepare("SELECT user_id FROM audit_logs WHERE action = 'approval.ask_again' AND target_id = 'late'").all()).toEqual([{ user_id: 1 }]);
  });

  it("작업 중이면 쉴 때까지 기다렸다가 보낸다", async () => {
    const w = late(); const server = w.start(); setChatBusy(w.database, { broadcast: () => undefined } as never, w.chatId, true);
    server.approvals.askAgain("late", admin); await settle();
    expect(w.sent).toEqual([]); expect(server.state()).toBe("waiting");
    setChatBusy(w.database, { broadcast: () => undefined } as never, w.chatId, false);
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
  });

  const audit = (w: { database: AppDatabase }, chatId: number, action: string, user: number | null = 1) => w.database.prepare("INSERT INTO audit_logs(user_id, action, target_type, target_id) VALUES (?, ?, 'chat', ?)").run(user, action, String(chatId));
  const turn = (w: { database: AppDatabase }, chatId: number, state: string) => w.database.prepare("INSERT INTO turn_results(chat_id, ended_at, asked_at, state, seen_at) VALUES (?, ?, ?, ?, 'x')").run(chatId, new Date().toISOString(), new Date().toISOString(), state);
  const MOVED: Array<[string, (w: { database: AppDatabase }, chatId: number) => unknown]> = [
    ["다른 말을 함", (w, id) => w.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = ?").run(Date.now(), id)],
    ["화면에서 보냄", (w, id) => audit(w, id, "chat.prompt")],
    ["턴을 멈춤", (w, id) => audit(w, id, "chat.interrupt")],
    ["터미널을 끔", (w, id) => audit(w, id, "terminal.stop")],
    ["CLI에서 직접 멈춤", (w, id) => { audit(w, id, "chat.prompt", null); return turn(w, id, "stopped"); }],
    ["CLI에 직접 적음", (w, id) => turn(w, id, "answer")],
    ["채팅을 지움", (w, id) => w.database.prepare("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP WHERE id = ?").run(id)],
  ];

  it.each(MOVED)("그 뒤에 %s: 누를 때도, 보내기 직전에도 보내지 않는다", async (_name, move) => {
    const before = late(); const closed = before.start(); move(before, before.chatId);
    expect(closed.state()).toBe("closed"); expect(() => closed.approvals.askAgain("late", admin)).toThrow("이어서 하지 않습니다");

    const during = late(); const server = during.start(); during.beforeSend(() => { move(during, during.chatId); });
    server.approvals.askAgain("late", admin);
    await vi.waitFor(() => expect(during.row()?.status).toBe("cancelled"));
    expect(during.sent).toEqual([]); expect(before.sent).toEqual([]);
  });

  it("WAM이 스스로 보낸 글로 시작한 턴은 사용자가 한 말로 보지 않는다", () => {
    const w = late(); const server = w.start(); audit(w, w.chatId, "chat.prompt", null); turn(w, w.chatId, "answer");
    expect(server.state()).toBe("open");
  });

  it("보내다 실패하면 이미 들어갔을 수 있어 다시 보내지 않는다", async () => {
    const w = late(); const server = w.start(); let tries = 0; w.beforeSend(() => { tries += 1; throw new Error("끊김"); });
    server.approvals.askAgain("late", admin);
    await vi.waitFor(() => expect(server.state()).toBe("failed"));
    const { id } = w.database.prepare("SELECT id FROM chat_prompt_queue").get() as { id: string };
    await expect(server.queue.sendNow(w.chatId, id, admin)).rejects.toThrow("확인하지 못한 요청");
    server.queue.scheduleDrain(w.chatId, 0); await settle();
    expect(tries).toBe(1); expect(() => server.approvals.askAgain("late", admin)).toThrow("이미 다시 묻기로");
  });

  it("꺼진 채팅에는 보내지 않고, 켠 뒤 다시 누를 수 있다", async () => {
    const w = late(); const server = w.start(); w.database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(w.chatId);
    expect(() => server.approvals.askAgain("late", admin)).toThrow("꺼져 있습니다"); expect(w.row()).toBeUndefined();
    w.database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(w.chatId);
    server.approvals.askAgain("late", admin); await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    expect(() => server.approvals.askAgain("late", { ...admin, role: "user" } as never)).toThrow();
  });
});
