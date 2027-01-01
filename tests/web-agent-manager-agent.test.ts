import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { AgentBridge } from "../src/server/services/agent-bridge";
import type { HistoryCache } from "../src/server/services/history-cache";
import type { SessionManager } from "../src/server/services/session-manager";
import { agentSocketPath } from "../src/server/core/agent-socket";

const temporaryRoots: string[] = [];
const scriptPath = path.resolve("scripts/web-agent-manager-agent.ts");
const tsxCli = path.resolve("node_modules/tsx/dist/cli.mjs");

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// 테스트용 임시 디렉터리를 만들고 종료 시 지운다.
function createRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

// 브리지 클라이언트 테스트에서 물려받으면 안 되는 채팅 번호 변수를 지운다.
function isolatedEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.WEB_AGENT_MANAGER_CHAT_ID;
  delete env.MYAGENT_CHAT_ID;
  delete env.WEB_AGENT_MANAGER_CALLER_CWD;
  delete env.MYAGENT_CALLER_CWD;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

// 가짜 Unix 소켓으로 브리지 클라이언트가 실은 params를 가로챈다.
async function captureAgentParams(
  envOverrides: Record<string, string | undefined>,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const root = createRoot("wam-agent-cli-");
  const socketPath = agentSocketPath(root);
  const received: Array<{ params?: Record<string, unknown> }> = [];
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      received.push(JSON.parse(buffer.slice(0, newline)) as { params?: Record<string, unknown> });
      socket.write(`${JSON.stringify({ id: "test", ok: true, result: { ok: true } })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  try {
    const stderr = await runAgentCall(isolatedEnv({
      ...envOverrides,
      WEB_AGENT_MANAGER_BRIDGE_SOCKET: socketPath,
    }), "ping", params);
    if (received.length !== 1) throw new Error(`브리지 요청을 받지 못했습니다: ${stderr}`);
    return received[0]?.params ?? {};
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// tsx로 브리지 CLI를 한 번 실행하고 실패 시 stderr를 돌려준다.
async function runAgentCall(env: NodeJS.ProcessEnv, method: string, params: Record<string, unknown>): Promise<string> {
  const child = spawn(process.execPath, [tsxCli, scriptPath, "call", method, JSON.stringify(params)], {
    env,
    cwd: path.resolve("."),
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const [status] = await once(child, "exit") as [number | null];
  clearTimeout(timer);
  if (status !== 0) throw new Error(`agent cli 실패 (${status}): ${stderr}`);
  return stderr;
}

describe("브리지 CLI 기본 sourceChatId", () => {
  it("환경변수가 있으면 sourceChatId를 기본으로 실어 보낸다", async () => {
    const params = await captureAgentParams({ WEB_AGENT_MANAGER_CHAT_ID: "306" }, {});
    expect(params.sourceChatId).toBe(306);
  });

  it("예전 MYAGENT_CHAT_ID도 기본 부모로 읽는다", async () => {
    const params = await captureAgentParams({ MYAGENT_CHAT_ID: "42" }, {});
    expect(params.sourceChatId).toBe(42);
  });

  it("채팅 안에서 부르면 다른 채팅 번호를 적어도 자기 채팅으로 보낸다", async () => {
    const params = await captureAgentParams(
      { WEB_AGENT_MANAGER_CHAT_ID: "306" },
      { sourceChatId: 160 },
    );
    expect(params.sourceChatId).toBe(306);
  });

  it("환경변수가 없거나 이상한 값이면 sourceChatId를 넣지 않는다", async () => {
    const missing = await captureAgentParams({}, { prompt: "부모 없이" });
    const garbage = await captureAgentParams({ WEB_AGENT_MANAGER_CHAT_ID: "not-a-chat" }, {});
    expect(missing).not.toHaveProperty("sourceChatId");
    expect(garbage).not.toHaveProperty("sourceChatId");
  });

  it("환경변수의 채팅 번호를 기본 부모로 묶어 위임한다", async () => {
    const dataDir = createRoot("wam-agent-cli-bridge-data-");
    const projectPath = createRoot("wam-agent-cli-bridge-project-");
    const database = openDatabase({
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
    } as never);
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(projectPath);
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (1, 1, 'codex', 'web_agent_manager_chat_1', 'running', '부모')
    `).run();
    database.prepare(`
      INSERT INTO chats(id, project_id, provider, tmux_name, status, title)
      VALUES (2, 1, 'claude', 'web_agent_manager_chat_2', 'running', '자식')
    `).run();
    const socketPath = agentSocketPath(dataDir);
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
      socketPath,
    });
    await bridge.start();
    try {
      await runAgentCall(isolatedEnv({
        WEB_AGENT_MANAGER_CHAT_ID: "1",
        WEB_AGENT_MANAGER_BRIDGE_SOCKET: socketPath,
      }), "delegation.send", {
        targetChatId: 2,
        prompt: "환경변수 부모로 위임",
        idempotencyKey: "env-parent",
      });
      const row = database.prepare(
        "SELECT source_chat_id AS sourceChatId, status FROM delegations WHERE idempotency_key = ?",
      ).get("env-parent") as { sourceChatId: number; status: string };
      expect(row).toMatchObject({ sourceChatId: 1, status: "sent" });
    } finally {
      await bridge.close();
      (database as AppDatabase).close();
    }
  });
});

// MCP 모드로 서버를 띄워 tools/list 응답의 도구 목록을 받는다.
async function listMcpTools(): Promise<Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>> {
  const child = spawn(process.execPath, [tsxCli, scriptPath, "--mcp"], { env: isolatedEnv({}), cwd: path.resolve(".") });
  child.stdout.setEncoding("utf8");
  let stdout = "";
  const response = new Promise<string>((resolve) => {
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const line = stdout.split("\n").find((item) => item.includes("\"id\":2"));
      if (line) resolve(line);
    });
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  try {
    return (JSON.parse(await response) as { result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> } }).result.tools;
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

describe("MCP 도구 읽기 전용 표시", () => {
  // Codex는 readOnlyHint가 없는 MCP 도구를 부를 때마다 승인을 묻는다(#168).
  it("조회 도구에만 readOnlyHint를 붙이고 상태를 바꾸는 도구는 확인을 받게 둔다", async () => {
    const tools = await listMcpTools();
    const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name.replace("web_agent_manager_", "")).sort();
    const others = tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name.replace("web_agent_manager_", "")).sort();

    expect(readOnly).toEqual([
      "browser_read", "computer_read", "delegation_status", "discussion_status", "get_context", "list_chats", "list_computers", "list_memories", "list_models", "list_phones", "list_projects", "orchestration_status", "phone_read", "terminal_read", "test_status", "wait_delegation",
    ]);
    expect(others).toEqual(["add_project", "answer_question", "ask_parent", "browser_act", "browser_open", "cancel_discussion", "computer_command", "computer_update", "continue_discussion", "delegate", "delegate_and_wait", "move_workspace", "phone_act", "remember", "run_tests", "snapshot_context", "start_discussion", "start_orchestration", "terminal_write", "test_access", "update_orchestration"]);
  });
});

describe("MCP 공급자 선택지", () => {
  // #100: 서버는 agy를 받는데 도구 선택지에 없어 위임·토론에 고를 수 없었다.
  it("공급자를 고르는 모든 도구가 agy까지 같은 목록을 제공한다", async () => {
    const lists = [...JSON.stringify(await listMcpTools()).matchAll(/"enum":(\["codex"[^\]]*\])/g)].map((match) => JSON.parse(match[1]!));
    expect(lists).toHaveLength(7);
    for (const list of lists) expect(list).toEqual(["codex", "claude", "grok", "antigravity"]);
  });
});

describe("MCP 질문·토론 도구 연결", () => {
  // 도구 이름이 브리지 메서드로 이어지고, 자식 채팅 번호가 환경변수에서 붙는지 실제 프로세스로 확인한다(#99, #100).
  it("도구 호출을 맞는 브리지 메서드로 보낸다", async () => {
    const root = createRoot("web-agent-manager-mcp-discussion-");
    const socketPath = agentSocketPath(root);
    const received: Array<{ method: string; params: Record<string, unknown> }> = [];
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        const request = JSON.parse(chunk.split("\n")[0]) as { id: string; method: string; params: Record<string, unknown> };
        received.push(request);
        socket.write(`${JSON.stringify({ id: request.id, ok: true, result: { method: request.method } })}\n`);
      });
    });
    server.listen(socketPath);
    await once(server, "listening");
    const child = spawn(process.execPath, [tsxCli, scriptPath, "--mcp"], { env: isolatedEnv({ WEB_AGENT_MANAGER_BRIDGE_SOCKET: socketPath, WEB_AGENT_MANAGER_CHAT_ID: "7" }), cwd: path.resolve(".") });
    child.stdout.setEncoding("utf8");
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const calls = {
      web_agent_manager_ask_parent: "delegation.ask",
      web_agent_manager_answer_question: "delegation.answer",
      web_agent_manager_start_discussion: "discussion.start",
      web_agent_manager_continue_discussion: "discussion.continue",
      web_agent_manager_discussion_status: "discussion.status",
      web_agent_manager_cancel_discussion: "discussion.cancel",
      web_agent_manager_start_orchestration: "orchestration.start",
      web_agent_manager_update_orchestration: "orchestration.update",
      web_agent_manager_orchestration_status: "orchestration.status",
      web_agent_manager_remember: "memory.save",
      web_agent_manager_list_memories: "memory.list",
    };
    try {
      let stdout = "";
      const answered = new Promise<void>((resolve) => {
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.trimEnd().split("\n").length === Object.keys(calls).length) resolve();
        });
      });
      Object.keys(calls).forEach((name, index) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: index, method: "tools/call", params: { name, arguments: {} } })}\n`);
      });
      await answered;
      expect(received.map((item) => item.method).sort()).toEqual(Object.values(calls).sort());
      expect(received.every((item) => item.params.sourceChatId === 7)).toBe(true);
    } finally {
      clearTimeout(timer);
      child.kill();
      server.close();
    }
  });
});

describe("MCP 요청 동시 처리", () => {
  // 최대 15분 걸리는 작업 대기 중에 모델 목록 조회가 줄 서서 120초 넘게 멈췄다(실사용, #169 후속).
  it("응답하지 않는 작업 대기 중에도 다른 조회 요청은 바로 응답한다", async () => {
    const root = createRoot("web-agent-manager-mcp-concurrency-");
    const socketPath = agentSocketPath(root);
    const held: net.Socket[] = [];
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        const request = JSON.parse(chunk.split("\n")[0]) as { id: string; method: string };
        if (request.method === "delegation.wait") { held.push(socket); return; }
        socket.write(`${JSON.stringify({ id: request.id, ok: true, result: { providers: [{ provider: "grok", models: [{ id: "grok-4.7" }] }] } })}\n`);
      });
    });
    server.listen(socketPath);
    await once(server, "listening");
    const child = spawn(process.execPath, [tsxCli, scriptPath, "--mcp"], { env: isolatedEnv({ WEB_AGENT_MANAGER_BRIDGE_SOCKET: socketPath }), cwd: path.resolve(".") });
    child.stdout.setEncoding("utf8");
    let stdout = "";
    const listed = new Promise<string>((resolve) => {
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        const line = stdout.split("\n").find((item) => item.includes("\"id\":3"));
        if (line) resolve(line);
      });
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "web_agent_manager_wait_delegation", arguments: { delegationId: "d1", timeoutSeconds: 900 } } })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "web_agent_manager_list_models", arguments: { provider: "grok" } } })}\n`);
      const line = await listed;
      expect(line).toContain("grok-4.7");
      expect(stdout).not.toContain("\"id\":2");
    } finally {
      clearTimeout(timer);
      child.kill();
      for (const socket of held) socket.destroy();
      server.close();
    }
  });
});
