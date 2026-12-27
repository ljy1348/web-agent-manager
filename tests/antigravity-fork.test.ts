import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { parseForkReference } from "../src/server/providers/antigravity-fork";
import { HistoryCache } from "../src/server/services/history-cache";
import { pathToFileURL } from "node:url";

const SOURCE = "795b1c22-af97-4900-8ba6-3e2574173128";
const FORK = "bd3887de-7412-4018-b18b-8791c6a3fc76";
const SECOND = "fad34bc7-618a-4fee-9a8a-5d334b47eece";
let root = "";

// agy가 분기한 대화에 남기는 참조(실측 형식): 1번 궤적 ID, 2번 마지막 단계, 3~5번 부가 값, 6번 원래 대화 ID.
function reference(lastStep: number, conversationId: string): Buffer {
  const text = (field: number, value: string) => Buffer.concat([Buffer.from([field * 8 + 2, value.length]), Buffer.from(value)]);
  const step = lastStep < 128 ? [0x10, lastStep] : [0x10, (lastStep & 0x7f) | 0x80, lastStep >> 7];
  return Buffer.concat([text(1, "4c3f1ec4-b874-4a4c-aadb-5969a7e611bb"), Buffer.from([...(lastStep ? step : []), 0x18, 4, 0x20, 0xf, 0x28, 2]), text(6, conversationId)]);
}

function conversation(id: string, fork?: { lastStep: number; from: string }, summarized = true): void {
  fs.mkdirSync(path.join(root, "conversations"), { recursive: true });
  const database = new Database(path.join(root, "conversations", `${id}.db`));
  database.exec("CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob)");
  if (fork) database.prepare("INSERT INTO parent_references VALUES (0, ?)").run(reference(fork.lastStep, fork.from));
  database.close();
  if (!summarized) return;
  const summaries = new Database(path.join(root, "conversation_summaries.db"));
  summaries.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text, title text, workspace_uris text, status text, not_fully_idle integer, parent_conversation_id text, last_modified_time text)");
  summaries.prepare("INSERT INTO conversation_summaries VALUES (?, '', ?, 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-25 10:00:00+00:00')").run(id, JSON.stringify([pathToFileURL("/work").href]));
  summaries.close();
}

const file = (id: string) => path.join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
const at = (step: number) => new Date(Date.UTC(2026, 11, 25, 9, 0, step)).toISOString();
const user = (step: number, text: string) => ({ step_index: step, type: "USER_INPUT", status: "DONE", created_at: at(step), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const answer = (step: number, text: string) => ({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: at(step), content: text, input_tokens: 10, output_tokens: 5 });

function transcript(id: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(file(id)), { recursive: true });
  fs.writeFileSync(file(id), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
}

describe("Antigravity 대화 분기 (#231)", () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-agy-fork-"));
    conversation(SOURCE);
    transcript(SOURCE, [user(0, "처음 질문"), answer(1, "처음 답"), user(2, "분기 뒤 원래 채팅 질문"), answer(3, "원래 채팅 답")]);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("분기 참조에서 원래 대화와 마지막 단계를 읽는다", () => {
    expect(parseForkReference(reference(13, SOURCE))).toEqual({ conversationId: SOURCE, lastStep: 13 });
    expect(parseForkReference(reference(300, SOURCE))).toEqual({ conversationId: SOURCE, lastStep: 300 });
    expect(parseForkReference(reference(0, SOURCE))).toEqual({ conversationId: SOURCE, lastStep: 0 });
    expect(parseForkReference(reference(13, SOURCE).subarray(0, 60))).toBeNull();
    expect(parseForkReference(reference(1, "../../../etc/passwd"))).toBeNull();
  });

  it("분기 지점까지의 원래 대화를 앞에 붙이고, 이어받은 답변의 토큰은 다시 세지 않는다", () => {
    conversation(FORK, { lastStep: 1, from: SOURCE });
    transcript(FORK, [user(2, "새 질문"), answer(3, "새 답")]);
    const session = new AntigravityAdapter().parseHistoryFile(file(FORK))!;
    expect(session.messages.map((message) => message.content)).toEqual(["처음 질문", "처음 답", "새 질문", "새 답"]);
    expect(new Set(session.messages.map((message) => message.id)).size).toBe(4);
    expect(session.sessionId).toBe(FORK);
    expect(session.tokenEvents!.map((event) => event.key)).toEqual([`antigravity:${FORK}:3`]);
  });

  it("아직 말하지 않은 분기 대화도 앞선 대화를 보여주고, 첫 말이 기록되면 이어 붙인다", () => {
    conversation(FORK, { lastStep: 1, from: SOURCE });
    const adapter = new AntigravityAdapter();
    const cache = new HistoryCache();
    expect(cache.get(adapter, file(FORK))!.messages.map((message) => message.content)).toEqual(["처음 질문", "처음 답"]);
    // 기록 파일이 아직 없다고 숨기면 분기한 채팅이 목록에 없고 열리지도 않는다.
    expect(adapter.isHiddenHistoryFile(file(FORK))).toBe(false);
    expect(adapter.isHiddenHistoryFile(file(SECOND))).toBe(true);
    transcript(FORK, [user(2, "새 질문")]);
    expect(cache.get(adapter, file(FORK))!.messages.map((message) => message.content)).toEqual(["처음 질문", "처음 답", "새 질문"]);
  });

  it("분기 직후 요약 행이 아직 없어도 원래 작업 폴더로 앞선 대화를 보여준다", () => {
    conversation(FORK, { lastStep: 1, from: SOURCE }, false);
    expect(new AntigravityAdapter().readUnwrittenHistory(file(FORK))).toMatchObject({ sessionId: FORK, cwd: path.resolve("/work"), displayTitle: null });
  });

  it("분기한 대화를 다시 분기해도 처음부터 이어진다", () => {
    conversation(FORK, { lastStep: 1, from: SOURCE });
    transcript(FORK, [user(2, "둘째 질문"), answer(3, "둘째 답")]);
    conversation(SECOND, { lastStep: 3, from: FORK });
    transcript(SECOND, [user(4, "셋째 질문")]);
    const session = new AntigravityAdapter().parseHistoryFile(file(SECOND))!;
    expect(session.messages.map((message) => message.content)).toEqual(["처음 질문", "처음 답", "둘째 질문", "둘째 답", "셋째 질문"]);
  });

  it("분기하지 않은 대화와 없는 대화는 그대로다", () => {
    const adapter = new AntigravityAdapter();
    expect(adapter.parseHistoryFile(file(SOURCE))!.messages).toHaveLength(4);
    expect(adapter.readUnwrittenHistory(file(FORK))).toBeNull();
    expect(new HistoryCache().get(adapter, file(FORK))).toBeNull();
  });

  it("명령 뒤에 같은 대화에서 갈라진 새 대화만 찾는다", () => {
    const adapter = new AntigravityAdapter();
    Object.assign(adapter, { historyRoot: path.join(root, "brain") });
    const since = Date.now() - 1_000;
    expect(adapter.forkInTerminal.find(SOURCE, since)).toBeNull();
    conversation(SECOND, { lastStep: 1, from: "10aab042-5ff1-4fbf-b832-c13ef0b16a22" });
    expect(adapter.forkInTerminal.find(SOURCE, since)).toBeNull();
    conversation(FORK, { lastStep: 1, from: SOURCE });
    expect(adapter.forkInTerminal.find(SOURCE, since)).toEqual({ sessionId: FORK, historyFile: file(FORK) });
    expect(adapter.forkInTerminal.find(SOURCE, Date.now() + 60_000)).toBeNull();
  });
});
