import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { ClaudeAdapter } from "../src/server/providers/claude";
import type { HistorySession, ProviderAdapter } from "../src/server/providers/provider";
import { NativeSubagentService } from "../src/server/services/native-subagents";
import { SubagentUsageService } from "../src/server/services/subagent-usage";
import { TokenUsageLedger } from "../src/server/services/token-usage-ledger";
import type { ChatRecord, Provider } from "../src/shared/types";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()?.(); });

const PARENT = "11111111-2222-3333-4444-555555555555";

// 임시 DB와 부모 채팅 하나를 만든다.
function harness(provider: Provider = "claude") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-subagent-usage-"));
  const database = openDatabase({
    rootDir: root, dataDir: root, homeDir: root, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1",
    allowedRoots: [root], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
  } as AppConfig);
  cleanup.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('프로젝트', ?, 'manual')").run(root);
  const historyFile = path.join(root, `${PARENT}.jsonl`);
  database.prepare(`INSERT INTO chats(project_id, provider, account_id, provider_session_id, tmux_name, status, title, history_file)
    VALUES (1, ?, (SELECT id FROM agent_accounts WHERE provider = ? AND is_default = 1), ?, 'tmux-sub', 'stopped', '부모', ?)`).run(provider, provider, PARENT, historyFile);
  const chat = (): ChatRecord => database.prepare("SELECT * FROM chats LIMIT 1").get() as ChatRecord;
  return { root, database, ledger: new TokenUsageLedger(database), chat };
}

const totals = (database: AppDatabase) => (new TokenUsageLedger(database).aggregate({ groupBy: "chat", days: null, timezoneOffsetMinutes: 0 }) as any);

// 서브에이전트 기록 파일을 쓴다. 명령으로 띄운 경우처럼 첫 지시는 내부용(isMeta)이다.
function writeClaudeChild(root: string, responses: number): string {
  const dir = path.join(root, PARENT, "subagents");
  fs.mkdirSync(dir, { recursive: true });
  const base = { sessionId: PARENT, cwd: root, isSidechain: true, agentId: "abc", timestamp: "2026-12-20T00:00:00.000Z" };
  const lines: unknown[] = [{ ...base, type: "user", isMeta: true, uuid: "u0", message: { role: "user", content: "코드 리뷰" } }];
  for (let index = 0; index < responses; index += 1) {
    const message = { id: `msg_${index}`, role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: `답 ${index}` }],
      usage: { input_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 0 } } };
    // CLI는 한 응답을 여러 줄로 나눠 쓴다.
    lines.push({ ...base, type: "assistant", uuid: `a${index}`, message }, { ...base, type: "assistant", uuid: `b${index}`, message });
  }
  const file = path.join(dir, "agent-abc.jsonl");
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

// 정해 둔 사용량을 내는 가짜 공급자와 자식 목록으로 서비스를 만든다.
function fakeService(h: ReturnType<typeof harness>, provider: Provider, childId: string): { service: SubagentUsageService; parses: () => number } {
  const file = path.join(h.root, "child.jsonl");
  fs.writeFileSync(file, "x");
  let count = 0;
  const parseHistoryFile = (): HistorySession => {
    count += 1;
    return { provider, sessionId: childId, cwd: h.root, title: "자식", historyFile: file, createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", messages: [],
      tokenEvents: [{ key: `${provider}:1`, occurredAt: "2026-12-20T00:00:00.000Z", inputTokens: 100, cachedInputTokens: 40, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 105 }] };
  };
  const service = new SubagentUsageService(h.database, { transcriptsForChat: () => [{ sessionId: childId, file }] }, [{ id: provider, parseHistoryFile } as unknown as ProviderAdapter], h.ledger);
  return { service, parses: () => count };
}

describe("서브에이전트 사용량 합산 (#238)", () => {
  it("명령으로 띄운 Claude 서브에이전트도 원래 채팅에 합치고 5분 캐시 단가로 계산한다", () => {
    const h = harness();
    const adapters = [new ClaudeAdapter("", {})];
    const native = new NativeSubagentService(adapters, { homeDir: h.root });
    const service = new SubagentUsageService(h.database, native, adapters, h.ledger);
    writeClaudeChild(h.root, 1);
    expect(service.recordChat(h.chat())).toBe(1);
    const once = totals(h.database);
    expect(once.rows).toHaveLength(1);
    expect(once.rows[0]).toMatchObject({ label: "부모", totalTokens: 1_000_000 });
    // Opus 5.6의 5분 캐시 쓰기는 백만 토큰에 $5, 1시간은 $8이다.
    expect(once.summary.cost).toBeCloseTo(5);
    // 서브에이전트 창에서도 대화가 보인다.
    expect(native.readDetail(h.chat(), "claude:abc")?.messages.some((message) => message.content.includes("답 0"))).toBe(true);
  });

  it.each(["claude", "codex", "antigravity"] as Provider[])("%s: 파일이 그대로면 다시 읽지 않고, 늘어도 같은 응답은 한 번만 센다", (provider) => {
    const h = harness(provider);
    const { service, parses } = fakeService(h, provider, "child-1");
    service.recordChat(h.chat());
    service.recordChat(h.chat());
    expect(parses()).toBe(1);
    fs.appendFileSync(path.join(h.root, "child.jsonl"), "더");
    service.recordChat(h.chat());
    expect(parses()).toBe(2);
    expect(totals(h.database).summary).toMatchObject({ messageCount: 1, chatCount: 1, totalTokens: 105 });
  });

  it("Grok은 부모 턴에 자식 몫이 이미 들어 있어 더하지 않는다", () => {
    const h = harness("grok");
    expect(fakeService(h, "grok", "child-1").service.recordChat(h.chat())).toBe(0);
    expect(totals(h.database).summary.messageCount).toBe(0);
  });

  it("이미 자기 이름으로 집계된 대화는 두 번 세지 않고, 부모의 옛 기록도 지우지 않는다", () => {
    const h = harness("codex");
    const insert = h.database.prepare("INSERT INTO token_usage_events(provider, session_id, message_id, occurred_at, chat_id, chat_title, project_name, total_tokens, input_tokens) VALUES ('codex', ?, ?, '2026-12-20T00:00:00.000Z', 1, '부모', '프로젝트', 7, 7)");
    insert.run(PARENT, "옛-메시지-키");
    fakeService(h, "codex", "child-2").service.recordChat(h.chat());
    expect(totals(h.database).summary.totalTokens).toBe(112);
    insert.run("child-1", "codex:1");
    expect(fakeService(h, "codex", "child-1").service.recordChat(h.chat())).toBe(0);
  });

  it("지난 채팅은 한 번만 훑고 재시작해도 이어간다", () => {
    const h = harness("codex");
    const first = fakeService(h, "codex", "child-1");
    expect(first.service.backfillNext()).toBe(true);
    expect(first.service.backfillNext()).toBe(false);
    const again = fakeService(h, "codex", "child-1");
    expect(again.service.backfillNext()).toBe(false);
    expect(again.parses()).toBe(0);
  });
});
