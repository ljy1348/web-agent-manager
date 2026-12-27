import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { AgentHookEventService } from "../src/server/services/agent-hook-events";
import { HistoryCache } from "../src/server/services/history-cache";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const at = (second: number): string => new Date(Date.UTC(2026, 11, 25, 6, 0, second)).toISOString();
const base = { sessionId: "s1", cwd: "/work" };
const tool = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: "ls" } });
const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: `결과 ${id}` });
const user = (second: number, content: unknown) => ({ ...base, type: "user", uuid: `u${second}`, timestamp: at(second), message: { role: "user", content } });
const reply = (second: number, id: string, block: unknown, stop = "tool_use") => ({ ...base, type: "assistant", uuid: `a${second}`, timestamp: at(second), message: { id, role: "assistant", model: "claude-opus-5-6", content: [block], stop_reason: stop } });
const blob = (hash: string, role: string, content: unknown) => ({ type: "api-request-blob", sessionId: "s1", hash, message: { role, content } });
const request = (second: number, previous: string | null, tail: string[], source = "repl_main_thread") => ({ type: "api-request", sessionId: "s1", timestamp: at(second), querySource: source, params: { model: "claude-opus-5-6" }, thread: previous ? { previous_message_id: previous } : {}, tail });

// 정상으로 한 번 답한 뒤 압축되고, 그 뒤로 일반 줄이 빠진 기록.
const start = [
  user(1, "시작"), reply(2, "m1", tool("t1")), user(3, [result("t1")]),
  blob("h1", "assistant", [tool("t1")]), blob("h2", "user", [result("t1")]), request(3, "m1", ["h1", "h2"]),
  { ...base, type: "system", subtype: "compact_boundary", uuid: "c", timestamp: at(4), content: "Conversation compacted" },
  blob("h3", "user", "옛 요약"), blob("h4", "assistant", [tool("t0")]), request(4, null, ["h3", "h4"]),
];
const lost = [
  { ...base, type: "queue-operation", operation: "enqueue", timestamp: at(6), content: "맥도 올려" },
  { ...base, type: "queue-operation", operation: "enqueue", timestamp: at(6), content: "<task-notification>x</task-notification>" },
  { ...base, type: "queue-operation", operation: "remove", timestamp: at(7), content: "맥도 올려" },
  blob("h5", "assistant", [{ type: "thinking", thinking: "" }, { type: "text", text: "고치겠습니다." }, tool("t2")]),
  blob("h6", "user", [result("t2"), { type: "text", text: "The user sent a new message while you were working:\n맥도 올려\n\nThis is how…" }]),
  request(8, "m2", ["h5", "h6"]),
];
const nextTurn = [blob("h7", "assistant", [{ type: "text", text: "다 했습니다." }]), blob("h8", "user", [{ type: "text", text: "<system-reminder>안내</system-reminder>" }, { type: "text", text: "고마워" }]), request(12, "m3", ["h7", "h8"])];

function setup(records: unknown[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-lost-")); cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "s1.jsonl");
  const write = (items: unknown[]): void => fs.appendFileSync(file, items.map((item) => `${JSON.stringify(item)}\n`).join(""));
  write(records);
  const adapter = new ClaudeAdapter("", {});
  const seen = (session = adapter.parseHistoryFile(file)) => session!.messages.map(({ role, kind, content }) => `${role}/${kind}: ${content}`);
  return { root, file, write, adapter, seen };
}

describe("압축 뒤 Claude 기록에 빠진 말과 답(#217)", () => {
  it("작업 중의 답, 도구 결과, 보낸 말을 요청 기록에서 순서대로 되살린다", () => {
    const { seen, adapter, file } = setup([...start, ...lost, ...nextTurn]);
    const shown = seen().slice(4);
    expect(shown[0]).toContain("고치겠습니다.");
    expect(shown[1]).toContain("assistant/tool_call");
    expect(shown[2]).toContain("결과 t2");
    expect(shown.slice(3)).toEqual(["user/text: 맥도 올려", "assistant/turn_end: 다 했습니다.", "user/text: 고마워"]);
    expect(adapter.parseHistoryFile(file)!.messages.find((message) => message.content === "맥도 올려")!.createdAt).toBe(at(6));
  });

  it("이어 읽어도 처음부터 읽은 것과 같다", () => {
    const { file, write, adapter } = setup(start);
    const cache = new HistoryCache(); cache.get(adapter, file);
    for (const record of [...lost, ...nextTurn]) { write([record]); cache.get(adapter, file); }
    expect(cache.get(adapter, file)!.messages).toEqual(adapter.parseHistoryFile(file)!.messages);
  });

  it("일반 줄이 있으면 되살리지 않고, 뒤늦게 써져도 두 번 보이지 않는다", () => {
    const normal = [reply(5, "m2", { type: "text", text: "고치겠습니다." }), reply(5, "m2", tool("t2")), user(7, [result("t2")])];
    const whole = setup([...start, ...normal, ...lost.slice(3)]).seen();
    expect(whole.filter((line) => line.includes("고치겠습니다."))).toHaveLength(1);
    const late = setup([...start, ...lost, ...normal, { ...base, type: "attachment", uuid: "q", timestamp: at(9), attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "맥도 올려" } }]).seen();
    for (const text of ["고치겠습니다.", "결과 t2", "맥도 올려"]) expect(late.filter((line) => line.includes(text))).toHaveLength(1);
    // 응답 id만 다르고 같은 도구 호출이면 이미 보인 것이다.
    expect(setup([...start, reply(5, "other", tool("t2")), ...lost.slice(3)]).seen().filter((line) => line.includes("결과 t2"))).toHaveLength(0);
  });

  it("되살린 명령 결과의 줄이 뒤늦게 써지면 변경 내용만 더한다(#218)", () => {
    const late = { ...user(7, [result("t2")]), toolUseResult: { bashEditDiff: { files: [{ filePath: "/work/a.ts", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] }], changedFiles: ["/work/a.ts"], moreFiles: 0 } } };
    const shown = setup([...start, ...lost, late]).seen();
    expect(shown.filter((line) => line.includes("결과 t2"))).toHaveLength(1);
    expect(shown.at(-1)).toMatch(/^tool\/file_change: diff --git a\/a\.ts b\/a\.ts/);
  });

  it("보조 요청과 압축 직후 요청은 대화로 보지 않는다", () => {
    const { seen } = setup([...start, blob("h9", "assistant", [{ type: "text", text: "제목 만들기" }]), request(9, "side", ["h9"], "generate_title")]);
    expect(seen().join("\n")).not.toMatch(/제목 만들기|옛 요약/);
  });

  it("마지막 답은 종료 알림에서 받아 보여 주고, 기록에서 되살아나면 한 번만 보인다", () => {
    const { root, file, write, adapter, seen } = setup([...start, ...lost]);
    const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig); cleanups.push(() => database.close());
    const cache = new HistoryCache(); cache.useReplyStore(database);
    expect(cache.noteLastReply(adapter, file, "다 했습니다.", at(10))).toBe(true);
    expect(cache.get(adapter, file)!.messages.at(-1)).toMatchObject({ kind: "turn_end", content: "다 했습니다.", createdAt: at(10) });
    // 서버를 다시 켜도 남는다.
    const restarted = new HistoryCache(); restarted.useReplyStore(database);
    const id = restarted.get(adapter, file)!.messages.at(-1)!.id;
    write(nextTurn);
    const messages = restarted.get(adapter, file)!.messages;
    expect(messages.filter((message) => message.content === "다 했습니다.").map((message) => message.id)).toEqual([id]);
    expect(seen(restarted.get(adapter, file))).toEqual(seen());
    expect(database.prepare("SELECT COUNT(*) AS count FROM lost_replies").get()).toEqual({ count: 0 });
  });

  it("기록에 있는 마지막 답은 더하지 않는다", () => {
    const { adapter, file } = setup([user(1, "시작"), reply(2, "m1", { type: "text", text: "첫 줄\n\n둘째 줄" }, "end_turn")]);
    expect(new HistoryCache().noteLastReply(adapter, file, "첫 줄\n둘째 줄", at(3))).toBe(false);
  });

  it("앞선 턴에 똑같은 답이나 그 글이 든 답이 있어도 이번 턴에 빠진 답을 보여 준다", () => {
    const { adapter, file, write } = setup([user(1, "시작"), reply(2, "m1", { type: "text", text: "고쳤습니다. 다 했습니다." }, "end_turn"), user(5, "하나 더")]);
    const cache = new HistoryCache(); const shown = () => cache.get(adapter, file)!.messages.filter((message) => message.content.includes("다 했습니다."));
    expect(cache.noteLastReply(adapter, file, "다 했습니다.", at(9))).toBe(true);
    expect(shown()).toHaveLength(2);
    // 답이 늦게 기록되면 하나만 남는다.
    write([reply(9, "m2", { type: "text", text: "다 했습니다." }, "end_turn"), user(12, "고마워")]);
    expect(shown().map((message) => message.kind)).toEqual(["turn_end", "turn_end"]);
    expect(cache.get(adapter, file)!.messages.at(-1)).toMatchObject({ role: "user", content: "고마워" });
    // 답이 기록된 바로 뒤에 다음 말을 보냈어도 두 번 보이지 않는다.
    write([reply(20, "m3", { type: "text", text: "끝났습니다." }, "end_turn"), user(21, "다음")]);
    expect(cache.noteLastReply(adapter, file, "끝났습니다.", at(21))).toBe(false);
  });

  it("Claude의 종료 알림에 담긴 답만 잠시 뒤에 넘긴다", async () => {
    const { root } = setup(start);
    const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig); cleanups.push(() => database.close());
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(root);
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (7, 1, 'claude', 't', 'running', 'x')").run();
    const onTurnReply = vi.fn();
    const hooks = new AgentHookEventService(database, { broadcast: vi.fn() } as never, vi.fn(), { onTurnReply, turnReplyDelayMs: 1 });
    hooks.handle("claude", "7", { hook_event_name: "UserPromptSubmit", session_id: "s1" });
    hooks.handle("claude", "7", { hook_event_name: "Stop", session_id: "s1", last_assistant_message: "다 했습니다." });
    await vi.waitFor(() => expect(onTurnReply).toHaveBeenCalledOnce());
    expect(onTurnReply.mock.calls[0]!.slice(0, 2)).toEqual([7, "다 했습니다."]);
  });
});
