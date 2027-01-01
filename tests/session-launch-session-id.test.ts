import fs from "node:fs";
import os from "node:os";
import { zstdCompressSync } from "node:zlib";
import { readRollout } from "../src/server/providers/codex-rollout-file";
import { AgentAccountService, configDirEnvironmentName } from "../src/server/services/agent-accounts";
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

const { chatConversations, openDatabase } = await import("../src/server/core/database");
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
  const config = { dataDir, homeDir: dataDir } as AppConfig;
  const database = openDatabase(config);
  const accounts = new AgentAccountService(config, database);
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
      const [sessionId, prompt] = readRollout(file).toString().split("\n");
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
    accounts,
  );
  const setStoredHistory = (sessionId: string): string => {
    const accountId = database.prepare("SELECT account_id FROM chats WHERE id = ?").pluck().get(chatId) as number | null;
    const folder = accounts.cliConfigDir(accounts.resolveForChat(provider, accountId)) ?? dataDir;
    const file = path.join(folder, sessionId, provider === "grok" ? "chat_history.jsonl" : "history.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (provider === "grok") fs.writeFileSync(path.join(path.dirname(file), "summary.json"), "{}");
    fs.writeFileSync(file, `${sessionId}\n실제 질문`);
    database.prepare("UPDATE chats SET provider_session_id = ?, history_file = ? WHERE id = ?").run(sessionId, file, chatId);
    return file;
  };
  return { database, manager, chatId, createLaunch, tmuxName, notify, projectPath, setStoredHistory, accounts };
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

  const user = { id: null, username: "admin", role: "admin" } as never;
  const multi = ["claude", "codex", "grok"] as const;

  it.each(multi)("%s 계정별 실제 설정 폴더를 나눠 쓰고 처음 대화로 돌아간다 (#435)", async (provider) => {
    const { accounts, database, manager, chatId, createLaunch, setStoredHistory } = buildManager(provider, provider !== "codex");
    const first = accounts.defaultAccount(provider);
    const second = accounts.create(provider, "work");
    const file = setStoredHistory("first");
    expect(manager.assignAccount(chatId, second.id, user)).toEqual({ resumed: false, lost: false });
    const other = setStoredHistory("second");
    expect(other.startsWith(second.config_dir! + path.sep)).toBe(true);
    expect(file.startsWith(second.config_dir! + path.sep)).toBe(false);
    manager.start(chatId, true);
    expect(startedWith()[0]).toContain(configDirEnvironmentName(provider) + "=" + second.config_dir);
    await manager.stop(chatId, null);
    expect(manager.assignAccount(chatId, first.id, user)).toEqual({ resumed: true, lost: false });
    expect(database.prepare("SELECT history_file FROM chats").pluck().get()).toBe(file);
    manager.start(chatId, true);
    expect(createLaunch.mock.calls.at(-1)?.[1]).toBe("first");
    await manager.stop(chatId, null);
    fs.rmSync(other);
    expect(manager.assignAccount(chatId, second.id, user)).toEqual({ resumed: false, lost: true });
    manager.close(); database.close();
  });

  it("Antigravity는 기본 계정을 다시 골라도 대화가 그대로이고 추가 계정용 환경변수가 없다", () => {
    const { accounts, database, manager, chatId, setStoredHistory } = buildManager("antigravity", false);
    const file = setStoredHistory("first");
    expect(() => configDirEnvironmentName("antigravity")).toThrow("추가 계정");
    manager.assignAccount(chatId, accounts.defaultAccount("antigravity").id, user);
    expect(database.prepare("SELECT history_file FROM chats").pluck().get()).toBe(file);
    manager.close(); database.close();
  });

  it.each(multi)("%s 새 계정의 빈 터미널이 끝나도 앞 계정의 대화를 남긴다 (#435)", async (provider) => {
    const { accounts, database, manager, chatId, setStoredHistory } = buildManager(provider, provider !== "codex");
    setStoredHistory("first");
    manager.assignAccount(chatId, accounts.create(provider, "work").id, user);
    manager.start(chatId);
    await manager.stop(chatId, null);
    expect(database.prepare("SELECT provider_session_id FROM chat_account_sessions").pluck().get()).toBe("first");
    expect(manager.assignAccount(chatId, null, user).resumed).toBe(true);
    manager.close(); database.close();
  });

  it.each(multi)("%s 복귀할 때 압축 기록·필수 파일·세션 번호를 확인한다 (#435)", (provider) => {
    const { accounts, database, manager, chatId, setStoredHistory } = buildManager(provider, false);
    const file = setStoredHistory("first");
    manager.assignAccount(chatId, accounts.create(provider, "work").id, user);
    if (provider === "codex") {
      fs.writeFileSync(file + ".zst", zstdCompressSync(fs.readFileSync(file))); fs.unlinkSync(file);
    } else if (provider === "grok") fs.unlinkSync(path.join(path.dirname(file), "summary.json"));
    else fs.writeFileSync(file, "other");
    expect(manager.assignAccount(chatId, null, user)).toEqual({ resumed: provider === "codex", lost: provider !== "codex" });
    expect(database.prepare("SELECT history_file FROM chats").pluck().get()).toBe(provider === "codex" ? file + ".zst" : null);
    manager.close(); database.close();
  });

  it("한 계정에서 나눈 대화가 여럿이어도 계정을 바꿀 수 있고, 되돌아오면 마지막 대화를 잇는다 (#435)", () => {
    const { accounts, database, manager, chatId, setStoredHistory } = buildManager("codex", false); const work = accounts.create("codex", "work").id;
    setStoredHistory("first"); manager.assignAccount(chatId, work, user);
    // 첫 계정에 적어 둔 대화가 있는데 채팅이 그 계정의 새 대화를 갖게 된 상태다.
    database.exec("UPDATE chat_account_sessions SET saved_at = '2026-01-01T00:00:00.000Z'"); database.prepare("UPDATE chats SET account_id = ?").run(accounts.defaultAccount("codex").id); setStoredHistory("later");
    expect(manager.assignAccount(chatId, work, user)).toEqual({ resumed: false, lost: false });
    expect(manager.assignAccount(chatId, null, user)).toEqual({ resumed: true, lost: false }); expect(database.prepare("SELECT provider_session_id FROM chats").pluck().get()).toBe("later");
    // 앞의 대화도 이 채팅의 것으로 남아 있다.
    expect(chatConversations(database, { provider: "codex", sessionId: "first" })).toMatchObject([{ chat_id: chatId, active: 0 }]);
    manager.close(); database.close();
  });

  it("잠시 읽지 못한 대화는 새 대화로 시작해도 이 채팅의 것으로 남긴다 (#435)", () => {
    const { accounts, database, manager, chatId, setStoredHistory } = buildManager("grok", false); const file = setStoredHistory("first"); const summary = path.join(path.dirname(file), "summary.json");
    manager.assignAccount(chatId, accounts.create("grok", "work").id, user); fs.renameSync(summary, `${summary}.away`);
    expect(manager.assignAccount(chatId, null, user)).toEqual({ resumed: false, lost: true }); expect(chatConversations(database, { provider: "grok", sessionId: "first" })).toMatchObject([{ chat_id: chatId, active: 0 }]);
    manager.close(); database.close();
  });

  it("적어 둔 사이 채팅의 폴더를 옮겼으면, 되돌아올 때 대화가 기억하는 폴더도 옮긴다 (#267, #435)", () => {
    const { accounts, database, manager, chatId, projectPath, setStoredHistory } = buildManager("grok", false); const file = setStoredHistory("first"); const work = accounts.create("grok", "work").id;
    const relocateSession = vi.fn((_session: object, _from: string, _to: string): string => `${file}.moved`); Object.assign((manager as any).getAdapter("grok"), { relocateSession });
    // 폴더가 그대로면 건드리지 않는다.
    manager.assignAccount(chatId, work, user); manager.assignAccount(chatId, null, user); expect(relocateSession).not.toHaveBeenCalled();
    manager.assignAccount(chatId, work, user); const moved = fs.mkdtempSync(path.join(os.tmpdir(), "wam-moved-")); temporaryDirectories.push(moved); database.prepare("UPDATE chats SET worktree_path = ?").run(moved);
    expect(manager.assignAccount(chatId, null, user)).toEqual({ resumed: true, lost: false }); expect(relocateSession).toHaveBeenCalledExactlyOnceWith({ sessionId: "first", historyFile: file }, projectPath, moved);
    expect(database.prepare("SELECT history_file FROM chats").pluck().get()).toBe(`${file}.moved`);
    manager.close(); database.close();
  });

  it("글만 남아 이어 갈 수 없는 대화도 채팅을 다시 켤 때 연결을 끊지 않는다 (#247)", () => {
    const { database, manager, chatId, setStoredHistory } = buildManager("grok", true);
    const file = setStoredHistory("first"); fs.unlinkSync(path.join(path.dirname(file), "summary.json"));
    manager.start(chatId, true);
    expect(database.prepare("SELECT provider_session_id FROM chats").pluck().get()).toBe("first");
    manager.close(); database.close();
  });

  it("CLI에서 대화를 바꾸면 안내를 들었는지도 그 대화를 따라가고, 번호를 늦게 안 대화에는 다시 안내하지 않는다 (#435)", async () => {
    const { OrchestrationService } = await import("../src/server/services/orchestration");
    const { database, manager, chatId } = buildManager("codex", false);
    const notices: string[] = []; let found: string | null = "a";
    const sessions = { sendPromptIfRunning: async (_id: number, text: string) => {
      notices.push(text.includes("켰습니다") ? "+" : "-");
      // 첫 메시지를 받은 CLI가 기록을 만들면 그제야 대화 번호를 안다.
      if (found) database.prepare("UPDATE chats SET provider_session_id = ?").run(found); found = null;
      return true;
    } };
    const service = new OrchestrationService({ database, sessions } as never);
    const tick = async (): Promise<void> => { database.exec("UPDATE chats SET status = 'running'"); await service.advanceAll(); await service.advanceAll(); };
    service.setEnabled(chatId, true, null); await tick();
    expect(notices).toEqual(["+"]);
    // /clear로 새 대화가 되면 그 대화는 안내를 듣지 못했다.
    database.exec("UPDATE chats SET provider_session_id = 'b'"); await tick();
    expect(notices).toEqual(["+", "+"]);
    // 껐을 때 새로 시작한 대화에는 껐다고 알릴 것이 없다.
    service.setEnabled(chatId, false, null); database.exec("UPDATE chats SET provider_session_id = 'c'"); await tick();
    expect(notices).toEqual(["+", "+"]);
    manager.close(); database.close();
  });

  it("오케스트레이션을 켰다는 안내와 껐다는 안내는 각 대화에 한 번씩 간다 (#435)", async () => {
    const { OrchestrationService } = await import("../src/server/services/orchestration");
    const { accounts, database, manager, chatId, setStoredHistory } = buildManager("codex", false);
    const notices: string[] = [];
    const sessions = { sendPromptIfRunning: async (_id: number, text: string) => {
      notices.push(String(database.prepare("SELECT provider_session_id FROM chats").pluck().get()) + (text.includes("켰습니다") ? "+" : "-"));
      return true;
    } };
    const service = new OrchestrationService({ database, sessions } as never);
    // 실행 중일 때만 안내하고, 계정을 바꾸기 전에 터미널을 끈다.
    const tick = async (): Promise<void> => {
      database.exec("UPDATE chats SET status = 'running'"); await service.advanceAll(); await service.advanceAll();
      database.exec("UPDATE chats SET status = 'stopped'");
    };
    setStoredHistory("a"); service.setEnabled(chatId, true, null); await tick();
    manager.assignAccount(chatId, accounts.create("codex", "work").id, user);
    setStoredHistory("b"); await tick(); service.setEnabled(chatId, false, null); await tick();
    manager.assignAccount(chatId, null, user); await tick();
    expect(notices).toEqual(["a+", "b+", "b-", "a-"]);
    manager.close(); database.close();
  });

  it("안내가 전송을 기다리는 동안 계정을 바꾸면 새 대화로 보내거나 보냈다고 적지 않는다 (#435)", async () => {
    const { OrchestrationService } = await import("../src/server/services/orchestration");
    const { accounts, database, manager, chatId, setStoredHistory } = buildManager("codex", false);
    const second = accounts.create("codex", "work");
    let allowedAfterSwitch: boolean | undefined;
    const sessions = { sendPromptIfRunning: async (_id: number, _text: string, _user: null, allowed?: () => boolean) => {
      database.exec("UPDATE chats SET status = 'stopped'");
      manager.assignAccount(chatId, second.id, user);
      setStoredHistory("b"); database.exec("UPDATE chats SET status = 'running'");
      allowedAfterSwitch = allowed?.();
      return true;
    } };
    const service = new OrchestrationService({ database, sessions } as never);
    setStoredHistory("a"); service.setEnabled(chatId, true, null); database.exec("UPDATE chats SET status = 'running'");
    await service.advanceAll();
    expect(allowedAfterSwitch).toBe(false);
    expect(database.prepare("SELECT orchestration_notified_at FROM chats").pluck().get()).toBeNull();
    expect(database.prepare("SELECT orchestration_notified_at FROM chat_account_sessions").pluck().get()).toBeTruthy();
    manager.close(); database.close();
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
    const account = added.accounts.create("claude", "work");
    added.manager.assignAccount(added.chatId, account.id, user);
    added.manager.start(added.chatId, false);
    expect(prepareAccountConfig.mock.calls).toEqual([[account.config_dir]]);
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
