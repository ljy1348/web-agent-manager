import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { ProviderAdapter } from "../src/server/providers/provider";

const spawnSyncMock = vi.hoisted(() => vi.fn());
const ptySpawnMock = vi.hoisted(() => vi.fn());
let ptyExitCallback: ((event: { exitCode: number; signal?: number }) => void) | undefined;

// execFile은 윈도우에서 끝난 터미널의 콘솔 호스트를 찾을 때 쓴다.
vi.mock("node:child_process", () => ({ spawnSync: spawnSyncMock, execFile: vi.fn() }));
vi.mock("node-pty", () => ({ spawn: ptySpawnMock }));

const { openDatabase } = await import("../src/server/core/database");
const { SessionManager, exitReason } = await import("../src/server/services/session-manager");
const { setTerminalBackend } = await import("../src/server/services/direct-terminal");

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

beforeEach(() => {
  spawnSyncMock.mockReset();
  ptySpawnMock.mockReset();
  ptyExitCallback = undefined;
  spawnSyncMock.mockImplementation((_command: string, args: string[]) => {
    if (args[0] === "has-session") return { status: 1, stderr: "", stdout: "" };
    return { status: 0, stderr: "", stdout: "" };
  });
  ptySpawnMock.mockReturnValue({
    pid: 4242,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn((callback) => { ptyExitCallback = callback; }),
  });
});

it("꺼진 CLI의 마지막 화면에서 이유만 남기고 비밀값은 가린다(#314)", () => {
  expect(exitReason(`Error loading config: expected a sequence\n\n  token ghp_${"a1".repeat(18)}  \n[exited]`)).toMatch(/^Error loading config: expected a sequence \/ token (?!.*ghp_a1)/);
  expect(exitReason("[exited]")).toBe("");
});

// 윈도우처럼 CLI를 직접 띄우면 종료 값을 안다. 등록부와 세션 관리자가 함께 종료를 듣는다.
describe("직접 띄운 CLI가 스스로 꺼질 때(#314)", () => {
  let exits: Array<(event: { exitCode: number }) => void>; let print: (data: string) => void;
  beforeEach(() => {
    setTerminalBackend("direct"); exits = [];
    // CLI가 설치되지 않은 컴퓨터에서도 돌도록 빈 실행 파일을 찾게 한다.
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wam-cli-")); temporaryDirectories.push(bin);
    for (const name of ["codex", "codex.exe"]) fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    ptySpawnMock.mockImplementation(() => ({ pid: 4242, write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: (callback: typeof print) => { print = callback; }, onExit: (callback: (typeof exits)[number]) => { exits.push(callback); } }));
  });
  afterEach(() => { setTerminalBackend("tmux"); vi.unstubAllEnvs(); });
  const exit = (exitCode: number): void => { for (const callback of exits.splice(0)) callback({ exitCode }); };

  it("오류로 꺼지면 언제 꺼졌든 마지막 출력까지 이유로 남기고 빈 채팅도 지우지 않는다", async () => {
    const { manager, chatId, database } = buildManager("codex", false);
    const state = () => database.prepare("SELECT status, last_error FROM chats WHERE id = ?").get(chatId);
    manager.start(chatId, false);
    print("\x1b[31mError loading config: invalid value for thinking\x1b[0m\r\n");
    exit(1);
    await expect((manager as any).waitUntilReady(chatId, "codex")).rejects.toThrow("Error loading config");
    expect(state()).toMatchObject({ status: "error", last_error: expect.stringContaining("Error loading config") });
    manager.start(chatId, false);
    exit(1);
    await vi.waitFor(() => expect(state()).toMatchObject({ status: "error", last_error: expect.stringContaining("남긴 글이 없습니다") }));
    manager.close(); database.close();
  }, 3_000);

  it("입력창을 기다리는 사이 빈 채팅이 끝나 지워져도 기다리던 쪽에 바로 이유를 알린다", async () => {
    const { manager, chatId, database } = buildManager("codex", false);
    manager.start(chatId, false);
    const waiting = expect((manager as any).waitUntilReady(chatId, "codex")).rejects.toThrow("로그인이 필요합니다");
    print("로그인이 필요합니다\r\n");
    exit(0);
    expect(database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)).toBeUndefined();
    await waiting;
    manager.close(); database.close();
  }, 3_000);

  it("서버를 끈 뒤 늦게 온 종료는 채팅의 상태를 바꾸지 않는다", async () => {
    const { manager, chatId, database } = buildManager("codex", false);
    manager.start(chatId, false);
    manager.close();
    exit(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId)).toEqual({ status: "running" });
    database.close();
  }, 3_000);

  it("정상으로 끝난 빈 채팅은 지우고, 서버를 끄는 중에는 상태를 건드리지 않는다", async () => {
    const { manager, chatId, database } = buildManager("codex", false);
    manager.start(chatId, false);
    exit(0);
    expect(database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)).toBeUndefined();
    manager.close(); database.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }, 3_000);
});

// 표준 입력으로 넘긴 tmux 명령을 인자 목록으로 되돌린다. 마지막에 시작한 것이 맨 뒤다.
const startedWith = (): string[][] => spawnSyncMock.mock.calls.filter((call) => call[1]?.[0] === "start-server").map((call) =>
  [...(call[2].input as string).matchAll(/"((?:\\.|[^"\\])*)"/g)].map(([, word]) => word.replace(/\\([0-7]{3}|.)/g, (_all, value: string) => value.length === 3 ? String.fromCharCode(parseInt(value, 8)) : value)));

// 실제 tmux 없이 세션 ID 예약만 검증할 SessionManager와 채팅을 만든다.
function buildManager(provider: "grok" | "codex" | "claude" | "antigravity", supportsNewSessionId: boolean) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-launch-id-"));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-launch-project-"));
  temporaryDirectories.push(dataDir, projectPath);
  const database = openDatabase({ dataDir } as unknown as AppConfig);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'discovered')").run(projectPath);
  const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(projectPath) as { id: number };
  const tmuxName = `wamfix_launch_${provider}_${process.pid}_${Date.now()}`;
  database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, ?, ?, 'stopped', 'ui')").run(project.id, provider, tmuxName);
  const chatId = (database.prepare("SELECT id FROM chats").get() as { id: number }).id;
  const createLaunch = vi.fn((_cwd: string, resumeSessionId?: string, newSessionId?: string, _profile?: unknown) => {
    const args: string[] = [];
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    else if (newSessionId) args.push("--session-id", newSessionId);
    return { command: provider, args };
  });
  const adapter = {
    id: provider,
    displayLabel: provider,
    supportsNewSessionId: supportsNewSessionId || undefined,
    createLaunch,
    parseHistoryFile: (file: string) => {
      const [sessionId, prompt] = fs.readFileSync(file, "utf8").split("\n");
      return {
        provider,
        sessionId,
        cwd: projectPath,
        title: "저장 세션",
        historyFile: file,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: prompt ? [{ id: "user-1", role: "user", kind: "text", content: prompt, createdAt: new Date().toISOString() }] : [],
      };
    },
    detectModel: () => "test-model",
    isReady: () => false,
    isBusy: () => false,
    detectApproval: () => null,
  } as unknown as ProviderAdapter;
  const realtime = { setTerminalHandlers: () => undefined, broadcast: vi.fn(), terminal: vi.fn() };
  const approvals = { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: vi.fn() };
  const notify = vi.fn().mockResolvedValue(undefined);
  const manager = new SessionManager(
    database,
    [adapter],
    realtime as never,
    approvals as never,
    { notify },
    { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never,
  );
  const setStoredHistory = (sessionId: string): string => {
    const file = path.join(projectPath, `${sessionId}.json`);
    fs.writeFileSync(file, `${sessionId}\n실제 질문`);
    database.prepare("UPDATE chats SET provider_session_id = ?, history_file = ? WHERE id = ?").run(sessionId, file, chatId);
    return file;
  };
  return { database, manager, chatId, createLaunch, tmuxName, notify, projectPath, setStoredHistory };
}

describe("서버용 환경변수를 채팅에 넘기지 않기 (#385)", () => {
  const providers = ["claude", "codex", "grok", "antigravity"] as const;
  beforeEach(() => { vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("SLACK_BOT_TOKEN", "s"); vi.stubEnv("WEB_AGENT_MANAGER_CHAT_ID", "999"); vi.stubEnv("VOLTA_HOME", "/volta"); });
  afterEach(() => { setTerminalBackend("tmux"); vi.unstubAllEnvs(); });

  it.each(providers)("%s: tmux로 띄울 때", (provider) => {
    const { database, manager, chatId } = buildManager(provider, false);
    manager.start(chatId, false);
    const words = startedWith()[0];
    const removed = words.filter((_word, index) => words[index - 1] === "-u");
    expect(removed).toEqual(expect.arrayContaining(["NODE_ENV", "SLACK_BOT_TOKEN"]));
    expect(removed).not.toContain("VOLTA_HOME");
    // 일부러 넘기는 값까지 빼면 훅과 MCP가 어느 채팅인지 모른다.
    expect(removed).not.toContain("WEB_AGENT_MANAGER_CHAT_ID");
    expect(words).toContain(`WEB_AGENT_MANAGER_CHAT_ID=${chatId}`);
    expect(words.at(-1)).toBe(provider);
    manager.close(); database.close();
  });

  it.each(providers)("%s: 직접 띄울 때", (provider) => {
    setTerminalBackend("direct");
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wam-cli-")); temporaryDirectories.push(bin);
    for (const name of [provider, `${provider}.exe`]) fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const { database, manager, chatId } = buildManager(provider, false);
    manager.start(chatId, false);
    const { env } = ptySpawnMock.mock.calls[0][2] as { env: Record<string, string> };
    expect(env).toMatchObject({ VOLTA_HOME: "/volta", WEB_AGENT_MANAGER_CHAT_ID: String(chatId) });
    expect(env).not.toHaveProperty("NODE_ENV"); expect(env).not.toHaveProperty("SLACK_BOT_TOKEN");
    manager.close(); database.close();
  });
});

describe("SessionManager 새 세션 ID 예약", () => {
  it("공용 기억 인자를 새로 시작할 때 붙이고, 만들지 못해도 채팅은 시작한다", () => {
    const { manager, chatId } = buildManager("grok", true);
    const started = (): string[] => startedWith().at(-1)!;
    const launchArgs = vi.fn(() => ["--rules", "규칙 1\n규칙 2"]);
    manager.setSharedMemory({ launchArgs });
    manager.start(chatId, false);
    expect(launchArgs).toHaveBeenCalledWith("grok", 1, expect.any(Number));
    expect(started().slice(-2)).toEqual(["--rules", "규칙 1\n규칙 2"]);
    const other = buildManager("grok", true);
    other.manager.setSharedMemory({ launchArgs: () => { throw new Error("디스크 가득 참"); } });
    other.manager.start(other.chatId, false);
    expect(started()).not.toContain("--rules");
    expect(started()).toContain("--session-id");
    manager.close(); other.manager.close();
  });

  // 위임으로 모델을 지정한 채팅은 실제 실행 인자에 모델·추론 강도가 붙어야 한다(#169).
  it("위임 채팅에 지정한 모델·추론 강도를 실행 인자에 붙이고 서버가 사는 동안 유지한다", () => {
    const { manager, chatId } = buildManager("codex", false);
    manager.setLaunchModel(chatId, { model: "gpt-6.1-sol", effort: "high" });
    manager.start(chatId, false);
    const launchArgs = startedWith()[0];
    const tail = launchArgs.slice(launchArgs.indexOf("codex"));
    expect(tail).toEqual(["codex", "--model", "gpt-6.1-sol", "--config", "model_reasoning_effort='high'"]);
    manager.close();
  });

  // 추가 계정은 자기 설정 폴더를 읽어, 첫 실행 처리를 하지 않으면 채팅이 테마 선택 화면에서 시작한다(#125).
  it("계정을 바꿨다가 되돌리면 그 계정에서 하던 대화를 잇고, 기록이 없어졌으면 알린다 (#435)", () => {
    for (const provider of ["claude", "codex", "grok", "antigravity"] as const) {
      const { database, manager, chatId, createLaunch, setStoredHistory } = buildManager(provider, provider !== "codex"); const user = { id: null, username: "admin", role: "admin" } as never;
      const first = (database.prepare("SELECT id FROM agent_accounts WHERE provider = ? ORDER BY id LIMIT 1").get(provider) as { id: number }).id;
      const second = Number(database.prepare("INSERT INTO agent_accounts(provider, label, slug, config_dir) VALUES (?, '회사', 'work', ?)").run(provider, `/accounts/${provider}`).lastInsertRowid);
      // 계정을 고른 적 없는 채팅은 기본 계정으로 본다.
      Object.assign((manager as any).accounts, { requireForProvider: (_provider: string, id: number | null) => ({ id: id ?? first, label: "계정" }), resolveForChat: (_provider: string, id: number | null) => ({ id: id ?? first, config_dir: null }) });
      const file = setStoredHistory("처음-대화"); const session = (): unknown => database.prepare("SELECT account_id, provider_session_id, history_file FROM chats WHERE id = ?").get(chatId);
      expect(manager.assignAccount(chatId, second, user)).toEqual({ resumed: false, lost: false }); expect(session()).toEqual({ account_id: second, provider_session_id: null, history_file: null });
      const other = setStoredHistory("둘째-대화"); expect(manager.assignAccount(chatId, first, user)).toEqual({ resumed: true, lost: false }); expect(session()).toEqual({ account_id: first, provider_session_id: "처음-대화", history_file: file });
      manager.start(chatId, true); expect(createLaunch.mock.calls.at(-1)?.[1]).toBe("처음-대화"); manager.close(); (manager as any).terminals.clear();
      fs.rmSync(other); expect(manager.assignAccount(chatId, second, user)).toEqual({ resumed: false, lost: true }); expect(session()).toEqual({ account_id: second, provider_session_id: null, history_file: null });
    }
  });

  it("추가 계정 채팅은 그 계정 폴더의 첫 실행을 처리하고 폴더 신뢰는 넘기지 않는다", () => {
    const { manager, chatId } = buildManager("claude", true);
    const prepareAccountConfig = vi.fn();
    Object.assign((manager as any).getAdapter("claude"), { prepareAccountConfig });
    manager.start(chatId, false);
    expect(prepareAccountConfig).not.toHaveBeenCalled();
    manager.close();

    const added = buildManager("claude", true);
    Object.assign((added.manager as any).getAdapter("claude"), { prepareAccountConfig });
    (added.manager as any).accounts.resolveForChat = () => ({ id: 5, config_dir: "/data/accounts/work" });
    added.manager.start(added.chatId, false);
    expect(prepareAccountConfig.mock.calls).toEqual([["/data/accounts/work"]]);
    added.manager.close();
  });

  it("Grok 새 채팅은 시작 전에 UUID를 저장하고 --session-id로 실행한다", () => {
    const { database, manager, chatId, createLaunch } = buildManager("grok", true);
    manager.start(chatId, false);
    const row = database.prepare("SELECT provider_session_id AS sessionId FROM chats WHERE id = ?").get(chatId) as { sessionId: string };
    expect(row.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(createLaunch).toHaveBeenCalledWith(expect.any(String), undefined, row.sessionId, undefined);
    const launchArgs = startedWith()[0];
    expect(launchArgs).toContain("--session-id");
    expect(launchArgs).toContain(row.sessionId);
    manager.close();
  });

  it("Codex 새 채팅은 세션 ID를 미리 정하지 않는다", () => {
    const { database, manager, chatId, createLaunch } = buildManager("codex", false);
    manager.start(chatId, false);
    const row = database.prepare("SELECT provider_session_id AS sessionId FROM chats WHERE id = ?").get(chatId) as { sessionId: string | null };
    expect(row.sessionId).toBeNull();
    expect(createLaunch).toHaveBeenCalledWith(expect.any(String), undefined, undefined, undefined);
    manager.close();
  });

  it("껐다가 바로 켠 채팅은 옛 터미널이 늦게 끝나도 새 터미널과 연결을 유지한다(#246)", async () => {
    const { database, manager, chatId, setStoredHistory } = buildManager("codex", false);
    setStoredHistory("saved-session");
    manager.start(chatId, true);
    const oldExit = ptyExitCallback!;
    await manager.stop(chatId, null as never);
    manager.start(chatId, true);
    const terminals = (manager as unknown as { terminals: Map<number, unknown> }).terminals;
    const attached = terminals.get(chatId);
    oldExit({ exitCode: 0 });
    expect(attached).toBeDefined();
    expect(terminals.get(chatId)).toBe(attached);
    expect(database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId)).toEqual({ status: "running" });
    ptyExitCallback!({ exitCode: 0 });
    expect(terminals.has(chatId)).toBe(false);
    manager.close();
  });

  it("예상하지 못한 빈 터미널 종료는 채팅을 목록에서 제거하고 외부 알림은 보내지 않는다", async () => {
    const { database, manager, chatId, notify } = buildManager("codex", false);
    manager.start(chatId, false);

    ptyExitCallback?.({ exitCode: 1 });
    await Promise.resolve();

    expect(database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    manager.close();
  });

  it("실제 사용자 대화 기록이 있는 터미널은 종료돼도 채팅을 보존한다", async () => {
    const { database, manager, chatId, setStoredHistory } = buildManager("codex", false);
    setStoredHistory("conversation-session");
    manager.start(chatId, true);

    ptyExitCallback?.({ exitCode: 0 });
    await Promise.resolve();

    expect(database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId)).toEqual({ status: "stopped" });
    manager.close();
  });

  it("방금 제출한 질문 claim이 있으면 발견 주기 동안 빈 채팅 삭제를 유예한다", async () => {
    vi.useFakeTimers();
    const { database, manager, chatId } = buildManager("codex", false);
    database.prepare("INSERT INTO chat_history_claims(chat_id, prompt, created_at) VALUES (?, '질문', ?)").run(chatId, new Date().toISOString());
    manager.start(chatId, false);

    ptyExitCallback?.({ exitCode: 1 });
    await Promise.resolve();
    expect(database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)).toBeDefined();

    await vi.advanceTimersByTimeAsync(35_001);
    expect(database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)).toBeUndefined();
    manager.close();
    vi.useRealTimers();
  });

  it("채팅 CLI를 띄울 때 WEB_AGENT_MANAGER_CHAT_ID를 세션 환경에만 넣고 명령 인자와 tmux 서버 환경에는 넣지 않는다", () => {
    const { manager, chatId } = buildManager("codex", false);
    manager.start(chatId, false);
    expect(startedWith()[0]).toContain(`WEB_AGENT_MANAGER_CHAT_ID=${chatId}`);
    expect(startedWith()[0].some((item) => path.isAbsolute(/^WEB_AGENT_MANAGER_WORKSPACE=(.*)$/.exec(item)?.[1] ?? ""))).toBe(true);
    const calls = spawnSyncMock.mock.calls as Array<[string, string[], { env?: Record<string, string> }?]>;
    expect(JSON.stringify(calls.map(([, args]) => args))).not.toContain("WEB_AGENT_MANAGER_CHAT_ID");
    for (const [, , options] of calls) expect(options?.env ?? {}).not.toHaveProperty("WEB_AGENT_MANAGER_CHAT_ID");
    manager.close();
  });

  it("tmux 생성 실패 시 예약했던 세션 ID를 되돌린다", () => {
    spawnSyncMock.mockImplementation((_command: string, args: string[]) => {
      if (args[0] === "has-session") return { status: 1, stderr: "", stdout: "" };
      if (args[0] === "start-server") return { status: 1, stderr: "tmux failed", stdout: "" };
      return { status: 0, stderr: "", stdout: "" };
    });
    const { database, manager, chatId } = buildManager("grok", true);
    expect(() => manager.start(chatId, false)).toThrow(/tmux failed/);
    const row = database.prepare("SELECT provider_session_id AS sessionId FROM chats WHERE id = ?").get(chatId) as { sessionId: string | null };
    expect(row.sessionId).toBeNull();
    manager.close();
  });

  it("실제 기록 없는 예약 UUID는 resume하지 않고 새 세션 ID로 교체한다", () => {
    const { database, manager, chatId, createLaunch } = buildManager("claude", true);
    database.prepare("UPDATE chats SET provider_session_id = 'reserved-without-history' WHERE id = ?").run(chatId);

    manager.start(chatId, true);

    const row = database.prepare("SELECT provider_session_id AS sessionId, history_file AS historyFile FROM chats WHERE id = ?").get(chatId) as
      { sessionId: string; historyFile: string | null };
    expect(row.sessionId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(row.sessionId).not.toBe("reserved-without-history");
    expect(row.historyFile).toBeNull();
    expect(createLaunch).toHaveBeenCalledWith(expect.any(String), undefined, row.sessionId, undefined);
    manager.close();
  });

  it("pinned profile snapshot을 검증해 provider launch에 전달하고 resume에도 같은 경계를 유지한다", () => {
    const { database, manager, chatId, createLaunch, projectPath, setStoredHistory } = buildManager("codex", false);
    database.prepare("UPDATE chats SET preset_config_json=? WHERE id=?").run(JSON.stringify({
      taskKind: "implementation",
      runtime: { model: "profile-model", reasoningEffort: "high" },
      permissions: { sandbox: "workspace-write", approvalMode: "untrusted", additionalWritePaths: [] },
    }), chatId);
    setStoredHistory("profile-session");
    manager.start(chatId, true);
    expect(createLaunch).toHaveBeenCalledWith(projectPath, "profile-session", undefined, {
      sandbox: "workspace-write", approvalMode: "on-request", model: "profile-model", reasoningEffort: "high",
      additionalWritePaths: [], allowedTools: [], disallowedTools: [],
    });
    manager.close();
  });

  it("손상되거나 위험한 profile은 CLI를 띄우기 전에 채팅을 error로 차단한다", () => {
    const { database, manager, chatId, createLaunch } = buildManager("codex", false);
    database.prepare("UPDATE chats SET preset_config_json=? WHERE id=?").run(JSON.stringify({
      taskKind: "analysis", permissions: { sandbox: "danger-full-access", approvalMode: "never" },
    }), chatId);
    expect(() => manager.start(chatId, false)).toThrow("analysis profile");
    expect(createLaunch).not.toHaveBeenCalled();
    expect(database.prepare("SELECT status FROM chats WHERE id=?").get(chatId)).toEqual({ status: "error" });
    manager.close();
  });
});
