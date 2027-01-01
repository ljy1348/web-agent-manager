import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ApprovalService } from "../src/server/services/approval";
import { HistoryCache, sessionMemoryCost } from "../src/server/services/history-cache";
import { HISTORY_READER_FILE, historyReaderFingerprint } from "../src/server/services/history-file-states";
import { HistorySynchronizer } from "../src/server/services/history-sync";
import type { Notifier } from "../src/server/services/notifier";
import type { RealtimeHub } from "../src/server/services/realtime";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });
const OLD = Date.now() - 3 * 3_600_000;

// 서버를 껐다 켜는 상황을 흉내 낸다. 켤 때마다 새 어댑터·캐시를 쓰고 읽은 파일 이름을 돌려준다.
function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-startup-"))); const historyRoot = path.join(root, "history/p"); const project = path.join(root, "app");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of [historyRoot, project, path.join(root, "data"), path.join(root, "Projects")]) fs.mkdirSync(dir, { recursive: true });
  const config = { rootDir: root, homeDir: root, dataDir: path.join(root, "data"), projectsDir: path.join(root, "Projects"), allowedRoots: [root], showExternalChats: true } as unknown as AppConfig;
  const database = openDatabase(config); const notified: string[] = [];
  const realtime = { broadcast: () => undefined } as unknown as RealtimeHub;
  const notifications = { notify: async (id: string) => { notified.push(id); } } as unknown as Notifier;
  const file = (id: string): string => path.join(historyRoot, `${id}.jsonl`);
  const append = (id: string, records: object[], when = OLD, cwd = project): void => {
    fs.appendFileSync(file(id), records.map((record) => `${JSON.stringify({ sessionId: id, cwd, timestamp: new Date(when).toISOString(), ...record })}\n`).join("")); fs.utimesSync(file(id), new Date(when), new Date(when));
  };
  const boot = () => {
    const adapter = Object.assign(new ClaudeAdapter("", {}), { historyRoot: path.join(root, "history") }); const reads: string[] = [];
    const parse = adapter.parseHistoryFile.bind(adapter); adapter.parseHistoryFile = (target) => { reads.push(path.basename(target, ".jsonl")); return parse(target); };
    const sync = new HistorySynchronizer(config, database, [adapter], realtime, notifications, new HistoryCache(), new ApprovalService(config, database, realtime, notifications), new AgentAccountService(config, database));
    sync.start(3_600_000, 3_600_000); cleanups.unshift(() => sync.stop());
    const settled = async (): Promise<string[]> => { await vi.waitFor(() => expect((sync as unknown as { startupFiles: Map<string, unknown> }).startupFiles.size).toBe(0)); await new Promise((resolve) => setTimeout(resolve, 60)); return reads.sort(); };
    return { sync, reads, settled };
  };
  const chats = () => database.prepare("SELECT provider_session_id AS id, title, status, external_busy AS external FROM chats ORDER BY id").all();
  return { root, database, append, file, boot, chats, notified };
}
const user = (text: string) => ({ type: "user", uuid: `u-${text}`, message: { role: "user", content: text } });
const answer = (text: string, stop = "end_turn") => ({ type: "assistant", uuid: `a-${text}`, message: { id: `m-${text}`, role: "assistant", stop_reason: stop, content: [{ type: "text", text }] } });

describe("서버를 켤 때 기록 읽기 (#198)", () => {
  it("바뀌지 않은 기록은 다시 읽지 않고, 바뀐 기록만 뒤에서 읽는다", async () => {
    const { append, boot, chats, notified } = setup();
    for (const id of ["one", "two", "three"]) append(id, [user(`${id} 질문`), answer(`${id} 답`)]);
    const first = boot();
    // 응답을 시작하기 전에는 열려 있지 않은 채팅을 읽지 않는다.
    expect(first.reads).toEqual([]);
    expect(await first.settled()).toEqual(["one", "three", "two"]); first.sync.stop();
    const before = chats(); expect(before).toHaveLength(3);
    append("two", [user("더 물어봄"), answer("더 답함")], OLD + 60_000);
    const second = boot();
    expect(await second.settled()).toEqual(["two"]);
    expect(chats()).toEqual(before);
    expect(notified).toEqual([]);
  });

  it("열려 있거나 보낸 질문을 확인 중인 채팅은 응답하기 전에 읽는다", async () => {
    const { database, append, boot } = setup();
    for (const id of ["open", "sent", "idle"]) append(id, [user(`${id} 질문`), answer(`${id} 답`)]);
    const first = boot(); await first.settled(); first.sync.stop();
    database.prepare("UPDATE chats SET status = 'running' WHERE provider_session_id = 'open'").run();
    const { id } = database.prepare("SELECT id FROM chats WHERE provider_session_id = 'sent'").get() as { id: number };
    // 다른 표의 연결은 이 시험과 무관하다.
    database.pragma("foreign_keys = OFF");
    const columns = (database.prepare("PRAGMA table_info(prompt_commands)").all() as Array<{ name: string; notnull: number; dflt_value: string | null; type: string }>).filter((column) => column.name === "state" || (column.notnull && column.dflt_value === null));
    const values = columns.map(({ name, type }) => ({ chat_id: id, state: "delivered", source: "web" } as Record<string, unknown>)[name] ?? (type === "INTEGER" ? 1 : new Date(OLD).toISOString()));
    database.prepare(`INSERT INTO prompt_commands(${columns.map((column) => column.name)}) VALUES (${columns.map(() => "?")})`).run(...values);
    expect(boot().reads.sort()).toEqual(["open", "sent"]);
  });

  it("다시 읽지 않은 대화도 이어 쓰면 새 답변만 한 번 알리고, 옛 답변은 다시 알리지 않는다", async () => {
    const { append, boot, notified } = setup();
    append("chat", [user("질문"), answer("답")]);
    const first = boot(); await first.settled(); first.sync.stop();
    const second = boot(); expect(await second.settled()).toEqual([]);
    append("chat", [{ type: "ai-title", aiTitle: "새 제목" }], Date.now() - 5_000); second.sync.syncAll(true);
    expect(notified).toEqual([]);
    append("chat", [user("또 질문"), answer("새 답")], Date.now() - 4_000); second.sync.syncAll(true);
    expect(notified).toHaveLength(1);
  });

  it("꺼져 있는 사이 끝난 턴은 켠 뒤에 한 번 알리고, 끄기 전에 끝난 턴은 다시 알리지 않는다 (#400)", async () => {
    const { database, append, boot, notified } = setup();
    for (const id of ["working", "done"]) append(id, [user(`${id} 질문`), answer(`${id} 답`)]);
    append("working", [user("오래 걸리는 일"), answer("보는 중", "tool_use")], OLD + 10_000);
    const first = boot(); await first.settled(); first.sync.stop(); expect(notified).toEqual([]);
    database.prepare("UPDATE chats SET status = 'running'").run();
    // 서버가 꺼진 사이 일이 끝나고, 사용자가 CLI에서 바로 다음 일까지 시켰다.
    append("working", [answer("다 했습니다")], OLD + 60_000); append("working", [user("다음 일"), answer("시작합니다", "tool_use")], OLD + 70_000);
    const second = boot(); await second.settled(); second.sync.syncAll(true); second.sync.syncAll(true); second.sync.stop();
    expect(notified).toHaveLength(1);
    const third = boot(); await third.settled(); third.sync.syncAll(true);
    expect(notified).toHaveLength(1);
  });

  it("지워진 채팅과 나중에 허용된 폴더의 대화는 다시 읽는다", async () => {
    const { root, database, append, boot, chats } = setup(); const later = path.join(root, "later");
    append("gone", [user("질문"), answer("답")]); append("blocked", [user("질문"), answer("답")], OLD, later); append("empty", [{ type: "summary", summary: "x" }]);
    const first = boot(); await first.settled(); first.sync.stop();
    expect(chats()).toMatchObject([{ id: "gone" }]);
    const second = boot(); expect(await second.settled()).toEqual([]);
    fs.mkdirSync(later); second.sync.syncAll(true); second.sync.stop();
    expect(chats()).toHaveLength(2);
    database.prepare("DELETE FROM chats WHERE provider_session_id = 'gone'").run();
    expect(await boot().settled()).toEqual(["gone"]);
  });

  it("기록이 쌓이는 동안에는 작업 중 표시를 확인하려고 전체를 다시 읽지 않는다", async () => {
    const { database, append, boot } = setup();
    append("long", [user("질문"), answer("진행", "tool_use")]);
    const { sync, reads, settled } = boot(); await settled(); reads.length = 0;
    database.prepare("UPDATE chats SET status = 'running', busy = 1").run();
    // 켤 때 읽은 옛 기록은 보관하지 않으므로 다시 쓰기 시작할 때 한 번만 전체를 읽는다(#202).
    append("long", [answer("이어서", "tool_use")], Date.now() - 1_000); sync.syncAll(true);
    expect(reads.splice(0)).toEqual(["long"]);
    append("long", [answer("더 진행", "tool_use")], Date.now()); sync.syncAll(true); sync.syncAll(true);
    expect(reads).toEqual([]);
    append("long", [answer("멈춤", "tool_use")], Date.now() - 60_000); sync.syncAll(true); reads.length = 0;
    sync.syncAll(true); sync.syncAll(true);
    expect(reads).toEqual([]);
  });
});

describe("기록 보관 한도 (#198)", () => {
  it("한도를 넘으면 오래 쓰지 않은 기록부터 비우고, 방금 읽은 큰 기록은 남긴다", () => {
    const { append, file } = setup(); const adapter = new ClaudeAdapter("", {}); const parse = vi.spyOn(adapter, "parseHistoryFile");
    for (const id of ["a", "b", "c"]) append(id, [user("x".repeat(1000))]);
    const size = sessionMemoryCost(new ClaudeAdapter("", {}).parseHistoryFile(file("a"))); const cache = new HistoryCache(size * 2 + 10);
    for (const id of ["a", "b", "a", "c"]) cache.get(adapter, file(id));
    expect(parse).toHaveBeenCalledTimes(3);
    cache.get(adapter, file("a")); expect(parse).toHaveBeenCalledTimes(3);
    cache.get(adapter, file("b")); expect(parse).toHaveBeenCalledTimes(4);
    const small = new HistoryCache(10); small.get(adapter, file("a")); small.get(adapter, file("a"));
    expect(parse).toHaveBeenCalledTimes(5);
  });

  it("파일이 커도 메모리에 남는 내용이 적으면 다른 채팅을 열어도 밀려나지 않는다 (#209)", () => {
    const { append, file } = setup(); const adapter = new ClaudeAdapter("", {}); const parse = vi.spyOn(adapter, "parseHistoryFile");
    // 화면에 쓰지 않아 읽고 버리는 기록이 파일 대부분을 차지하는 긴 채팅을 흉내 낸다.
    for (const id of ["long", "other"]) append(id, [user("질문"), { type: "api-request-blob", data: "x".repeat(200_000) }]);
    const cache = new HistoryCache(100_000);
    for (const id of ["long", "other", "long", "other"]) cache.get(adapter, file(id));
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("한 번만 볼 옛 기록은 열어 둔 채팅을 밀어내지 않는다 (#202)", () => {
    const { append, file } = setup(); const adapter = new ClaudeAdapter("", {}); const parse = vi.spyOn(adapter, "parseHistoryFile");
    for (const id of ["open", "a", "b"]) append(id, [user("x".repeat(1000))]);
    const cache = new HistoryCache(sessionMemoryCost(new ClaudeAdapter("", {}).parseHistoryFile(file("open"))) + 10); cache.get(adapter, file("open"));
    for (const id of ["a", "b"]) expect(cache.readOnce(adapter, file(id))?.messages).toHaveLength(1);
    cache.get(adapter, file("open")); cache.readOnce(adapter, file("open"));
    expect(parse).toHaveBeenCalledTimes(3);
  });

  it("빌드한 서버처럼 소스 폴더가 없으면 빌드 때 남긴 지문을 쓴다", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-reader-")); cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const self = path.join(root, "src/server/index.js"); fs.mkdirSync(path.dirname(self), { recursive: true }); fs.writeFileSync(self, "one");
    const alone = historyReaderFingerprint(self); expect(alone).toMatch(/^[0-9a-f]{16}$/);
    fs.writeFileSync(self, "two"); expect(historyReaderFingerprint(self)).not.toBe(alone);
    fs.writeFileSync(path.join(root, HISTORY_READER_FILE), `${historyReaderFingerprint()}\n`);
    expect(historyReaderFingerprint(self)).toBe(historyReaderFingerprint());
  });
});
