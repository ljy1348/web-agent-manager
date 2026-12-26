import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { codexKeepaliveSessionId, isEmptyGrokSession, removeAutomaticSessions, type RecordAccount } from "../src/server/services/cli-record-cleanup";
import { ANTIGRAVITY_USAGE_KEEPALIVE_PROMPT, CODEX_USAGE_KEEPALIVE_PROMPT } from "../src/shared/usage-keepalive";

const id = (n: number) => `01a20000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const jsonl = (entries: object[]) => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
const user = (text: string) => ({ type: "response_item", payload: { role: "user", content: [{ type: "input_text", text }] } });
const answer = { type: "response_item", payload: { role: "assistant", content: [{ type: "output_text", text: "정상입니다." }] } };
const meta = (n: number, cwd = "/tmp/wam-codex-keepalive-Ab12") => ({ type: "session_meta", payload: { id: id(n), cwd, source: "exec" } });
const keepalive = (n: number) => [meta(n), user("<recommended_plugins>\n목록\n</recommended_plugins>"), user(CODEX_USAGE_KEEPALIVE_PROMPT), answer];
const GROK_EMPTY = [{ type: "system", content: "You are Grok" }, { type: "user", synthetic_reason: "system_reminder", content: [{ type: "text", text: "<system-reminder>스킬</system-reminder>" }] }];

describe("Codex·Grok에 자동으로 쌓인 기록 정리(#186)", () => {
  let dir: string;
  let database: AppDatabase;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-records-"));
    database = openDatabase({ dataDir: dir } as AppConfig);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'shop', ?)").run(dir);
  });
  afterEach(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  // 두 시간 전에 쓰인 것처럼 기록을 만든다.
  function write(file: string, content: string, ageMs = 2 * 60 * 60_000): string {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
    return file;
  }
  // 말 없이 켜졌다 꺼진 Grok 기록을 만들고 바꿀 부분만 덮어쓴다.
  function grok(n: number, change: { chat?: object[]; events?: object[]; extra?: string; ageMs?: number } = {}): string {
    const directory = path.join(dir, "grok", "sessions", "%2Fwork", id(n));
    write(path.join(directory, "events.jsonl"), jsonl(change.events ?? [{ type: "mcp_init_completed" }]));
    write(path.join(directory, "summary.json"), "{}");
    if (change.extra) write(path.join(directory, change.extra), "{}");
    write(path.join(directory, "chat_history.jsonl"), jsonl(change.chat ?? GROK_EMPTY), change.ageMs);
    return directory;
  }

  it("Codex는 WAM이 보낸 세션 유지 문구만 있는 기록을 고른다", () => {
    expect(codexKeepaliveSessionId(jsonl(keepalive(1)))).toBe(id(1));
    for (const [name, entries] of Object.entries({
      "이어서 쓴 글": [...keepalive(1), user("이 폴더의 버그를 고쳐줘")],
      "이어서 쓴 태그 모양의 글": [...keepalive(1), user("<b>굵게</b> 바꿔줘")],
      "사람 글이 먼저": [meta(1), user("안녕"), user(CODEX_USAGE_KEEPALIVE_PROMPT)],
      "사용자 폴더에서 한 실행": [meta(1, "/work/shop"), user(CODEX_USAGE_KEEPALIVE_PROMPT)],
      "이름이 비슷한 폴더 안": [meta(1, "/tmp/wam-codex-keepalive-Ab12/sub"), user(CODEX_USAGE_KEEPALIVE_PROMPT)],
      "가지를 친 기록": [...keepalive(1), meta(2)],
      "글이 없음": [meta(1)],
    })) expect(codexKeepaliveSessionId(jsonl(entries)), name).toBeNull();
    expect(codexKeepaliveSessionId(`${jsonl(keepalive(1))}{"type":`)).toBeNull();
  });

  it("Grok은 아무 말도 하지 않은 기록만 고른다", () => {
    expect(isEmptyGrokSession(grok(1))).toBe(true);
    expect(isEmptyGrokSession(grok(2, { chat: [...GROK_EMPTY, { type: "user", content: "<user_query>안녕</user_query>" }] }))).toBe(false);
    expect(isEmptyGrokSession(grok(3, { chat: [...GROK_EMPTY, { type: "assistant", content: "네" }] }))).toBe(false);
    expect(isEmptyGrokSession(grok(4, { events: [{ type: "mcp_init_completed" }, { type: "turn_started" }] }))).toBe(false);
    expect(isEmptyGrokSession(grok(5, { extra: "plan.json" }))).toBe(false);
    expect(isEmptyGrokSession(grok(6, { chat: [] }))).toBe(false);
  });

  it("채팅에 연결됐거나 켜져 있거나 방금 쓰인 기록은 남기고, 지우지 못하면 되풀이하지 않는다", async () => {
    const account: RecordAccount = { provider: "grok", root: path.join(dir, "grok", "sessions"), env: {} };
    const gone = grok(1);
    const kept = [grok(2), grok(3), grok(4, { ageMs: 60_000 })];
    database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, provider_session_id) VALUES (1, 'grok', 'g', 'stopped', '연결', ?)").run(id(2));
    write(path.join(dir, "grok", "active_sessions.json"), JSON.stringify([{ session_id: id(3) }]));
    const remove = vi.fn(async (_account: RecordAccount, session: string) => fs.rmSync(path.join(account.root, "%2Fwork", session), { recursive: true }));
    expect(await removeAutomaticSessions(database, account, remove)).toBe(1);
    expect(remove.mock.calls.map((call) => call[1])).toEqual([id(1)]);
    expect(fs.existsSync(gone)).toBe(false);
    for (const directory of kept) expect(fs.existsSync(directory), directory).toBe(true);

    const root = path.join(dir, "codex", "sessions");
    const file = (n: number) => path.join(root, "2026", "12", "24", `rollout-2026-12-24T10-00-00-${id(n)}.jsonl`);
    for (const n of [1, 2]) write(file(n), jsonl(keepalive(n)));
    write(file(3), jsonl([meta(3, "/work/shop"), user("실제 대화")]));
    const failing = vi.fn(async () => undefined);
    await expect(removeAutomaticSessions(database, { provider: "codex", root, env: {} }, failing)).rejects.toThrow("지워지지 않았습니다");
    expect(failing).toHaveBeenCalledTimes(1);
    expect(await removeAutomaticSessions(database, { provider: "codex", root, env: {} }, async (_account, session) => fs.rmSync(file(Number(session.slice(-1)))))).toBe(2);
    expect(fs.existsSync(file(3))).toBe(true);
    expect(await removeAutomaticSessions(database, { provider: "codex", root: path.join(dir, "없음"), env: {} }, failing)).toBe(0);
  });

  it("agy는 세션 유지용 임시 폴더에서 WAM 문구만 보낸 대화를 고른다(#229)", async () => {
    const home = path.join(dir, "antigravity-cli");
    fs.mkdirSync(path.join(home, "brain"), { recursive: true });
    const summaries = new Database(path.join(home, "conversation_summaries.db"));
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT)");
    const uuid = (n: number) => `0a200000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const add = (n: number, { prompt = ANTIGRAVITY_USAGE_KEEPALIVE_PROMPT, steps = 2, uri = "file:///tmp/wam-agy-keepalive-Ab12", modified = "2026-12-21 00:35:54.289942029+00:00" } = {}) => {
      summaries.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(uuid(n), prompt, steps, modified, JSON.stringify([uri]));
      write(path.join(home, "conversations", `${uuid(n)}.db`), "");
    };
    add(1);
    add(2, { prompt: "이 폴더를 고쳐줘" });
    add(3, { steps: 6 });
    add(4, { uri: "file:///work/shop" });
    add(5, { modified: new Date().toISOString().replace("T", " ").replace("Z", "+00:00") });
    add(6, { uri: "file:///tmp/wam-agy-keepalive-Ab12/sub" });
    summaries.close();
    const remove = vi.fn(async (_account: RecordAccount, session: string) => fs.rmSync(path.join(home, "conversations", `${session}.db`)));
    expect(await removeAutomaticSessions(database, { provider: "antigravity", root: path.join(home, "brain"), env: {} }, remove)).toBe(1);
    expect(remove.mock.calls.map((call) => call[1])).toEqual([uuid(1)]);
  });
});
