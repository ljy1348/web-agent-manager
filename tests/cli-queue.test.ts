import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeSendNowKey, codexSendNowKey, readClaudeCliQueue, readCodexCliQueue } from "../src/server/providers/cli-queue";
import { withoutCliQueued } from "../src/client/message-display";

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
