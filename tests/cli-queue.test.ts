import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agySendNowKey, claudeSendNowKey, codexSendNowKey, readAgyCliQueue, readClaudeCliQueue, readCodexCliQueue } from "../src/server/providers/cli-queue";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import { automaticMessage, queuedText, splitMessageContent } from "../src/client/message-display";
import { reconcileOptimisticMessages, withoutCliQueued } from "../src/client/message-display";
import { AntigravityAdapter } from "../src/server/providers/antigravity";

const same = (text: string): string => text;
const record = (operation: string, content?: string): string => `${JSON.stringify({ type: "queue-operation", operation, timestamp: "2026-12-23T00:00:00Z", ...(content === undefined ? {} : { content }) })}\n`;

describe("CLI 대기열 읽기(#133)", () => {
  let dir: string;
  let file: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-queue-")); file = path.join(dir, "s.jsonl"); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("Claude 기록에서 아직 시작하지 않은 사람 글만 남긴다", () => {
    fs.writeFileSync(file, record("enqueue", "첫 요청") + record("enqueue", "<task-notification>끝</task-notification>") + record("enqueue", "둘째 요청"));
    expect(readClaudeCliQueue(file, same)).toEqual(["첫 요청", "둘째 요청"]);
    fs.appendFileSync(file, record("dequeue"));
    expect(readClaudeCliQueue(file, same)).toEqual(["둘째 요청"]);
    fs.appendFileSync(file, record("remove", "둘째  요청"));
    expect(readClaudeCliQueue(file, same)).toEqual([]);
  });

  it("쓰는 도중인 줄은 다음에 이어 읽고, 파일이 새로 쓰이면 처음부터 읽는다", () => {
    const bytes = Buffer.from(record("enqueue", "한글이 잘리는 요청"));
    fs.writeFileSync(file, bytes.subarray(0, 50));
    expect(readClaudeCliQueue(file, same)).toEqual([]);
    fs.appendFileSync(file, bytes.subarray(50));
    expect(readClaudeCliQueue(file, same)).toEqual(["한글이 잘리는 요청"]);
    fs.writeFileSync(file, record("enqueue", "새 글"));
    expect(readClaudeCliQueue(file, same)).toEqual(["새 글"]);
    expect(readClaudeCliQueue(path.join(dir, "없음.jsonl"), same)).toEqual([]);
  });

  // 0.179.0 실제 화면에서 옮겼다. Tab으로 쌓은 글은 Esc를 누르면 전송되지 않고 입력창으로 돌아온다.
  it("Codex 화면의 대기 목록을 읽고, 안내가 있을 때만 바로 보내기를 허용한다", () => {
    const queued = "• Working (18s • esc to interrupt)\n\n• Queued follow-up inputs\n  ↳ BBB second queued message, reply OK-B\n    shift+← edit last queued message\n\n────\n› Ask Codex to do anything\n";
    expect(readCodexCliQueue(queued)).toEqual(["BBB second queued message, reply OK-B"]);
    expect(codexSendNowKey(queued)).toBeNull();
    const steer = "• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\n  ↳ 첫 줄\n    이어진 줄\n  ↳ 둘째\n\n› \n";
    expect(readCodexCliQueue(steer)).toEqual(["첫 줄 이어진 줄", "둘째"]);
    expect(codexSendNowKey(steer)).toBe("escape");
    expect(readCodexCliQueue("• 답변\n  ↳ 답변 속 화살표\n")).toEqual([]);
  });

  it("Claude는 화면에 안내가 있을 때만 바로 보내기를 허용한다", () => {
    expect(claudeSendNowKey("❯ CCC queued message\n  ⎿  Queued · ctrl+x ctrl+s to send now\n")).toBe("claude_send_now");
    expect(claudeSendNowKey("❯ Press up to edit queued messages\n")).toBeNull();
  });

  it("CLI 대기열에 보이는 글의 임시 말풍선만 숨긴다", () => {
    const messages = [{ id: "1", content: "긴 요청입니다", role: "user" }, { id: "2", content: "긴 요청입니다 끝까지", role: "user", optimistic: true }, { id: "3", content: "다른 글", role: "user", optimistic: true }];
    expect(withoutCliQueued(messages, ["긴 요청입니다…"]).map((item) => item.id)).toEqual(["1", "3"]);
    expect(withoutCliQueued(messages, [])).toBe(messages);
  });
});

describe("agy 대기열 (#226)", () => {
  const rule = "─".repeat(100);
  // agy 1.6.4에서 작업 중에 글 두 개를 보낸 실제 화면(내용만 바꿈).
  const screen = (extra: string[] = []): string => [
    "▸ Thought for 5s, 458 tokens", "● Running (sleep 25) (ctrl+o to expand)", "⣷ Running command... 5s", "",
    "▸ 첫 번째로 보낸 글", "▸ 두 번째로 보낸 글 (alt+m to send immediately)", ...extra,
    rule, ">", rule, `  Press up to edit queued messages${" ".repeat(40)}Gemini Neon · high`,
  ].join("\n");

  it("입력창 위에 쌓인 글을 순서대로 읽고 작업 중으로 본다", () => {
    const adapter = new AntigravityAdapter();
    expect(adapter.readCliQueue({ screen: screen(), historyFile: null })).toEqual(["첫 번째로 보낸 글", "두 번째로 보낸 글"]);
    expect(adapter.cliSendNowKey(screen())).toBe("agy_send_now");
    expect(adapter.isBusy(screen())).toBe(true);
  });

  it("생각 요약은 대기 중인 글로 보지 않고, 이미 넘기는 중이면 다시 보내지 않는다", () => {
    expect(readAgyCliQueue(["▸ Thought for 5s, 458 tokens", rule, ">", rule, "  Press up to edit queued messages"].join("\n"))).toEqual([]);
    expect(readAgyCliQueue(["▸ 지난 글", rule, ">", rule, "? for shortcuts"].join("\n"))).toEqual([]);
    expect(agySendNowKey(screen(["  ⎿  Sending to agent..."]))).toBeNull();
  });

  it("한 메시지로 합쳐져 기록되면 보낸 말풍선을 모두 확정하고, 들어 있지 않은 글은 남긴다", () => {
    const bubble = (id: string, content: string) => ({ id, role: "user", content, createdAt: "2026-12-25T08:52:00Z", optimistic: true, queuedWhileBusy: true, deliveryState: "queued_busy", requiredRecordedCount: 1 });
    const merged = { id: "m1", role: "user", content: "첫 글\n둘째 글\n  이어지는 줄", createdAt: "2026-12-25T08:56:17Z" };
    const result = reconcileOptimisticMessages([bubble("a", "첫 글"), bubble("b", "둘째 글\n이어지는 줄"), bubble("c", "둘째")], [merged]);
    expect(result.map(({ id }) => id)).toEqual(["m1", "c"]);
  });
});

describe("다른 Claude 세션이 보낸 메시지(#294, #295)", () => {
  let dir: string;
  let file: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-peer-")); file = path.join(dir, "s.jsonl"); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Claude Code 2.1.358 두 개로 주고받은 실제 기록의 모양이다.
  const tag = (body: string, hop = ""): string => `<cross-session-message from="uds:/tmp/cc-socks/1.sock"${hop && ` hop-chain="${hop}"`} from-name="리뷰 세션" from-mode="prompting">\n${body}\n</cross-session-message>`;
  const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
  const read = (body: string, uuid = "a1"): string => line({ type: "attachment", uuid, timestamp: "2026-12-28T00:00:02Z", attachment: { type: "queued_command", commandMode: "prompt", isMeta: true, prompt: tag(body), origin: { kind: "peer", name: "리뷰 세션", body } } });
  const user = (content: string): string => line({ type: "user", uuid: "u1", message: { role: "user", content } });
  const queue = (...lines: string[]): string[] => { fs.appendFileSync(file, lines.join("")); return readClaudeCliQueue(file, same); };

  it("넣을 때만 hop-chain이 붙어도 읽은 메시지를 지우고, 본문이나 보낸 곳이 다르면 남긴다", () => {
    expect(queue(record("enqueue", tag("확인 부탁", "92257b3c0ee2b3f1758c2587")), record("enqueue", tag("다른 글", "92257b3c0ee2b3f1758c2587")), record("remove", tag("확인 부탁")))).toEqual([tag("다른 글", "92257b3c0ee2b3f1758c2587")]);
    expect(queue(record("remove", tag("다른 글")))).toEqual([]);
  });

  it("내용 없는 꺼냄이 다른 글을 지웠으면 바로 뒤의 입력 기록으로 바로잡는다", () => {
    expect(queue(record("enqueue", tag("먼저 온 글")), record("enqueue", "내가 보낸 요청"), record("dequeue"))).toEqual(["내가 보낸 요청"]);
    expect(queue(user("내가 보낸 요청"))).toEqual([tag("먼저 온 글")]);
    // 뺐다는 기록이 없어도 읽었다는 기록이 있으면 지운다.
    expect(queue(read("먼저 온 글"))).toEqual([]);
    // 대기열과 상관없는 기록이 사이에 끼어도 바로잡는다(#303).
    expect(queue(record("enqueue", tag("또 온 글")), record("enqueue", "다음 요청"), record("dequeue"), user("CLI가 덧붙인 안내"), user("다음 요청"))).toEqual([tag("또 온 글")]);
  });

  it("내용 없이 잇달아 꺼내도 읽은 글만 지우고 남은 글을 순서대로 둔다 (#308)", () => {
    expect(queue(record("enqueue", tag("먼저 온 글")), record("enqueue", "요청 1"), record("enqueue", "요청 2"), record("dequeue"), record("dequeue"))).toEqual(["요청 2"]);
    expect(queue(user("요청 1"), user("요청 2"))).toEqual([tag("먼저 온 글")]);
    expect(queue(read("먼저 온 글"))).toEqual([]);
    // 짐작이 모두 맞았으면 되돌리지 않는다.
    expect(queue(record("enqueue", "가"), record("enqueue", "나"), record("dequeue"), record("dequeue"), record("enqueue", "다"), user("가"), user("나"), user("다"))).toEqual([]);
  });

  it("뒤섞인 순서로 읽어도 남은 글은 보낸 순서이고, 오래된 짐작이 다시 보낸 같은 글을 붙잡지 않는다 (#308)", () => {
    const at = (time: string, line: Record<string, unknown>): string => `${JSON.stringify({ ...line, timestamp: `2026-12-29T${time}Z` })}\n`;
    const queue = (time: string, operation: string, content?: string): string => at(time, { type: "queue-operation", operation, ...(content ? { content } : {}) });
    const read = (time: string, content: string): string => at(time, { type: "user", message: { content } });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cli-queue-order-")), "s.jsonl");
    try {
      fs.writeFileSync(file, ["가", "나", "다", "라"].map((text) => queue("01:00:00", "enqueue", text)).join("") + queue("01:00:01", "dequeue") + queue("01:00:01", "dequeue") + read("01:00:02", "다") + read("01:00:02", "가"));
      expect(readClaudeCliQueue(file, same)).toEqual(["나", "라"]);

      fs.writeFileSync(file, queue("02:00:00", "enqueue", "가") + queue("02:00:01", "dequeue"));
      expect(readClaudeCliQueue(file, same)).toEqual([]);
      fs.appendFileSync(file, queue("02:05:00", "enqueue", "가") + read("02:05:03", "가"));
      expect(readClaudeCliQueue(file, same)).toEqual([]);

      // 곧바로 다시 보낸 글의 입력 기록만 늦게 와도 남겨 두지 않는다.
      fs.writeFileSync(file, queue("02:30:00", "enqueue", "가") + queue("02:30:01", "dequeue") + queue("02:30:02", "enqueue", "가") + read("02:30:41", "가"));
      expect(readClaudeCliQueue(file, same)).toEqual([]);

      // 몇 초 만에 다시 보냈거나 기록에 시각이 없어도 새 글을 끝까지 남겨 두지 않는다.
      fs.writeFileSync(file, queue("03:00:00", "enqueue", "가") + queue("03:00:01", "dequeue") + queue("03:00:08", "enqueue", "가") + read("03:00:09", "가"));
      expect(readClaudeCliQueue(file, same)).toEqual([]);
      const bare = (line: Record<string, unknown>): string => `${JSON.stringify(line)}\n`;
      fs.writeFileSync(file, [{ operation: "enqueue", content: "가" }, { operation: "dequeue" }, { operation: "enqueue", content: "가" }].map((line) => bare({ type: "queue-operation", ...line })).join("") + bare({ type: "user", message: { content: "가" } }));
      expect(readClaudeCliQueue(file, same)).toEqual([]);
    } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
  });

  it("사용자가 태그를 인용한 글은 그대로 두고, 본문에 닫는 태그가 있어도 끝까지 읽는다 (#303)", () => {
    const quoted = `${tag("인용한 글")}\n이 태그가 왜 나와?`;
    expect(queuedText(quoted)).toEqual({ sender: null, body: quoted });
    expect(queuedText(tag("앞 </cross-session-message> 뒤")).body).toBe("앞 </cross-session-message> 뒤");
  });

  it("같은 글을 두 번 보냈으면 하나를 읽어도 다른 하나는 남는다", () => {
    expect(queue(record("enqueue", "계속"), record("enqueue", "계속"), record("remove", "계속"), line({ type: "attachment", attachment: { type: "queued_command", prompt: "계속" } }))).toEqual(["계속"]);
    expect(queue(record("dequeue"), user("계속"))).toEqual([]);
  });

  it("작업 중에 읽은 것과 쉴 때 받은 것 모두 보낸 세션의 이름과 함께 대화에 남기고, 사용자 글과 구분한다", () => {
    const idle = `Another Claude session sent a message:\n${tag("쉬는 동안 온 글")}\n\nThis came from another Claude session — not typed by your user`;
    fs.writeFileSync(file, [
      line({ type: "user", uuid: "u0", sessionId: "s", cwd: "/w", timestamp: "2026-12-28T00:00:01Z", origin: { kind: "human" }, message: { role: "user", content: "시작" } }), read("작업 중에 온 글"),
      line({ type: "user", uuid: "u2", isMeta: true, timestamp: "2026-12-28T00:00:03Z", origin: { kind: "peer" }, message: { role: "user", content: idle } }),
      line({ type: "user", uuid: "u3", timestamp: "2026-12-28T00:00:04Z", origin: { kind: "human" }, message: { role: "user", content: `이 태그가 뭐야? ${tag("예시")}` } }),
    ].join(""));
    const messages = new ClaudeAdapter("", {}).parseHistoryFile(file)!.messages;
    expect(messages.map(({ role, kind, content, sender }) => [role, kind, content.slice(0, 9), sender])).toEqual([
      ["user", "text", "시작", undefined], ["system", "peer_message", "작업 중에 온 글", "리뷰 세션"], ["system", "peer_message", "쉬는 동안 온 글", "리뷰 세션"], ["user", "text", "이 태그가 뭐야?", undefined],
    ]);
    expect(automaticMessage(messages[1])).toEqual({ source: "다른 Claude 세션", label: "리뷰 세션", summary: null, body: "작업 중에 온 글" });
    expect(splitMessageContent(messages[1]).primary).toBe("작업 중에 온 글");
    expect(queuedText(tag("대기 중", "92257b3c0ee2b3f1758c2587"))).toEqual({ sender: "다른 Claude 세션(리뷰 세션)이 보낸 메시지", body: "대기 중" });
    expect(queuedText("내 요청")).toEqual({ sender: null, body: "내 요청" });
  });
});

describe("같은 대화가 다른 곳에도 열려 있는지(#296)", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-open-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 살아 있는 프로세스 두 개로는 이 시험과 부모 프로세스를 쓴다.
  const alive = [process.pid, process.ppid];

  it("Claude는 살아 있는 세션 파일이 둘 이상일 때만, 어디에 열렸는지와 함께 알린다", () => {
    const historyFile = path.join(dir, "projects/w/s1.jsonl");
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
    const write = (name: string, value: object): void => fs.writeFileSync(path.join(dir, "sessions", `${name}.json`), JSON.stringify({ sessionId: "s1", kind: "interactive", entrypoint: "cli", ...value }));
    const check = () => new ClaudeAdapter("", {}).openElsewhere({ screen: "", historyFile, sessionId: "s1" });
    write("a", { pid: alive[0] });
    write("dead", { pid: 2 ** 22 + 1 });
    write("bg", { pid: alive[1], kind: "bg" });
    write("other", { pid: alive[1], sessionId: "s2" });
    expect(check()).toBeNull();
    write("b", { pid: alive[1] });
    expect(check()).toEqual({ where: "terminal", blocked: false });
    write("b", { pid: alive[1], entrypoint: "claude-desktop" });
    expect(check()).toEqual({ where: "app", blocked: false });
    // 번호만 물려받은 다른 프로세스는 세지 않는다.
    if (process.platform === "linux") { write("b", { pid: alive[1], procStart: "1" }); expect(check()).toBeNull(); }
  });

  it("Grok은 켜 둔 목록에서, Codex와 agy는 CLI가 보여주는 안내에서 안다", () => {
    const historyFile = path.join(dir, "sessions/w/g1/chat_history.jsonl");
    const list = (pids: number[]): void => fs.writeFileSync(path.join(dir, "active_sessions.json"), JSON.stringify(pids.map((pid) => ({ session_id: "g1", pid }))));
    const grok = () => new GrokAdapter().openElsewhere({ screen: "", historyFile, sessionId: "g1" });
    expect(grok()).toBeNull();
    list([alive[0], 2 ** 22 + 1]);
    expect(grok()).toBeNull();
    list(alive);
    expect(grok()).toEqual({ where: "terminal", blocked: false });
    expect(new CodexAdapter().openElsewhere({ screen: "  🔒  This conversation is open in another app        r to retry\n      Close it there and press R to continue here." })).toEqual({ where: "unknown", blocked: true });
    expect(new CodexAdapter().openElsewhere({ screen: "› Ask Codex to do anything" })).toBeNull();
    expect(new CodexAdapter().openElsewhere({ screen: "• 화면에 This conversation is open in another app이 나오면\n  This conversation is open in another app\n› Ask Codex to do anything" })).toBeNull();
    expect(new AntigravityAdapter().openElsewhere({ screen: "⚠ Conversation already open\n  ⎿  When you opened this conversation it was already open in another CLI instance on this machine." })).toEqual({ where: "terminal", blocked: false });
    expect(new AntigravityAdapter().openElsewhere({ screen: "> 대화 내용 Conversation already open" })).toBeNull();
  });
});
