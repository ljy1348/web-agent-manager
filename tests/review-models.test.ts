import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { parseLimitResetTime, RateLimitResumeService } from "../src/server/services/rate-limit-resume";
import { SessionManager } from "../src/server/services/session-manager";
import { parseReviewModels, WorkRouter } from "../src/server/services/work-router";
import { noteLimitSeen } from "../src/server/services/turn-results";

const SOL = { provider: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
const OPUS = { provider: "claude", model: "alias:opus", effort: null } as const;
const review = { kind: "review", difficulty: "medium" };

// 끝낸 작업의 리뷰를 사용자가 정한 모델에 맡기고, 한도가 끝나면 다음 순위로 넘어가는지 확인한다(#316).
describe("코드 리뷰 모델", () => {
  let root = ""; let database: AppDatabase; let router: WorkRouter; let bridge: AgentBridge;
  // 공급자마다 남은 한도(%)와 위임을 받은 채팅
  let remaining: Record<string, number>; let sent: number[]; let registered: unknown[]; let history: Record<string, unknown> | null;

  let signedIn: boolean | undefined; let checking: Promise<void> | undefined;

  beforeEach(() => {
    signedIn = true; checking = undefined;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-review-"));
    database = openDatabase({ dataDir: root } as AppConfig);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'shop', ?)").run(root);
    database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name, status) VALUES (1, 1, 'grok', '결제 취소 고치기', 't1', 'running'), (2, 1, 'grok', '다른 채팅', 't2', 'running')");
    remaining = { codex: 80, claude: 80, grok: 80 }; sent = []; registered = []; history = null;
    const ids = Object.fromEntries((database.prepare("SELECT id, provider FROM agent_accounts").all() as Array<{ id: number; provider: string }>).map((item) => [item.provider, item.id]));
    const adapters = [["codex", "Codex", "gpt-6.2-sol"], ["claude", "Claude", "alias:opus"], ["grok", "Grok", "grok-5"]].map(([id, displayLabel, model]) => ({ id, displayLabel, model }));
    const models = (provider: string) => ({ models: adapters.filter((item) => item.id === provider).map((item) => ({ id: item.model, label: item.model, resolvedModelId: item.model })), efforts: [{ id: "high" }] });
    router = new WorkRouter({
      database, adapters: adapters as never, homeDir: root, isAuthenticated: () => signedIn, authChecked: async () => checking,
      accounts: { list: (provider: string) => [{ id: ids[provider], label: "기본" }] } as never,
      usage: { cachedModelOptions: models, list: () => adapters.map(({ id }) => ({ provider: id, account_id: ids[id], account_key: null, details_json: JSON.stringify({ windows: [{ id: "weekly", label: "주간", usedPercent: 100 - remaining[id], remainingPercent: remaining[id], resetAt: new Date(Date.now() + 86_400_000).toISOString() }] }) })) } as never,
      metrics: { snapshot: () => ({ latest: null }) } as never, capacity: () => ({ cpuCores: 4, cpuUsage: 0.1, availableMemory: 8 * 1024 ** 3 }) as never,
      federation: { list: () => [], request: vi.fn() } as never, benchmarks: { get: async () => ({ data: null, error: null }) } as never,
    });
    // 채팅을 실제로 켜지는 않는다.
    bridge = new AgentBridge({ database, adapters: [...adapters, { id: "antigravity", displayLabel: "Antigravity" }] as never, historyCache: { get: () => history } as never, sessions: { start: () => undefined, setLaunchModel: () => undefined, sendPrompt: async (chatId: number, text: string) => { sent.push(chatId); return text; }, registerRateLimitWaitFromHook: (...args: unknown[]) => { registered.push(args); return true; } } as never, router, modelOptions: models as never, accounts: { list: (provider: string) => [{ id: ids[provider], label: "기본" }], requireForProvider: (_provider: string, id: number) => ({ id }) } as never, socketPath: path.join(root, "agent.sock") });
  });
  afterEach(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });

  it("서버를 켠 직후에는 로그인 확인이 끝난 뒤에 고른다 (#205)", async () => {
    signedIn = undefined; let finish = (): void => undefined;
    checking = new Promise((resolve) => { finish = () => { signedIn = true; resolve(); }; });
    // 사양을 읽는 시간이 확인을 기다린 것처럼 보이지 않게 바로 답하게 한다.
    vi.spyOn(router as unknown as { machine(): Promise<unknown> }, "machine").mockResolvedValue({});
    const described = router.describe(); setTimeout(finish, 100);
    expect((await described).providers.flatMap((item) => item.accounts.map((account) => account.available))).toEqual([true, true, true]);
  });

  it("채팅에서 정한 모델이 설정보다 먼저이고, 지우면 설정을 따른다", async () => {
    router.saveReviewModels([SOL, OPUS]);
    expect(router.reviewModels(1)).toMatchObject({ defaults: [SOL, OPUS], chat: null });
    expect(await router.route(review, { includeRemote: false, chatId: 1 })).toMatchObject({ provider: "codex", model: SOL.model, effort: "high", reviewer: 1 });
    router.saveReviewModels([OPUS], 1);
    expect(await router.route(review, { includeRemote: false, chatId: 1 })).toMatchObject({ provider: "claude", reviewer: 1 });
    expect(await router.route(review, { includeRemote: false, chatId: 2 })).toMatchObject({ provider: "codex" });
    // 채팅에서 비워 두면 설정과 달리 자동으로 고른다.
    router.saveReviewModels([], 1);
    expect((await router.route(review, { includeRemote: false, chatId: 1 })).reviewer).toBeUndefined();
    router.saveReviewModels(null, 1);
    expect(router.reviewModels(1).chat).toBeNull();
    // 이번에 쓸 공급자를 정했거나 리뷰가 아니면 쓰지 않는다.
    expect(await router.route(review, { includeRemote: false, chatId: 1, provider: "grok" })).toMatchObject({ provider: "grok" });
    expect((await router.route({ ...review, kind: "implement" }, { includeRemote: false, chatId: 1 })).reviewer).toBeUndefined();
  });

  it("1순위의 한도가 부족하면 2순위를 쓰고, 둘 다 안 되면 다른 모델로 바꾸지 않고 이유를 알린다", async () => {
    router.saveReviewModels([SOL, OPUS]);
    remaining.codex = 3;
    const second = await router.route(review, { includeRemote: false, chatId: 1 });
    expect(second).toMatchObject({ provider: "claude", reviewer: 2 });
    expect(second.reasons.join(" ")).toMatch(/리뷰 모델 2순위.*한도가 3% 남았습니다/);
    remaining.claude = 0;
    await expect(router.route(review, { includeRemote: false, chatId: 1 })).rejects.toThrow(/1순위 gpt-6.2-sol.*3%.*2순위 alias:opus.*0%.*사용자에게 알려/);
  });

  it("같은 모델을 두 번 고르거나 두 개를 넘기면 저장하지 않는다", () => {
    expect(() => parseReviewModels([SOL, { ...SOL, effort: null }])).toThrow("다른 모델");
    expect(() => parseReviewModels([SOL, OPUS, SOL])).toThrow("2개까지");
    expect(() => parseReviewModels([{ provider: "none", model: "x" }])).toThrow("올바르지 않습니다");
    expect(() => router.saveReviewModels([SOL], 99)).toThrow("채팅을 찾을 수 없습니다");
  });

  it("리뷰하다 한도가 끝나면 초기화를 기다리지 않고 멈추고, 새로 맡기면 다음 순위를 고른다", async () => {
    router.saveReviewModels([SOL, OPUS]);
    const delegate = (extra: Record<string, unknown>) => bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "리뷰", ...extra } }) as Promise<any>;
    const status = (id: string) => bridge.execute({ method: "delegation.wait", params: { delegationId: id, timeoutSeconds: 1 } }) as Promise<any>;
    const first = await delegate({ work: review, createNew: true, idempotencyKey: "r1" });
    expect(first.route).toMatchObject({ provider: "codex", reviewer: 1 });
    const child = Number(first.delegation.target_chat_id);
    database.prepare("UPDATE delegations SET completed_at = CURRENT_TIMESTAMP, result_json = '{}' WHERE id = ?").run(first.delegation.id);
    // 고친 뒤 같은 리뷰어에게 이어서 시킨 요청에서 한도가 끝난다.
    const again = await delegate({ targetChatId: child, idempotencyKey: "r2" });
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider, resume_after) VALUES (?, 'codex', NULL)").run(child);
    noteLimitSeen(database, child, "한도");
    expect(await status(again.delegation.id)).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("한도가 끝나") } });
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    // 사용량 조회가 아직 80%로 남아 있어도, 같은 키로 다시 맡겨도 같은 모델을 다시 고르지 않는다.
    await delegate({ work: review, createNew: true, idempotencyKey: "r1" });
    const next = await delegate({ work: review, createNew: true, idempotencyKey: "r2" });
    expect(next.route).toMatchObject({ provider: "claude", reviewer: 2 });
    database.exec("UPDATE delegations SET limited_until = '2020-01-01T00:00:00.000Z' WHERE limited_until IS NOT NULL");
    expect(await router.route(review, { includeRemote: false, chatId: 1 })).toMatchObject({ provider: "codex", reviewer: 1 });
  });

  // 한도에 걸린 자식의 기록. Claude는 CLI가 실제로 남기는 기록을 어댑터로 읽는다.
  const limited = (provider: string, prompt: string, at: string): Record<string, unknown> => {
    if (provider === "codex") {
      const say = (role: string, kind: string, content: string) => ({ id: content, role, kind, content, createdAt: at });
      return { turnEndedAt: at, limitNotice: "You've hit your usage limit. Try again later.", messages: [say("user", "text", prompt), say("assistant", "message", "관련 파일을 확인하겠습니다."), say("system", "error", "You've hit your usage limit. Try again later.")] };
    }
    const file = path.join(root, "11111111-1111-4111-8111-111111111111.jsonl");
    const record = (uuid: string, type: string, message: unknown, extra = {}) => JSON.stringify({ sessionId: "11111111-1111-4111-8111-111111111111", cwd: root, uuid, type, timestamp: at, message, ...extra });
    fs.writeFileSync(file, [
      record("u1", "user", { role: "user", content: prompt }),
      record("a1", "assistant", { role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "관련 파일을 확인하겠습니다." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] }),
      record("e1", "assistant", { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: `You've hit your weekly limit · resets ${new Date(Date.parse(at) + 3 * 86_400_000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "Asia/Seoul" })}, 1am (Asia/Seoul)` }] }, { isApiErrorMessage: true, error: "rate_limit" }),
    ].join("\n") + "\n");
    return new ClaudeAdapter("", {}).parseHistoryFile(file) as never;
  };
  const wait = (id: string) => bridge.execute({ method: "delegation.wait", params: { delegationId: id, timeoutSeconds: 1 } });
  const promptOf = (id: string): string => (database.prepare("SELECT history_prompt AS prompt FROM delegations WHERE id = ?").get(id) as { prompt: string }).prompt;

  it.each([["codex", [SOL, OPUS], "claude"], ["claude", [OPUS, SOL], "codex"]] as const)("%s가 진행 설명 뒤 한도로 끝나면 대기 목록보다 기록이 먼저 와도 멈추고 다음 순위로 간다", async (provider, models, next) => {
    router.saveReviewModels([...models]);
    const delegate = () => bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "리뷰", work: review, createNew: true, idempotencyKey: "same" } }) as Promise<any>;
    const first = await delegate();
    expect(first.route).toMatchObject({ provider, reviewer: 1 });
    const child = Number(first.delegation.target_chat_id);
    database.prepare("UPDATE chats SET history_file = '/x', last_user_activity_at = NULL WHERE id = ?").run(child);
    history = limited(provider, promptOf(first.delegation.id), new Date().toISOString());
    expect(await wait(first.delegation.id)).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("한도가 끝나") } });
    history = null;
    // 멈춘 뒤 늦게 온 한도 신호로 옛 리뷰가 다시 시작되지 않는다.
    const register = (SessionManager.prototype as any).registerRateLimitWait;
    const self = { database, getAdapter: () => ({ displayLabel: "x" }), notifications: { notify: async () => undefined } };
    register.call(self, { id: child, provider: "codex" }, "limit");
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    database.prepare("UPDATE chats SET last_user_activity_at = '2099-01-01 00:00:00' WHERE id = ?").run(child);
    register.call(self, { id: child, provider: "codex" }, "limit");
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 1 });
    expect((await delegate()).route).toMatchObject({ provider: next, reviewer: 2 });
  });

  it.each(["codex", "claude"])("리뷰가 아닌 %s 위임은 한도 안내의 시각이 지나도 이어서 한 답이 올 때까지 완료하지 않는다", async (provider) => {
    const { delegation } = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "구현", provider, createNew: true, idempotencyKey: "long" } }) as any;
    database.prepare("UPDATE chats SET history_file = '/x' WHERE id = ?").run(delegation.target_chat_id);
    // 위임보다 뒤이면서 안내한 시각은 이미 지난 기록
    const at = new Date().toISOString();
    history = limited(provider, promptOf(delegation.id), at);
    const notice = (history.messages as Array<{ content: string }>).at(-1)!.content;
    vi.useFakeTimers({ now: (parseLimitResetTime(notice, new Date(at))?.getTime() ?? Date.now()) + 30 * 60_000, toFake: ["Date"] });
    try {
      expect(await bridge.settleOpenDelegations()).toBe(0);
      const say = (role: string, kind: string, content: string) => ({ id: content, role, kind, content, createdAt: new Date().toISOString() });
      history = { ...history, limitNotice: null, turnEndedAt: new Date().toISOString(), messages: [...history.messages as unknown[], say("user", "text", "계속"), say("assistant", "turn_end", "끝냈습니다.")] };
      // 답 뒤에 한도 안내가 덧붙지 않는 것을 확인한 다음에 완료한다.
      vi.setSystemTime(Date.now() + 4_000);
      expect(await bridge.settleOpenDelegations()).toBe(1);
      expect(await wait(delegation.id)).toMatchObject({ result: { response: "끝냈습니다." } });
    } finally { vi.useRealTimers(); }
  });

  // Grok과 agy는 한도를 화면에만 알려 대기 목록에만 남는다.
  it.each([["grok", false], ["antigravity", true]])("%s 위임은 화면에서 찾은 한도로 멈춘 동안 진행 설명을 답으로 돌려주지 않는다", async (provider, failed) => {
    const { delegation } = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "구현", provider: "codex", createNew: true, idempotencyKey: "screen" } }) as any;
    const child = Number(delegation.target_chat_id);
    database.prepare("UPDATE chats SET provider = ?, history_file = '/x' WHERE id = ?").run(provider, child);
    const start = Date.now();
    const say = (role: string, kind: string, content: string) => ({ id: content, role, kind, content, createdAt: new Date().toISOString() });
    history = { turnEndedAt: new Date(start).toISOString(), messages: [say("user", "text", promptOf(delegation.id)), say("assistant", "message", "관련 파일을 확인하겠습니다."), ...(failed ? [say("system", "error", "quota exceeded")] : [])] };
    // 턴이 끝난 직후에는 화면에서 한도를 찾을 때까지 기다린다.
    expect(await bridge.settleOpenDelegations()).toBe(0);
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, ?)").run(child, provider);
    noteLimitSeen(database, child, "한도");
    vi.useFakeTimers({ now: start + 10 * 60_000, toFake: ["Date"] });
    try {
      expect(await bridge.settleOpenDelegations()).toBe(0);
      // 사용자가 직접 이어서 끝냈으면 대기 목록이 남아 있어도 완료다.
      history = { turnEndedAt: new Date().toISOString(), messages: [...history.messages as unknown[], say("user", "text", "계속"), say("assistant", "message", "끝냈습니다.")] };
      expect(await bridge.settleOpenDelegations()).toBe(0); vi.setSystemTime(Date.now() + 6_000);
      expect(await bridge.settleOpenDelegations()).toBe(1);
      expect(await wait(delegation.id)).toMatchObject({ result: { response: "끝냈습니다." } });
      // 이미 끝난 작업에 남은 대기로 "계속"을 보내지 않는다.
      expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    } finally { vi.useRealTimers(); }
  });

  // 재개 서비스(60초)가 위임 판정(5초)보다 먼저 돌 수 있다.
  it.each([["리뷰", true], ["일반 위임", false]])("한도를 찾자마자 풀려도 %s는 위임을 먼저 판정한 뒤 이어 간다", async (_label, reviewer) => {
    router.saveReviewModels([SOL, OPUS]);
    const { delegation } = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "작업", createNew: true, idempotencyKey: "race", ...(reviewer ? { work: review } : { provider: "codex" }) } }) as any;
    const child = Number(delegation.target_chat_id); const at = new Date(Date.now() - 10_000).toISOString();
    database.prepare("UPDATE chats SET provider = ?, history_file = '/x', last_user_activity_at = NULL WHERE id = ?").run(reviewer ? "codex" : "grok", child);
    const say = (role: string, content: string) => ({ id: content, role, kind: "text", content, createdAt: at });
    history = { turnEndedAt: at, limitNotice: reviewer ? "한도" : null, messages: [say("user", promptOf(delegation.id)), say("assistant", "관련 파일을 확인하겠습니다.")] };
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider, resume_after) VALUES (?, 'codex', '2020-01-01T00:00:00.000Z')").run(child);
    noteLimitSeen(database, child, "한도");
    const resumed: number[] = [];
    // 전송이 거절돼도 멈춘 사실은 남아 있어야 한다.
    const service = new RateLimitResumeService(database, { sendPromptIfRunning: async (id: number, _text: string, _user: null, allowed: () => boolean) => { if (allowed()) resumed.push(id); return false; } } as never, { notify: async () => undefined }, { broadcast: () => undefined } as never, [], (id) => bridge.settleChat(id));
    const timer = service as unknown as { tick(): Promise<void> };
    await timer.tick();
    if (!reviewer) {
      // Grok의 한도가 화면으로 확인되기 전에는 대기를 소비하지 않는다.
      expect(resumed).toEqual([]);
      expect(database.prepare("SELECT chat_id FROM rate_limit_waits").all()).toEqual([{ chat_id: child }]);
      database.prepare("UPDATE turn_results SET seen_at = '2000-01-01T00:00:00.000Z' WHERE chat_id = ? AND state = 'checking'").run(child);
      await timer.tick();
    }
    expect(resumed).toEqual(reviewer ? [] : [child]);
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    expect(await bridge.settleOpenDelegations()).toBe(0);
    expect(await wait(delegation.id)).toMatchObject(reviewer ? { delegation: { status: "failed" } } : { timedOut: true, result: null });
  });

  // 풀릴 시각에서 한 시간, 가장 길게는 멈춘 때부터 8일(192시간)
  it.each([[2, 3], [500, 192]])("풀릴 시각(%i시간 뒤)이 지나도 이어지지 않으면 %i시간 뒤 실패로 끝내고 나중에 저절로 다시 시작하지 않는다", async (known, deadline) => {
    const { delegation } = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "구현", provider: "codex", createNew: true, idempotencyKey: "stuck" } }) as any;
    const child = Number(delegation.target_chat_id);
    database.prepare("UPDATE chats SET history_file = '/x', last_user_activity_at = NULL WHERE id = ?").run(child);
    const start = Date.now(); const hour = 60 * 60_000;
    history = limited("codex", promptOf(delegation.id), new Date(start).toISOString());
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, 'codex')").run(child);
    noteLimitSeen(database, child, "한도");
    const account = (database.prepare("SELECT id FROM agent_accounts WHERE provider = 'codex'").get() as { id: number }).id;
    const settleAt = async (at: number) => { vi.setSystemTime(at); return await bridge.settleOpenDelegations(); };
    const usage = (remainingPercent: number, reset: number) => database.prepare("INSERT OR REPLACE INTO usage_status(provider, account_id, remaining_percent, reset_at) VALUES ('codex', ?, ?, ?)").run(account, remainingPercent, new Date(start + reset * hour).toISOString());
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    try {
      // 사용량으로 풀릴 시각을 알면 그때까지 기다린다.
      usage(0, known);
      expect(await settleAt(start + hour / 2)).toBe(0);
      // 풀린 뒤의 다음 초기화 시각이나 다시 찾은 옛 한도 화면으로는 기한을 늦추지 않는다.
      usage(80, known + 5);
      database.prepare("UPDATE rate_limit_waits SET created_at = '2099-01-01 00:00:00' WHERE chat_id = ?").run(child);
      expect(await settleAt(start + (deadline - 0.1) * hour)).toBe(0);
      expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 1 });
      // 다시 일하는 중이면 끝내지 않는다.
      database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(child);
      expect(await settleAt(start + (deadline + 0.1) * hour)).toBe(0);
      database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(child);
      expect(await settleAt(start + (deadline + 0.1) * hour)).toBe(1);
    } finally { vi.useRealTimers(); }
    expect(await wait(delegation.id)).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("끝나지 않았습니다") } });
    (SessionManager.prototype as any).registerRateLimitWait.call({ database, getAdapter: () => ({ displayLabel: "x" }), notifications: { notify: async () => undefined } }, { id: child, provider: "codex" }, "limit");
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
  });

  // 재개 서비스는 "계속"을 넣기 전에 대기 목록에서 지운다. 넣지 못했거나 아직 답이 없을 때 부모가 물을 수 있다.
  // 사용자가 직접 이어서 끝냈으면(manual) 대기가 남아 있어도 그 답이 결과이고, 남은 대기는 지운다.
  it.each(["claude", "codex", "grok", "antigravity"].flatMap((provider) => [[provider, false], [provider, true]] as const))("%s 위임은 재개하려는 사이에도 멈추기 전의 설명을 답으로 돌려주지 않는다 (직접 이어서 함: %s)", async (provider, manual) => {
    const { delegation } = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "구현", provider: "codex", createNew: true, idempotencyKey: "gap" } }) as any;
    const child = Number(delegation.target_chat_id);
    database.prepare("UPDATE chats SET provider = ?, history_file = '/x' WHERE id = ?").run(provider, child);
    const start = Date.now(); let time = start;
    // Claude는 턴의 끝과 한도를 메시지로, Codex는 세션에, Grok과 agy는 끝난 시각만 남기고 한도는 화면에만 알린다.
    const messages: unknown[] = []; let endedAt: string | null = null; const notice = "You've hit your weekly limit · resets Dec 31, 7am";
    const say = (role: string, content: string, end: "turn_end" | "turn_error" | null = null) => {
      messages.push({ id: `m${messages.length}`, role, kind: end && provider === "claude" ? end : "text", content, createdAt: new Date(time).toISOString() });
      endedAt = end && provider !== "claude" ? new Date(time).toISOString() : null; history = { messages: [...messages], turnEndedAt: endedAt, limitNotice: end === "turn_error" && provider === "codex" ? notice : null };
    };
    say("user", promptOf(delegation.id)); say("assistant", "관련 파일을 확인하겠습니다.", provider === "claude" ? null : "turn_error"); if (provider === "claude") say("assistant", notice, "turn_error");
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, ?)").run(child, provider);
    noteLimitSeen(database, child, "한도");
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    const settleAt = async (minutes: number) => { time = start + minutes * 60_000; vi.setSystemTime(time); return await bridge.settleOpenDelegations(); };
    try {
      expect(await settleAt(10)).toBe(0);
      if (!manual) database.exec("DELETE FROM rate_limit_waits");
      expect(await settleAt(11)).toBe(0);
      say("user", "계속");
      expect(await settleAt(12)).toBe(0);
      say("assistant", "끝냈습니다.", "turn_end");
      expect(await settleAt(13) + await settleAt(14)).toBe(1);
      expect(await wait(delegation.id)).toMatchObject({ result: { response: "끝냈습니다." } });
      expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    } finally { vi.useRealTimers(); }
  });

  it("화면과 훅이 놓친 한도도 기록에서 찾으면 대기 목록에 한 번 올린다", async () => {
    const { delegation } = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "구현", provider: "claude", createNew: true, idempotencyKey: "missed" } }) as any;
    database.prepare("UPDATE chats SET history_file = '/x' WHERE id = ?").run(delegation.target_chat_id);
    history = limited("claude", promptOf(delegation.id), new Date().toISOString());
    await bridge.settleOpenDelegations(); await bridge.settleOpenDelegations();
    expect(registered).toEqual([[delegation.target_chat_id, expect.stringContaining("hit your weekly limit")]]);
  });

  it("리뷰 모델로 고르지 않은 위임은 전처럼 한도가 풀리기를 기다린다", async () => {
    const sentNow = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "구현", provider: "codex", createNew: true, idempotencyKey: "i1" } }) as any;
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, 'codex')").run(sentNow.delegation.target_chat_id);
    noteLimitSeen(database, sentNow.delegation.target_chat_id, "한도");
    expect(await bridge.execute({ method: "delegation.wait", params: { delegationId: sentNow.delegation.id, timeoutSeconds: 1 } })).toMatchObject({ timedOut: true });
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 1 });
  });
});
