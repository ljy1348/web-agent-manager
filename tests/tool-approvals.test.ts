import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setChatBusy } from "../src/server/core/chat-busy";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { SentCommands } from "../src/server/services/sent-commands";
import { APPROVAL_LIFE_MS, APPROVAL_WAIT_MS, ToolApprovals, type ApprovalTool, type Ticket } from "../src/server/services/tool-approvals";
import { PROVIDER_IDS } from "../src/shared/providers";
import { lateAnswerKit } from "./late-answer-kit";

const MINUTE = 60_000;
const TOOLS: ApprovalTool[] = ["browser", "phone", "computer", "terminal"];
const closers: Array<() => void> = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); for (const close of closers.splice(0).reverse()) close(); });

// 공급자마다 채팅이 하나씩 있는 임시 서버. start는 같은 DB로 서버를 다시 켠 것과 같다.
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-tools-")); const database = openDatabase({ dataDir: root } as AppConfig);
  closers.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin'); INSERT INTO projects(id, name, path) VALUES (1, 'p', '/tmp/p')");
  PROVIDER_IDS.forEach((provider, index) => database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, user_wrote_at) VALUES (?, 1, ?, ?, 'running', 't', ?)").run(index + 1, provider, `t-${provider}`, Date.now() - MINUTE));
  const kit = lateAnswerKit(database); closers.push(kit.close); const notify = vi.fn(async (..._event: any[]): Promise<void> => undefined);
  const start = (): ToolApprovals => { const made = new ToolApprovals(database, { notify }); made.connect(kit.late); closers.push(() => made.close()); return made; };
  const rows = (): number => database.prepare("SELECT COUNT(*) FROM tool_requests").pluck().get() as number;
  return { ...kit, database, notify, start, rows, tools: start() };
}
type World = ReturnType<typeof world>;
const pass = (ms = 5_000): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
// 도구 호출 하나. 답을 받아 가면 도구가 하는 대로 taken을 부른다.
const call = (w: World, ticket: Ticket): Promise<Ticket["decision"]> => w.tools.wait(ticket).then(() => { if (ticket.decision) w.tools.taken(ticket); return ticket.decision; });
// AI가 25초를 기다리다 답 없이 돌아간 요청
const left = async (w: World, tool: ApprovalTool = "browser", chatId = 1): Promise<Ticket> => { const ticket = w.tools.open(tool, chatId, {}); const asked = call(w, ticket); await pass(APPROVAL_WAIT_MS); expect(await asked).toBeUndefined(); return ticket; };
const at = (): string => new Date().toISOString().slice(0, 19).replace("T", " ");
const audit = (database: AppDatabase, chatId: number, action: string): unknown => database.prepare("INSERT INTO audit_logs(user_id, action, target_type, target_id, created_at) VALUES (1, ?, 'chat', ?, ?)").run(action, String(chatId), at());

describe("도구 승인의 늦은 답 (#449)", () => {
  it.each(TOOLS)("%s: AI가 기다리는 중이면 그 호출이 답을 받고, 채팅에는 글을 보내지 않는다", async (tool) => {
    const w = world();
    for (const allow of [true, false]) { const ticket = w.tools.open(tool, 1, {}); const asked = call(w, ticket); await pass(10_000); w.tools.answer(ticket, allow); expect(await asked).toBe(allow ? "allow" : "deny"); }
    await pass(MINUTE); expect(w.sent).toEqual([]); expect(w.rows()).toBe(0);
  });

  it("네 공급자와 네 도구 모두, 돌아간 뒤의 답은 그 채팅에 한 번만 글로 보낸다", async () => {
    const w = world();
    for (const [index, provider] of PROVIDER_IDS.entries()) for (const tool of TOOLS) for (const allow of [true, false]) {
      w.sent.length = 0; const ticket = await left(w, tool, index + 1); await pass(5 * MINUTE); const apply = vi.fn();
      w.tools.answer(ticket, allow, apply); expect(w.tools.isOpen(ticket)).toBe(false); expect(() => w.tools.reject(index + 1, ticket.id, true)).toThrow("이미 끝난"); await pass(MINUTE);
      expect(w.sent, `${provider} ${tool}`).toEqual([{ chatId: index + 1, text: expect.stringContaining(allow ? "허용했습니다" : "거절했습니다") }]); expect(apply).toHaveBeenCalledTimes(1);
    }
    const job = await left(w, "computer"); w.sent.length = 0; w.tools.answer(job, true); await pass(); expect(w.sent[0].text).toContain(job.id);
  });

  it("AI가 아직 기다리는 중에 서버가 꺼졌어도, 다시 켜면 없어졌다고 알린다", async () => {
    const w = world(); void w.tools.wait(w.tools.open("browser", 1, {})); await pass(3_000); w.tools.close(); const again = w.start(); again.askLost(); await pass();
    expect(w.sent).toEqual([{ chatId: 1, text: expect.stringContaining("서버가 다시 켜져") }]); expect(w.rows()).toBe(0);
  });

  it("기다림이 끝나는 바로 그때 답해도 호출과 글 가운데 하나로만 전한다", async () => {
    const w = world();
    const before = w.tools.open("browser", 1, {}); const first = call(w, before); await pass(APPROVAL_WAIT_MS - 1); w.tools.answer(before, true); await pass(1); expect(await first).toBe("allow"); await pass(); expect(w.sent).toEqual([]);
    // 시간이 다 된 바로 뒤, 도구가 돌아가기 전에 답했다. 도구가 답을 보고 가져가므로 글은 거둔다.
    const during = w.tools.open("browser", 1, {}); const second = call(w, during); vi.advanceTimersByTime(APPROVAL_WAIT_MS); w.tools.answer(during, true); expect(await second).toBe("allow"); await pass(); expect(w.sent).toEqual([]);
    const after = await left(w); w.tools.answer(after, true); await pass(); expect(w.sent).toHaveLength(1);
  });

  it("아직 보내지 않은 글은 AI가 스스로 다시 물어 답을 받아 가면 보내지 않는다", async () => {
    const w = world(); const busy = (on: boolean): void => setChatBusy(w.database, { broadcast: () => undefined } as never, 1, on);
    const waiting = await left(w); busy(true); w.tools.answer(waiting, true); await pass(); expect(w.sent).toEqual([]); expect(await call(w, waiting)).toBe("allow"); busy(false); await pass(MINUTE); expect(w.sent).toEqual([]);
    // 글을 넣기 직전이어도 그렇다.
    const sending = await left(w); w.hook.before = () => w.tools.taken(sending); w.tools.answer(sending, true); await pass(MINUTE); expect(w.sent).toEqual([]);
  });

  const MOVED: Array<[string, string, (w: World) => unknown]> = [
    ["다른 말을 함", "다른 말을 해서", (w) => w.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now())],
    ["화면에서 보냄", "다른 말을 해서", (w) => audit(w.database, 1, "chat.prompt")],
    ["턴을 멈춤", "작업을 멈춰서", (w) => audit(w.database, 1, "chat.interrupt")],
    ["터미널을 끔", "작업을 멈춰서", (w) => audit(w.database, 1, "terminal.stop")],
    ["CLI에서 직접 멈춤", "작업을 멈춰서", (w) => w.database.prepare("INSERT INTO turn_results(chat_id, ended_at, asked_at, state, seen_at) VALUES (1, ?, ?, 'stopped', 'x')").run(new Date().toISOString(), new Date(Date.now() - 5 * MINUTE).toISOString())],
    ["채팅을 지움", "지운 채팅", (w) => w.database.prepare("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP WHERE id = 1").run()],
    ["채팅을 끔", "꺼져 있습니다", (w) => w.database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 1").run()],
  ];
  it.each(MOVED)("그 뒤에 %s: 허용해도 아무것도 하지 않고 까닭을 알린다", async (_name, reason, move) => {
    const w = world(); const ticket = await left(w); await pass(MINUTE); move(w); const apply = vi.fn();
    expect(() => w.tools.answer(ticket, true, apply)).toThrow(reason); expect(apply).not.toHaveBeenCalled(); expect(ticket.decision).toBeUndefined();
    // 거절은 받되 이어서 하지는 않는다.
    w.tools.answer(ticket, false, apply); expect(ticket.decision).toBe("deny"); await pass(MINUTE); expect(w.sent).toEqual([]);
  });

  it("기다리는 동안 멈춘 것도 보고, 답한 뒤 글이 나가기 전에 한 말도 본다", async () => {
    const w = world(); const ticket = w.tools.open("phone", 1, {}); const asked = call(w, ticket); await pass(5_000); audit(w.database, 1, "chat.interrupt"); await pass(APPROVAL_WAIT_MS); await asked;
    expect(() => w.tools.answer(ticket, true)).toThrow("작업을 멈춰서");
    const other = await left(w, "phone", 2); w.hook.before = () => { w.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 2").run(Date.now() + 1_000); }; w.tools.answer(other, true); await pass(MINUTE); expect(w.sent).toEqual([]);
  });

  it("시간이 지난 카드를 누르면 허용하지 않고 다시 묻게 한다", async () => {
    const w = world(); const ticket = await left(w); await pass(APPROVAL_LIFE_MS); expect(w.tools.isOpen(ticket)).toBe(false);
    expect(() => w.tools.reject(2, ticket.id, true)).toThrow("이미 끝난"); expect(() => w.tools.reject(1, ticket.id, false)).toThrow("이미 끝난"); expect(() => w.tools.reject(1, ticket.id, true)).toThrow("다시 묻게 했습니다");
    await pass(); expect(w.sent).toEqual([{ chatId: 1, text: expect.stringContaining("허용이 아닙니다") }]); expect(ticket.decision).toBeUndefined();
    expect(() => w.tools.reject(1, ticket.id, true)).toThrow("이미 끝난"); await pass(MINUTE); expect(w.sent).toHaveLength(1);
  });

  it("다시 부르면 그때부터 다시 센다", async () => {
    const w = world(); const ticket = await left(w); await pass(9 * MINUTE); const again = call(w, ticket); await pass(APPROVAL_WAIT_MS); await again; await pass(9 * MINUTE); expect(w.tools.isOpen(ticket)).toBe(true);
    w.tools.answer(ticket, true); await pass(); expect(w.sent).toHaveLength(1);
  });

  it("브라우저가 닫히면 돌아간 AI에게 다시 묻게 하고, 기다리는 AI는 깨우기만 한다", async () => {
    const w = world(); const gone = await left(w); expect(w.tools.fail(gone, "브라우저가 닫혀 없어졌습니다.")).toBe(true); await pass(); expect(w.sent).toEqual([{ chatId: 1, text: expect.stringContaining("브라우저가 닫혀") }]);
    const here = w.tools.open("browser", 2, {}); const asked = call(w, here); expect(w.tools.fail(here, "닫힘")).toBe(false); expect(await asked).toBeUndefined(); expect(here.closed).toBe(true); await pass(MINUTE); expect(w.sent).toHaveLength(1);
  });

  it("서버를 다시 켜면 기다리던 요청을 한 번만 다시 묻게 하고, 꺼진 채팅에는 켜진 뒤에 알린다", async () => {
    const w = world(); await left(w, "browser", 1); await left(w, "terminal", 2); const done = await left(w, "phone", 3); w.tools.answer(done, false); await pass(); w.sent.length = 0; expect(w.rows()).toBe(2);
    w.tools.close(); w.database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 2").run();
    w.tools = w.start(); w.tools.askLost(); w.tools.askLost(); await pass(); expect(w.sent).toEqual([{ chatId: 1, text: expect.stringContaining("서버가 다시 켜져") }]);
    w.database.prepare("UPDATE chats SET status = 'running' WHERE id = 2").run(); await pass(2 * MINUTE); expect(w.sent.map(({ chatId }) => chatId)).toEqual([1, 2]); expect(w.rows()).toBe(0);
  });

  it("허용을 적거나 실행하지 못하면 허용하지 않은 채로 둔다", async () => {
    const w = world(); const ticket = await left(w); expect(() => w.tools.answer(ticket, true, () => { throw new Error("디스크 부족"); })).toThrow("디스크 부족");
    expect(w.tools.isOpen(ticket)).toBe(true); await pass(); expect(w.sent).toEqual([]); w.tools.answer(ticket, true); await pass(); expect(w.sent).toHaveLength(1);
  });

  it("자동 허용을 켜면 돌아간 AI도 이어서 하고, 이어서 할 수 없으면 카드만 거둔다", async () => {
    const w = world(); w.tools.allowByRule(await left(w)); await pass(); expect(w.sent).toHaveLength(1);
    const stopped = await left(w, "browser", 2); await pass(1_000); audit(w.database, 2, "chat.interrupt"); w.tools.allowByRule(stopped); expect(stopped.closed).toBe(true); await pass(MINUTE); expect(w.sent).toHaveLength(1);
  });

  it("거절한 뒤 사용자가 새로 말했을 때만 지난 거절로 본다", async () => {
    const w = world(); const ticket = await left(w); w.tools.answer(ticket, false); expect(w.tools.overruled(ticket)).toBe(false);
    w.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now() + 1); expect(w.tools.overruled(ticket)).toBe(true);
  });

  it("다른 컴퓨터의 채팅이 부탁한 답은 여기서 글로 보내지 않고 알려 주기만 한다 (#396)", async () => {
    const w = world(); const ticket = w.tools.open("browser", 1, {}, { remote: true }); const asked = call(w, ticket); await pass(APPROVAL_WAIT_MS); await asked; w.tools.answer(ticket, true); await pass(MINUTE);
    expect(w.sent).toEqual([]); expect(w.tools.answersOf("browser", 1)).toEqual([{ id: ticket.id, allow: true }]); w.tools.taken(ticket); expect(w.tools.answersOf("browser", 1)).toEqual([]);
  });

  it("알림을 다시 보낼 때 이미 답한 요청이면 보내지 않는다", () => {
    const w = world(); const ticket = w.tools.open("browser", 1, {}); w.tools.announce(ticket, "browser-approval", "글", "제목", "내용"); const [key, event, , shown] = w.notify.mock.calls[0];
    expect([key, event, shown.push.chatId, shown.stillNeeded()]).toEqual([`browser-approval:${ticket.id}`, "approval_requested", 1, true]); w.tools.answer(ticket, true); expect(shown.stillNeeded()).toBe(false);
  });
});

describe("보낸 명령의 기록 (#449)", () => {
  it("결과를 전할 때까지 같은 채팅의 같은 명령만 이미 보낸 것으로 본다", () => {
    const { database } = world(); new SentCommands(database).remember(1, "rm a", "r1"); const again = new SentCommands(database);
    expect([again.unanswered(1, "rm a"), again.unanswered(2, "rm a"), again.unanswered(1, "rm b")]).toEqual(["r1", null, null]);
    expect(JSON.stringify(database.prepare("SELECT * FROM computer_runs").all())).not.toContain("rm a"); again.forget("r1"); expect(again.unanswered(1, "rm a")).toBeNull();
  });
});
