import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_SKILL_NAMES } from "../src/server/services/agent-skill-installer";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { installProjectAgentSkills } from "../src/server/services/agent-skill-installer";
import type { HistoryCache } from "../src/server/services/history-cache";
import type { SessionManager } from "../src/server/services/session-manager";
import { WINDOWS } from "./support/platform";
import { agentSocketPath } from "../src/server/core/agent-socket";

const temporaryRoots: string[] = [];

// 테스트용 프로젝트·데이터 경로를 만들고 종료 시 정리 목록에 넣는다.
function createRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

// 실제 스키마가 적용된 임시 데이터베이스를 연다.
function createDatabase(dataDir: string): AppDatabase {
  return openDatabase({
    rootDir: dataDir,
    dataDir,
    homeDir: dataDir,
    host: "127.0.0.1",
    port: 0,
    publicUrl: "",
    allowedRoots: ["/"],
    sessionTtlHours: 1,
    runtimeEnabled: false,
    slack: {},
    ntfy: { serverUrl: "https://ntfy.sh" },
  });
}

// Unix 소켓으로 브리지 요청 한 건을 보내 구조화 응답을 받는다.
async function socketCall(socketPath: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const socket = net.createConnection(socketPath);
  socket.setEncoding("utf8");
  await once(socket, "connect");
  socket.write(`${JSON.stringify({ id: "test", method, params })}\n`);
  const [chunk] = await once(socket, "data") as [string];
  socket.end();
  return JSON.parse(chunk.trim()) as Record<string, unknown>;
}

// 한도를 화면에만 알리는 Grok·agy의 결과는 끝을 본 뒤 5초가 지나야 정해진다(#400). 그만큼 지난 것으로 한다.
function screenChecked(database: AppDatabase): void {
  database.prepare("UPDATE turn_results SET seen_at = '2000-01-01T00:00:00.000Z'").run();
}

// 끝을 처음 본 때와 화면을 확인할 시간이 지난 때에 한 번씩 확인하고, 끝낸 위임의 수를 돌려준다.
async function settleChecked(bridge: AgentBridge, database: AppDatabase): Promise<number> {
  const first = await bridge.settleOpenDelegations(); screenChecked(database);
  return first + await bridge.settleOpenDelegations();
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// 위임이 끝난 뒤 자식 세션을 건드리지 않는지 가짜 SessionManager로 검증한다.
async function runDelegationCompletion(options: {
  origin: "user" | "delegation";
}): Promise<{
  completed: { delegation: { status: string }; result: { response: string } };
  stopped: number[];
  database: AppDatabase;
}> {
  const dataDir = createRoot("web-agent-manager-bridge-stop-data-");
  const projectPath = createRoot("web-agent-manager-bridge-stop-project-");
  const database = createDatabase(dataDir);
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
  database.prepare(`
    INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
    VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0, 'user')
  `).run();
  database.prepare(`
    INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
    VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식 작업', 'claude.jsonl', 0, ?)
  `).run(options.origin);
  const stopped: number[] = [];
  const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
  const bridge = new AgentBridge({
    database,
    adapters: [
      { id: "codex", displayLabel: "Codex" },
      { id: "claude", displayLabel: "Claude" },
    ] as unknown as ProviderAdapter[],
    historyCache: {
      get: () => ({ messages, turnEndedAt: null }),
    } as unknown as HistoryCache,
    sessions: {
      start: () => undefined,
      sendPrompt: async (_chatId: number, text: string) => {
        messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T09:00:00.000Z" });
        messages.push({
          id: "assistant-1",
          role: "assistant",
          kind: "turn_end",
          content: "자식 작업이 끝났습니다.",
          createdAt: "2026-08-21T09:00:01.000Z",
        });
        return text;
      },
      stop: async (chatId: number) => {
        stopped.push(chatId);
      },
    } as unknown as Pick<SessionManager, "start" | "sendPrompt" | "stop">,
    socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
  });
  const completed = await bridge.execute({
    method: "delegation.send_wait",
    params: {
      sourceChatId: 1,
      targetChatId: 2,
      prompt: "자식 채팅에서 이어서 처리하세요.",
      idempotencyKey: `stop-${options.origin}`,
      timeoutSeconds: 2,
    },
  }) as { delegation: { status: string }; result: { response: string } };
  return { completed, stopped, database };
}

describe("로컬 에이전트 브리지", () => {
  it("채팅 번호의 문맥을 읽고 동일 키 작업 전달을 한 번만 전송한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-data-");
    const projectPath = createRoot("web-agent-manager-bridge-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, provider_session_id, tmux_name, status, title, history_file, busy)
      VALUES (160, 1, 'codex', 'codex-session', 'web_agent_manager_chat_160', 'running', '원본 작업', 'codex.jsonl', 1)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, provider_session_id, tmux_name, status, title, history_file, busy)
      VALUES (163, 1, 'claude', 'claude-session', 'web_agent_manager_chat_163', 'running', '마무리 작업', 'claude.jsonl', 0)
    `).run();
    const sent: Array<{ chatId: number; text: string }> = [];
    const sessions = {
      start: () => undefined,
      sendPrompt: async (chatId: number, text: string) => { sent.push({ chatId, text }); },
    } as unknown as Pick<SessionManager, "start" | "sendPrompt">;
    const historyCache = {
      get: (_adapter: ProviderAdapter, file: string) => ({
        messages: file.startsWith("codex")
          ? [{ id: "m1", role: "assistant", kind: "message", content: "보안 검증까지 완료", createdAt: "2026-07-31T00:00:00Z" }]
          : [],
      }),
    } as unknown as HistoryCache;
    const adapters = [
      { id: "codex", displayLabel: "Codex" },
      { id: "claude", displayLabel: "Claude" },
    ] as unknown as ProviderAdapter[];
    const bridge = new AgentBridge({
      database,
      adapters,
      historyCache,
      sessions,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const context = await bridge.execute({ method: "context.get", params: { chatId: 160 } }) as {
      chat: { id: number; busy: boolean };
      messages: Array<{ content: string }>;
    };
    const first = await bridge.execute({
      method: "delegation.send",
      params: {
        sourceChatId: 160,
        targetChatId: 163,
        prompt: "#160의 남은 작업을 마무리하세요.",
        idempotencyKey: "160-to-163",
      },
    }) as { delegation: { id: string; status: string } };
    const duplicate = await bridge.execute({
      method: "delegation.send",
      params: {
        sourceChatId: 160,
        targetChatId: 163,
        prompt: "#160의 남은 작업을 마무리하세요.",
        idempotencyKey: "160-to-163",
      },
    }) as { duplicate: boolean };
    const circular = bridge.execute({
      method: "delegation.send",
      params: {
        sourceChatId: 163,
        targetChatId: 160,
        parentDelegationId: first.delegation.id,
        prompt: "원본 채팅으로 다시 넘깁니다.",
        idempotencyKey: "163-back-to-160",
      },
    });

    expect(context.chat).toMatchObject({ id: 160, busy: true });
    expect(context.messages[0]?.content).toBe("보안 검증까지 완료");
    expect(first.delegation.status).toBe("sent");
    expect(duplicate.duplicate).toBe(true);
    await expect(circular).rejects.toThrow("조상 채팅으로 작업을 다시 전달할 수 없습니다.");
    expect(sent).toEqual([{ chatId: 163, text: expect.stringMatching(/^#160의 남은 작업을 마무리하세요\.\n\n---\n\[WAM 위임 안내\]/) }]);
    database.close();
  });

  // #230: 다른 AI가 결과를 기다리며 연결을 물고 있으면 서버가 꺼지지 못하고 강제 종료됐다.
  it("결과를 기다리는 연결이 남아 있어도 바로 닫힌다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-close-");
    const database = openDatabase({ rootDir: dataDir, dataDir } as never);
    const socketPath = agentSocketPath(dataDir);
    const bridge = new AgentBridge({ database, adapters: [], historyCache: {} as HistoryCache, sessions: {} as SessionManager, socketPath });
    await bridge.start();
    const waiting = net.createConnection(socketPath);
    waiting.on("error", () => undefined);
    await once(waiting, "connect");
    const closed = once(waiting, "close");
    const startedAt = Date.now();
    await bridge.close();
    await closed;
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(fs.existsSync(socketPath)).toBe(false);
    database.close();
  });

  it("부모 ID가 없어도 A→B 다음 B→A 순환 위임을 거부한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-cycle-data-");
    const projectPath = createRoot("web-agent-manager-bridge-cycle-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', 'A')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', 'B')
    `).run();
    const sent: Array<{ chatId: number; text: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {} as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (chatId: number, text: string) => { sent.push({ chatId, text }); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const first = await bridge.execute({
      method: "delegation.send",
      params: { sourceChatId: 1, targetChatId: 2, prompt: "A에서 B로", idempotencyKey: "a-to-b" },
    }) as { delegation: { status: string; depth: number } };
    const circular = bridge.execute({
      method: "delegation.send",
      params: { sourceChatId: 2, targetChatId: 1, prompt: "B에서 A로", idempotencyKey: "b-to-a" },
    });

    expect(first.delegation.status).toBe("sent");
    expect(first.delegation.depth).toBe(0);
    await expect(circular).rejects.toThrow("조상 채팅으로 작업을 다시 전달할 수 없습니다.");
    expect(sent).toEqual([{ chatId: 2, text: expect.stringMatching(/^A에서 B로\n\n---\n\[WAM 위임 안내\]/) }]);
    database.close();
  });

  it("부모 ID가 없어도 기존 위임 체인 깊이를 계산해 4단계를 넘기면 거부한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-depth-data-");
    const projectPath = createRoot("web-agent-manager-bridge-depth-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    for (let id = 1; id <= 7; id += 1) {
      database.prepare(`
        INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
        VALUES (?, 1, 'codex', 'web_agent_manager_chat_' || ?, 'running', '채팅 ' || ?)
      `).run(id, id, id);
    }
    const bridge = new AgentBridge({
      database,
      adapters: [{ id: "codex", displayLabel: "Codex" }] as unknown as ProviderAdapter[],
      historyCache: {} as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async () => undefined,
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    for (let hop = 0; hop < 5; hop += 1) {
      const result = await bridge.execute({
        method: "delegation.send",
        params: {
          sourceChatId: hop + 1,
          targetChatId: hop + 2,
          prompt: `${hop}단계`,
          idempotencyKey: `depth-${hop}`,
        },
      }) as { delegation: { depth: number; status: string } };
      expect(result.delegation.status).toBe("sent");
      expect(result.delegation.depth).toBe(hop);
    }
    await expect(bridge.execute({
      method: "delegation.send",
      params: { sourceChatId: 6, targetChatId: 7, prompt: "5단계 초과", idempotencyKey: "depth-5" },
    })).rejects.toThrow("작업 전달 깊이는 4단계까지 허용합니다.");
    database.close();
  });

  it("createNew 위임은 같은 공급자의 기존 채팅 대신 새 자식 채팅을 만든다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-data-");
    const projectPath = createRoot("web-agent-manager-bridge-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '기존 Claude 채팅')
    `).run();
    const started: number[] = [];
    const sent: Array<{ chatId: number; text: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {} as HistoryCache,
      sessions: {
        start: (chatId: number) => { started.push(chatId); },
        sendPrompt: async (chatId: number, text: string) => { sent.push({ chatId, text }); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const result = await bridge.execute({
      method: "delegation.send",
      params: {
        sourceChatId: 1,
        projectId: 1,
        provider: "claude",
        prompt: "별도 세션에서 검증하세요.",
        idempotencyKey: "new-claude-child",
        createNew: true,
      },
    }) as { delegation: { target_chat_id: number; status: string } };

    expect(result.delegation).toMatchObject({ status: "sent" });
    expect(result.delegation.target_chat_id).not.toBe(2);
    expect(started).toEqual([result.delegation.target_chat_id]);
    expect(sent).toEqual([{ chatId: result.delegation.target_chat_id, text: expect.stringMatching(/^별도 세션에서 검증하세요\.\n\n---\n\[WAM 위임 안내\]/) }]);
    expect((database.prepare("SELECT origin FROM chats WHERE id = ?").get(result.delegation.target_chat_id) as { origin: string }).origin).toBe("delegation");
    expect((database.prepare("SELECT origin FROM chats WHERE id = 2").get() as { origin: string }).origin).toBe("user");
    database.close();
  });

  // 사용자가 정한 모델로 토론을 맡기려 했지만 위임 도구에 모델 옵션이 없어 기본 모델로만 시작했다(#169).
  it("새 자식 채팅은 목록에 있는 모델·추론 강도로 시작하고, 없는 모델과 기존 채팅 지정은 거부한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-data-");
    const projectPath = createRoot("web-agent-manager-bridge-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (1, 1, 'claude', 'web_agent_manager_chat_1', 'running', '부모 작업'), (2, 1, 'codex', 'web_agent_manager_chat_2', 'running', '기존 Codex')
    `).run();
    const launches: Array<{ chatId: number; model: string; effort: string | null }> = [];
    const started: number[] = [];
    const codexOptions = {
      provider: "codex" as const, currentModel: "gpt-6-astra", currentEffort: "xhigh",
      models: [{ index: 1, id: "gpt-6.1-sol", label: "gpt-6.1-sol" }, { index: 2, id: "gpt-6-astra", label: "gpt-6-astra" }],
      efforts: [{ index: 1, id: "high", label: "High" }, { index: 2, id: "xhigh", label: "Extra high" }],
    };
    const bridge = new AgentBridge({
      database,
      adapters: [{ id: "codex", displayLabel: "Codex" }, { id: "claude", displayLabel: "Claude" }] as unknown as ProviderAdapter[],
      historyCache: {} as HistoryCache,
      sessions: {
        start: (chatId: number) => { started.push(chatId); },
        sendPrompt: async () => undefined,
        setLaunchModel: (chatId: number, launch: { model: string; effort: string | null }) => { launches.push({ chatId, ...launch }); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt" | "setLaunchModel">,
      modelOptions: (provider) => provider === "codex" ? codexOptions : null,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const listed = await bridge.execute({ method: "models.list", params: { provider: "codex" } }) as { providers: Array<{ models: Array<{ id: string }>; currentModel: string }> };
    expect(listed.providers[0].models.map((item) => item.id)).toEqual(["gpt-6.1-sol", "gpt-6-astra"]);
    expect(listed.providers[0].currentModel).toBe("gpt-6-astra");

    const result = await bridge.execute({ method: "delegation.send", params: {
      sourceChatId: 1, projectId: 1, provider: "codex", createNew: true, model: "gpt-6.1-sol", effort: "high",
      prompt: "이직 계획을 토론하세요.", idempotencyKey: "debate-sol",
    } }) as { delegation: { target_chat_id: number } };
    const child = result.delegation.target_chat_id;
    expect(launches).toEqual([{ chatId: child, model: "gpt-6.1-sol", effort: "high" }]);
    expect(started).toEqual([child]);
    expect((database.prepare("SELECT model FROM chats WHERE id = ?").get(child) as { model: string }).model).toBe("gpt-6.1-sol high");

    await expect(bridge.execute({ method: "delegation.send", params: {
      projectId: 1, provider: "codex", createNew: true, model: "gpt-5.6-sol", prompt: "x", idempotencyKey: "bad-model",
    } })).rejects.toThrow(/쓸 수 없는 모델.*gpt-6\.1-sol, gpt-6-astra/);
    await expect(bridge.execute({ method: "delegation.send", params: {
      targetChatId: 2, model: "gpt-6.1-sol", prompt: "x", idempotencyKey: "existing-model",
    } })).rejects.toThrow(/새 자식 채팅/);
    await expect(bridge.execute({ method: "delegation.send", params: {
      projectId: 1, provider: "codex", createNew: true, effort: "high", prompt: "x", idempotencyKey: "effort-only",
    } })).rejects.toThrow(/모델\(model\)과 함께/);
    expect(launches).toHaveLength(1);
    database.close();
  });

  it("Grok 채팅에도 위임하고 등록되지 않은 공급자는 거부한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-grok-data-");
    const projectPath = createRoot("web-agent-manager-bridge-grok-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (1, 1, 'claude', 'web_agent_manager_chat_1', 'running', '부모 작업')
    `).run();
    const started: number[] = [];
    const sent: Array<{ chatId: number; text: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
        { id: "grok", displayLabel: "Grok" },
      ] as unknown as ProviderAdapter[],
      historyCache: {} as HistoryCache,
      sessions: {
        start: (chatId: number) => { started.push(chatId); },
        sendPrompt: async (chatId: number, text: string) => { sent.push({ chatId, text }); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const result = await bridge.execute({
      method: "delegation.send",
      params: {
        sourceChatId: 1,
        projectId: 1,
        provider: "grok",
        prompt: "Grok에서 독립 구현하세요.",
        idempotencyKey: "new-grok-child",
        createNew: true,
      },
    }) as { delegation: { target_chat_id: number; status: string } };

    expect(result.delegation).toMatchObject({ status: "sent" });
    expect(started).toEqual([result.delegation.target_chat_id]);
    expect(sent).toEqual([{ chatId: result.delegation.target_chat_id, text: expect.stringMatching(/^Grok에서 독립 구현하세요\.\n\n---\n\[WAM 위임 안내\]/) }]);
    const targetProvider = database.prepare("SELECT provider FROM chats WHERE id = ?")
      .get(result.delegation.target_chat_id) as { provider: string };
    expect(targetProvider.provider).toBe("grok");

    await expect(bridge.execute({
      method: "delegation.send",
      params: { projectId: 1, provider: "gemini", prompt: "지원하지 않는 공급자", idempotencyKey: "unsupported" },
    })).rejects.toThrow(/codex 또는 claude 또는 grok/);
    database.close();
  });

  it("장문 첨부로 바뀐 실제 전달 문구 뒤의 완료 응답을 회수한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-wait-data-");
    const projectPath = createRoot("web-agent-manager-bridge-wait-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식 작업', 'claude.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    let turnEndedAt: string | null = null;
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          const delivered = `긴 메시지 원문을 첨부 파일에서 읽으세요.\n[첨부: .uploads/${text.length}.txt]`;
          // 답을 마친 뒤 한도 안내가 덧붙는지 3초를 보므로(#400), 이미 그만큼 지난 기록으로 만든다.
          const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
          messages.push({ id: "user-1", role: "user", kind: "message", content: delivered, createdAt: ago(5_000) });
          database.prepare("UPDATE chats SET busy = 1 WHERE id = 2").run();
          setTimeout(() => {
            turnEndedAt = ago(4_000);
            messages.push({ id: "assistant-1", role: "assistant", kind: "message", content: "검증 결과: 수정안이 안전합니다.", createdAt: turnEndedAt });
            database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          }, 30);
          return delivered;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const completed = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: `독립적으로 검증하고 결과를 보고하세요.\n${"긴 위임 문맥입니다. ".repeat(80)}`,
        idempotencyKey: "wait-for-child-result",
        timeoutSeconds: 2,
      },
    }) as { delegation: { status: string; completed_at: string }; result: { response: string } };

    expect(completed.delegation.status).toBe("completed");
    expect(completed.delegation.completed_at).toBeTruthy();
    expect(completed.result.response).toBe("검증 결과: 수정안이 안전합니다.");
    const stored = database.prepare("SELECT history_prompt, result_json, completed_at FROM delegations WHERE idempotency_key = ?").get("wait-for-child-result") as { history_prompt: string; result_json: string; completed_at: string };
    expect(stored.history_prompt).toContain("[첨부:");
    expect(JSON.parse(stored.result_json)).toMatchObject({ response: "검증 결과: 수정안이 안전합니다." });
    expect(stored.completed_at).toBeTruthy();
    database.close();
  });

  it.each(["claude", "codex", "grok", "antigravity"])("%s 자식이 서브 에이전트를 기다리며 남긴 중간 보고를 결과로 받지 않는다 (#263)", async (provider) => {
    const dataDir = createRoot("web-agent-manager-bridge-sub-data-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("web-agent-manager-bridge-sub-project-"));
    for (const [id, name] of [[1, "codex"], [2, provider]]) {
      database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, ?, ?, 'running', 't', ?, 0)").run(id, name, `c${id}`, `${id}.jsonl`);
    }
    // Claude는 턴의 끝을 메시지로, 나머지는 끝난 시각으로 남긴다.
    const messages: Array<Record<string, string>> = [];
    const child = { messages, turnEndedAt: null as string | null, backgroundTasks: [] as Array<{ id: string; startedAt: string }>, backgroundEndedAt: null as string | null, backgroundCommands: [] as Array<{ id: string; label: string; startedAt: string }> };
    const at = (ago: number): string => new Date(Date.now() - ago).toISOString();
    const say = (content: string, ago: number): void => { messages.push({ id: `a${messages.length}`, role: "assistant", kind: provider === "claude" ? "turn_end" : "text", content, createdAt: at(ago) }); if (provider !== "claude") child.turnEndedAt = at(ago); };
    const bridge = new AgentBridge({
      database, adapters: ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, displayLabel: id })) as unknown as ProviderAdapter[],
      historyCache: { get: (_adapter: unknown, file: string) => file === "2.jsonl" ? child : { messages: [], turnEndedAt: null } } as unknown as HistoryCache,
      sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => {
        messages.push({ id: "u1", role: "user", kind: "message", content: text, createdAt: at(50_000) });
        database.prepare("UPDATE delegations SET created_at = datetime('now', '-50 seconds') WHERE status = 'pending'").run();
        child.backgroundTasks.push({ id: "sub", startedAt: at(40_000) }); say("서브 에이전트의 결과를 기다리겠습니다.", 30_000);
        return text;
      } } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });
    const sent = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "취약점을 확인하세요.", idempotencyKey: `sub-${provider}` } }) as { delegation: { id: string } };
    const status = () => database.prepare("SELECT completed_at FROM delegations WHERE id = ?").get(sent.delegation.id) as { completed_at: string | null };
    await settleChecked(bridge, database); expect(status().completed_at).toBeNull();
    // 결과를 막 받아 다음 턴을 시작하기 전과, 이어서 답하는 동안에도 기다린다.
    child.backgroundTasks = []; child.backgroundEndedAt = at(1_000);
    await settleChecked(bridge, database); expect(status().completed_at).toBeNull();
    child.backgroundEndedAt = at(20_000); database.prepare("UPDATE chats SET busy = 1 WHERE id = 2").run();
    await settleChecked(bridge, database); expect(status().completed_at).toBeNull();
    // Grok과 agy는 화면에서 한도를 찾을 5초가 지난 답만 결과로 받는다(#316).
    // 뒤에서 도는 명령은 기다리지 않고, 이번 작업에서 띄운 것만 결과에 적는다(#351).
    child.backgroundCommands = [{ id: "dev", label: "npm run dev", startedAt: at(90_000) }, { id: "test", label: "npm test", startedAt: at(20_000) }];
    say("최종: 문제 없습니다.", 6_000); database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
    await settleChecked(bridge, database); expect(status().completed_at).toBeTruthy();
    const { result_json: result } = database.prepare("SELECT result_json FROM delegations WHERE id = ?").get(sent.delegation.id) as { result_json: string };
    expect(JSON.parse(result)).toMatchObject({ response: "최종: 문제 없습니다.", stillRunning: ["npm test"] });
    database.close();
  });

  // Codex는 턴이 끝난 뒤에 도는 명령을 기록에 남기지 않는다.
  it.each(["claude", "grok", "antigravity"])("%s 자식이 뒤에서 도는 명령을 기다리며 남긴 중간 보고를 나눠 맡긴 작업의 결과로 받지 않는다 (#359)", async (provider) => {
    const dataDir = createRoot("web-agent-manager-bridge-command-data-"); const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("web-agent-manager-bridge-command-project-"));
    for (const [id, name] of [[1, "codex"], [2, provider]]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, ?, ?, 'running', 't', ?, 0)").run(id, name, `c${id}`, `${id}.jsonl`);
    const at = (ago: number): string => new Date(Date.now() - ago).toISOString();
    const child = { messages: [] as Array<Record<string, string>>, turnEndedAt: null as string | null, backgroundCommands: [] as Array<{ id: string; label: string; startedAt: string }>, backgroundEnds: {} as Record<string, string> };
    const say = (content: string, ago: number): void => { child.messages.push({ id: `a${child.messages.length}`, role: "assistant", kind: provider === "claude" ? "turn_end" : "text", content, createdAt: at(ago) }); if (provider !== "claude") child.turnEndedAt = at(ago); };
    const bridge = new AgentBridge({
      database, adapters: ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, displayLabel: id })) as unknown as ProviderAdapter[],
      historyCache: { get: (_adapter: unknown, file: string) => file === "2.jsonl" ? child : { messages: [], turnEndedAt: null } } as unknown as HistoryCache,
      sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => {
        child.messages.push({ id: `u${child.messages.length}`, role: "user", kind: "message", content: text, createdAt: at(provider === "grok" ? 0 : 60_000) }); // Grok 기록에는 시각이 없어 읽은 때가 들어온다.
        database.prepare("UPDATE delegations SET created_at = datetime('now', '-70 seconds') WHERE status = 'pending'").run();
        child.backgroundCommands = [{ id: "test", label: "npm test", startedAt: at(50_000) }]; say("시험을 돌려 두고 결과를 기다립니다.", 40_000);
        return text;
      } } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });
    // 메인이 나눠 맡긴 작업과 같은 모양의 요청. 사람이 볼 답이면(noQuestions 없음) 기다리지 않는다.
    const send = async (key: string, noQuestions: boolean): Promise<string> => (await bridge.receiveExternal({ targetChatId: 2, prompt: `고쳐 주세요 ${key}`, idempotencyKey: key, parentLabel: "메인", depth: 1, noQuestions }) as { delegation: { id: string } }).delegation.id;
    const view = async (id: string) => (await bridge.externalStatus(id), screenChecked(database), await bridge.externalStatus(id)) as { delegation: { completed_at: string | null; attention: string | null }; result: { response: string } | null };
    expect((await view(await send("direct", false))).result).toMatchObject({ response: "시험을 돌려 두고 결과를 기다립니다.", stillRunning: ["npm test"] });

    const id = await send("auto", true);
    expect((await view(id)).delegation).toMatchObject({ completed_at: null, attention: "subagents" });
    // 명령이 막 끝나 이어서 답하기 전과 답하는 동안에도 기다린다.
    child.backgroundCommands = []; child.backgroundEnds = { test: at(1_000) }; expect((await view(id)).result).toBeNull();
    child.backgroundEnds = { test: at(20_000) }; database.prepare("UPDATE chats SET busy = 1 WHERE id = 2").run(); expect((await view(id)).result).toBeNull();
    say("최종: 시험을 통과했습니다.", 6_000); database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
    expect((await view(id)).result).toMatchObject({ response: "최종: 시험을 통과했습니다." });

    // 이어서 시킨 요청에는 자동 표시가 없어도 같은 채팅이면 따른다. 끝나지 않는 명령은 10분만 기다린다.
    const next = await send("follow", false); expect((await view(next)).result).toBeNull();
    database.prepare("UPDATE delegations SET created_at = datetime('now', '-13 minutes') WHERE id = ?").run(next);
    child.messages.at(-1)!.createdAt = at(11 * 60_000); child.messages.at(-2)!.createdAt = at(12 * 60_000); child.backgroundCommands[0].startedAt = at(11.5 * 60_000); if (provider !== "claude") child.turnEndedAt = at(11 * 60_000);
    expect((await view(next)).result).toMatchObject({ stillRunning: ["npm test"] });
    database.close();
  });

  it.each(["claude", "codex", "grok", "antigravity"])("%s 자식이 다른 컴퓨터의 시험을 시작하고 남긴 중간 보고를 결과로 받지 않는다 (#306)", async (provider) => {
    const dataDir = createRoot("web-agent-manager-bridge-test-data-"); const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("web-agent-manager-bridge-test-project-"));
    for (const [id, name] of [[1, "codex"], [2, provider]]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, ?, ?, 'running', 't', ?, 0)").run(id, name, `c${id}`, `${id}.jsonl`);
    const at = (ago: number): string => new Date(Date.now() - ago).toISOString();
    const child: { messages: Array<Record<string, string>>; turnEndedAt?: string } = { messages: [] };
    // 실제 어댑터처럼 Claude에는 turnEndedAt이 아예 없다.
    const say = (content: string, ago: number): void => { child.messages.push({ id: `a${child.messages.length}`, role: "assistant", kind: provider === "claude" ? "turn_end" : "text", content, createdAt: at(ago) }); if (provider !== "claude") child.turnEndedAt = at(ago); };
    const bridge = new AgentBridge({
      database, adapters: ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, displayLabel: id })) as unknown as ProviderAdapter[],
      historyCache: { get: (_adapter: unknown, file: string) => file === "2.jsonl" ? child : { messages: [], turnEndedAt: null } } as unknown as HistoryCache,
      sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => {
        child.messages.push({ id: "u1", role: "user", kind: "message", content: text, createdAt: at(50_000) }); say("시험을 시작했습니다.", 40_000);
        database.exec("INSERT INTO device_test_runs(id, batch_id, project_id, notify_chat_id, place, place_name, status, report_json, created_at) VALUES ('r', 'r', 1, 2, 'mac', '맥', 'running', '{}', '2026-01-01')");
        return text;
      } } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });
    await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "고치고 시험하세요.", idempotencyKey: `test-${provider}` } });
    expect(await bridge.settleOpenDelegations()).toBe(0);
    // 시험이 끝나 결과를 넣은 직후와, 결과를 읽고 고치는 동안
    database.exec("UPDATE device_test_runs SET status = 'failed'; INSERT INTO chat_prompt_queue(id, chat_id, text, status, idempotency_key, updated_at) VALUES ('q', 2, '결과', 'sent', 'device-tests:r', datetime('now', '-20 seconds'))");
    expect(await bridge.settleOpenDelegations()).toBe(0);
    database.exec("UPDATE chats SET busy = 1 WHERE id = 2; UPDATE chat_prompt_queue SET updated_at = datetime('now', '-10 minutes')"); child.messages.find((message) => message.role === "assistant")!.createdAt = at(11 * 60_000); if (provider !== "claude") child.turnEndedAt = at(11 * 60_000);
    child.messages[0].createdAt = at(12 * 60_000); expect(await bridge.settleOpenDelegations()).toBe(0);
    say("고쳐서 통과했습니다.", 6_000); database.exec("UPDATE chats SET busy = 0 WHERE id = 2");
    expect(await settleChecked(bridge, database)).toBe(1);
    expect(JSON.parse((database.prepare("SELECT result_json FROM delegations").get() as { result_json: string }).result_json).response).toBe("고쳐서 통과했습니다.");
    database.close();
  });

  it("서브 에이전트의 끝 기록이 빠졌거나 이어서 답하지 않으면 받은 답으로 끝낸다 (#263)", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-sub2-data-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("web-agent-manager-bridge-sub2-project-"));
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file) VALUES (1, 1, 'codex', 'c1', 'running', 't', '1.jsonl'), (2, 1, 'antigravity', 'c2', 'running', 't', '2.jsonl')").run();
    let working: boolean | null = true; const at = (ago: number): string => new Date(Date.now() - ago).toISOString();
    const child = { messages: [] as Array<Record<string, string>>, turnEndedAt: null as string | null, backgroundTasks: [{ id: "sub", startedAt: at(1_000) }], backgroundEndedAt: null as string | null };
    const bridge = new AgentBridge({
      database, adapters: [{ id: "codex", displayLabel: "Codex" }, { id: "antigravity", displayLabel: "agy", hasRunningBackgroundWork: () => working }] as unknown as ProviderAdapter[],
      historyCache: { get: () => child } as unknown as HistoryCache,
      sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => {
        child.messages.push({ id: "u", role: "user", kind: "message", content: text, createdAt: at(7_000) }, { id: "a", role: "assistant", kind: "text", content: "끝", createdAt: at(6_000) }); child.turnEndedAt = at(6_000);
        database.prepare("UPDATE delegations SET created_at = datetime('now', '-8 seconds') WHERE status = 'pending'").run(); return text;
      } } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });
    await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "확인하세요.", idempotencyKey: "sub-lost" } });
    expect(await settleChecked(bridge, database)).toBe(0);
    working = false; expect(await bridge.settleOpenDelegations()).toBe(1);
    database.close();
  });

  // #100: 입력창에 남아 있던 글 뒤에 요청이 붙어 전송되면 기록이 요청과 달라 완료를 끝내 알아채지 못했다.
  it("앞에 다른 글이 붙어 기록된 요청도 끝이 같으면 완료하고, 짧은 요청은 정확히 같을 때만 인정한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-prefix-data-");
    const projectPath = createRoot("web-agent-manager-bridge-prefix-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'codex', 'web_agent_manager_chat_2', 'running', '자식 작업', 'codex.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    let turnEndedAt: string | null = null;
    const bridge = new AgentBridge({
      database,
      adapters: [{ id: "codex", displayLabel: "Codex" }] as unknown as ProviderAdapter[],
      historyCache: { get: () => ({ messages, turnEndedAt }) } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          const at = new Date(Date.now() + messages.length).toISOString();
          messages.push({ id: `user-${messages.length}`, role: "user", kind: "message", content: `[첨부: .web-agent-${text}`, createdAt: at });
          messages.push({ id: `assistant-${messages.length}`, role: "assistant", kind: "message", content: "답변", createdAt: at });
          turnEndedAt = new Date(Date.now() + messages.length).toISOString();
          return text;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });
    const send = (prompt: string, idempotencyKey: string) => bridge.execute({
      method: "delegation.send_wait", params: { targetChatId: 2, prompt, idempotencyKey, timeoutSeconds: 1 },
    }) as Promise<{ delegation: { status: string } }>;

    expect((await send("긴 요청입니다. ".repeat(10).trim(), "prefixed-long")).delegation.status).toBe("completed");
    expect((await send("네", "prefixed-short").catch(() => ({ delegation: { status: "timeout" } }))).delegation.status).not.toBe("completed");
    database.close();
  });

  it("전달 이후 assistant가 있고 busy가 0이어도 턴이 안 끝났으면 완료로 확정하지 않는다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-premature-data-");
    const projectPath = createRoot("web-agent-manager-bridge-premature-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'grok', 'web_agent_manager_chat_2', 'running', '자식 작업', 'grok.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "grok", displayLabel: "Grok" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt: null }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T04:00:00.000Z" });
          messages.push({
            id: "assistant-mid",
            role: "assistant",
            kind: "text",
            content: "관련 수정과 보고는 위에서 마무리했습니다.",
            createdAt: "2026-08-21T04:00:01.000Z",
          });
          database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          return text;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const waited = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "장문 작업을 이어서 처리하세요.",
        idempotencyKey: "premature-idle-result",
        timeoutSeconds: 1,
      },
    }) as { timedOut?: boolean; delegation: { status: string; completed_at: string | null }; result: { response?: string } | null };

    expect(waited.timedOut).toBe(true);
    expect(waited.delegation.status).not.toBe("completed");
    expect(waited.delegation.completed_at).toBeFalsy();
    expect(waited.result).toBeNull();
    const stored = database.prepare("SELECT result_json, completed_at FROM delegations WHERE idempotency_key = ?")
      .get("premature-idle-result") as { result_json: string | null; completed_at: string | null };
    expect(stored.result_json).toBeNull();
    expect(stored.completed_at).toBeNull();
    database.close();
  });

  // Grok 대화 압축으로 기록이 위임 시점보다 짧아져 프롬프트를 못 찾고, 도구 출력 전문이 결과에 들어가 31만 자가 됐다(실사용).
  it("대화 압축으로 기록이 줄어도 위임 결과를 찾고, 결과 메시지는 길이를 제한한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-compaction-data-");
    const projectPath = createRoot("web-agent-manager-bridge-compaction-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'claude', 'web_agent_manager_chat_1', 'running', '부모', 'claude.jsonl', 0),
             (2, 1, 'grok', 'web_agent_manager_chat_2', 'running', '자식', 'grok.jsonl', 0)
    `).run();
    let messages: Array<{ id: string; role: "user" | "assistant" | "tool"; kind: string; content: string; createdAt: string }> =
      Array.from({ length: 10 }, (_, index) => ({ id: `old-${index}`, role: index % 2 ? "assistant" as const : "user" as const, kind: "text", content: `예전 대화 ${index}`, createdAt: "2026-10-05T07:00:00.000Z" }));
    let turnEndedAt: string | null = "2026-10-05T07:00:30.000Z";
    const bridge = new AgentBridge({
      database,
      adapters: [{ id: "claude", displayLabel: "Claude" }, { id: "grok", displayLabel: "Grok" }] as unknown as ProviderAdapter[],
      historyCache: { get: () => ({ messages, turnEndedAt }) } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          // 전달 직후 압축이 일어나 앞선 대화가 요약 하나로 줄어든다.
          messages = [
            { id: "summary", role: "user", kind: "text", content: "이전 대화 요약", createdAt: "2026-10-05T07:24:52.000Z" },
            // Grok과 agy는 탭을 빈칸으로 바꿔 적는다(#246).
            { id: "prompt", role: "user", kind: "text", content: text.replaceAll("\t", "    "), createdAt: "2026-10-05T07:24:52.000Z" },
            { id: "tool", role: "tool", kind: "tool_result", content: "x".repeat(30_000), createdAt: "2026-10-05T07:25:00.000Z" },
            { id: "final", role: "assistant", kind: "text", content: "검토 결과: 합의 가능합니다.", createdAt: "2026-10-05T07:33:10.000Z" },
          ];
          turnEndedAt = "2026-10-05T07:33:11.000Z";
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });
    const sent = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "합의안을 검토하세요.\n\t- 첫째 항목", idempotencyKey: "compaction" } }) as { delegation: { id: string } }; await settleChecked(bridge, database);
    const done = await bridge.execute({ method: "delegation.wait", params: { delegationId: sent.delegation.id, timeoutSeconds: 2 } }) as { result: { response: string; messages: Array<{ content: string }> } };
    expect(done.result.response).toBe("검토 결과: 합의 가능합니다.");
    const tool = done.result.messages.find((message) => message.content.startsWith("xxx"))!;
    expect(tool.content.length).toBeLessThan(2_100);
    expect(tool.content).toContain("28,000자 생략");
    database.close();
  });

  it("도구 호출 전 중간 응답을 건너뛰고 턴이 끝난 뒤의 최종 응답을 회수한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-turn-end-data-");
    const projectPath = createRoot("web-agent-manager-bridge-turn-end-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'grok', 'web_agent_manager_chat_2', 'running', '자식 작업', 'grok.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    let turnEndedAt: string | null = null;
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "grok", displayLabel: "Grok" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T04:10:00.000Z" });
          messages.push({
            id: "assistant-mid",
            role: "assistant",
            kind: "text",
            content: "회귀 테스트는 통과했습니다. 전체 vitest를 돌리겠습니다.",
            createdAt: "2026-08-21T04:10:01.000Z",
          });
          database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          setTimeout(() => {
            messages.push({
              id: "assistant-final",
              role: "assistant",
              kind: "text",
              content: "재현·원인·수정·테스트를 담은 최종 보고입니다.",
              createdAt: "2026-08-21T04:10:08.000Z",
            });
            turnEndedAt = "2026-08-21T04:10:09.000Z";
          }, 40);
          return text;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const watching = setInterval(() => screenChecked(database), 50);
    const completed = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "장문 작업을 이어서 처리하고 최종 보고를 남기세요.",
        idempotencyKey: "wait-for-turn-end",
        timeoutSeconds: 2,
      },
    }) as { timedOut?: boolean; delegation: { status: string; completed_at: string }; result: { response: string } };
    clearInterval(watching);

    expect(completed.timedOut).toBeFalsy();
    expect(completed.delegation.status).toBe("completed");
    expect(completed.result.response).toBe("재현·원인·수정·테스트를 담은 최종 보고입니다.");
    const stored = database.prepare("SELECT result_json FROM delegations WHERE idempotency_key = ?")
      .get("wait-for-turn-end") as { result_json: string };
    expect(JSON.parse(stored.result_json)).toMatchObject({ response: "재현·원인·수정·테스트를 담은 최종 보고입니다." });
    database.close();
  });

  it("프롬프트 전에 끝난 턴의 종료 시각만으로는 새 위임을 완료하지 않는다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-stale-turn-data-");
    const projectPath = createRoot("web-agent-manager-bridge-stale-turn-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'codex', 'web_agent_manager_chat_2', 'running', '자식 작업', 'codex.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [
      { id: "old-user", role: "user", kind: "message", content: "이전 작업", createdAt: "2026-08-21T03:00:00.000Z" },
      { id: "old-assistant", role: "assistant", kind: "message", content: "이전 턴 완료", createdAt: "2026-08-21T03:00:01.000Z" },
    ];
    const bridge = new AgentBridge({
      database,
      adapters: [{ id: "codex", displayLabel: "Codex" }] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt: "2026-08-21T03:00:02.000Z" }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-new", role: "user", kind: "message", content: text, createdAt: "2026-08-21T04:00:00.000Z" });
          messages.push({
            id: "assistant-mid",
            role: "assistant",
            kind: "message",
            content: "테스트로 확인했습니다. turn_ended를 이미 본 뒤에는 파일이 안 바뀌면 busy가 복구되지 않습니다.",
            createdAt: "2026-08-21T04:00:01.000Z",
          });
          database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          return text;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const waited = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "새 작업을 이어서 하세요.",
        idempotencyKey: "stale-turn-end",
        timeoutSeconds: 1,
      },
    }) as { timedOut?: boolean; delegation: { status: string; completed_at: string | null }; result: { response?: string } | null };

    expect(waited.timedOut).toBe(true);
    expect(waited.delegation.completed_at).toBeFalsy();
    expect(waited.result).toBeNull();
    database.close();
  });

  it("세션 종료 시각이 없어도 프롬프트 이후 end_turn 응답이면 완료로 회수한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-claude-turn-data-");
    const projectPath = createRoot("web-agent-manager-bridge-claude-turn-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식 작업', 'claude.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt: null }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T05:00:00.000Z" });
          messages.push({
            id: "assistant-1",
            role: "assistant",
            kind: "turn_end",
            content: "Claude 턴이 끝났습니다.",
            createdAt: "2026-08-21T05:00:02.000Z",
          });
          database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          return text;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const completed = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "Claude에서 이어서 처리하세요.",
        idempotencyKey: "claude-turn-end",
        timeoutSeconds: 2,
      },
    }) as { delegation: { status: string }; result: { response: string } };

    expect(completed.delegation.status).toBe("completed");
    expect(completed.result.response).toBe("Claude 턴이 끝났습니다.");
    database.close();
  });

  it("전달 반환 전에 턴이 이미 끝났어도 완료 응답을 놓치지 않는다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-sync-turn-data-");
    const projectPath = createRoot("web-agent-manager-bridge-sync-turn-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'codex', 'web_agent_manager_chat_2', 'running', '자식 작업', 'codex.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    let turnEndedAt: string | null = null;
    const bridge = new AgentBridge({
      database,
      adapters: [{ id: "codex", displayLabel: "Codex" }] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "message", content: text, createdAt: "2026-08-21T07:00:00.000Z" });
          messages.push({
            id: "assistant-1",
            role: "assistant",
            kind: "message",
            content: "바로 끝난 최종 응답입니다.",
            createdAt: "2026-08-21T07:00:01.000Z",
          });
          turnEndedAt = "2026-08-21T07:00:02.000Z";
          database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          return text;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const completed = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "즉시 끝나는 작업을 전달합니다.",
        idempotencyKey: "sync-turn-end",
        timeoutSeconds: 2,
      },
    }) as { timedOut?: boolean; delegation: { status: string }; result: { response: string } };

    expect(completed.timedOut).toBeFalsy();
    expect(completed.delegation.status).toBe("completed");
    expect(completed.result.response).toBe("바로 끝난 최종 응답입니다.");
    database.close();
  });

  it("대상 채팅이 stopped로 끝나면 위임을 실패로 확정한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-stopped-data-");
    const projectPath = createRoot("web-agent-manager-bridge-stopped-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식 작업', 'claude.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt: null }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T06:00:00.000Z" });
          database.prepare("UPDATE chats SET busy = 0, status = 'stopped' WHERE id = 2").run();
          return text;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const failed = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "중단된 채팅에 전달합니다.",
        idempotencyKey: "stopped-target",
        timeoutSeconds: 2,
      },
    }) as { delegation: { status: string; error: string | null } };

    expect(failed.delegation.status).toBe("failed");
    expect(failed.delegation.error).toContain("stopped");
    database.close();
  });

  it("위임 전용 채팅이 완료돼도 이어서 시킬 수 있게 터미널을 닫지 않는다", async () => {
    const { completed, stopped, database } = await runDelegationCompletion({ origin: "delegation" });
    expect(completed.delegation.status).toBe("completed");
    expect(completed.result.response).toBe("자식 작업이 끝났습니다.");
    expect(stopped).toEqual([]);
    expect((database.prepare("SELECT id FROM chats WHERE id = 2").get() as { id: number }).id).toBe(2);
    database.close();
  });

  it("origin이 user인 채팅은 위임이 끝나도 자동 종료하지 않는다", async () => {
    const { completed, stopped, database } = await runDelegationCompletion({ origin: "user" });
    expect(completed.delegation.status).toBe("completed");
    expect(stopped).toEqual([]);
    database.close();
  });

  it("실패로 끝난 위임은 터미널을 자동 종료하지 않는다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-failed-keep-data-");
    const projectPath = createRoot("web-agent-manager-bridge-failed-keep-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0, 'user')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식 작업', 'claude.jsonl', 0, 'delegation')
    `).run();
    const stopped: number[] = [];
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt: null }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T08:00:00.000Z" });
          database.prepare("UPDATE chats SET busy = 0, status = 'error' WHERE id = 2").run();
          return text;
        },
        stop: async (chatId: number) => { stopped.push(chatId); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt" | "stop">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const failed = await bridge.execute({
      method: "delegation.send_wait",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "실패할 작업을 전달합니다.",
        idempotencyKey: "failed-keep-session",
        timeoutSeconds: 2,
      },
    }) as { delegation: { status: string; error: string | null } };

    expect(failed.delegation.status).toBe("failed");
    expect(failed.delegation.error).toContain("error");
    expect(stopped).toEqual([]);
    database.close();
  });

  it("아무도 결과를 묻지 않은 위임도 주기 확정으로 완료한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-settle-data-");
    const projectPath = createRoot("web-agent-manager-bridge-settle-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0, 'user')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식 작업', 'claude.jsonl', 0, 'delegation')
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    let turnEndedAt: string | null = null;
    const stopped: number[] = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T09:30:00.000Z" });
          messages.push({
            id: "assistant-1",
            role: "assistant",
            kind: "turn_end",
            content: "위임 작업이 끝났습니다.",
            createdAt: "2026-08-21T09:30:01.000Z",
          });
          turnEndedAt = "2026-08-21T09:30:02.000Z";
          database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          return text;
        },
        stop: async (chatId: number) => { stopped.push(chatId); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt" | "stop">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    await bridge.execute({
      method: "delegation.send",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "결과를 묻지 않는 작업을 전달합니다.",
        idempotencyKey: "fire-and-forget-settle",
      },
    });
    const before = database.prepare("SELECT completed_at FROM delegations WHERE idempotency_key = ?")
      .get("fire-and-forget-settle") as { completed_at: string | null };
    expect(before.completed_at).toBeNull();

    expect(await bridge.settleOpenDelegations()).toBe(1);
    const stored = database.prepare("SELECT result_json, completed_at FROM delegations WHERE idempotency_key = ?")
      .get("fire-and-forget-settle") as { result_json: string; completed_at: string };
    expect(stored.completed_at).toBeTruthy();
    expect(JSON.parse(stored.result_json)).toMatchObject({ response: "위임 작업이 끝났습니다." });
    expect(stopped).toEqual([]);
    expect(await bridge.settleOpenDelegations()).toBe(0);
    database.close();
  });

  // 공급자가 요청을 막아 끝났는데 진행 설명만 답으로 돌려주거나, 답이 없으면 끝난 줄 몰랐다(#257).
  it("오류로 끝난 자식은 이유와 함께 확정하고, 오류 뒤에 답했으면 정상으로 본다 (#257, #339)", async () => {
    const at = "2026-08-21T09:30:01.000Z"; const failure = { id: "e", role: "system", kind: "error", content: "요청이 막혔습니다.", createdAt: at };
    const claudeFailure = { id: "ce", role: "assistant", kind: "turn_error", content: "API 400 오류입니다.", createdAt: at };
    const say = (kind: string, content: string) => ({ id: `a-${kind}`, role: "assistant", kind, content, createdAt: at });
    for (const [provider, withTurnEnd, added, expected] of [
      ["codex", true, [failure], { response: "오류로 끝났습니다. 요청이 막혔습니다.", turnError: "요청이 막혔습니다." }],
      ["codex", true, [say("message", "먼저 읽겠습니다."), failure], { response: "먼저 읽겠습니다.", turnError: "요청이 막혔습니다." }],
      ["codex", true, [failure, say("turn_end", "끝냈습니다.")], { response: "끝냈습니다.", turnError: undefined }],
      ["claude", false, [claudeFailure], { response: "오류로 끝났습니다. API 400 오류입니다.", turnError: "API 400 오류입니다." }],
    ] as const) {
      const dataDir = createRoot("wam-bridge-error-data-"); const database = createDatabase(dataDir); const messages: unknown[] = []; let turnEndedAt: string | null = null;
      database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("wam-bridge-error-project-"));
      for (const id of [1, 2]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, ?, ?, 'running', '작업', ?, 0)").run(id, provider, `t${id}`, `${id}.jsonl`);
      const bridge = new AgentBridge({
        database, adapters: [{ id: provider, displayLabel: provider }] as unknown as ProviderAdapter[], historyCache: { get: () => ({ messages, turnEndedAt }) } as unknown as HistoryCache, socketPath: path.join(dataDir, "a.sock"),
        sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => { messages.push({ id: "u", role: "user", kind: "text", content: text, createdAt: "2026-08-21T09:30:00.000Z" }, ...added); turnEndedAt = withTurnEnd ? at : null; return text; } } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      });
      await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "확인하세요.", idempotencyKey: "error-end" } });
      expect(await bridge.settleOpenDelegations()).toBe(1);
      const result = JSON.parse((database.prepare("SELECT result_json FROM delegations").get() as { result_json: string }).result_json);
      expect({ response: result.response, turnError: result.turnError }).toEqual(expected);
      database.close();
    }
    // 응답도 오류도 없이 중단된 턴은 유예 뒤 실패로 확정해 무한 대기를 막는다(#339).
    const dataDir = createRoot("wam-bridge-empty-end-data-"); const database = createDatabase(dataDir); const messages: unknown[] = []; let turnEndedAt: string | null = null;
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("wam-bridge-empty-end-project-"));
    for (const id of [1, 2]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, 'codex', ?, 'running', '작업', ?, 0)").run(id, `t${id}`, `${id}.jsonl`);
    const bridge = new AgentBridge({
      database, adapters: [{ id: "codex", displayLabel: "Codex" }] as unknown as ProviderAdapter[], historyCache: { get: () => ({ messages, turnEndedAt }) } as unknown as HistoryCache, socketPath: path.join(dataDir, "a.sock"),
      sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => { messages.push({ id: "u", role: "user", kind: "text", content: text, createdAt: "2026-08-21T09:30:00.000Z" }); turnEndedAt = at; return text; } } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
    });
    await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "확인하세요.", idempotencyKey: "empty-end" } });
    expect(await bridge.settleOpenDelegations()).toBe(1);
    const failed = database.prepare("SELECT status, error FROM delegations").get() as { status: string; error: string };
    expect(failed).toEqual({ status: "failed", error: "응답 없이 턴이 종료되었습니다." });
    database.close();
  });

  it("사용자가 자식을 멈추면 앞서 쓴 진행 글을 답으로 돌려주지 않는다 (#339)", async () => {
    const at = "2026-08-21T09:31:00.000Z"; const progress = { id: "p", role: "assistant", kind: "text", content: "먼저 구조를 살펴보겠습니다.", createdAt: at };
    for (const [provider, added, end] of [["codex", [progress], { turnEndedAt: at, turnInterrupted: true }], ["claude", [progress, { id: "x", role: "user", kind: "text", content: "[Request interrupted by user]", createdAt: at }], {}]] as const) {
      const dataDir = createRoot("wam-bridge-stopped-data-"); const database = createDatabase(dataDir); const messages: unknown[] = []; let session = {};
      database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("wam-bridge-stopped-project-"));
      for (const id of [1, 2]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, ?, ?, 'running', '작업', ?, 0)").run(id, provider, `t${id}`, `${id}.jsonl`);
      const bridge = new AgentBridge({
        database, adapters: [{ id: provider, displayLabel: provider }] as unknown as ProviderAdapter[], historyCache: { get: () => ({ messages, ...session }) } as unknown as HistoryCache, socketPath: path.join(dataDir, "a.sock"),
        sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => { messages.push({ id: "u", role: "user", kind: "text", content: text, createdAt: "2026-08-21T09:30:00.000Z" }, ...added); session = end; return text; } } as never,
      });
      await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "확인하세요.", idempotencyKey: "stopped" } });
      expect(await bridge.settleOpenDelegations()).toBe(1);
      expect(database.prepare("SELECT status, error, result_json FROM delegations").get()).toMatchObject({ status: "failed", error: expect.stringContaining("중간에 멈춰"), result_json: null });
      database.close();
    }
  });

  it("Grok 기록에 메시지의 시각이 없어도 이번 턴이 끝난 것을 알고, 서버를 다시 켜도 이어진다 (#359)", async () => {
    // 실제 Grok 기록 파일을 파서로 읽는다. 메시지의 시각에는 기록을 읽은 때가 들어온다.
    const directory = createRoot("wam-bridge-grok-session-"); const file = path.join(directory, "chat_history.jsonl"); const at = (offset: number): string => new Date(Date.now() + offset).toISOString();
    const lines = (name: string, records: unknown[]): void => fs.writeFileSync(path.join(directory, name), records.map((record) => JSON.stringify(record)).join("\n"));
    const user = (text: string, index: number) => ({ type: "user", prompt_index: index, content: `<user_query>\n${text}\n</user_query>` }); const said = (content: string) => ({ type: "assistant", content });
    const chat: unknown[] = [user("앞선 일", 0), said("앞선 답")]; const events: unknown[] = [{ ts: at(-60_000), type: "turn_started" }, { ts: at(-50_000), type: "turn_ended", outcome: "completed" }];
    const save = (): void => { lines("chat_history.jsonl", chat); lines("events.jsonl", events); }; fs.writeFileSync(path.join(directory, "summary.json"), JSON.stringify({ info: { id: "g1", cwd: directory } })); save();
    const dataDir = createRoot("wam-bridge-grok-data-"); const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("wam-bridge-grok-project-"));
    for (const id of [1, 2]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, 'grok', ?, 'running', '작업', ?, 0)").run(id, `t${id}`, file);
    const open = (name: string) => new AgentBridge({
      database, adapters: [{ id: "grok", displayLabel: "Grok" }] as unknown as ProviderAdapter[], historyCache: { get: () => new GrokAdapter().parseHistoryFile(file) } as unknown as HistoryCache, socketPath: path.join(dataDir, name),
      sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => { chat.push(user(text, 1), said("살펴보겠습니다.")); save(); return text; } } as never,
    });
    const since = at(-1_000); await open("a.sock").execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "확인하세요.", idempotencyKey: "grok-restart" } });
    // 서버를 다시 켠 뒤다. 시작 기록이 늦어 앞선 턴의 끝만 보여도 이번 턴의 끝으로 여기지 않는다.
    const bridge = open("b.sock"); const finished = () => (bridge as any).finishedTurn(2, (database.prepare("SELECT history_prompt AS text FROM delegations").get() as { text: string }).text, since);
    expect(await bridge.settleOpenDelegations()).toBe(0); expect(finished()).toBeNull();
    events.push({ ts: at(0), type: "turn_started" }); save(); expect(await bridge.settleOpenDelegations()).toBe(0); expect(finished()).toBeNull();
    chat.push(said("문제없습니다.")); events.push({ ts: at(10), type: "turn_ended", outcome: "completed" }); save(); await new Promise((resolve) => { setTimeout(resolve, 30); });
    // 목표 반복·과제·취약점 고치기도 화면을 확인할 시간이 지난 뒤에 받는다(#400).
    expect(finished()).toBeNull(); screenChecked(database); expect(finished()).toEqual({ answer: "문제없습니다." });
    // 한도를 기록에 남기지 않는 공급자라 화면을 확인할 시간을 준 뒤에 정한다.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 }); try { expect(await bridge.settleOpenDelegations()).toBe(1); } finally { vi.useRealTimers(); }
    expect(JSON.parse((database.prepare("SELECT result_json FROM delegations").get() as { result_json: string }).result_json).response).toBe("문제없습니다.");
    database.close();
  });

  it("멈춘 자식에게 이어서 시키면 새 답을 돌려주고, 목표 반복도 멈춘 턴의 진행 글을 쓰지 않는다 (#339)", async () => {
    const now = (offset: number): string => new Date(Date.now() + offset).toISOString();
    const dataDir = createRoot("wam-bridge-redirect-data-"); const database = createDatabase(dataDir); const messages: unknown[] = [];
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("wam-bridge-redirect-project-"));
    for (const id of [1, 2]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, 'claude', ?, 'running', '작업', ?, 0)").run(id, `t${id}`, `${id}.jsonl`);
    const bridge = new AgentBridge({
      database, adapters: [{ id: "claude", displayLabel: "Claude" }] as unknown as ProviderAdapter[], historyCache: { get: () => ({ messages }) } as unknown as HistoryCache, socketPath: path.join(dataDir, "a.sock"),
      sessions: { start: () => undefined, sendPrompt: async (_chatId: number, text: string) => { messages.push({ id: "u", role: "user", kind: "text", content: text, createdAt: now(-60_000) }); return text; } } as never,
    });
    await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "확인하세요.", idempotencyKey: "redirect" } });
    const finished = () => (bridge as any).finishedTurn(2, (database.prepare("SELECT history_prompt AS text FROM delegations").get() as { text: string }).text, now(-60_000));
    // 서브 에이전트를 돌린 첫 턴은 끝났고, 결과를 정리하던 턴을 멈췄다.
    messages.push({ id: "e", role: "assistant", kind: "turn_end", content: "", createdAt: now(-25 * 60_000) }, { id: "p", role: "assistant", kind: "text", content: "먼저 훑어보겠습니다.", createdAt: now(-40_000) }, { id: "x", role: "user", kind: "text", content: "[Request interrupted by user]", createdAt: now(-30_000) }, { id: "m", role: "user", kind: "text", content: "!ls", createdAt: now(-25_000) }, { id: "o", role: "system", kind: "local_command", content: "<bash-stdout>a.txt</bash-stdout>", createdAt: now(-25_000) });
    expect(finished()).toBeNull();
    expect(await bridge.settleOpenDelegations()).toBe(0);
    messages.push({ id: "u2", role: "user", kind: "text", content: "다른 파일을 보세요.", createdAt: now(-20_000) }, { id: "p2", role: "assistant", kind: "text", content: "그 파일을 열어 보겠습니다.", createdAt: now(-15_000) });
    // 앞선 턴의 끝이 있어도, 새로 시작한 턴의 진행 글은 답이 아니다.
    expect(await bridge.settleOpenDelegations()).toBe(0); expect(finished()).toBeNull();
    messages.push({ id: "a", role: "assistant", kind: "text", content: "문제없습니다.", createdAt: now(-10_000) }, { id: "e2", role: "assistant", kind: "turn_end", content: "", createdAt: now(-10_000) });
    expect(finished()).toEqual({ answer: "문제없습니다." });
    expect(await bridge.settleOpenDelegations()).toBe(1);
    expect(JSON.parse((database.prepare("SELECT result_json FROM delegations").get() as { result_json: string }).result_json).response).toBe("문제없습니다.");
    database.close();
  });

  it("Windows ConPTY 붙여넣기에서 줄바꿈이 유실된 장문 첨부 안내문도 위임 완료를 확정한다 (#340)", async () => {
    const dataDir = createRoot("wam-bridge-newline-loss-data-"); const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(createRoot("wam-bridge-newline-loss-project-"));
    for (const id of [1, 2]) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy) VALUES (?, 1, 'codex', ?, 'running', '작업', ?, 0)").run(id, `t${id}`, `${id}.jsonl`);
    const delivered = "긴 메시지 원문을 다음 첨부 파일에 저장했습니다. 파일 전체를 읽고 그 내용을 사용자 요청으로 처리해주세요.\n[첨부: .web-agent-manager-uploads/34/sample.txt]\n끝";
    const messages: unknown[] = []; let turnEndedAt: string | null = null;
    const bridge = new AgentBridge({
      database, adapters: [{ id: "codex", displayLabel: "Codex" }] as unknown as ProviderAdapter[], historyCache: { get: () => ({ messages, turnEndedAt }) } as unknown as HistoryCache, socketPath: path.join(dataDir, "a.sock"),
      sessions: {
        start: () => undefined,
        sendPrompt: async () => {
          messages.push(
            { id: "u", role: "user", kind: "text", content: delivered.replace("\n", ""), createdAt: "2026-12-29T13:07:23.000Z" },
            { id: "a", role: "assistant", kind: "message", content: "11개 항목을 모두 확인했습니다.", createdAt: "2026-12-29T13:10:38.000Z" },
          );
          turnEndedAt = "2026-12-29T13:10:38.000Z";
          return delivered;
        },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
    });
    await bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, targetChatId: 2, prompt: "원본 긴 프롬프트", idempotencyKey: "win-newline-loss" } });
    expect(await bridge.settleOpenDelegations()).toBe(1);
    const result = JSON.parse((database.prepare("SELECT result_json FROM delegations").get() as { result_json: string }).result_json);
    expect(result.response).toBe("11개 항목을 모두 확인했습니다.");
    database.close();
  });

  it("아직 일하는 자식의 위임은 주기 확정으로 완료하지 않는다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-settle-busy-data-");
    const projectPath = createRoot("web-agent-manager-bridge-settle-busy-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0)
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy)
      VALUES (2, 1, 'grok', 'web_agent_manager_chat_2', 'running', '자식 작업', 'grok.jsonl', 0)
    `).run();
    const messages: Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }> = [];
    const stopped: number[] = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "grok", displayLabel: "Grok" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: () => ({ messages, turnEndedAt: null }),
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (_chatId: number, text: string) => {
          messages.push({ id: "user-1", role: "user", kind: "text", content: text, createdAt: "2026-08-21T09:40:00.000Z" });
          messages.push({
            id: "assistant-mid",
            role: "assistant",
            kind: "text",
            content: "중간 응답입니다. 이어서 도구를 호출합니다.",
            createdAt: "2026-08-21T09:40:01.000Z",
          });
          database.prepare("UPDATE chats SET busy = 0 WHERE id = 2").run();
          return text;
        },
        stop: async (chatId: number) => { stopped.push(chatId); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt" | "stop">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    await bridge.execute({
      method: "delegation.send",
      params: {
        sourceChatId: 1,
        targetChatId: 2,
        prompt: "아직 끝나지 않은 작업을 전달합니다.",
        idempotencyKey: "settle-still-working",
      },
    });

    expect(await bridge.settleOpenDelegations()).toBe(0);
    const stored = database.prepare("SELECT result_json, completed_at FROM delegations WHERE idempotency_key = ?")
      .get("settle-still-working") as { result_json: string | null; completed_at: string | null };
    expect(stored.result_json).toBeNull();
    expect(stored.completed_at).toBeNull();
    expect(stopped).toEqual([]);
    database.close();
  });

  it("한 위임 확정이 예외를 던져도 다른 열린 위임은 계속 확정한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-settle-error-data-");
    const projectPath = createRoot("web-agent-manager-bridge-settle-error-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모 작업', 'codex.jsonl', 0, 'user')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
      VALUES (2, 1, 'grok', 'web_agent_manager_chat_2', 'running', '실패할 자식', 'boom.jsonl', 0, 'delegation')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title, history_file, busy, origin)
      VALUES (3, 1, 'claude', 'web_agent_manager_chat_3', 'running', '정상 자식', 'claude.jsonl', 0, 'delegation')
    `).run();
    const messagesByFile = new Map<string, Array<{ id: string; role: "user" | "assistant"; kind: string; content: string; createdAt: string }>>([
      ["boom.jsonl", []],
      ["claude.jsonl", []],
    ]);
    const turnEndedAtByFile = new Map<string, string | null>([
      ["boom.jsonl", null],
      ["claude.jsonl", null],
    ]);
    let throwOnBoom = false;
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "grok", displayLabel: "Grok" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {
        get: (_adapter: unknown, file: string) => {
          if (throwOnBoom && file === "boom.jsonl") throw new Error("기록 읽기 실패");
          return { messages: messagesByFile.get(file) ?? [], turnEndedAt: turnEndedAtByFile.get(file) ?? null };
        },
      } as unknown as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (chatId: number, text: string) => {
          const file = chatId === 2 ? "boom.jsonl" : "claude.jsonl";
          const messages = messagesByFile.get(file)!;
          messages.push({ id: `user-${chatId}`, role: "user", kind: "text", content: text, createdAt: "2026-08-21T09:50:00.000Z" });
          messages.push({
            id: `assistant-${chatId}`,
            role: "assistant",
            kind: "turn_end",
            content: `채팅 ${chatId} 완료`,
            createdAt: "2026-08-21T09:50:01.000Z",
          });
          turnEndedAtByFile.set(file, "2026-08-21T09:50:02.000Z");
          return text;
        },
        stop: async () => undefined,
      } as unknown as Pick<SessionManager, "start" | "sendPrompt" | "stop">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    await bridge.execute({
      method: "delegation.send",
      params: { sourceChatId: 1, targetChatId: 2, prompt: "실패할 위임", idempotencyKey: "settle-throw" },
    });
    await bridge.execute({
      method: "delegation.send",
      params: { sourceChatId: 1, targetChatId: 3, prompt: "정상 위임", idempotencyKey: "settle-ok" },
    });
    throwOnBoom = true;

    expect(await bridge.settleOpenDelegations()).toBe(1);
    const thrown = database.prepare("SELECT completed_at FROM delegations WHERE idempotency_key = ?")
      .get("settle-throw") as { completed_at: string | null };
    const ok = database.prepare("SELECT result_json, completed_at FROM delegations WHERE idempotency_key = ?")
      .get("settle-ok") as { result_json: string; completed_at: string };
    expect(thrown.completed_at).toBeNull();
    expect(ok.completed_at).toBeTruthy();
    expect(JSON.parse(ok.result_json)).toMatchObject({ response: "채팅 3 완료" });
    database.close();
  });

  it("sourceChatId가 없으면 부모 없이 위임하고, 존재하지 않는 부모는 거절한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-source-missing-data-");
    const projectPath = createRoot("web-agent-manager-bridge-source-missing-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식')
    `).run();
    const sent: Array<{ chatId: number; text: string }> = [];
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {} as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async (chatId: number, text: string) => { sent.push({ chatId, text }); },
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const missing = await bridge.execute({
      method: "delegation.send",
      params: { targetChatId: 2, prompt: "부모 없이", idempotencyKey: "no-source" },
    }) as { delegation: { source_chat_id: number | null; status: string } };
    for (const sourceChatId of [99999, "not-a-chat", null]) {
      await expect(bridge.execute({ method: "delegation.send", params: { sourceChatId, targetChatId: 2, prompt: "없는 부모", idempotencyKey: `missing-${sourceChatId}` } })).rejects.toThrow("삭제됐거나");
    }

    expect(missing.delegation).toMatchObject({ status: "sent", source_chat_id: null });
    expect(sent).toHaveLength(1);
    database.close();
  });

  it("유효한 sourceChatId는 부모로 묶고 자기 자신으로의 위임은 거부한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-source-self-data-");
    const projectPath = createRoot("web-agent-manager-bridge-source-self-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식')
    `).run();
    const bridge = new AgentBridge({
      database,
      adapters: [
        { id: "codex", displayLabel: "Codex" },
        { id: "claude", displayLabel: "Claude" },
      ] as unknown as ProviderAdapter[],
      historyCache: {} as HistoryCache,
      sessions: {
        start: () => undefined,
        sendPrompt: async () => undefined,
      } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath: path.join(dataDir, "web-agent-manager-agent.sock"),
    });

    const linked = await bridge.execute({
      method: "delegation.send",
      params: { sourceChatId: 1, targetChatId: 2, prompt: "부모 있음", idempotencyKey: "has-source" },
    }) as { delegation: { source_chat_id: number; status: string } };
    expect(linked.delegation).toMatchObject({ status: "sent", source_chat_id: 1 });
    await expect(bridge.execute({
      method: "delegation.send",
      params: { sourceChatId: 1, targetChatId: 1, prompt: "자기 자신", idempotencyKey: "self-source" },
    })).rejects.toThrow("같은 채팅으로 작업을 다시 전달할 수 없습니다.");
    database.close();
  });

  it("소켓을 소유자 전용으로 열고 프로젝트 목록 요청에 응답한다", async () => {
    const dataDir = createRoot("web-agent-manager-bridge-data-");
    const projectPath = createRoot("web-agent-manager-bridge-project-");
    const database = createDatabase(dataDir);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    const socketPath = agentSocketPath(dataDir);
    const bridge = new AgentBridge({
      database,
      adapters: [],
      historyCache: {} as HistoryCache,
      sessions: { start: () => undefined, sendPrompt: async () => undefined } as unknown as Pick<SessionManager, "start" | "sendPrompt">,
      socketPath,
    });

    await bridge.start();
    const response = await socketCall(socketPath, "projects.list", {});

    if (!WINDOWS) expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(response).toMatchObject({ id: "test", ok: true });
    expect(response.result).toMatchObject({ projects: [{ id: 1, name: "sample" }] });
    await bridge.close();
    expect(fs.existsSync(socketPath)).toBe(false);
    database.close();
  });
});

describe("에이전트 스킬 설치", () => {
  it("Codex·Claude 프로젝트 스킬 링크를 만들고 기존 파일은 덮어쓰지 않는다", () => {
    const projectPath = createRoot("web-agent-manager-skills-project-");
    const rootDir = createRoot("web-agent-manager-skills-source-");
    for (const name of AGENT_SKILL_NAMES) {
      fs.mkdirSync(path.join(rootDir, "skills", name), { recursive: true });
      fs.writeFileSync(path.join(rootDir, "skills", name, "SKILL.md"), name);
    }
    fs.mkdirSync(path.join(projectPath, ".agents", "skills"), { recursive: true });
    fs.symlinkSync(
      path.join(rootDir, "skills", "myagent-session-context"),
      path.join(projectPath, ".agents", "skills", "myagent-session-context"),
      "junction",
    );
    // 제거된 실험실 스킬(#206)의 이 저장소 원본을 가리키던 링크도 정리한다.
    fs.mkdirSync(path.join(projectPath, ".claude", "skills"), { recursive: true });
    fs.symlinkSync(
      path.join(rootDir, "skills", "web-agent-manager-experiment"),
      path.join(projectPath, ".claude", "skills", "web-agent-manager-experiment"),
      "junction",
    );
    fs.mkdirSync(path.join(projectPath, ".claude", "skills", "web-agent-manager-delegate"), { recursive: true });
    fs.writeFileSync(path.join(projectPath, ".claude", "skills", "web-agent-manager-delegate", "SKILL.md"), "사용자 파일");

    const result = installProjectAgentSkills(projectPath, rootDir);

    // 두 목적지(.agents·.claude) × 스킬 수에서 기존 파일로 막힌 하나를 뺀다.
    expect(result.installed).toHaveLength(AGENT_SKILL_NAMES.length * 2 - 1);
    expect(result.errors).toContain(`${path.join(projectPath, ".claude", "skills", "web-agent-manager-delegate")}: 기존 항목을 덮어쓰지 않았습니다.`);
    expect(fs.realpathSync(path.join(projectPath, ".agents", "skills", "web-agent-manager-session-context"))).toBe(
      fs.realpathSync(path.join(rootDir, "skills", "web-agent-manager-session-context")),
    );
    expect(fs.lstatSync(path.join(projectPath, ".agents", "skills", "myagent-session-context"), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(projectPath, ".claude", "skills", "web-agent-manager-experiment"), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(path.join(projectPath, ".claude", "skills", "web-agent-manager-delegate", "SKILL.md"), "utf8")).toBe("사용자 파일");
  });

  it("사라진 프로젝트 경로를 스킬 설치 과정에서 다시 만들지 않는다", () => {
    const parent = createRoot("web-agent-manager-skills-missing-");
    const projectPath = path.join(parent, "removed-project");
    const rootDir = createRoot("web-agent-manager-skills-source-");
    for (const name of AGENT_SKILL_NAMES) {
      fs.mkdirSync(path.join(rootDir, "skills", name), { recursive: true });
    }

    const result = installProjectAgentSkills(projectPath, rootDir);

    expect(result.errors).toHaveLength(1);
    expect(fs.existsSync(projectPath)).toBe(false);
  });
});
