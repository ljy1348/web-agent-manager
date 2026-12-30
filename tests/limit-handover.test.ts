import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthUser, Provider } from "../src/shared/types";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { LimitHandoverService } from "../src/server/services/limit-handover";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const NOW = Date.parse("2026-12-25T10:00:00Z");
const LATER = "2026-12-25T13:00:00.000Z";
const user = { id: 1, username: "admin", role: "admin" } as AuthUser;
const WINDOWS: Record<Provider, string[]> = { claude: ["session", "weekly_all"], codex: ["five_hour", "weekly"], grok: ["weekly"], antigravity: ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"] };

// 실제 DB·계정·대기열에, 새 채팅을 만드는 부분만 흉내 낸다. 계정은 공급자마다 기본 하나와 Claude 회사 계정이다.
function setup(provider: Provider = "claude") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-handover-"));
  const config = { dataDir: root, homeDir: root } as AppConfig;
  const database = openDatabase(config);
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(root);
  const accountId = (name: Provider): number => (database.prepare("SELECT id FROM agent_accounts WHERE provider = ? AND is_default = 1").get(name) as { id: number }).id;
  const company = Number(database.prepare("INSERT INTO agent_accounts(provider, label, slug, is_default) VALUES ('claude', '회사', 'company', 0)").run().lastInsertRowid);
  const accounts = new AgentAccountService(config, database);
  let chatCount = 0;
  const addChat = (name: Provider, account: number, extra = "user"): number => Number(database.prepare("INSERT INTO chats(project_id, provider, account_id, tmux_name, status, title, origin) VALUES (1, ?, ?, ?, 'running', '작업', ?)").run(name, account, `t${chatCount += 1}`, extra).lastInsertRowid);
  const chatId = addChat(provider, accountId(provider));
  const limit = (id: number, resumeAfter: string | null = LATER): void => { database.prepare("INSERT INTO rate_limit_waits(chat_id, provider, resume_after) SELECT id, provider, ? FROM chats WHERE id = ?").run(resumeAfter, id); };
  const usage: Array<{ provider: string; account_id: number; account_key?: string; details_json: string }> = [];
  const setUsage = (name: Provider, account: number, remaining: number[], key?: string): void => { usage.push({ provider: name, account_id: account, account_key: key, details_json: JSON.stringify({ windows: remaining.map((remainingPercent, index) => ({ id: WINDOWS[name][index], remainingPercent, resetAt: LATER })) }) }); };
  const signedOut = new Set<number>(); const checking = new Set<number>();
  const blocked = new Map<Provider, string>();
  const continueChat = vi.fn((source: number, _user: AuthUser, options: { provider: Provider; accountId?: number | null; instruction?: string }) => {
    const id = addChat(options.provider, options.accountId!);
    return { chat: { id } as never, prompt: `[WAM 이어하기] #${source}\n${options.instruction}` };
  });
  const realtime = { broadcast: vi.fn() };
  const queue = new ChatPromptQueueService(database, realtime, async () => ({}), { subscribeIdle: false });
  const deliverFirst = vi.spyOn(queue, "deliverFirst").mockResolvedValue(true);
  const stop = vi.fn(async () => undefined);
  const notifications = { notify: vi.fn(async () => undefined) };
  const moveReplies = vi.fn();
  const clock = { now: NOW };
  const service = new LimitHandoverService({
    moveReplies, database, accounts, usage: { list: () => usage }, isAuthenticated: (_provider, id) => checking.has(id) ? undefined : !signedOut.has(id), branches: { continueChat, continuationProblem: (_id, name) => blocked.get(name) ?? null }, queue, sessions: { stop }, notifications, realtime, now: () => clock.now,
    adapters: (Object.keys(WINDOWS) as Provider[]).map((id) => ({ id, displayLabel: { claude: "Claude", codex: "Codex", grok: "Grok", antigravity: "Antigravity" }[id], usageWindowId: WINDOWS[id][0], usageResetWindowIds: WINDOWS[id] })) as never,
  });
  const waiting = (id: number): boolean => Boolean(database.prepare("SELECT 1 FROM rate_limit_waits WHERE chat_id = ?").get(id));
  return { database, service, accountId, company, chatId, addChat, limit, setUsage, usage, signedOut, checking, continueChat, blocked, queue, deliverFirst, stop, notifications, clock, waiting, moveReplies };
}

describe("한도에 걸리면 다른 곳에서 이어가기 (#234)", () => {
  it("켜지 않은 채팅은 넘기지 않고, 한도에 걸리지 않은 채팅도 건드리지 않는다", () => {
    const t = setup();
    t.limit(t.chatId);
    t.service.tick();
    const other = t.addChat("codex", t.accountId("codex"));
    t.service.set(other, { enabled: true, provider: "grok" }, user);
    expect(t.continueChat).not.toHaveBeenCalled();
    expect(t.service.get(t.chatId)).toMatchObject({ enabled: false, waiting: true, next: null });
  });

  it("서버를 켠 직후 로그인 상태를 아직 모르면 고르지 않고, 확인이 끝나면 넘긴다 (#205)", () => {
    const t = setup("codex");
    t.checking.add(t.company); t.limit(t.chatId);
    t.service.set(t.chatId, { enabled: true, provider: "claude", accountId: t.company }, user);
    expect(t.continueChat).not.toHaveBeenCalled(); expect(t.service.get(t.chatId).detail).toBe("");
    t.checking.clear(); t.service.tick();
    expect(t.continueChat).toHaveBeenCalledTimes(1);
  });

  it.each(["codex", "claude", "grok", "antigravity"] as Provider[])("%s 채팅을 정한 계정의 새 채팅으로 넘기고, 원래 채팅은 멈춰 두 번 일하지 않게 한다", (provider) => {
    const t = setup(provider);
    const target = provider === "claude" ? { provider: "codex" as Provider, id: t.accountId("codex") } : { provider: "claude" as Provider, id: t.company };
    t.service.set(t.chatId, { enabled: true, provider: target.provider, accountId: target.id }, user);
    t.queue.enqueue(t.chatId, "다음에 할 일", user);
    t.database.prepare("INSERT INTO pr_watches(chat_id, enabled, max_rounds) VALUES (?, 1, 5)").run(t.chatId);
    t.limit(t.chatId);
    t.service.tick();
    expect(t.moveReplies).toHaveBeenCalledWith(t.chatId, expect.any(Number), expect.any(String));
    t.service.tick();

    expect(t.continueChat).toHaveBeenCalledTimes(1);
    expect(t.continueChat.mock.calls[0][2]).toMatchObject({ provider: target.provider, accountId: target.id });
    const next = t.service.get(t.chatId).next!;
    expect(t.stop).toHaveBeenCalledWith(t.chatId, null);
    expect(t.waiting(t.chatId)).toBe(false);
    // 이어받는 첫 메시지가 먼저, 옮겨 온 대기 요청이 그다음이다.
    expect(t.queue.list(t.chatId)).toEqual([]);
    expect(t.queue.list(next.chatId).map((item) => item.text.split("\n")[0])).toEqual([`[WAM 이어하기] #${t.chatId}`, "다음에 할 일"]);
    expect(t.deliverFirst).toHaveBeenCalledWith(next.chatId, t.queue.list(next.chatId)[0].id);
    expect(t.database.prepare("SELECT chat_id FROM pr_watches").get()).toEqual({ chat_id: next.chatId });
    // 새 채팅도 켜져 있고, 정해 둔 경우 다음 차례는 원래 계정이다.
    expect(t.service.get(t.chatId).enabled).toBe(false);
    expect(t.service.get(next.chatId)).toMatchObject({ enabled: true, provider, accountId: t.accountId(provider) });
    expect(t.notifications.notify).toHaveBeenCalledWith(expect.any(String), "limit_handover", expect.stringContaining(`#${next.chatId}`), expect.objectContaining({ push: expect.objectContaining({ chatId: next.chatId }) }));
  });

  it("알아서 고르면 같은 AI의 다른 계정, 그다음은 남은 한도가 많은 곳을 쓴다", () => {
    const first = setup();
    first.setUsage("codex", first.accountId("codex"), [90, 90]);
    first.setUsage("claude", first.company, [40, 40]);
    first.limit(first.chatId);
    first.service.set(first.chatId, { enabled: true }, user);
    expect(first.continueChat.mock.calls[0][2]).toMatchObject({ provider: "claude", accountId: first.company });

    const second = setup();
    // 5시간 창이 넉넉해도 주간 한도가 없으면 고르지 않는다. 로그인하지 않은 곳과 꺼 둔 공급자도 뺀다.
    second.setUsage("claude", second.company, [90, 2]);
    second.setUsage("codex", second.accountId("codex"), [30, 60]);
    second.setUsage("antigravity", second.accountId("antigravity"), [70, 50, 0, 0]);
    second.signedOut.add(second.accountId("grok"));
    second.limit(second.chatId);
    second.service.set(second.chatId, { enabled: true }, user);
    expect(second.continueChat.mock.calls[0][2]).toMatchObject({ provider: "antigravity" });
  });

  it("넘길 곳도 한도에 걸려 있으면 넘기지 않고 이유를 알린다", () => {
    const t = setup();
    t.setUsage("codex", t.accountId("codex"), [80, 0]);
    t.limit(t.chatId);
    expect(t.service.set(t.chatId, { enabled: true, provider: "codex" }, user).detail).toContain("Codex: 이곳도 한도가 부족해");
    expect(t.continueChat).not.toHaveBeenCalled();
    expect(t.waiting(t.chatId)).toBe(true);
    // 한도가 돌아오면 그때 넘긴다.
    t.usage.length = 0;
    t.service.tick();
    expect(t.continueChat).toHaveBeenCalledTimes(1);
  });

  it("권한 설정을 지킬 수 없는 공급자는 건너뛰고, 정해 둔 곳이 그러면 이유를 알리고 기다린다", () => {
    const t = setup("codex");
    t.setUsage("antigravity", t.accountId("antigravity"), [90, 90]); t.setUsage("grok", t.accountId("grok"), [50]); t.setUsage("claude", t.accountId("claude"), [1]); t.setUsage("claude", t.company, [1]);
    t.blocked.set("antigravity", "이 채팅의 권한 설정을 지킬 수 없습니다.");
    t.service.set(t.chatId, { enabled: true }, user); t.limit(t.chatId); t.service.tick();
    expect(t.continueChat.mock.calls[0]?.[2]).toMatchObject({ provider: "grok" });
    const fixed = setup("codex"); fixed.blocked.set("antigravity", "이 채팅의 권한 설정을 지킬 수 없습니다.");
    fixed.service.set(fixed.chatId, { enabled: true, provider: "antigravity", accountId: fixed.accountId("antigravity") }, user); fixed.limit(fixed.chatId); fixed.service.tick();
    expect(fixed.continueChat).not.toHaveBeenCalled();
    expect(JSON.stringify(fixed.service.get(fixed.chatId))).toContain("지킬 수 없습니다");
  });

  it("두 계정이 모두 한도에 걸리면 서로 넘기기를 되풀이하지 않는다", () => {
    const t = setup();
    for (const name of ["codex", "grok", "antigravity"] as Provider[]) t.signedOut.add(t.accountId(name));
    t.limit(t.chatId, null);
    t.service.set(t.chatId, { enabled: true }, user);
    const next = t.service.get(t.chatId).next!.chatId;
    t.limit(next, null);
    t.service.tick();
    expect(t.continueChat).toHaveBeenCalledTimes(1);
    expect(t.service.get(next).detail).toContain("다른 계정이 없어");
    // 처음 계정이 풀릴 시각이 지나면 돌아갈 수 있다.
    t.clock.now += 61 * 60_000;
    t.service.tick();
    expect(t.continueChat).toHaveBeenCalledTimes(2);
    expect(t.continueChat.mock.calls[1][2]).toMatchObject({ provider: "claude", accountId: t.accountId("claude") });
  });

  it.each([
    ["한도가 곧 풀려", (t: ReturnType<typeof setup>) => t.database.prepare("UPDATE rate_limit_waits SET resume_after = ?").run(new Date(NOW + 5 * 60_000).toISOString())],
    ["응답이 끝나면", (t: ReturnType<typeof setup>) => t.database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(t.chatId)],
    ["목표·과제", (t: ReturnType<typeof setup>) => t.database.prepare("INSERT INTO goal_runs(id, chat_id, goal, criteria, judge_provider, max_rounds, created_at) VALUES ('g', ?, 'x', 'x', 'codex', 3, '2026-12-25')").run(t.chatId)],
    ["맡긴 작업의 결과", (t: ReturnType<typeof setup>) => t.database.prepare("INSERT INTO discussions(id, source_chat_id, topic, max_rounds, created_at) VALUES ('d', ?, 'x', 5, '2026-12-25T09:00:00Z')").run(t.chatId)],
  ])("%s 넘기지 않고 기다린다", (reason, arrange) => {
    const t = setup();
    t.service.set(t.chatId, { enabled: true }, user);
    t.limit(t.chatId);
    arrange(t);
    t.service.tick();
    expect(t.continueChat).not.toHaveBeenCalled();
    expect(t.service.get(t.chatId).detail).toContain(reason);
    expect(t.waiting(t.chatId)).toBe(true);
  });

  it("넘기다 실패하면 원래 채팅은 그대로 기다리고 잠시 뒤 다시 해 본다", () => {
    const t = setup();
    t.continueChat.mockImplementationOnce(() => { throw new Error("이어받을 대화가 아직 없습니다."); });
    t.limit(t.chatId);
    expect(t.service.set(t.chatId, { enabled: true }, user).detail).toContain("이어받을 대화가");
    expect(t.stop).not.toHaveBeenCalled();
    expect(t.waiting(t.chatId)).toBe(true);
    t.service.tick();
    expect(t.continueChat).toHaveBeenCalledTimes(1);
    t.clock.now += 6 * 60_000;
    t.service.tick();
    expect(t.continueChat).toHaveBeenCalledTimes(2);
  });

  it("같은 계정, 위임받은 채팅, 없는 채팅은 켤 수 없다", () => {
    const t = setup();
    expect(() => t.service.set(t.chatId, { enabled: true, provider: "claude" }, user)).toThrow("다른 곳을 골라");
    expect(() => t.service.set(t.addChat("codex", t.accountId("codex"), "delegation"), { enabled: true }, user)).toThrow("결과를 돌려줘야");
    expect(() => t.service.set(999, { enabled: true }, user)).toThrow("찾을 수 없습니다");
    expect(() => t.service.set(t.chatId, { enabled: true, provider: "x" }, user)).toThrow("지원하지 않는");
  });

  it("이름만 다른 같은 계정으로는 넘기지 않는다", () => {
    const t = setup();
    t.setUsage("claude", t.accountId("claude"), [0, 50], "same");
    t.setUsage("claude", t.company, [50, 50], "same");
    t.limit(t.chatId);
    expect(t.service.set(t.chatId, { enabled: true, provider: "claude", accountId: t.company }, user).detail).toContain("같은 계정입니다");
    expect(t.continueChat).not.toHaveBeenCalled();
  });
});
