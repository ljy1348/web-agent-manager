import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { HistorySession, ProviderAdapter } from "../src/server/providers/provider";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ApprovalService } from "../src/server/services/approval";
import { HistoryCache } from "../src/server/services/history-cache";
import { HistorySynchronizer } from "../src/server/services/history-sync";
import { RateLimitResumeService } from "../src/server/services/rate-limit-resume";
import { SessionManager } from "../src/server/services/session-manager";
import { requestResult } from "../src/server/services/turn-results";
import { movedOn } from "../src/server/services/late-answers";
import { MessengerService } from "../src/server/services/messenger";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { LimitHandoverService } from "../src/server/services/limit-handover";
import { AgentBridge } from "../src/server/services/agent-bridge";

// 한도 화면부터 완료 알림까지, 한 턴의 결과가 다음 턴이나 재시작 때문에 바뀌거나 사라지지 않는지 실제 서비스로 확인한다(#400).
const cleanups: Array<() => void> = [];
afterEach(() => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const PROVIDERS: Array<[string, () => ProviderAdapter]> = [["claude", () => new ClaudeAdapter("", {})], ["codex", () => new CodexAdapter()], ["grok", () => new GrokAdapter()], ["antigravity", () => new AntigravityAdapter()]];
const SCREEN_ONLY = PROVIDERS.filter(([name]) => name === "grok" || name === "antigravity");
const box = ["  ╭──────────────────────────────────────────────────────────────────╮", "  │ ❯                                                                │", "  ╰──────────────────────────────────────── Grok 4.6 (high) ─╯"];
const rule = "─".repeat(60);
// 공급자마다 한도에 걸린 화면, 그 창이 닫힌 화면, 새 턴을 하는 중인 화면
const SCREENS: Record<string, Record<"limit" | "idle" | "busy", string[]>> = {
  claude: {
    limit: ["  ⎿  You've hit your session limit · resets 1:20am (Asia/Seoul)", "Worked for 5m 32s", rule, "❯ ", rule, "⏵⏵ accept edits on (shift+tab to cycle)"],
    idle: [rule, "❯ ", rule, "⏵⏵ accept edits on (shift+tab to cycle)"],
    busy: ["✻ Working… (3s · esc to interrupt)", rule, "❯ ", rule, "⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt"],
  },
  codex: {
    limit: ["■ You've hit your usage limit. Upgrade to Pro, or try again at 2:15 PM.", "", "› Explain this codebase", "", "  gpt-6.2-sol high · ~/work"],
    idle: ["› Explain this codebase", "", "  gpt-6.2-sol high · ~/work"],
    busy: ["• Working (3s • esc to interrupt)", "", "› Explain this codebase", "", "  gpt-6.2-sol high · ~/work"],
  },
  grok: {
    limit: ["  ✗ Rate limited (429): You've reached the limit for your plan.", "", ...box, "  Shift+Tab:mode  │  Ctrl+x:shortcuts"],
    idle: [...box, "  Shift+Tab:mode  │  Ctrl+x:shortcuts"],
    busy: ["    ⠙ Responding… 0.0s                                             4.4s ⇣16.8k [stop]", ...box, "  Shift+Tab:mode  │  Esc:cancel  │  Ctrl+x:shortcuts"],
  },
  antigravity: {
    limit: [">", "", "Antigravity CLI   quota limit reached", "Quota limit reached  (Google AI Pro)", "", "> Upgrade to AI Ultra", "  Higher rate limits and faster quota refreshes", "  Switch model", "  Continue with another available model (/model)", "  Not now", "  Wait until quota resets 4:22 AM", "", "Keyboard: ↑/↓ Navigate  enter Select  esc Close"],
    idle: [rule, ">", rule, "? for shortcuts"],
    busy: ["⠋ Generating…", rule, ">", rule, "esc to cancel"],
  },
};

// 실제 DB에 기록 동기화와 세션 관리를 함께 붙인다. CLI 화면과 읽은 기록만 시험이 정한다.
function setup(provider: string, adapter: ProviderAdapter) {
  vi.useFakeTimers({ now: Date.parse("2026-12-31T00:00:00.000Z") });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-turn-flow-")); const config = { dataDir, homeDir: dataDir, allowedRoots: [dataDir], publicUrl: "http://127.0.0.1" } as unknown as AppConfig;
  adapter.historyRootsFor = () => [];
  adapter.isHiddenHistoryFile = () => false;
  let database: AppDatabase = openDatabase(config);
  cleanups.push(() => { database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  database.prepare("INSERT INTO projects(id, name, path, source) VALUES (1, 'p', ?, 'manual')").run(dataDir);
  const account = (database.prepare("SELECT id FROM agent_accounts WHERE provider = ? ORDER BY id LIMIT 1").get(provider) as { id: number }).id;
  const file = path.join(dataDir, "h");
  database.prepare("INSERT INTO chats(id, project_id, provider, account_id, provider_session_id, tmux_name, status, title, history_file) VALUES (1, 1, ?, ?, 's1', 't1', 'running', '제목', ?)").run(provider, account, file);
  const sent: string[] = []; const ids: string[] = [];
  const notifications = { notify: async (id: string, type: string) => { if (type.startsWith("task_")) { sent.push(type); ids.push(id); } } };
  const realtime = { broadcast: () => undefined, setTerminalHandlers: () => undefined } as never;
  const open = () => {
    const approvals = new ApprovalService(config, database, realtime, notifications);
    const sync = new HistorySynchronizer(config, database, [adapter], realtime, notifications, new HistoryCache(), approvals, new AgentAccountService(config, database)) as any;
    const manager = new SessionManager(database, [adapter], realtime, approvals, notifications, { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never) as any;
    return { sync, manager };
  };
  let services = open(); let text = "";
  const terminal = { approvalFingerprint: null, approvalCandidateFingerprint: null, pty: { write: () => undefined } };
  // 실제 터미널에는 아무 키도 보내지 않는다.
  const attach = (): void => { services.manager.captureSnapshot = () => text; services.manager.sendApprovalInput = () => undefined; services.manager.terminals.set(1, terminal); }; attach();
  const messages: HistorySession["messages"] = []; let marks: Partial<HistorySession> = {};
  const say = (role: string, kind: string, content: string): void => { messages.push({ id: `m${messages.length}`, role, kind, content, createdAt: new Date().toISOString() } as never); };
  const session = (): HistorySession => ({ provider: adapter.id, sessionId: "s1", cwd: dataDir, title: "제목", historyFile: file, createdAt: messages[0].createdAt, updatedAt: messages.at(-1)!.createdAt, messages: [...messages], ...marks });
  return {
    get database() { return database; }, sent, ids, session, messages, say, file, dataDir, adapter,
    // 화면을 바꾸고, 판정이 끝날 만큼 시간을 보낸다.
    see: (name: "limit" | "idle" | "busy"): void => { text = SCREENS[provider][name].join("\n"); services.manager.detectTerminalApproval(services.manager.getChat(1), terminal); vi.advanceTimersByTime(1_000); },
    ask: (content: string): void => { say("user", "text", content); marks = { turnEndedAt: null }; },
    // 공급자마다 제 방식으로 턴의 끝을 남긴다. Grok·agy는 한도를 기록에 남기지 않는다.
    end: (content: string, how: "answer" | "stopped" | "limit" = "answer"): void => {
      if (provider === "claude") {
        say("assistant", how === "answer" ? "turn_end" : "text", content);
        if (how === "stopped") say("user", "text", "[Request interrupted by user]"); if (how === "limit") say("assistant", "turn_error", "You've hit your session limit · resets 1:20am (Asia/Seoul)");
        marks = {};
      } else {
        say("assistant", "text", content);
        marks = { turnEndedAt: new Date().toISOString(), ...(how === "stopped" || (how === "limit" && provider === "antigravity") ? { turnInterrupted: true } : {}), ...(how === "limit" && provider === "codex" ? { limitNotice: "You've hit your usage limit." } : {}) };
      }
    },
    // 기록을 한 번 읽는다.
    read: (notify = true, extra: Partial<HistorySession> = {}): void => { services.sync.persist(adapter, { ...session(), ...extra }, notify, account); },
    // 서버의 주기 확인
    poll: (ms = 0): void => { vi.advanceTimersByTime(ms); services.sync.finishSyncCycle(true, false); },
    restart: (): void => { database.close(); database = openDatabase(config); services = open(); attach(); },
    start: (): void => { services.sync.start(); services.sync.stop?.(); },
    results: () => (database.prepare("SELECT state FROM turn_results WHERE outcome IS NOT NULL ORDER BY ended_at").all() as Array<{ state: string }>).map(({ state }) => state),
  };
}

describe("같은 한도 안내가 다시 뜰 때", () => {
  it.each(PROVIDERS)("%s에서 같은 시각이 적힌 한도 안내가 새 턴에서 다시 떠도 그 턴을 한도로 안다", (provider, adapter) => {
    const t = setup(provider, adapter()); const waiting = () => Boolean(t.database.prepare("SELECT 1 FROM rate_limit_waits").get());
    for (const round of [1, 2]) {
      t.ask(`요청 ${round}`); t.read(); t.see("busy"); vi.advanceTimersByTime(60_000);
      t.end("먼저 보겠습니다", "limit"); t.read(); t.see("limit"); expect(waiting(), `${round}번째`).toBe(true);
      // 창이 닫히고 화면이 잠깐 가려졌다 다시 보이는 것은 같은 안내다.
      t.database.exec("DELETE FROM rate_limit_waits"); t.see("idle"); t.see("limit"); expect(waiting()).toBe(false); t.see("idle");
      t.poll(6_000); expect(t.results()).toEqual(Array.from({ length: round }, () => "limit"));
    }
    expect(t.sent).toEqual([]);
  });
});

describe("턴마다 보내는 완료 알림", () => {
  it.each(PROVIDERS)("%s에서 같은 시각에 끝난 두 턴을 재시작 전후에 각각 한 번 알린다", (provider, adapter) => {
    const t = setup(provider, adapter());
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(1_000); t.end("첫 답"); t.read();
    t.ask("둘째 일"); t.end("둘째 답"); t.read(); t.read();
    t.restart(); t.start(); t.read(false); t.poll(5_000); t.read(); t.poll(5_000);
    expect(t.results()).toEqual(["answer", "answer"]);
    expect(t.sent).toEqual(["task_completed", "task_completed"]); expect(new Set(t.ids).size).toBe(2);
  });

  it.each(PROVIDERS)("%s의 옛 기록을 처음 읽고 다시 열어도 과거 알림은 보내지 않는다", (provider, adapter) => {
    const t = setup(provider, adapter());
    for (let i = 0; i < 10; i++) { t.ask(`일 ${i}`); t.end(`답 ${i}`); vi.advanceTimersByTime(1_000); }
    t.read(false); t.poll(6_000); t.restart(); t.start(); t.read(false); t.read(); t.poll(6_000);
    expect(t.sent).toEqual([]);
  });

  it.each(SCREEN_ONLY)("%s가 확인 중 재시작하고 다음 질문과 진행 글까지 읽으면 뒤의 한도는 다음 턴에만 붙인다", (provider, adapter) => {
    const t = setup(provider, adapter());
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(1_000); t.end("첫 답"); t.read();
    vi.advanceTimersByTime(1_000); t.ask("둘째 일"); t.say("assistant", "text", "확인합니다");
    t.restart(); t.start(); t.read(false); t.see("limit"); t.end("진행 중", "limit"); t.read(); t.poll(6_000);
    expect(t.results()).toEqual(["answer", "limit"]); expect(t.sent).toEqual(["task_completed"]);
  });

  it.each(SCREEN_ONLY)("%s에서 질문 시각이 빠져 다시 읽을 때 달라져도 앞 턴이 뒤의 한도를 가져가지 않는다", (provider, adapter) => {
    const t = setup(provider, adapter());
    t.ask("첫 일"); t.end("첫 답"); t.read(); vi.advanceTimersByTime(1_000);
    t.ask("둘째 일"); t.say("assistant", "text", "진행 중"); t.restart(); t.start();
    t.messages[0].createdAt = new Date().toISOString(); t.read(false); t.see("limit");
    t.end("진행 중", "limit"); t.read(); t.poll(6_000);
    expect(t.results()).toEqual(["answer", "limit"]); expect(t.sent).toEqual(["task_completed"]);
  });

  it.each(PROVIDERS)("%s의 옛 대화에 결과 줄이 없어도, 새로 물은 직후 남아 있는 앞 턴의 끝을 알리지 않는다", (provider, adapter) => {
    const t = setup(provider, adapter());
    t.ask("옛 일"); t.end("옛 답"); t.read(false); vi.advanceTimersByTime(60_000);
    // 예전 버전에서 올라왔거나 오래돼 지운 줄이다. 새 질문이 기록에 먼저 남고 시작 표시는 아직이다.
    t.database.exec("DELETE FROM turn_results"); t.say("user", "text", "새 일"); t.read(); t.poll(6_000);
    expect(t.sent).toEqual([]);
  });

  it.each(SCREEN_ONLY)("%s에서 되감아 확인 중인 질문이 기록에서 사라져도, 새로 물은 턴의 한도를 앞 턴에 붙이지 않는다", (provider, adapter) => {
    const t = setup(provider, adapter());
    t.ask("첫 일"); t.end("첫 답"); t.read(); t.poll(6_000); vi.advanceTimersByTime(1_000);
    t.ask("둘째 일"); t.read(); vi.advanceTimersByTime(1_000); t.end("둘째 답"); t.read(); vi.advanceTimersByTime(1_000);
    // 처음으로 되감아 다시 묻는다. 둘째 질문의 번호는 이제 기록에 없다.
    t.messages.length = 0; t.ask("다시"); t.read(); t.see("limit"); t.end("진행 중", "limit"); t.read(); t.poll(6_000);
    expect(t.results()).toEqual(["answer", "answer", "limit"]); expect(t.sent).toEqual(["task_completed", "task_completed"]);
  });

  it("Grok에서 답 없이 취소하고 되감은 뒤 같은 질문 번호로 바로 오류가 나면 새 결과를 읽는다", () => {
    const t = setup("grok", new GrokAdapter());
    t.ask("취소"); t.messages[0].id = "prompt-0"; t.read(); vi.advanceTimersByTime(1_000);
    t.read(true, { turnEndedAt: new Date().toISOString(), turnInterrupted: true }); t.poll(5_000);
    t.messages.length = 0; t.ask("다시"); t.messages[0].id = "prompt-0"; t.read();
    const chat = { id: 1, provider: "grok" };
    expect(requestResult(t.database, chat, t.session(), 0).end).toBeNull();
    vi.advanceTimersByTime(1_000);
    const failed = { ...t.session(), turnEndedAt: new Date().toISOString(), turnFailed: true };
    t.read(true, failed); t.poll(5_000);
    expect(requestResult(t.database, chat, failed, 0).end?.state).toBe("error");
    expect(t.results()).toEqual(["stopped", "error"]); expect(t.sent).toEqual(["task_failed"]);
  });

  it.each(PROVIDERS)("%s에서 시각이 읽은 때로 달라져도 같은 기록의 결과와 알림은 하나다", (provider, adapter) => {
    const t = setup(provider, adapter()); t.ask("일"); t.read(); vi.advanceTimersByTime(1_000);
    t.end("답"); t.read(); t.poll(6_000); t.restart(); t.start();
    const now = new Date().toISOString(); t.messages[0].createdAt = now;
    // Claude와 Codex는 시각이 없는 기록이면 끝난 때도 읽은 때로 채운다.
    if (provider === "claude" || provider === "codex") t.messages[1].createdAt = now;
    const end = provider === "codex" ? { turnEndedAt: now } : {}; t.read(true, end); t.poll(6_000);
    expect(requestResult(t.database, { id: 1, provider }, { ...t.session(), ...end }, 0).end?.state).toBe("answer");
    expect(t.results()).toEqual(["answer"]); expect(t.sent).toEqual(["task_completed"]);
  });

  it.each(PROVIDERS)("%s의 앞 턴이 끝나자마자 다음 턴이 시작돼도 완료를 각각 알린다", (provider, adapter) => {
    const t = setup(provider, adapter());
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(10_000); t.end("첫 답"); t.read(); t.poll(350);
    t.ask("둘째 일"); t.database.exec("UPDATE chats SET busy = 1"); t.read(); t.poll(3_000); t.poll(3_000);
    // 둘째 일을 하는 중에도 첫 일의 완료는 확인이 끝나는 대로 알린다.
    expect(t.sent).toEqual(["task_completed"]);
    t.end("둘째 답"); t.read(); t.poll(6_000); t.poll(6_000);
    expect(t.sent).toEqual(["task_completed", "task_completed"]); expect(t.results()).toEqual(["answer", "answer"]);
  });

  it.each(PROVIDERS.flatMap(([provider, adapter]) => (["stopped", "limit"] as const).map((how) => [provider, how, adapter] as const)))("%s의 다음 턴이 5초 안에 끝나도(%s) 앞 턴의 완료를 버리지 않는다", (provider, how, adapter) => {
    const t = setup(provider, adapter());
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(10_000); t.end("첫 답"); t.read(); t.poll(350);
    t.ask("둘째 일"); t.read(); t.poll(1_000); t.end("먼저 보겠습니다", how); t.read(); if (how === "limit") t.see("limit");
    t.poll(6_000); t.poll(6_000);
    expect(t.sent).toEqual(["task_completed"]); expect(t.results()).toEqual(["answer", how]);
  });

  it.each(PROVIDERS)("%s의 결과를 확인하는 중에 서버를 다시 켜도 완료를 한 번만 알린다", (provider, adapter) => {
    const t = setup(provider, adapter());
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(10_000); t.end("첫 답"); t.read(); t.restart(); t.start();
    // 켜면서 기록을 다시 읽어도 새로 끝난 것으로 보지 않는다.
    t.read(false); t.poll(); t.poll(6_000); t.restart(); t.start(); t.read(false); t.poll(6_000);
    expect(t.sent).toEqual(["task_completed"]);
  });
});

describe("한도가 풀린 뒤 이어서 하기", () => {
  it.each(PROVIDERS)("%s에 \"계속\"을 보내지 못하면 대기를 남겨 다음에 다시 보낸다", async (provider, adapter) => {
    const t = setup(provider, adapter()); let broken = true; const resumed: number[] = [];
    t.database.prepare("INSERT INTO rate_limit_waits(chat_id, provider, resume_after) VALUES (1, ?, '2020-01-01T00:00:00.000Z')").run(provider);
    const service = new RateLimitResumeService(t.database, { sendPromptIfRunning: async (id: number) => { if (broken) throw new Error("창이 열려 있음"); resumed.push(id); return true; } } as never, { notify: async () => undefined }, { broadcast: () => undefined } as never, []) as unknown as { tick(): Promise<void> };
    await service.tick(); expect(t.database.prepare("SELECT provider, resume_after AS at FROM rate_limit_waits").all()).toEqual([{ provider, at: "2020-01-01T00:00:00.000Z" }]);
    broken = false; await service.tick(); expect(resumed).toEqual([1]); expect(t.database.prepare("SELECT 1 FROM rate_limit_waits").get()).toBeUndefined();
  });
});

describe("Codex가 기록한 한도", () => {
  it.each(["error", "task_complete", "both"])("다음 질문이 바로 들어와도 %s에 남은 한도는 실패로 알리지 않는다", (kind) => {
    const adapter = new CodexAdapter(); const t = setup("codex", adapter);
    const error = { message: "You've hit your usage limit.", codex_error_info: "usage_limit_exceeded" };
    const records: object[] = [{ type: "session_meta", payload: { id: "s1", cwd: t.dataDir } }];
    // 실제 기록 형식에 맞춰 사건마다 시각을 붙인다.
    const add = (type: string, payload: object): void => {
      records.push({ type, payload, timestamp: new Date().toISOString() }); vi.advanceTimersByTime(1_000);
    };
    // 새로 쌓인 기록을 파서와 동기화 서비스에 차례로 넣는다.
    const read = (): void => {
      fs.writeFileSync(t.file, records.map((row) => JSON.stringify(row)).join("\n") + "\n");
      t.read(true, adapter.parseHistoryFile(t.file)!);
    };
    t.ask("첫 일"); add("response_item", { type: "message", role: "user", content: "첫 일" }); read();
    if (kind !== "task_complete") add("event_msg", { type: "error", ...error });
    if (kind !== "error") add("event_msg", { type: "task_complete", error: kind === "both" ? { message: error.message } : error });
    add("response_item", { type: "message", role: "user", content: "둘째 일" }); read(); t.poll();
    expect(t.sent).toEqual([]); expect(t.results()).toEqual(["limit"]);
    add("event_msg", { type: "error", ...error, message: "Workspace spend cap" }); read(); t.poll(3_000);
    expect(t.sent).toEqual(["task_failed"]); expect(t.results()).toEqual(["limit", "error"]);
  });
});

// 공급자가 실제로 남기는 파일을 쓰고 제 파서로 읽는다. 한 턴을 마친 바로 뒤에 다음 질문을 적을 수 있다.
function recordFiles(provider: string, folder: string) {
  const now = (): string => new Date().toISOString(); let step = 0;
  const add = (file: string, ...rows: object[]): void => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join("")); };
  const claude = path.join(folder, "s1.jsonl"); const codex = path.join(folder, "rollout.jsonl"); const grok = (name: string): string => path.join(folder, "grok", "s1", name);
  const agy = path.join(folder, "agy", "brain", "s1", ".system_generated", "logs", "transcript.jsonl");
  const uuid = (): string => `r${step++}`;
  if (provider === "codex") add(codex, { type: "session_meta", payload: { id: "s1", cwd: folder } });
  if (provider === "grok") add(grok("summary.json"), { info: { id: "s1", cwd: folder }, created_at: now() });
  if (provider === "antigravity") {
    fs.mkdirSync(path.join(folder, "agy"), { recursive: true }); const summaries = new Database(path.join(folder, "agy", "conversation_summaries.db"));
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, parent_conversation_id TEXT, last_modified_time TEXT)");
    summaries.prepare("INSERT INTO conversation_summaries VALUES ('s1', '', ?, 'CASCADE_RUN_STATUS_RUNNING', 1, '', '2026-12-31 00:00:00+00:00')").run(JSON.stringify([pathToFileURL(folder).href])); summaries.close();
  }
  return {
    file: ({ claude, codex, grok: grok("chat_history.jsonl"), antigravity: agy } as Record<string, string>)[provider],
    ask: (content: string): void => {
      if (provider === "claude") add(claude, { type: "user", uuid: uuid(), sessionId: "s1", cwd: folder, timestamp: now(), message: { role: "user", content } });
      if (provider === "codex") add(codex, { type: "response_item", timestamp: now(), payload: { type: "message", role: "user", content } });
      if (provider === "grok") {
        const promptIndex = step++;
        add(grok("chat_history.jsonl"), { type: "user", content: [{ type: "text", text: `<user_query>\n${content}\n</user_query>` }], prompt_index: promptIndex });
        add(grok("updates.jsonl"), { timestamp: Date.now() / 1_000, params: { update: { sessionUpdate: "user_message_chunk", _meta: { promptIndex } }, _meta: { agentTimestampMs: Date.now() } } });
        add(grok("events.jsonl"), { type: "turn_started", ts: now() });
      }
      if (provider === "antigravity") add(agy, { step_index: step++, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: now(), content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>` });
    },
    answer: (content: string): void => {
      if (provider === "claude") add(claude, { type: "assistant", uuid: uuid(), sessionId: "s1", cwd: folder, timestamp: now(), message: { id: uuid(), role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: content }] } });
      if (provider === "codex") add(codex, { type: "response_item", timestamp: now(), payload: { type: "message", role: "assistant", content } }, { type: "event_msg", timestamp: now(), payload: { type: "task_complete" } });
      if (provider === "grok") { add(grok("chat_history.jsonl"), { type: "assistant", content }); add(grok("events.jsonl"), { type: "turn_ended", ts: now(), outcome: "completed" }); }
      if (provider === "antigravity") add(agy, { step_index: step++, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: now(), content });
    },
  };
}

describe("끝과 다음 질문을 한 번에 읽을 때", () => {
  it.each(PROVIDERS)("%s의 실제 기록에서 앞 턴의 끝과 다음 질문을 한꺼번에 읽어도 앞 턴의 완료를 한 번 알린다", (provider, adapter) => {
    const t = setup(provider, adapter()); const records = recordFiles(provider, t.dataDir);
    const read = (): void => { const { historyFile: _file, cwd: _cwd, sessionId: _id, ...session } = t.adapter.parseHistoryFile(records.file)!; t.read(true, session); };
    // 다른 값은 시험의 세션에서 온다.
    t.ask("첫 일"); records.ask("첫 일"); read(); vi.advanceTimersByTime(10_000);
    records.answer("첫 답"); vi.advanceTimersByTime(1_000); records.ask("둘째 일"); read(); t.poll(6_000); read(); t.poll(6_000);
    expect(t.results()).toEqual(["answer"]); expect(t.sent).toEqual(["task_completed"]);
    records.answer("둘째 답"); read(); t.poll(6_000);
    expect(t.results()).toEqual(["answer", "answer"]); expect(t.sent).toEqual(["task_completed", "task_completed"]);
  });

  it("Claude가 답을 마친 바로 뒤에 한도 안내를 남기면 한 턴의 한도로 적고 완료로 알리지 않는다", () => {
    const t = setup("claude", new ClaudeAdapter("", {}));
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(1_000); t.end("정리한 답"); t.read(); t.poll(1_000);
    t.say("system", "informational", "Usage limit reached · set to continue automatically at 5:10pm"); t.read(); t.poll(6_000);
    expect(t.results()).toEqual(["limit"]); expect(t.sent).toEqual([]);
  });
});

describe("한도가 풀리기를 기다리는 채팅", () => {
  // 한도에 걸린 것을 확인하고, 대기를 그 시각에 건 것으로 둔다.
  const limited = (t: ReturnType<typeof setup>): void => {
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read(); t.see("limit");
    t.database.exec("UPDATE rate_limit_waits SET created_at = '2026-12-31 00:00:02'"); t.poll(6_000); expect(t.results()).toEqual(["limit"]);
  };

  it.each(PROVIDERS)("%s에서 사용자가 이어서 끝냈으면 대기를 지워 계속을 보내지 않는다", async (provider, adapter) => {
    const t = setup(provider, adapter()); limited(t); const send = vi.fn(async () => true);
    const service = new RateLimitResumeService(t.database, { sendPromptIfRunning: send } as never, { notify: async () => undefined }, { broadcast: () => undefined } as never, [t.adapter]) as unknown as { tick(): Promise<void> };
    t.ask("직접 계속"); t.read(); vi.advanceTimersByTime(1_000); t.end("완료한 답"); t.read(); t.poll(6_000);
    t.database.exec("UPDATE rate_limit_waits SET resume_after = '2026-12-30T00:00:00.000Z'"); await service.tick();
    expect(send).not.toHaveBeenCalled(); expect(t.database.prepare("SELECT 1 FROM rate_limit_waits").get()).toBeUndefined();
  });

  it.each(PROVIDERS)("%s에 계속을 넣기 직전에 사용자가 이어서 끝냈으면 보내지도, 다시 기다리지도 않는다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const sent: string[] = [];
    const timer = recovery(t, async (_id, text, _user, allowed) => {
      vi.advanceTimersByTime(5_000); t.ask("직접 계속"); vi.advanceTimersByTime(1_000); t.end("끝"); t.read(); t.poll(6_000);
      if (!allowed?.()) return false;
      sent.push(text); return true;
    });
    await timer.tick(); expect(sent).toEqual([]); expect(t.database.prepare("SELECT 1 FROM rate_limit_waits").get()).toBeUndefined();
  });

  it.each(PROVIDERS)("%s가 한도에 걸린 동안 대기열의 글을 보내지 않고, 이어서 한 턴이 끝나면 보낸다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const dispatch = vi.fn(async () => ({}));
    const queue = new ChatPromptQueueService(t.database, { broadcast: vi.fn() }, dispatch, { subscribeIdle: false }); cleanups.push(() => queue.close());
    const drain = async (): Promise<void> => { t.database.exec("UPDATE chats SET busy = 0"); await queue.drainNext(1); };
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read();
    queue.enqueue(1, "둘째 일", null);
    // Grok과 agy는 한도를 화면에서 찾을 때까지 무엇으로 끝났는지 모른다.
    if (SCREEN_ONLY.some(([name]) => name === provider)) { await drain(); expect(dispatch).not.toHaveBeenCalled(); }
    t.see("limit"); t.database.exec("UPDATE rate_limit_waits SET created_at = '2026-12-31 00:00:02'"); t.poll(6_000); await drain(); expect(dispatch).not.toHaveBeenCalled();
    t.ask("계속"); t.read(); vi.advanceTimersByTime(1_000); t.end("이어서 마침"); t.read(); t.poll(6_000); await drain();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(["limit", "stopped"] as const)("agy의 턴이 끝난 까닭(%s)을 확인하기 전에는 늦은 답을 버리지 않고, 사용자가 멈춘 것일 때만 버린다", (how) => {
    const t = setup("antigravity", new AntigravityAdapter()); const since = "2026-12-31 00:00:02";
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(3_000); t.end("진행 중", how); t.read();
    expect(movedOn(t.database, 1, since)).toBeNull();
    if (how === "limit") t.see("limit");
    t.poll(6_000); expect(t.results()).toEqual([how]);
    expect(movedOn(t.database, 1, since) === null).toBe(how === "limit");
  });

  it("다른 채팅이 이어받을 때 늦은 답은 옮기지 않고 거두며, 사용자가 쓴 글은 옮긴다", () => {
    const t = setup("claude", new ClaudeAdapter("", {})); const { database } = t;
    database.exec("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 1, 'claude', 't2', 'running', '이어서')");
    const queue = new ChatPromptQueueService(database, { broadcast: vi.fn() }, async () => ({}), { subscribeIdle: false }); cleanups.push(() => queue.close());
    queue.enqueueIdempotent(1, "승인한 일을 이어서 하세요", null, "late-answer:tool:1"); queue.enqueue(1, "사용자의 글", null); queue.moveQueued(1, 2);
    expect(database.prepare("SELECT chat_id, text, status FROM chat_prompt_queue ORDER BY rowid").all()).toEqual([{ chat_id: 1, text: "승인한 일을 이어서 하세요", status: "cancelled" }, { chat_id: 2, text: "사용자의 글", status: "queued" }]);
  });
});

// 채팅에 실제로 대기 중인 위임을 넣는다.
function delegate(t: ReturnType<typeof setup>): void {
  t.database.exec(`UPDATE chats SET origin = 'delegation';
    INSERT INTO delegations(id, idempotency_key, target_chat_id, prompt, status, created_at)
    VALUES ('d', 'd', 1, '첫 일', 'sent', '2026-12-31 00:00:00')`);
}

// 재시작 뒤에도 현재 DB와 기록을 읽는 위임 처리기를 만든다.
function bridgeFor(t: ReturnType<typeof setup>): AgentBridge {
  return new AgentBridge({ database: t.database, adapters: [t.adapter], historyCache: { get: t.session } as unknown as HistoryCache,
    sessions: {} as never, socketPath: path.join(t.dataDir, "시험.sock") });
}

// 한도가 풀린 대기를 만들고 서비스의 재개 주기를 직접 실행한다.
function recovery(t: ReturnType<typeof setup>, send: SessionManager["sendPromptIfRunning"], bridge?: AgentBridge) {
  t.database.exec(`INSERT INTO rate_limit_waits(chat_id, provider, resume_after, created_at)
    SELECT id, provider, '2026-12-30T00:00:00.000Z', '2026-12-31 00:00:01' FROM chats WHERE id = 1`);
  const service = new RateLimitResumeService(t.database, { sendPromptIfRunning: send } as SessionManager,
    { notify: async () => undefined }, { broadcast: () => undefined } as never, [t.adapter], bridge && ((id) => bridge.settleChat(id)));
  return service as unknown as { tick(): Promise<void> };
}

describe("위임과 재개를 결정하는 시점", () => {
  it.each(PROVIDERS)("%s의 옛 DB에서 답을 받은 채 멈춘 위임을 복구한다", async (provider, adapter) => {
    const t = setup(provider, adapter()); delegate(t);
    t.database.exec(`ALTER TABLE delegations ADD COLUMN baseline_turn_end TEXT;
      UPDATE delegations SET baseline_turn_end = '2026-12-30T23:59:59Z';
      UPDATE chats SET status = 'stopped', busy = 0`);
    t.ask("첫 일"); vi.advanceTimersByTime(1_000); t.end("완료한 답"); vi.advanceTimersByTime(180_000);
    t.restart(); t.start(); const bridge = bridgeFor(t);
    await bridge.settleChat(1);
    expect(t.database.prepare("SELECT status FROM delegations").get()).toEqual({ status: "sent" });
    t.poll(5_000); await bridge.settleChat(1);
    const row = t.database.prepare("SELECT result_json FROM delegations WHERE completed_at IS NOT NULL").get() as { result_json: string };
    expect(JSON.parse(row.result_json).response).toBe("완료한 답"); expect(t.sent).toEqual([]);
  });

  it.each(PROVIDERS)("%s에서 사용자가 직접 이어서 끝낸 위임에 계속을 또 보내지 않는다", async (provider, adapter) => {
    const t = setup(provider, adapter()); delegate(t);
    t.ask("첫 일"); t.read(); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read();
    if (SCREEN_ONLY.some(([name]) => provider === name)) t.see("limit");
    t.poll(6_000); t.database.exec("DELETE FROM rate_limit_waits");
    const bridge = bridgeFor(t); const send = vi.fn(async () => true); const timer = recovery(t, send, bridge);
    await bridge.settleChat(1); t.ask("직접 계속"); vi.advanceTimersByTime(1_000); t.end("완료한 답"); t.read();
    await timer.tick(); t.poll(5_000); await timer.tick(); await bridge.settleChat(1);
    expect(send).not.toHaveBeenCalled(); expect(t.database.prepare("SELECT 1 FROM rate_limit_waits").get()).toBeUndefined();
    expect(t.database.prepare("SELECT 1 FROM delegations WHERE completed_at IS NOT NULL").get()).toBeDefined();
  });

  it.each(SCREEN_ONLY)("%s에서 전송 순서를 기다리는 사이 확인 중인 턴이 생기면 재개를 미룬다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const sent: string[] = [];
    const timer = recovery(t, async (_id, text, _user, allowed) => {
      t.ask("직접 계속"); t.end("끝"); t.read();
      if (!allowed?.()) return false;
      sent.push(text); return true;
    });
    await timer.tick(); expect(sent).toEqual([]); expect(t.database.prepare("SELECT 1 FROM rate_limit_waits").get()).toBeDefined();
  });

  it.each(PROVIDERS)("%s에 계속을 보낸 뒤 감사 기록에 실패해도 다시 보내지 않는다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const send = vi.fn(async () => true);
    const timer = recovery(t, send);
    t.database.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs WHEN NEW.action = 'chat.limit_resume'
      BEGIN SELECT RAISE(FAIL, '기록 실패'); END`);
    await timer.tick(); await timer.tick();
    expect(send).toHaveBeenCalledTimes(1); expect(t.database.prepare("SELECT 1 FROM rate_limit_waits").get()).toBeUndefined();
  });
});

// 외부 연결 없이 실제 메신저의 요청과 스레드별 답을 확인한다.
function messengerFor(t: ReturnType<typeof setup>) {
  const { database, adapter } = t;
  database.exec(`INSERT OR REPLACE INTO messenger_settings(service, enabled, allowed_channels) VALUES ('slack', 1, '["채널"]')`);
  const service = new MessengerService({ database, adapters: [adapter], history: { get: t.session }, publicUrl: "http://127.0.0.1" } as never);
  const posts: { threadId: string; text: string }[] = [];
  // 스레드로 나갈 글만 모은다.
  const send = async ({ threadId }: { threadId: string }, text: string): Promise<void> => { posts.push({ threadId, text }); };
  (service as any).connections.set("slack", { send });
  // 이미 채팅으로 전달된 요청을 스레드와 연결한다.
  const ask = (thread: number, text: string): void => {
    database.prepare("INSERT OR IGNORE INTO messenger_threads(id, service, channel_id, thread_id, chat_id) VALUES (?, 'slack', '채널', ?, 1)").run(thread, String(thread));
    const at = new Date().toISOString().slice(0, 19).replace("T", " ");
    database.prepare("INSERT INTO chat_prompt_queue(id, chat_id, text, status, created_at, updated_at) VALUES (?, 1, ?, 'sent', ?, ?)").run(text, text, at, at);
    database.prepare("INSERT INTO messenger_prompts(entry_id, thread_ref, chat_id) VALUES (?, ?, 1)").run(text, thread);
    t.ask(text); t.read();
  };
  // 그 채팅이 권한을 물은 것처럼 알린다.
  const approve = (id: string, command: string): Promise<void> => {
    database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES (?, 1, ?, 'permission', ?)").run(id, adapter.id, JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
    return service.notify(`approval:${id}`, "approval_requested", "", { push: { title: "", body: "", chatId: 1 } });
  };
  return { service, posts, ask, approve };
}

describe("한도로 끝난 메신저 요청", () => {
  it.each(PROVIDERS)("%s가 한도에 걸린 뒤 다른 스레드의 답을 원래 스레드에 보내지 않는다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read(); t.see("limit"); t.poll(6_000);
    m.ask(2, "둘째 일"); vi.advanceTimersByTime(1_000); t.end("둘째 답"); t.read(); t.poll(6_000);
    await m.service.notify("완료", "task_completed", "", { push: { title: "", body: "", chatId: 1 } });
    vi.advanceTimersByTime(90_000); await m.service.tick();
    expect(m.posts).toEqual([{ threadId: "1", text: expect.stringContaining("다른 일이 시작됐습니다") }, { threadId: "2", text: "둘째 답" }]);
    expect(t.database.prepare("SELECT 1 FROM messenger_prompts WHERE state = 'waiting'").get()).toBeUndefined();
  });

  it.each(PROVIDERS)("%s가 한도에 걸린 뒤 같은 스레드에서 다시 물으면 새 답만 한 번 올린다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read(); t.see("limit"); t.poll(6_000);
    m.ask(1, "둘째 일"); vi.advanceTimersByTime(90_000); await m.service.tick();
    expect(t.database.prepare("SELECT state FROM messenger_prompts WHERE entry_id = '첫 일'").get()).toEqual({ state: "done" });
    t.end("둘째 답"); t.read(); t.poll(70_000); await m.service.tick(); await m.service.tick();
    expect(m.posts).toEqual([{ threadId: "1", text: "둘째 답" }]);
  });

  it.each(PROVIDERS)("%s가 일하는 중에 다른 스레드의 요청이 끼어들어 한 번에 답하면 두 스레드에 모두 올린다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); m.ask(2, "둘째 일"); vi.advanceTimersByTime(1_000);
    t.end("함께 답"); t.read(); t.poll(70_000); await m.service.tick(); await m.service.tick();
    expect(m.posts).toEqual([{ threadId: "1", text: "함께 답" }, { threadId: "2", text: "함께 답" }]);
  });

  it.each(PROVIDERS)("%s가 한도에 걸린 뒤 다른 스레드의 일이 물은 권한 요청은 그 스레드에만 올린다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read(); t.see("limit"); t.poll(6_000);
    // 한도가 풀리기를 기다리는 동안에는 이어서 할 일의 권한 요청을 처음 시킨 스레드에 올린다.
    await m.approve("approval-0001", "ls 첫 일"); expect(m.posts).toEqual([{ threadId: "1", text: expect.stringContaining("ls 첫 일") }]);
    m.ask(2, "둘째 일"); await m.approve("approval-0002", "ls 둘째 일");
    expect(m.posts.slice(1)).toEqual([{ threadId: "2", text: expect.stringContaining("ls 둘째 일") }]);
  });

  it.each(PROVIDERS)("%s의 한도 뒤 다른 스레드가 쓴 계속을 자동 재개로 보지 않는다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read(); t.see("limit"); t.poll(6_000);
    m.ask(2, "계속"); t.end("둘째 답"); t.read(); t.poll(6_000);
    t.database.exec("INSERT INTO audit_logs(action, target_type, target_id, created_at) VALUES ('chat.limit_resume', 'chat', '1', '2026-12-31 00:00:15')");
    t.poll(70_000); await m.service.tick();
    expect(m.posts).toEqual([{ threadId: "1", text: expect.stringContaining("다른 일이 시작됐습니다") }, { threadId: "2", text: "둘째 답" }]);
  });

  it.each(PROVIDERS)("%s의 한도 뒤 자동으로 보낸 계속은 원래 스레드에 답한다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read(); t.see("limit"); t.poll(6_000);
    t.database.exec("INSERT INTO audit_logs(action, target_type, target_id, created_at) VALUES ('chat.limit_resume', 'chat', '1', '2026-12-31 00:00:08')");
    t.ask("계속"); t.end("이어서 마침"); t.read(); t.poll(70_000); await m.service.tick();
    expect(m.posts).toEqual([{ threadId: "1", text: "이어서 마침" }]);
  });

  it.each(PROVIDERS)("%s에 자동으로 보낸 계속이 감사 기록보다 먼저 대화에 남아도 다른 일로 보고 닫지 않는다", async (provider, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); t.read(); t.see("limit"); t.poll(300_000);
    t.ask("계속"); t.read(); await m.service.tick(); expect(m.posts).toEqual([]);
    t.database.exec("INSERT INTO audit_logs(action, target_type, target_id, created_at) VALUES ('chat.limit_resume', 'chat', '1', '2026-12-31 00:05:10')");
    t.end("이어서 마침"); t.read(); t.poll(70_000); await m.service.tick();
    expect(m.posts).toEqual([{ threadId: "1", text: "이어서 마침" }]);
  });

  it.each(SCREEN_ONLY.flatMap(([provider, adapter]) => ([["적은", true], ["아직 읽지 않은", false]] as const).map(([name, read]) => [provider, name, read, adapter] as const)))("%s의 턴이 끝난 것을 %s 때도 한도를 확인한 다음에만 채팅을 넘기고 답할 스레드도 옮긴다", (provider, _name, read, adapter) => {
    const t = setup(provider, adapter()); const m = messengerFor(t); const { database } = t;
    const user = { id: 1, username: "관리자", role: "admin" } as const;
    database.exec(`INSERT INTO users(id, username, password_hash, role) VALUES (1, '관리자', 'x', 'admin')`);
    m.ask(1, "첫 일"); vi.advanceTimersByTime(1_000); t.end("진행 중", "limit"); if (read) t.read(); t.see("limit");
    database.exec(`UPDATE rate_limit_waits SET resume_after = NULL; UPDATE chats SET busy = 0`);
    const accounts = new AgentAccountService({ dataDir: t.dataDir, homeDir: t.dataDir } as AppConfig, database);
    // 새 채팅과 이어하기 요청도 같은 임시 DB에 넣는다.
    const continueChat = vi.fn(() => {
      database.exec(`INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 1, 'claude', 't2', 'running', '이어서')`);
      return { chat: { id: 2 } as never, prompt: "이어서" };
    });
    const queue = new ChatPromptQueueService(database, { broadcast: vi.fn() }, async () => ({}), { subscribeIdle: false });
    vi.spyOn(queue, "deliverFirst").mockResolvedValue(true);
    const handover = new LimitHandoverService({ database, accounts, adapters: [t.adapter], isAuthenticated: () => true,
      usage: { list: () => [] }, queue, branches: { continueChat, continuationProblem: () => null }, sessions: { stop: vi.fn() },
      notifications: { notify: vi.fn() }, realtime: { broadcast: vi.fn() }, moveReplies: m.service.handOver.bind(m.service), syncChat: () => t.read() });
    handover.set(1, { enabled: true, provider: "claude" }, user);
    expect(continueChat).not.toHaveBeenCalled();
    t.poll(5_000); handover.tick(); handover.tick(); expect(continueChat).toHaveBeenCalledTimes(1);
    expect(database.prepare("SELECT chat_id, thread_ref FROM messenger_prompts WHERE state = 'waiting'").all()).toEqual([{ chat_id: 2, thread_ref: 1 }]);
  });
});
