import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { HistorySession } from "../src/server/providers/provider";
import { HistoryCache, sessionMemoryCost } from "../src/server/services/history-cache";
import { HistoryMessageStore, isStoredMessage } from "../src/server/services/history-messages";
import { mode } from "./support/platform";

const COUNT = 400;
const text = (index: number): string => `${index}번째 글 ${"가".repeat(1_500)}`;
const time = (index: number): string => new Date(Date.UTC(2026, 0, 1) + index * 1_000).toISOString();
const claudeLine = (index: number, value = text(index)): string => `${JSON.stringify(index % 2
  ? { uuid: `m${index}`, type: "assistant", sessionId: "s1", cwd: "/tmp", timestamp: time(index), message: { id: `r${index}`, model: "claude-opus-5-6", stop_reason: "end_turn", usage: { input_tokens: index, output_tokens: 1 }, content: [{ type: "text", text: value }] } }
  : { uuid: `m${index}`, type: "user", sessionId: "s1", cwd: "/tmp", timestamp: time(index), message: { content: value } })}\n`;
const codexLine = (index: number): string => `${JSON.stringify({ type: "response_item", timestamp: time(index), payload: { type: "message", id: `m${index}`, role: index % 2 ? "assistant" : "user", content: [{ type: index % 2 ? "output_text" : "input_text", text: text(index) }] } })}\n`;
const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, offset) => from + offset);
const plain = (session: HistorySession | null): unknown => JSON.parse(JSON.stringify(session));

describe("대화 본문 DB 사본 (#210)", () => {
  let directory = "";
  let stores: HistoryMessageStore[] = [];
  const file = (): string => path.join(directory, "session.jsonl");
  const database = (): string => path.join(directory, "history-messages.sqlite");
  const open = (reader = "reader-1"): HistoryMessageStore => { const store = new HistoryMessageStore(database(), reader); stores.push(store); return store; };
  const claude = () => { const adapter = new ClaudeAdapter("", {}); return { adapter, parse: vi.spyOn(adapter, "parseHistoryFile") }; };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-history-messages-"));
    stores = [];
    fs.writeFileSync(file(), range(0, COUNT).map((index) => claudeLine(index)).join(""));
  });
  afterEach(() => { for (const store of stores) store.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  it("옛 글의 본문은 메모리에 두지 않고, 읽으면 원본과 똑같다", () => {
    const { adapter } = claude();
    const expected = adapter.parseHistoryFile(file())!;
    const session = new HistoryCache(undefined, open()).get(adapter, file())!;
    expect(session.messages.filter(isStoredMessage)).toHaveLength(COUNT - 200);
    expect(sessionMemoryCost(session)).toBeLessThan(sessionMemoryCost(expected) * 0.6);
    expect(plain(session)).toEqual(plain(expected));
    // 펼쳐서 복사해도 본문이 빠지지 않는다.
    expect({ ...session.messages[0]! }.content).toBe(text(0));
    expect(fs.statSync(database()).mode & 0o777).toEqual(mode(0o600));
  });

  it.each([
    ["Claude", () => new ClaudeAdapter("", {}), claudeLine, ""],
    ["Codex", () => new CodexAdapter(), codexLine, `${JSON.stringify({ type: "session_meta", timestamp: time(0), payload: { id: "s1", cwd: "/tmp" } })}\n`],
  ] as const)("서버를 다시 켜면 %s 기록을 처음부터 읽지 않고 늘어난 글만 잇는다", (_name, create, line, head) => {
    fs.writeFileSync(file(), head + range(0, COUNT).map((index) => line(index)).join(""));
    new HistoryCache(undefined, open()).get(create(), file());
    stores.pop()!.close();

    const adapter = create();
    const parse = vi.spyOn(adapter, "parseHistoryFile");
    const cache = new HistoryCache(undefined, open());
    expect(plain(cache.get(adapter, file()))).toEqual(plain(create().parseHistoryFile(file())));
    for (const index of range(COUNT, COUNT + 3)) {
      fs.appendFileSync(file(), line(index));
      expect(plain(cache.get(adapter, file()))).toEqual(plain(create().parseHistoryFile(file())));
    }
    stores.pop()!.close();
    // 이어 쓴 것도 사본에 남는다.
    expect(plain(new HistoryCache(undefined, open()).get(adapter, file()))).toEqual(plain(create().parseHistoryFile(file())));
    expect(parse).not.toHaveBeenCalled();
  });

  it("꺼져 있는 동안 고쳐진 기록은 이어 붙이지 않고 처음부터 읽는다", () => {
    const { adapter, parse } = claude();
    new HistoryCache(undefined, open()).get(adapter, file());
    stores.pop()!.close();
    fs.writeFileSync(file(), range(0, COUNT + 5).map((index) => claudeLine(index, `고친 글 ${text(index)}`)).join(""));
    const session = new HistoryCache(undefined, open()).get(adapter, file())!;
    expect(parse).toHaveBeenCalledTimes(2);
    expect(session.messages).toHaveLength(COUNT + 5);
    expect(session.messages[0]!.content).toBe(`고친 글 ${text(0)}`);
  });

  it("읽는 사이에 늘어난 글이 두 번 들어가지 않는다", () => {
    const { adapter, parse } = claude();
    parse.mockImplementationOnce((target, end) => {
      fs.appendFileSync(target, claudeLine(COUNT));
      return new ClaudeAdapter("", {}).parseHistoryFile(target, end);
    });
    const cache = new HistoryCache(undefined, open());
    cache.get(adapter, file());
    expect(cache.get(adapter, file())!.messages.map((message) => message.id)).toEqual(range(0, COUNT + 1).map((index) => `m${index}`));
  });

  it("기록을 읽는 코드가 바뀌면 사본을 버리고 다시 만든다", () => {
    const { adapter, parse } = claude();
    new HistoryCache(undefined, open()).get(adapter, file());
    stores.pop()!.close();
    new HistoryCache(undefined, open("reader-2")).get(adapter, file());
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("지운 대화의 본문은 사본에서도 사라진다", () => {
    const { adapter } = claude();
    const store = open();
    const cache = new HistoryCache(undefined, store);
    const session = cache.get(adapter, file())!;
    cache.invalidate(file());
    // 이미 보고 있던 쪽은 잠시 더 읽을 수 있고, 새로 찾을 수는 없다.
    expect(session.messages[0]!.content).toBe(text(0));
    expect(store.load(file())).toBeNull();
    store.prune();
    expect(() => session.messages[0]!.content).toThrow("다시 읽어야");
  });

  it("켤 때 원본이 없어진 대화의 사본을 지운다", () => {
    const { adapter } = claude();
    const store = open();
    new HistoryCache(undefined, store).get(adapter, file());
    fs.rmSync(file());
    store.prune();
    expect(store.load(file())).toBeNull();
    expect(store.available).toBe(true);
  });

  it("사본이 망가지면 원본에서 읽고, 다음에 켤 때 새로 만든다", () => {
    const { adapter } = claude();
    const store = open();
    const cache = new HistoryCache(undefined, store);
    const broken = cache.get(adapter, file())!;
    store.close();
    expect(() => broken.messages[0]!.content).toThrow("다시 읽어야");
    expect(cache.get(adapter, file())!.messages.map((message) => message.content)).toEqual(range(0, COUNT).map((index) => text(index)));
    fs.writeFileSync(database(), "망가진 파일");
    const next = open();
    expect(next.available).toBe(true);
    expect(new HistoryCache(undefined, next).get(adapter, file())!.messages.some(isStoredMessage)).toBe(true);
  });

  it("작은 대화와 이어 읽지 못하는 공급자의 대화는 사본을 만들지 않는다", () => {
    const { adapter } = claude();
    const store = open();
    const small = path.join(directory, "small.jsonl");
    fs.writeFileSync(small, range(0, 10).map((index) => claudeLine(index)).join(""));
    new HistoryCache(undefined, store).get(adapter, small);
    expect(store.load(small)).toBeNull();
    const grok = new GrokAdapter();
    vi.spyOn(grok, "parseHistoryFile").mockImplementation((target) => adapter.parseHistoryFile(target));
    expect(new HistoryCache(undefined, store).get(grok, file())!.messages.some(isStoredMessage)).toBe(false);
    expect(store.load(file())).toBeNull();
  });
});
