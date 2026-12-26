import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { HistorySession } from "../src/server/providers/provider";
import { TokenUsageLedger, tokenUsageSnapshotForChat } from "../src/server/services/token-usage-ledger";

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

// 임시 DB에 프로젝트·채팅을 넣고 토큰 원장 테스트 구성을 만든다.
function createHarness(): { database: AppDatabase; ledger: TokenUsageLedger; chatId: number } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-token-ledger-"));
  const config = {
    rootDir: root, dataDir: root, homeDir: root, host: "127.0.0.1", port: 0,
    publicUrl: "http://127.0.0.1", allowedRoots: [root], sessionTtlHours: 1,
    runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
  } as AppConfig;
  const database = openDatabase(config);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('원장 프로젝트', ?, 'manual')").run(path.join(root, "project"));
  const project = database.prepare("SELECT id FROM projects").get() as { id: number };
  const account = database.prepare("SELECT id FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number };
  const result = database.prepare(`
    INSERT INTO chats(project_id, provider, account_id, provider_session_id, tmux_name, status, title, model)
    VALUES (?, 'claude', ?, 'session-1', 'tmux-ledger', 'stopped', '원장 채팅', 'Sonnet 5')
  `).run(project.id, account.id);
  cleanup.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, ledger: new TokenUsageLedger(database), chatId: Number(result.lastInsertRowid) };
}

// 날짜가 다른 두 응답이 든 공통 세션 fixture를 만든다.
function usageSession(): HistorySession {
  return {
    provider: "claude", sessionId: "session-1", cwd: "/tmp/project", title: "원장 채팅",
    historyFile: "/tmp/session.jsonl", createdAt: "2026-08-10T14:00:00.000Z", updatedAt: "2026-08-11T16:00:00.000Z",
    messages: [
      { id: "a1", role: "assistant", kind: "text", content: "첫 답", createdAt: "2026-08-10T15:30:00.000Z", tokenUsage: {
        inputTokens: 100, cachedInputTokens: 0, cacheCreationInputTokens: 30, cacheReadInputTokens: 20,
        outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 160,
      } },
      { id: "a2", role: "assistant", kind: "text", content: "둘째 답", createdAt: "2026-08-11T16:00:00.000Z", tokenUsage: {
        inputTokens: 200, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 50,
        outputTokens: 20, reasoningOutputTokens: 0, totalTokens: 270,
      } },
    ],
  };
}

describe("영구 토큰 사용량 원장", () => {
  it("같은 메시지를 재동기화해도 중복하지 않고 프로젝트·채팅 합계를 만든다", () => {
    const { database, ledger, chatId } = createHarness();
    const snapshot = tokenUsageSnapshotForChat(database, chatId);
    expect(snapshot).not.toBeNull();
    ledger.recordSession(usageSession(), snapshot!);
    ledger.recordSession(usageSession(), snapshot!);

    const project = ledger.aggregate({ groupBy: "project", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(project.summary).toMatchObject({ messageCount: 2, chatCount: 1, projectCount: 1, totalTokens: 430, inputTokens: 300, outputTokens: 30 });
    expect(project.rows).toHaveLength(1);
    expect(project.rows[0]).toMatchObject({ label: "원장 프로젝트", totalTokens: 430, deleted: false });

    ledger.markChatDeleted(chatId);
    const chat = ledger.aggregate({ groupBy: "chat", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(chat.rows[0]).toMatchObject({ label: "원장 채팅", deleted: true, totalTokens: 430 });
  });

  it("브라우저 시간대 기준 일자와 조회 기간을 적용한다", () => {
    const { database, ledger, chatId } = createHarness();
    ledger.recordSession(usageSession(), tokenUsageSnapshotForChat(database, chatId)!);

    const days = ledger.aggregate({ groupBy: "day", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(days.rows.map((row: any) => row.key)).toEqual(["2026-08-12", "2026-08-11"]);

    const recent = ledger.aggregate({ groupBy: "provider", days: 1, timezoneOffsetMinutes: 540, now: new Date("2026-08-12T00:00:00.000Z") }) as any;
    expect(recent.summary).toMatchObject({ messageCount: 1, totalTokens: 270 });
  });

  it("Grok 공급자 집계 표시명을 Claude로 묶지 않는다", () => {
    const { database, ledger, chatId } = createHarness();
    const snapshot = tokenUsageSnapshotForChat(database, chatId)!;
    ledger.recordSession({
      ...usageSession(),
      provider: "grok",
      sessionId: "grok-session-1",
      model: "grok-4.6",
    }, snapshot);
    const grouped = ledger.aggregate({ groupBy: "provider", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(grouped.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "grok", label: "Grok", totalTokens: 430 }),
    ]));
  });

  it("계정과 모델을 서로 묶어 보여주고, 캐시로 다시 읽은 양은 네 공급자 모두 같은 뜻으로 뺀다 (#236)", () => {
    const { database, ledger, chatId } = createHarness();
    const base = tokenUsageSnapshotForChat(database, chatId)!;
    const event = (key: string, model: string, usage: Record<string, number>) => ({ key, model, occurredAt: "2026-12-25T00:00:00.000Z", inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, ...usage });
    const record = (provider: "claude" | "codex", sessionId: string, accountId: number, accountLabel: string, tokenEvents: ReturnType<typeof event>[]) =>
      ledger.recordSession({ ...usageSession(), provider, sessionId, messages: [], tokenEvents }, { ...base, accountId, accountLabel });
    record("claude", "c1", 2, "기본", [event("claude:1", "Opus 5.6", { inputTokens: 10, cacheCreationInputTokens: 90, cacheReadInputTokens: 9_000, outputTokens: 100, totalTokens: 9_200 }), event("claude:2", "Haiku 5.5", { inputTokens: 5, outputTokens: 5, totalTokens: 10 })]);
    record("claude", "c2", 5, "회사", [event("claude:3", "Opus 5.6", { inputTokens: 50, outputTokens: 50, totalTokens: 100 })]);
    // Codex는 입력에 캐시가 들어 있고 모델 이름에 추론 강도가 붙는다.
    record("codex", "x1", 1, "기본", [event("codex:1", "gpt-6.1-sol high", { inputTokens: 5_000, cachedInputTokens: 4_900, outputTokens: 60, totalTokens: 5_060 }), event("codex:2", "gpt-6.1-sol xhigh", { inputTokens: 40, outputTokens: 40, totalTokens: 80 })]);

    const accounts = ledger.aggregate({ groupBy: "account", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(accounts.summary.freshTokens).toBe(550);
    expect(accounts.rows.map((row: any) => [row.label, row.freshTokens, row.children.map((child: any) => [child.label, child.freshTokens])])).toEqual([
      ["Codex · 기본", 240, [["gpt-6.1-sol", 240]]],
      ["Claude · 기본", 210, [["Opus 5.6", 200], ["Haiku 5.5", 10]]],
      ["Claude · 회사", 100, [["Opus 5.6", 100]]],
    ]);
    const models = ledger.aggregate({ groupBy: "model", days: null, timezoneOffsetMinutes: 540 }) as any;
    expect(models.rows[0]).toMatchObject({ label: "Opus 5.6", detail: "Claude", freshTokens: 300, children: [expect.objectContaining({ label: "Claude · 기본", freshTokens: 200 }), expect.objectContaining({ label: "Claude · 회사", freshTokens: 100 })] });
    // 어느 분류로 봐도 합이 같다.
    for (const groupBy of ["day", "project", "chat", "provider", "account", "model"] as const) {
      const { rows } = ledger.aggregate({ groupBy, days: null, timezoneOffsetMinutes: 540 }) as any;
      const sum = (items: any[]): number => items.reduce((total, item) => total + item.freshTokens, 0);
      expect(sum(rows)).toBe(550);
      expect(sum(rows.flatMap((row: any) => row.children))).toBe(550);
    }
  });

  it("한 응답을 여러 줄로 저장한 옛 Claude 기록은 한 번만 세고, 새 기록과 다른 공급자는 건드리지 않는다 (#236)", () => {
    const { database, ledger } = createHarness();
    const root = path.dirname((database.prepare("SELECT path FROM projects").get() as { path: string }).path);
    const add = (provider: string, id: string, second: number, input: number, read: number, output: number): void => {
      database.prepare("INSERT INTO token_usage_events(provider, session_id, message_id, occurred_at, input_tokens, cache_read_input_tokens, output_tokens, total_tokens) VALUES (?, 's', ?, ?, ?, ?, ?, ?)")
        .run(provider, id, `2026-08-01T00:00:${String(second).padStart(2, "0")}.000Z`, input, read, output, input + read + output);
    };
    add("claude", "u1", 1, 3, 1_000, 1); add("claude", "u2", 2, 3, 1_000, 40); // 한 응답
    add("claude", "u3", 3, 3, 1_050, 20); // 다음 응답
    add("claude", "u4", 4, 7, 0, 5); add("claude", "u5", 5, 7, 0, 5); // 캐시가 없으면 같은 응답인지 알 수 없어 둔다
    add("claude", "claude:m1", 6, 3, 1_000, 40); add("claude", "claude:m2", 7, 3, 1_000, 40);
    add("codex", "x1", 8, 3, 1_000, 40); add("codex", "x2", 9, 3, 1_000, 40);
    // 이 열이 없던 버전의 DB를 다시 연다.
    database.exec("ALTER TABLE token_usage_events DROP COLUMN duplicate");
    openDatabase({ dataDir: root, homeDir: root } as AppConfig).close();
    expect(database.prepare("SELECT message_id FROM token_usage_events WHERE duplicate = 1").all()).toEqual([{ message_id: "u1" }]);
    expect((database.prepare("SELECT COUNT(*) AS count FROM token_usage_events").get() as { count: number }).count).toBe(9);
    expect((ledger.aggregate({ groupBy: "provider", days: null, timezoneOffsetMinutes: 0 }) as any).summary.messageCount).toBe(8);
  });

  it("API 정가로 어림한 금액을 어느 분류에서나 같은 합으로 주고, 프로젝트로 거른다 (#236)", () => {
    const { database, ledger } = createHarness();
    const add = (provider: string, model: string, project: string, usage: { input?: number; cached?: number; write?: number; read?: number; output?: number }): void => {
      const { input = 0, cached = 0, write = 0, read = 0, output = 0 } = usage;
      const id = `${provider}:${(database.prepare("SELECT COUNT(*) AS n FROM token_usage_events").get() as { n: number }).n}`;
      database.prepare("INSERT INTO token_usage_events(provider, session_id, message_id, occurred_at, project_name, project_path, model, input_tokens, cached_input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens, total_tokens) VALUES (?, ?, ?, '2026-12-25T00:00:00.000Z', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(provider, id, id, project, `/w/${project}`, model, input, cached, write, read, output, input + write + read + output);
    };
    const M = 1_000_000;
    add("claude", "Opus 5.6", "shop", { input: M, write: M, read: M, output: M }); // 4 + 8 + 0.2 + 20
    add("codex", "gpt-6.3-astra high", "shop", { input: 200_000, cached: 100_000, output: 10_000 }); // 0.8 + 0.04 + 0.4
    add("codex", "gpt-6.3-astra", "docs", { input: 300_000, cached: 200_000, output: 10_000 }); // 긴 문맥: 1.6 + 0.16 + 0.6
    add("grok", "grok-4.7 high", "docs", { input: 2 * M, cached: M, output: M }); // 2 + 0.5 + 6
    add("antigravity", "gemini-4-neon-high", "docs", { input: M, read: M, output: M }); // 3 + 0.15 + 15
    add("claude", "새 모델", "docs", { input: 500, output: 500 }); // 단가를 모르면 금액에서 빠진다

    const get = (groupBy: string, project?: string) => ledger.aggregate({ groupBy, days: null, timezoneOffsetMinutes: 0, project } as any) as any;
    const all = get("model");
    const cost = (label: string): number => all.rows.find((row: any) => row.label === label).cost;
    expect(cost("Opus 5.6")).toBeCloseTo(32.2);
    expect(cost("gpt-6.3-astra")).toBeCloseTo(1.24 + 2.36);
    expect(cost("grok-4.7")).toBeCloseTo(8.5);
    expect(cost("gemini-4-neon-high")).toBeCloseTo(18.15);
    expect(cost("새 모델")).toBeNull();
    expect(all.summary.cost).toBeCloseTo(62.45);
    expect(all.summary.unpricedTokens).toBe(1_000);
    for (const groupBy of ["day", "project", "chat", "provider", "account"]) {
      expect(get(groupBy).rows.reduce((sum: number, row: any) => sum + (row.cost ?? 0), 0)).toBeCloseTo(62.45);
    }

    // 프로젝트를 골라도 목록은 그대로라 바로 다른 프로젝트로 바꿀 수 있다.
    const shop = get("provider", "path:/w/shop");
    expect(shop.summary.cost).toBeCloseTo(33.44);
    expect(shop.rows.map((row: any) => row.label)).toEqual(["Claude", "Codex"]);
    expect(shop.projects.map((item: any) => item.label).sort()).toEqual(["docs", "shop"]);
    expect(get("day", "path:/w/shop").rows[0].children.reduce((sum: number, child: any) => sum + child.cost, 0)).toBeCloseTo(33.44);
  });
});
