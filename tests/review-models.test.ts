import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { SessionManager } from "../src/server/services/session-manager";
import { parseReviewModels, WorkRouter } from "../src/server/services/work-router";

const SOL = { provider: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
const OPUS = { provider: "claude", model: "alias:opus", effort: null } as const;
const review = { kind: "review", difficulty: "medium" };

// 끝낸 작업의 리뷰를 사용자가 정한 모델에 맡기고, 한도가 끝나면 다음 순위로 넘어가는지 확인한다(#316).
describe("코드 리뷰 모델", () => {
  let root = ""; let database: AppDatabase; let router: WorkRouter; let bridge: AgentBridge;
  // 공급자마다 남은 한도(%)와 위임을 받은 채팅
  let remaining: Record<string, number>; let sent: number[]; let history: Record<string, unknown> | null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-review-"));
    database = openDatabase({ dataDir: root } as AppConfig);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'shop', ?)").run(root);
    database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name, status) VALUES (1, 1, 'grok', '결제 취소 고치기', 't1', 'running'), (2, 1, 'grok', '다른 채팅', 't2', 'running')");
    remaining = { codex: 80, claude: 80, grok: 80 }; sent = []; history = null;
    const ids = Object.fromEntries((database.prepare("SELECT id, provider FROM agent_accounts").all() as Array<{ id: number; provider: string }>).map((item) => [item.provider, item.id]));
    const adapters = [["codex", "Codex", "gpt-6.2-sol"], ["claude", "Claude", "alias:opus"], ["grok", "Grok", "grok-5"]].map(([id, displayLabel, model]) => ({ id, displayLabel, model }));
    const models = (provider: string) => ({ models: adapters.filter((item) => item.id === provider).map((item) => ({ id: item.model, label: item.model, resolvedModelId: item.model })), efforts: [{ id: "high" }] });
    router = new WorkRouter({
      database, adapters: adapters as never, homeDir: root, isAuthenticated: () => true,
      accounts: { list: (provider: string) => [{ id: ids[provider], label: "기본" }] } as never,
      usage: { cachedModelOptions: models, list: () => adapters.map(({ id }) => ({ provider: id, account_id: ids[id], account_key: null, details_json: JSON.stringify({ windows: [{ id: "weekly", label: "주간", usedPercent: 100 - remaining[id], remainingPercent: remaining[id], resetAt: new Date(Date.now() + 86_400_000).toISOString() }] }) })) } as never,
      metrics: { snapshot: () => ({ latest: null }) } as never, capacity: () => ({ cpuCores: 4, cpuUsage: 0.1, availableMemory: 8 * 1024 ** 3 }) as never,
      federation: { list: () => [], request: vi.fn() } as never, benchmarks: { get: async () => ({ data: null, error: null }) } as never,
    });
    // 채팅을 실제로 켜지는 않는다.
    bridge = new AgentBridge({ database, adapters: adapters as never, historyCache: { get: () => history } as never, sessions: { start: () => undefined, setLaunchModel: () => undefined, sendPrompt: async (chatId: number, text: string) => { sent.push(chatId); return text; } } as never, router, modelOptions: models as never, accounts: { list: (provider: string) => [{ id: ids[provider], label: "기본" }], requireForProvider: (_provider: string, id: number) => ({ id }) } as never, socketPath: path.join(root, "agent.sock") });
  });
  afterEach(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });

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
    expect(await status(again.delegation.id)).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("한도가 끝나") } });
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    // 사용량 조회가 아직 80%로 남아 있어도, 같은 키로 다시 맡겨도 같은 모델을 다시 고르지 않는다.
    await delegate({ work: review, createNew: true, idempotencyKey: "r1" });
    const next = await delegate({ work: review, createNew: true, idempotencyKey: "r2" });
    expect(next.route).toMatchObject({ provider: "claude", reviewer: 2 });
    database.exec("UPDATE delegations SET limited_until = '2020-01-01T00:00:00.000Z' WHERE limited_until IS NOT NULL");
    expect(await router.route(review, { includeRemote: false, chatId: 1 })).toMatchObject({ provider: "codex", reviewer: 1 });
  });

  it.each([
    ["Codex", { limitNotice: "You've hit your usage limit. Try again later.", kind: "message" }],
    ["Claude", { limitNotice: undefined, kind: "turn_error" }],
  ])("%s가 진행 설명 뒤 한도로 끝나면 대기 목록보다 기록이 먼저 와도 완료로 보지 않는다", async (_name, { limitNotice, kind }) => {
    router.saveReviewModels([SOL, OPUS]);
    const delegate = () => bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "리뷰", work: review, createNew: true, idempotencyKey: "same" } }) as Promise<any>;
    const first = await delegate();
    const child = Number(first.delegation.target_chat_id);
    const now = new Date().toISOString();
    const { history_prompt: prompt } = database.prepare("SELECT history_prompt FROM delegations").get() as { history_prompt: string };
    database.prepare("UPDATE chats SET history_file = '/x', last_user_activity_at = NULL WHERE id = ?").run(child);
    const say = (role: string, type: string, content: string) => ({ id: content, role, kind: type, content, createdAt: now });
    history = { turnEndedAt: now, limitNotice, messages: [say("user", "text", prompt), say("assistant", "message", "관련 파일을 확인하겠습니다."), kind === "turn_error" ? say("assistant", kind, "You've hit your weekly limit") : say("system", "error", limitNotice!)] };
    expect(await bridge.execute({ method: "delegation.wait", params: { delegationId: first.delegation.id, timeoutSeconds: 1 } })).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("한도가 끝나") } });
    history = null;
    // 멈춘 뒤 늦게 온 한도 신호로 옛 리뷰가 다시 시작되지 않는다.
    const register = (SessionManager.prototype as any).registerRateLimitWait;
    const self = { database, getAdapter: () => ({ displayLabel: "x" }), notifications: { notify: async () => undefined } };
    register.call(self, { id: child, provider: "codex" }, "limit");
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    database.prepare("UPDATE chats SET last_user_activity_at = '2099-01-01 00:00:00' WHERE id = ?").run(child);
    register.call(self, { id: child, provider: "codex" }, "limit");
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 1 });
    expect((await delegate()).route).toMatchObject({ provider: "claude", reviewer: 2 });
  });

  it("리뷰 모델로 고르지 않은 위임은 전처럼 한도가 풀리기를 기다린다", async () => {
    const sentNow = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 1, prompt: "구현", provider: "codex", createNew: true, idempotencyKey: "i1" } }) as any;
    database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, 'codex')").run(sentNow.delegation.target_chat_id);
    expect(await bridge.execute({ method: "delegation.wait", params: { delegationId: sentNow.delegation.id, timeoutSeconds: 1 } })).toMatchObject({ timedOut: true });
    expect(database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 1 });
  });
});
