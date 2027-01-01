import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthUser, Provider } from "../src/shared/types";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import type { HistoryMessage, ProviderAdapter } from "../src/server/providers/provider";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { GoalLoopService, parseVerdict } from "../src/server/services/goal-loop";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

// 실제 DB에 채팅 하나를 두고, 작업 채팅과 평가 채팅의 답을 테스트가 정한다.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-goal-"));
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', '/work/demo')").run();
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'claude', 't1', 'running', '작업')").run();
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, origin) VALUES (9, 1, 'codex', 't9', 'running', '평가', 'delegation')").run();
  const world = { failure: "", answer: null as string | null, open: false, now: Date.parse("2026-12-24T03:00:00Z"), delivered: true, rewrite: undefined as ((text: string) => string) | undefined, asked: [] as string[], judged: { status: "sent", error: null, response: "" } as { status: string; error: string | null; response: string; failure?: string } };
  const prompts: string[] = []; const delegations: Array<Record<string, unknown>> = [];
  const sessions = { stop: vi.fn(async () => undefined), deliverPromptIfRunning: vi.fn(async (_chat: number, text: string) => { if (world.delivered) prompts.push(text); return world.delivered ? world.rewrite?.(text) ?? text : null; }) };
  const notifications = { notify: vi.fn(async () => undefined) };
  const create = (): GoalLoopService => new GoalLoopService({
    database, sessions: sessions as never, notifications: notifications as never, now: () => world.now,
    sendDelegation: async (params) => { delegations.push(params); world.judged = { status: "sent", error: null, response: "" }; return { delegation: { id: `d${delegations.length}`, target_chat_id: 9 } }; },
    getDelegation: () => ({ delegation: { status: world.judged.status, error: world.judged.error }, result: world.judged.response ? { response: world.judged.response, ...(world.judged.failure ? { turnError: world.judged.failure } : {}) } : null }),
    finishedTurn: (_chat, prompt) => { world.asked.push(prompt); return world.failure ? { error: world.failure } : world.answer === null ? null : { answer: world.answer }; }, hasOpenWork: () => world.open,
    validateProvider: (provider): asserts provider is Provider => { if (!["claude", "codex"].includes(String(provider))) throw new Error("공급자가 올바르지 않습니다."); },
    defaultJudge: () => "codex",
  });
  const user = { id: 1, username: "admin", role: "admin" } as AuthUser;
  const service = create();
  const begin = async (extra: Record<string, unknown> = {}) => { service.start(1, { goal: "중복 결제를 막는다", criteria: "테스트가 통과한다", ...extra }, user); await vi.waitFor(() => expect(prompts.length + Number(!world.delivered)).toBeGreaterThan(0)); };
  // 작업을 끝내고 평가 답을 받게 한다.
  const round = async (verdict: string) => { world.answer = "고쳤습니다"; await service.advanceAll(); world.judged = { status: "completed", error: null, response: verdict }; await service.advanceAll(); world.answer = null; };
  return { database, world, prompts, delegations, sessions, notifications, service, create, user, begin, round };
}

describe("목표까지 반복 (#164)", () => {
  it("안내한 판정 줄을 그대로 베끼거나 이유를 괄호로 붙여도 읽는다", () => {
    expect(parseVerdict("근거\n판정: 확인 필요 (사용자만 정할 수 있는 일이 남아 더 진행할 수 없을 때)")).toBe("question");
    expect(parseVerdict("판정: 미달 (시험 2개 실패)")).toBe("unmet");
    expect(parseVerdict("판정: 달성 또는 미달")).toBeNull();
  });

  it("마지막 판정 줄만 읽고, 애매하면 달성으로 보지 않는다", () => {
    expect(parseVerdict("테스트 통과\n\n**판정: 달성**")).toBe("met");
    expect(parseVerdict("`판정: 미달`")).toBe("unmet");
    expect(parseVerdict("판정: 확인 필요")).toBe("question");
    expect(parseVerdict("판정: 달성\n다시 보니 부족합니다.\n판정: 미달")).toBe("unmet");
    for (const text of ["", "거의 달성했습니다", "판정: 달성 또는 미달", "판정: 달성하지 못함"]) expect(parseVerdict(text)).toBeNull();
  });

  it("작업이 오류로 끝나면 진행 글을 평가에 넘기지 않고 이유와 함께 멈춘다 (#339)", async () => {
    const { service, begin, delegations, world } = setup(); await begin();
    world.failure = "invalid model"; await service.advanceAll(); expect(service.latest(1)).toMatchObject({ status: "running" });
    await service.advanceAll(); expect(delegations).toHaveLength(0);
    expect(service.latest(1)).toMatchObject({ status: "stopped", detail: expect.stringContaining("invalid model") });
  });

  it("미달이면 평가를 작업 채팅에 넘기고, 같은 평가 채팅으로 다시 평가해 달성하면 끝낸다", async () => {
    const { service, begin, round, prompts, delegations, notifications, world } = setup();
    await begin();
    expect(prompts[0]).toContain("테스트가 통과한다");
    await round("주문 테스트가 실패합니다.\n판정: 미달");
    expect(delegations[0]).toMatchObject({ sourceChatId: 1, createNew: true, provider: "codex", projectId: 1 });
    expect(String(delegations[0].prompt)).toContain("/work/demo");
    await service.advanceAll();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("> 주문 테스트가 실패합니다.");
    expect(notifications.notify).not.toHaveBeenCalled();
    await round("모두 확인했습니다.\n판정: 달성");
    expect(delegations[1]).toMatchObject({ targetChatId: 9 });
    expect(delegations[1]).not.toHaveProperty("createNew");
    expect(service.latest(1)).toMatchObject({ status: "done", round: 2 });
    world.answer = "더"; await service.advanceAll();
    expect(prompts).toHaveLength(2);
    expect(notifications.notify).toHaveBeenCalledTimes(1);
  });

  it("긴 글이 첨부 안내문으로 바뀌어 들어가면 바뀐 글로 답을 찾는다 (#212)", async () => {
    const { service, begin, world } = setup();
    world.rewrite = () => "긴 메시지 원문을 다음 첨부 파일에 저장했습니다.";
    await begin({ goal: "가".repeat(1_500) });
    await vi.waitFor(async () => { await service.advanceAll(); expect(world.asked.length).toBeGreaterThan(0); });
    expect(world.asked.at(-1)).toBe("긴 메시지 원문을 다음 첨부 파일에 저장했습니다.");
  });

  it("최대 횟수를 채우면 멈추고 더 보내지 않는다", async () => {
    const { service, begin, round, prompts } = setup();
    await begin({ maxRounds: 1 });
    await round("판정: 미달"); await service.advanceAll();
    expect(service.latest(1)).toMatchObject({ status: "rounds", round: 1 });
    expect(prompts).toHaveLength(1);
  });

  it("사용자가 정할 일이 남으면 반복하지 않고 알린다", async () => {
    const { service, begin, round } = setup();
    await begin(); await round("배포 여부를 정해야 합니다.\n판정: 확인 필요");
    expect(service.latest(1)?.status).toBe("question");
  });

  it("작업 채팅이나 평가 채팅이 사용량 한도에 걸리면 멈춘다", async () => {
    for (const limited of [1, 9]) {
      const { service, begin, database, world } = setup();
      await begin(); world.answer = "끝"; await service.advanceAll();
      const columns = (database.prepare("PRAGMA table_info(rate_limit_waits)").all() as Array<{ name: string; notnull: number; dflt_value: unknown; type: string }>).filter((column) => column.name === "chat_id" || (column.notnull && column.dflt_value === null));
      database.prepare(`INSERT INTO rate_limit_waits(${columns.map((column) => column.name).join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...columns.map((column) => column.name === "chat_id" ? limited : column.type === "INTEGER" ? 1 : "2026-12-24T05:00:00Z"));
      await service.advanceAll();
      expect(service.latest(1)?.status).toBe("usage");
    }
  });

  it("멈추면 작업 채팅은 그대로 두고 평가 채팅만 닫으며, 늦게 온 판정으로 되살아나지 않는다", async () => {
    const { service, begin, world, sessions, user, prompts, notifications } = setup();
    await begin(); await service.stop(1, user);
    expect(sessions.stop).not.toHaveBeenCalled();
    await begin(); world.answer = "끝"; await service.advanceAll();
    await service.stop(1, user);
    expect(sessions.stop).toHaveBeenCalledExactlyOnceWith(9, null);
    world.judged = { status: "completed", error: null, response: "판정: 미달" };
    const sent = prompts.length; await service.advanceAll();
    expect(prompts).toHaveLength(sent);
    expect(service.latest(1)?.status).toBe("stopped");
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it("작업 중이거나 맡긴 일이 남아 있으면 평가하지 않는다", async () => {
    const { service, begin, world, database, delegations } = setup();
    await begin(); world.answer = "끝"; world.open = true; await service.advanceAll();
    world.open = false; database.prepare("UPDATE chats SET busy = 1 WHERE id = 1").run(); await service.advanceAll();
    expect(delegations).toHaveLength(0);
    database.prepare("UPDATE chats SET busy = 0 WHERE id = 1").run(); await service.advanceAll();
    expect(delegations).toHaveLength(1);
  });

  it("사용자가 넣어 둔 대기 요청이 먼저 나가고, 일시 정지한 대기열은 기다리지 않는다", async () => {
    const { service, begin, round, database, prompts } = setup();
    await begin(); await round("판정: 미달");
    database.prepare("INSERT INTO chat_prompt_queue(id, chat_id, text) VALUES ('q1', 1, '먼저 할 일')").run();
    await service.advanceAll();
    expect(prompts).toHaveLength(1);
    database.prepare("INSERT INTO chat_prompt_queue_pauses(chat_id) VALUES (1)").run();
    await service.advanceAll();
    expect(prompts).toHaveLength(2);
  });

  it("서버를 다시 켜도 같은 글을 또 보내지 않고 이어 간다", async () => {
    const { service, begin, create, world, prompts, delegations } = setup();
    await begin(); const restarted = create(); await restarted.advanceAll();
    expect(prompts).toHaveLength(1);
    world.answer = "끝"; await restarted.advanceAll();
    expect(delegations).toHaveLength(1);
    expect(service.latest(1)?.phase).toBe("judging");
  });

  it("판정을 읽지 못하면 한 번 더 묻고, 또 못 읽으면 실패로 끝낸다", async () => {
    const { service, begin, world, delegations } = setup();
    await begin(); world.answer = "끝"; await service.advanceAll();
    world.judged = { status: "completed", error: null, response: "좋아 보입니다" }; await service.advanceAll(); await service.advanceAll();
    expect(delegations).toHaveLength(2);
    expect(delegations[1].idempotencyKey).not.toBe(delegations[0].idempotencyKey);
    world.judged = { status: "completed", error: null, response: "좋아 보입니다" }; await service.advanceAll();
    expect(service.latest(1)?.status).toBe("failed");
  });

  it("평가가 오류로 끝나면 한 번 더 묻고, 또 오류면 판정 대신 그 이유를 알린다 (#400)", async () => {
    const { service, begin, world, delegations } = setup();
    await begin(); world.answer = "끝"; await service.advanceAll();
    world.judged = { status: "completed", error: null, response: "보고 있습니다", failure: "API Error: 500" }; await service.advanceAll(); await service.advanceAll();
    expect(delegations).toHaveLength(2); expect(delegations[1].prompt).toBe(delegations[0].prompt);
    world.judged = { status: "completed", error: null, response: "보고 있습니다", failure: "API Error: 500" }; await service.advanceAll();
    expect(service.latest(1)).toMatchObject({ status: "failed", detail: expect.stringContaining("API Error: 500") });
  });

  it("사용자가 이어 쓰는 평가 채팅은 목표를 멈춰도 닫지 않는다 (#400)", async () => {
    const { service, begin, world, database, sessions, user } = setup();
    await begin(); world.answer = "끝"; await service.advanceAll();
    database.prepare("UPDATE chats SET origin = 'user' WHERE id = 9").run(); await service.stop(1, user);
    expect(sessions.stop).not.toHaveBeenCalled();
  });

  it("답을 끝내지 않은 채 멈춘 작업은 잠시 기다렸다가 반복을 멈춘다", async () => {
    const { service, begin, world } = setup();
    await begin(); await service.advanceAll();
    world.now += 60_000; await service.advanceAll();
    expect(service.latest(1)?.status).toBe("running");
    world.now += 3 * 60_000; await service.advanceAll();
    expect(service.latest(1)?.status).toBe("stopped");
  });

  it("평가 채팅이 답 없이 멈추면 끝없이 기다리지 않되, 권한 요청에는 답을 기다린다", async () => {
    const { service, begin, world, database } = setup();
    await begin(); world.answer = "끝"; await service.advanceAll();
    database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload, status) VALUES ('a1', 9, 'codex', 'command', '{}', 'pending')").run();
    await service.advanceAll(); world.now += 10 * 60_000; await service.advanceAll();
    expect(service.latest(1)?.status).toBe("running");
    database.prepare("DELETE FROM approvals").run();
    await service.advanceAll(); world.now += 4 * 60_000; await service.advanceAll();
    expect(service.latest(1)?.status).toBe("failed");
  });

  it("채팅이 꺼지면 멈추고, 보내지 못한 글은 횟수로 세지 않는다", async () => {
    const { service, begin, world, database } = setup();
    world.delivered = false; await begin(); await service.advanceAll();
    expect(service.latest(1)).toMatchObject({ round: 0, phase: "sending", status: "running" });
    database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 1").run(); await service.advanceAll();
    expect(service.latest(1)?.status).toBe("stopped");
  });

  it("빈 목표, 잘못된 횟수와 공급자, 겹친 시작을 거절한다", async () => {
    const { service, begin, user } = setup();
    const input = { goal: "a", criteria: "b" };
    expect(() => service.start(1, { ...input, goal: " " }, user)).toThrow("목표");
    expect(() => service.start(1, { ...input, criteria: "" }, user)).toThrow("완료 기준");
    for (const maxRounds of [0, 21, 1.5, "x"]) expect(() => service.start(1, { ...input, maxRounds }, user)).toThrow("최대 횟수");
    expect(() => service.start(1, { ...input, judgeProvider: "none" }, user)).toThrow("공급자");
    expect(() => service.start(77, input, user)).toThrow("찾을 수 없습니다");
    await begin();
    expect(() => service.start(1, input, user)).toThrow("목표 반복");
  });
});

// 위임, 대화 기록 읽기, 알림 정리를 흉내 내지 않고 실제 브리지에 이어 붙인다. CLI만 가짜다.
describe("목표까지 반복 - 실제 위임 연결 (#164)", () => {
  it("작업 기록에서 턴이 끝난 것을 읽고, 다른 공급자의 새 채팅이 평가해 달성할 때까지 이어 간다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-goal-bridge-"));
    const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
    cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(root);
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file) VALUES (1, 1, 'claude', 't1', 'running', '작업', 'chat-1')").run();
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file) VALUES (2, 1, 'codex', 't2', 'stopped', '예전', 'chat-2')").run();
    const histories = new Map<string, HistoryMessage[]>(); const sent: Array<{ chatId: number; text: string }> = [];
    // 답을 마친 뒤 한도 안내가 덧붙는지 3초를 보므로(#400), 이미 그만큼 지난 기록으로 만든다.
    const append = (chatId: number, role: string, kind: string, content: string): void => { const file = `chat-${chatId}`; histories.set(file, [...histories.get(file) ?? [], { id: `${file}-${sent.length}-${kind}`, role, kind, content, createdAt: new Date(Date.now() - 10_000).toISOString() } as HistoryMessage]); };
    const busy = (chatId: number, value: number): void => { database.prepare("UPDATE chats SET busy = ? WHERE id = ?").run(value, chatId); };
    const receive = (chatId: number, text: string): void => { sent.push({ chatId, text }); append(chatId, "user", "text", text); busy(chatId, 1); };
    const finish = (chatId: number, content: string): void => { append(chatId, "assistant", "turn_end", content); busy(chatId, 0); };
    const bridge = new AgentBridge({
      database, socketPath: path.join(root, "agent.sock"),
      adapters: [{ id: "claude", displayLabel: "Claude" }, { id: "codex", displayLabel: "Codex" }, { id: "grok", displayLabel: "Grok" }] as unknown as ProviderAdapter[],
      historyCache: { get: (_adapter: ProviderAdapter, file: string) => ({ messages: histories.get(file) ?? [], turnEndedAt: null }) } as never,
      sessions: {
        start: (chatId: number) => { database.prepare("UPDATE chats SET status = 'running', history_file = ? WHERE id = ?").run(`chat-${chatId}`, chatId); },
        sendPrompt: async (chatId: number, text: string) => { receive(chatId, text); return text; },
        deliverPromptIfRunning: async (chatId: number, text: string) => { receive(chatId, text); return text; },
        stop: async () => undefined,
      } as never,
    });
    const goals = bridge.goals;
    // 이전 대화의 끝난 턴을 이번 목표의 답으로 보지 않아야 한다.
    append(1, "user", "text", "예전 질문"); append(1, "assistant", "turn_end", "예전 답");
    goals.start(1, { goal: "중복 결제를 막는다", criteria: "테스트가 통과한다" }, { id: 1, username: "admin", role: "admin" } as AuthUser);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await goals.advanceAll();
    expect(sent).toHaveLength(1);
    finish(1, "주문 번호를 확인하게 했습니다.");
    await goals.advanceAll();
    const judge = goals.latest(1)!.judgeChatId!;
    expect(database.prepare("SELECT provider, origin, worktree_path FROM chats WHERE id = ?").get(judge)).toEqual({ provider: "codex", origin: "delegation", worktree_path: null });
    await vi.waitFor(() => expect(sent.filter((item) => item.chatId === judge)).toHaveLength(1));
    expect(sent.at(-1)!.text).toContain("> 주문 번호를 확인하게 했습니다.");
    // 평가 중에는 위임이 열려 있으므로 작업 채팅에 글을 보내지 않는다.
    await goals.advanceAll();
    expect(sent.filter((item) => item.chatId === 1)).toHaveLength(1);
    const settle = async (done: () => boolean): Promise<void> => { for (let turn = 0; turn < 20 && !done(); turn += 1) { await bridge.settleOpenDelegations(); await goals.advanceAll(); } };
    finish(judge, "관리자 주문 테스트가 실패합니다.\n\n판정: 미달");
    await settle(() => sent.filter((item) => item.chatId === 1).length === 2);
    expect(sent.at(-1)).toMatchObject({ chatId: 1, text: expect.stringContaining("> 관리자 주문 테스트가 실패합니다.") });
    finish(1, "관리자 주문도 고쳤습니다.");
    await settle(() => sent.filter((item) => item.chatId === judge).length === 2);
    expect(goals.latest(1)).toMatchObject({ round: 2, phase: "judging", judgeChatId: judge });
    finish(judge, "모두 확인했습니다.\n\n판정: 달성");
    await settle(() => goals.latest(1)!.status !== "running");
    expect(goals.latest(1)).toMatchObject({ status: "done", round: 2 });
    expect(sent.filter((item) => item.chatId === 1)).toHaveLength(2);
  });
});
