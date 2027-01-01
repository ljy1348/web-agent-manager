import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { ProviderAdapter } from "../src/server/providers/provider";

const spawnSyncMock = vi.hoisted(() => vi.fn());
const ptySpawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({ spawnSync: spawnSyncMock, execFile: vi.fn() }));
vi.mock("node-pty", () => ({ spawn: ptySpawnMock }));

const { openDatabase } = await import("../src/server/core/database");
const { SessionManager } = await import("../src/server/services/session-manager");

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

beforeEach(() => {
  spawnSyncMock.mockReset();
  ptySpawnMock.mockReset();
  // 재시작 복구처럼 tmux 세션이 이미 살아 있는 상태를 흉내 낸다.
  spawnSyncMock.mockReturnValue({ status: 0, stderr: "", stdout: "" });
  ptySpawnMock.mockReturnValue({ pid: 4242, write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn() });
});

// 이미 tmux 세션이 있는 채팅 하나와 SessionManager를 만든다(실제 tmux·PTY 없음).
function buildManager() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-attach-size-"));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-attach-project-"));
  temporaryDirectories.push(dataDir, projectPath);
  const database = openDatabase({ dataDir } as unknown as AppConfig);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'discovered')").run(projectPath);
  const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(projectPath) as { id: number };
  const tmuxName = `wamfix_attach_${process.pid}_${Date.now()}`;
  database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'codex', ?, 'running', 'ui')").run(project.id, tmuxName);
  const chatId = (database.prepare("SELECT id FROM chats").get() as { id: number }).id;
  const adapter = {
    id: "codex",
    displayLabel: "codex",
    createLaunch: () => ({ command: "codex", args: [] }),
    detectModel: () => null,
    isReady: () => false,
    isBusy: () => false,
    detectApproval: () => null,
  } as unknown as ProviderAdapter;
  const realtime = { setTerminalHandlers: () => undefined, broadcast: vi.fn(), terminal: vi.fn() };
  const approvals = { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: vi.fn() };
  const manager = new SessionManager(database, [adapter], realtime as never, approvals as never, { notify: vi.fn().mockResolvedValue(undefined) }, { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never);
  return { database, manager, chatId, tmuxName, realtime };
}

// spawnSync로 나간 tmux 상태줄·창 크기 변경 호출 인자만 순서대로 모은다.
function viewFitCalls(): string[][] {
  return spawnSyncMock.mock.calls.map((call) => call[1] as string[]).filter((args) => args?.[0] === "set-option" || args?.[0] === "resize-window");
}

describe("tmux 재연결 시 서버 화면 영역 맞춤 (#235)", () => {
  it("이미 있는 tmux 세션에 붙기 전에 상태줄을 끄고 창을 서버 PTY와 같은 256x36으로 맞춘다", () => {
    const { manager, chatId, tmuxName } = buildManager();

    manager.start(chatId, false);

    // set-option의 -t는 창 대상이라 `=이름:` 형식이어야 tmux 3.4에서 실제로 적용된다.
    expect(viewFitCalls()).toEqual([
      ["set-option", "-t", `=${tmuxName}:`, "status", "off"],
      ["resize-window", "-t", `=${tmuxName}:`, "-x", "256", "-y", "36"],
    ]);
    const [command, args, options] = ptySpawnMock.mock.calls[0] as [string, string[], { cols: number; rows: number }];
    expect([command, args[0], options.cols, options.rows]).toEqual(["tmux", "attach-session", 256, 36]);
    // 서버 클라이언트가 붙기 전에 창이 맞춰져 있어야 첫 화면부터 하단이 잘리지 않는다.
    const resizeIndex = spawnSyncMock.mock.calls.findIndex((call) => (call[1] as string[])?.[0] === "resize-window");
    expect(spawnSyncMock.mock.invocationCallOrder[resizeIndex]).toBeLessThan(ptySpawnMock.mock.invocationCallOrder[0]);
    manager.close();
  });

  // 서버를 다시 켜면 화면이 터미널보다 먼저 구독한다. 그때 청한 줄 수를 잊으면 기본 36줄이 된다(#358).
  it("터미널이 붙기 전에 화면이 청한 줄 수로 붙고, 보는 화면이 없어지면 기본으로 돌아간다", () => {
    const { manager, chatId, tmuxName, realtime } = buildManager();
    const internals = manager as unknown as { terminals: Map<number, { rows: number; pty: { onData: ReturnType<typeof vi.fn> } }>; attach(chat: unknown): void; getChat(id: number): unknown; releaseTerminalView(id: number): void };

    manager.resizeTerminal(chatId, 70);
    manager.start(chatId, false);
    expect(viewFitCalls().at(-1)).toEqual(["resize-window", "-t", `=${tmuxName}:`, "-x", "256", "-y", "70"]);
    expect((ptySpawnMock.mock.calls[0][2] as { rows: number }).rows).toBe(70);
    const terminal = internals.terminals.get(chatId)!;
    expect(terminal.rows).toBe(70);
    terminal.pty.onData.mock.calls[0][0]("hello");
    expect(realtime.terminal).toHaveBeenLastCalledWith(chatId, "hello", 70);

    // CLI를 다시 켠 경우도 같다.
    internals.terminals.delete(chatId);
    internals.attach(internals.getChat(chatId));
    expect(internals.terminals.get(chatId)!.rows).toBe(70);
    internals.releaseTerminalView(chatId);
    internals.terminals.delete(chatId);
    internals.attach(internals.getChat(chatId));
    expect(internals.terminals.get(chatId)!.rows).toBe(36);
    manager.close();
  });

  it("상태줄 끄기·창 크기 조정이 실패해도 터미널 연결과 실행 상태는 유지한다", () => {
    spawnSyncMock.mockImplementation((_command: string, args: string[]) => (
      args[0] === "resize-window" || args[0] === "set-option" ? { status: 1, stderr: "no such session", stdout: "" } : { status: 0, stderr: "", stdout: "" }
    ));
    const { database, manager, chatId } = buildManager();

    expect(() => manager.start(chatId, false)).not.toThrow();

    expect(viewFitCalls()).toHaveLength(2);
    expect((manager as unknown as { terminals: Map<number, unknown> }).terminals.has(chatId)).toBe(true);
    expect(database.prepare("SELECT status FROM chats WHERE id = ?").get(chatId)).toEqual({ status: "running" });
    manager.close();
  });

  // 새 채팅을 바로 중지하면 빈 채팅이 지워지는데, 권한 모드 확인이 뒤늦게 그 채팅을 찾다 서버 오류를 냈다(#246).
  it("권한 모드를 기다리는 사이 채팅이 지워지면 조용히 멈춘다", async () => {
    const { database, manager, chatId } = buildManager();
    const internals = manager as unknown as { terminals: Map<number, unknown>; detectAndStorePermissionMode(id: number, timeoutMs: number): Promise<void> };
    internals.terminals.set(chatId, {});
    const waiting = internals.detectAndStorePermissionMode(chatId, 5_000);
    internals.terminals.delete(chatId);
    database.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
    await expect(waiting).resolves.toBeUndefined();
  });
});
