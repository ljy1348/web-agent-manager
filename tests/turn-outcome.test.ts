import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { hasUnsettledTurns, lastAnswer, noteLimitSeen, recordTurnEnds, requestResult, resumeTurnResults, settleTurns, type TurnSession } from "../src/server/services/turn-results";
import { delegatedOutcome } from "../src/server/services/verification-tasks";
import { PROVIDER_IDS } from "../src/shared/providers";

const START = Date.parse("2026-12-31T00:00:00.000Z");
const at = (seconds: number): string => new Date(START + seconds * 1_000).toISOString();
const say = (seconds: number, content: string, kind = "message", role = "assistant") => ({ id: `m${seconds}`, role, kind, content, createdAt: at(seconds) });
const ask = (seconds: number, content = "요청") => say(seconds, content, "text", "user");
const SCREEN_ONLY = ["grok", "antigravity"] as const; const RECORDED = ["claude", "codex"] as const;

// 공급자마다 기록을 읽는 시험은 각 공급자의 기록 시험에 있다. 여기서는 읽은 메시지로 결과를 정하는 것만 본다(#339).
describe("턴의 결과", () => {
  let dataDir: string; let database: AppDatabase;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(START + 60_000);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-turn-results-"));
    database = openDatabase({ dataDir } as unknown as AppConfig);
    database.prepare("INSERT INTO projects(id, name, path, source) VALUES (1, 'p', '/tmp/p', 'manual')").run();
    PROVIDER_IDS.forEach((provider, index) => database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (?, 1, ?, ?, 'running', 't')").run(index + 1, provider, provider));
  });
  afterEach(() => { vi.useRealTimers(); database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const chatOf = (provider: string) => ({ id: PROVIDER_IDS.indexOf(provider as never) + 1, provider });
  const seconds = (value: number): void => { vi.setSystemTime(START + value * 1_000); };
  const rows = (provider: string) => database.prepare("SELECT question_id AS question, state, ended_at AS endedAt, detail FROM turn_results WHERE chat_id = ? ORDER BY ended_at").all(chatOf(provider).id);
  // 첫 질문이 무엇으로 끝났는지 읽는다.
  const read = (provider: string, session: TurnSession, until?: number) => {
    const { end, running, turn } = requestResult(database, chatOf(provider), session, 0, { until });
    return { state: end?.state ?? null, running, detail: end?.detail ?? null, answer: lastAnswer(turn)?.content };
  };

  it("이유 없이 오류로 끝난 턴도 진행 글을 답으로 주지 않고, 맡긴 일의 오류는 새 버전과 옛 버전에서 같게 읽는다 (#400)", () => {
    read("grok", { messages: [ask(0), say(1, "먼저 보겠습니다")], turnEndedAt: at(2), turnFailed: true }); seconds(66); settleTurns(database);
    expect(rows("grok")).toMatchObject([{ state: "error", detail: expect.stringContaining("이유를 남기지 않았습니다") }]);
    expect(delegatedOutcome({ response: "먼저 보겠습니다", turnError: "invalid model" })).toEqual({ error: "invalid model" });
    expect(delegatedOutcome({ response: "먼저 보겠습니다", messages: [say(1, "먼저 보겠습니다"), say(2, "invalid model", "error", "system")] })).toEqual({ error: "invalid model" });
    expect(delegatedOutcome({ response: "끝냈습니다", messages: [say(1, "끝냈습니다")] })).toEqual({ answer: "끝냈습니다" });
  });

  it.each(SCREEN_ONLY)("%s가 턴을 끝낸 때와 화면에서 한도를 본 때가 똑같아도 한도로 끝난 것으로 읽는다 (#400)", (provider) => {
    const session = { messages: [ask(0), say(2, "먼저 보겠습니다")], turnEndedAt: at(2) }; const limit = (): void => noteLimitSeen(database, chatOf(provider).id, "한도", new Date(at(2)));
    for (const steps of [[() => recordTurnEnds(database, chatOf(provider), session), limit], [limit, () => recordTurnEnds(database, chatOf(provider), session)]]) {
      database.exec("DELETE FROM turn_results"); seconds(3); steps.forEach((step) => step()); seconds(10); settleTurns(database);
      expect(rows(provider)).toMatchObject([{ state: "limit", detail: "한도" }]); expect(read(provider, session)).toMatchObject({ state: "limit" });
    }
  });

  it("Claude는 메시지로, 나머지 공급자는 세션의 표시로 끝을 읽고, 아직이면 하는 중이다", () => {
    expect(read("claude", { messages: [ask(0), say(1, "먼저 보겠습니다")] })).toMatchObject({ state: null, running: true });
    expect(read("claude", { messages: [ask(0), say(1, "먼저 보겠습니다"), say(2, "끝냈습니다"), say(3, "", "turn_end")] })).toMatchObject({ state: "answer", running: false, answer: "끝냈습니다" });
    expect(read("codex", { messages: [ask(0), say(1, "끝냈습니다")], turnEndedAt: at(2) })).toMatchObject({ state: "answer", answer: "끝냈습니다" });
    expect(read("codex", { messages: [ask(0), say(1, "끝냈습니다"), ask(3, "하나 더")], turnEndedAt: null })).toMatchObject({ state: "answer", running: true });
    // CLI가 스스로 이어서 하고 있으면 그 끝을 기다린다.
    database.prepare("UPDATE chats SET busy = 1").run();
    const more = [ask(0), say(1, "먼저 보고합니다"), say(2, "", "turn_end"), say(4, "작업이 끝났습니다", "task_notification", "system"), say(5, "마저 봅니다")];
    expect(read("claude", { messages: more })).toMatchObject({ running: true });
    expect(read("claude", { messages: [...more, say(6, "모두 끝냈습니다"), say(7, "", "turn_end")] })).toMatchObject({ state: "answer", running: false, answer: "모두 끝냈습니다" });
  });

  it("오류로 끝나면 앞서 쓴 진행 글을 답으로 보지 않고, 이어서 답했으면 그 답을 준다", () => {
    expect(read("codex", { messages: [ask(0), say(1, "먼저 보겠습니다"), say(2, "invalid model", "error", "system")], turnEndedAt: at(2) })).toMatchObject({ state: "error", detail: "invalid model" });
    const failed = [ask(0), say(1, "먼저 보겠습니다"), say(2, "API Error: 500", "turn_error")];
    expect(read("claude", { messages: failed })).toMatchObject({ state: "error", detail: "API Error: 500" });
    expect(read("claude", { messages: [...failed, ask(5, "계속"), say(6, "끝냈습니다"), say(7, "", "turn_end")] })).toMatchObject({ state: "answer", answer: "끝냈습니다" });
    // 첫 질문만 보면 여전히 오류다.
    expect(read("claude", { messages: [...failed, ask(5, "계속"), say(6, "끝냈습니다"), say(7, "", "turn_end")] }, 3)).toMatchObject({ state: "error" });
  });

  it("한도 안내 뒤에 CLI가 스스로 이어서 답했으면 그 답이고, 안내로 끝났으면 한도다 (#400)", () => {
    const notice = (time: number) => say(time, "Usage limit reached · set to continue automatically at 5:10pm", "informational", "system"); const limit = (time: number) => say(time, "You've hit your session limit · resets 5:10pm", "turn_error");
    const done = [ask(0), say(1, "먼저 보겠습니다"), say(2, "", "turn_end")];
    for (const after of [[...done, notice(3)], [ask(0), notice(1), limit(2)], [ask(0), limit(1), notice(2)]]) {
      database.prepare("DELETE FROM turn_results").run(); expect(read("claude", { messages: after })).toMatchObject({ state: "limit" });
    }
    expect(read("claude", { messages: [...done, notice(3), say(4, "이어서 진행", "task_notification", "system"), say(5, "끝냈습니다"), say(6, "", "turn_end")] })).toMatchObject({ state: "answer", answer: "끝냈습니다" });
    expect(read("codex", { messages: [ask(0), say(1, "먼저 보겠습니다"), say(2, "한도를 넘었습니다", "error", "system")], limitNotice: "한도를 넘었습니다", turnEndedAt: at(2) })).toMatchObject({ state: "limit", detail: "한도를 넘었습니다" });
  });

  it.each(RECORDED)("%s는 기록대로 바로 확정하고, 화면에서 본 한도보다 기록을 따른다", (provider) => {
    noteLimitSeen(database, chatOf(provider).id, "한도", new Date(at(3)));
    expect(read(provider, { messages: [ask(0), say(1, "끝냈습니다")], turnEndedAt: at(2) })).toMatchObject({ state: "answer" });
    expect(hasUnsettledTurns(database)).toBe(false);
    // 끝이 아직 기록되지 않았으면 화면에서 본 한도로 안다.
    noteLimitSeen(database, chatOf(provider).id, "한도", new Date(at(12)));
    expect(read(provider, { messages: [ask(0), say(1, "끝냈습니다"), ask(10, "다음")], turnEndedAt: null })).toMatchObject({ state: "limit", detail: "한도" });
  });

  it.each(SCREEN_ONLY)("%s는 끝을 보고 5초 동안 확인 중으로 두었다가, 그 턴에서 한도가 보였는지로 한 번만 확정한다 (#400)", (provider) => {
    const session = { messages: [ask(50), say(51, "먼저 보겠습니다")], turnEndedAt: at(58) };
    expect(read(provider, session)).toMatchObject({ state: "checking" }); expect(hasUnsettledTurns(database)).toBe(true);
    seconds(64.9); settleTurns(database); expect(rows(provider)).toMatchObject([{ state: "checking" }]);
    noteLimitSeen(database, chatOf(provider).id, "한도", new Date());
    seconds(65); settleTurns(database); expect(rows(provider)).toEqual([{ question: "m50", state: "limit", endedAt: at(58), detail: "한도" }]);
    // 확정한 뒤에는 바꾸지 않는다.
    expect(read(provider, { ...session, turnFailed: true })).toMatchObject({ state: "limit" }); expect(hasUnsettledTurns(database)).toBe(false);
  });

  it.each(SCREEN_ONLY)("%s의 한도는 멈춤이나 오류로 남아도 한도이고, 한참 뒤에 마친 답과 새로 시킨 턴은 한도가 아니다 (#400)", (provider) => {
    const kind = (session: Partial<TurnSession>, seen: number | null = 5): unknown => {
      database.prepare("DELETE FROM turn_results").run(); if (seen !== null) noteLimitSeen(database, chatOf(provider).id, "한도", new Date(at(seen)));
      const full = { messages: [ask(0), say(1, "먼저 보겠습니다")], turnEndedAt: at(4), ...session };
      recordTurnEnds(database, chatOf(provider), full); vi.setSystemTime(Date.now() + 5_000); return read(provider, full).state;
    };
    expect([kind({}), kind({ turnInterrupted: true }), kind({ turnFailed: true })]).toEqual(["limit", "limit", "limit"]);
    expect([kind({}, null), kind({ turnInterrupted: true }, null), kind({ turnFailed: true }, null)]).toEqual(["answer", "stopped", "error"]);
    // 같은 턴에서 CLI가 이어서 한참 뒤에 마친 답은 답이다.
    expect(kind({ turnEndedAt: at(3_600) })).toBe("answer");
    // 한도가 보인 뒤에 새로 시킨 턴은 바로 끝나도 그 한도와 상관없다.
    const later = { turnEndedAt: at(20), messages: [ask(10), say(11, "먼저 보겠습니다")] };
    expect([kind(later), kind({ ...later, turnFailed: true })]).toEqual(["answer", "error"]);
  });

  it.each(SCREEN_ONLY)("%s에서 확인 중에 다음 턴이 시작돼도 앞 턴을 잃지 않고, 다음 턴의 한도를 앞 턴에 붙이지 않는다 (#400)", (provider) => {
    const first = [ask(50), say(51, "첫 답")];
    recordTurnEnds(database, chatOf(provider), { messages: first, turnEndedAt: at(58) }, 1);
    // 끝나자마자 다음 글이 들어가고, 그 턴이 한도에 걸렸다.
    seconds(62); recordTurnEnds(database, chatOf(provider), { messages: [...first, ask(61, "둘째")], turnEndedAt: null }, 2);
    noteLimitSeen(database, chatOf(provider).id, "한도", new Date(at(63.5)));
    seconds(64); recordTurnEnds(database, chatOf(provider), { messages: [...first, ask(61, "둘째")], turnEndedAt: at(63), turnInterrupted: true }, 2);
    seconds(70); settleTurns(database);
    expect(rows(provider)).toEqual([{ question: "m50", state: "answer", endedAt: at(58), detail: null }, { question: "m61", state: "limit", endedAt: at(63), detail: "한도" }]);
  });

  it.each(["codex", "grok", "antigravity"])("%s에 새 글을 넣은 뒤에도 남아 있는 앞 턴의 끝을 새 턴의 끝으로 보지 않는다 (#359)", (provider) => {
    const first = [ask(0), say(1, "첫 답")];
    recordTurnEnds(database, chatOf(provider), { messages: first, turnEndedAt: at(2) }, 2);
    // 메시지의 시각을 읽지 못하는 기록(읽은 때가 대신 들어온다)에서도 같다.
    for (const asked of [10, 1]) {
      const { end, running } = requestResult(database, chatOf(provider), { messages: [...first, { ...ask(10, "둘째"), createdAt: at(asked) }], turnEndedAt: at(2) }, 2);
      expect([end, running]).toEqual([null, true]);
    }
  });

  it.each(["claude", "antigravity"])("%s의 두 턴이 같은 때에 끝나도 둘째 턴을 잃지 않는다", (provider) => {
    const answer = (id: string) => ({ ...say(5, `답 ${id}`, provider === "claude" ? "turn_end" : "message"), id });
    const first = [ask(1), answer("a1")]; const both = [...first, { ...ask(5, "둘째"), id: "q2" }, answer("a2")];
    recordTurnEnds(database, chatOf(provider), { messages: first, turnEndedAt: at(5) });
    for (let time = 0; time < 2; time += 1) recordTurnEnds(database, chatOf(provider), { messages: both, turnEndedAt: at(5) });
    seconds(70); settleTurns(database);
    expect(rows(provider)).toMatchObject([{ question: "m1", state: "answer" }, { question: "q2", state: "answer" }]);
  });

  it("Codex가 오류와 턴의 끝을 따로 남겨도 한 턴은 한 줄이다", () => {
    const messages = [ask(0), say(1, "한도를 넘었습니다", "error", "system")];
    recordTurnEnds(database, chatOf("codex"), { messages, turnEndedAt: at(1), limitNotice: "한도를 넘었습니다" }); settleTurns(database);
    recordTurnEnds(database, chatOf("codex"), { messages, turnEndedAt: at(2) }); settleTurns(database);
    expect(rows("codex")).toMatchObject([{ state: "limit", endedAt: at(1) }]);
  });

  it("서버를 다시 켜면 확인 중이던 턴에 화면을 볼 시간을 새로 주고, 오래된 줄만 지운다 (#400)", () => {
    recordTurnEnds(database, chatOf("grok"), { messages: [ask(50), say(51, "끝냈습니다")], turnEndedAt: at(58) });
    database.prepare("INSERT INTO turn_results(chat_id, ended_at, outcome, state, seen_at, notice) VALUES (@id, '2026-01-01T00:00:00.000Z', 'answer', 'answer', '', 'sent'), (@id, '2026-01-02T00:00:00.000Z', 'answer', 'answer', '', 'wanted')").run(chatOf("claude"));
    seconds(100); resumeTurnResults(database); settleTurns(database);
    expect(rows("grok")).toMatchObject([{ state: "checking" }]); expect(rows("claude")).toMatchObject([{ endedAt: "2026-01-02T00:00:00.000Z" }]);
    seconds(105); settleTurns(database); expect(rows("grok")).toMatchObject([{ state: "answer" }]);
  });

  it("옛 DB의 한도 시각과 위임의 기준 시각을 옮기고 그 칸은 없앤다 (#400)", () => {
    database.exec("ALTER TABLE chats ADD COLUMN limited_at TEXT; ALTER TABLE delegations ADD COLUMN baseline_turn_end TEXT");
    database.prepare("UPDATE chats SET limited_at = '2026-12-31T00:00:05Z' WHERE provider = 'grok'").run();
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider, created_at) VALUES (?, 'antigravity', '2026-12-31 00:00:07')").run(chatOf("antigravity").id);
    database.prepare("INSERT INTO delegations(id, idempotency_key, target_chat_id, prompt, status, baseline_turn_end) VALUES ('d', 'k', ?, '일', 'sent', ?)").run(chatOf("codex").id, at(2));
    database.close(); database = openDatabase({ dataDir } as unknown as AppConfig);
    const columns = (table: string) => (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(({ name }) => name);
    expect(columns("chats")).not.toContain("limited_at"); expect(columns("delegations")).not.toContain("baseline_turn_end");
    expect(rows("grok")).toMatchObject([{ state: "limit", endedAt: at(5) }]); expect(rows("antigravity")).toMatchObject([{ state: "limit", endedAt: at(7) }]);
    // 옮긴 기준 시각은 맡긴 일의 끝으로 읽히지 않는다.
    expect(requestResult(database, chatOf("codex"), { messages: [ask(10)], turnEndedAt: at(2) }, 0)).toMatchObject({ end: null, running: true });
    expect(new Database(path.join(dataDir, fs.readdirSync(dataDir).find((name) => name.endsWith(".sqlite") || name.endsWith(".db"))!), { readonly: true }).pragma("integrity_check", { simple: true })).toBe("ok");
  });
});
