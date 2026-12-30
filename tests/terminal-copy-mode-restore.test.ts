import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { SessionManager } from "../src/server/services/session-manager";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const NAME = "wam-copy-mode-restore-test";
const tmux = (...args: string[]) => spawnSync("tmux", args, { encoding: "utf8" });

// 터미널을 위로 스크롤한 채 서버가 바뀌면 보낸 글이 사라지던 문제를 실제 tmux로 재현한다(#172).
describe.runIf(hasTmux)("위로 스크롤해 둔 터미널(#172)", () => {
  let dir = ""; let savedTmpdir: string | undefined; let savedTmux: string | undefined;
  beforeAll(() => {
    // 실제 채팅의 tmux와 섞이지 않게 전용 소켓 폴더를 쓴다.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-copy-mode-"));
    savedTmpdir = process.env.TMUX_TMPDIR; savedTmux = process.env.TMUX;
    process.env.TMUX_TMPDIR = dir; delete process.env.TMUX;
  });
  afterAll(() => {
    tmux("kill-session", "-t", `=${NAME}`);
    if (savedTmpdir === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = savedTmpdir;
    if (savedTmux !== undefined) process.env.TMUX = savedTmux;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("서버가 다시 붙거나 글을 보낼 때 현재 화면으로 돌아와 글을 전달한다", async () => {
    tmux("new-session", "-d", "-s", NAME, "-x", "256", "-y", "36", "sh -c 'seq -f line-%g 1 200; echo NOW; cat'");
    await vi.waitFor(() => expect(tmux("capture-pane", "-p", "-t", NAME).stdout).toContain("NOW"), { timeout: 5_000 });
    tmux("copy-mode", "-e", "-t", NAME); tmux("send-keys", "-X", "-t", NAME, "-N", "60", "scroll-up");

    const database = openDatabase({ dataDir: dir } as unknown as AppConfig);
    const projectId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'discovered')").run(dir).lastInsertRowid);
    const chatId = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'claude', ?, 'running', 't')").run(projectId, NAME).lastInsertRowid);
    // 현재 화면(NOW)이 보일 때만 입력할 수 있는 CLI로 둔다.
    const adapter = { id: "claude", displayLabel: "Claude", isBusy: () => false, isReady: (screen: string) => screen.includes("NOW"), detectApproval: () => null, detectModel: () => null };
    const realtime = { setTerminalHandlers: () => undefined, broadcast: () => undefined, terminal: () => undefined };
    const approvals = { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: () => undefined };
    const manager = new SessionManager(database, [adapter] as never, realtime as never, approvals as never, { notify: async () => undefined } as never, { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never);
    const internal = manager as unknown as { attach(chat: unknown): void; getChat(id: number): unknown; captureSnapshot(id: number): string; waitUntilReady(id: number, provider: string): Promise<unknown>; terminals: Map<number, { pty: { onExit(listener: () => void): void } }> };

    internal.attach(internal.getChat(chatId));
    await vi.waitFor(() => expect(internal.captureSnapshot(chatId)).toContain("NOW"), { timeout: 5_000 });

    // 같은 서버에서 다시 위로 올려 둔 채 채팅으로 보내도, 과거 화면을 기다리지 않고 바로 전달한다.
    manager.scrollTerminal(chatId, 60);
    await vi.waitFor(() => expect(internal.captureSnapshot(chatId)).not.toContain("NOW"), { timeout: 5_000 });
    const waited = vi.spyOn(internal, "waitUntilReady");
    await manager.sendPrompt(chatId, "hello-after", null as never).catch(() => undefined);
    expect(waited).not.toHaveBeenCalled();
    expect(tmux("capture-pane", "-p", "-t", NAME).stdout).toContain("hello-after");

    // 붙어 있던 터미널이 끝나며 상태를 저장하므로 그 뒤에 DB를 닫는다.
    const exited = new Promise<void>((resolve) => internal.terminals.get(chatId)!.pty.onExit(() => resolve()));
    manager.close();
    await exited;
    database.close();
  }, 40_000);

  it("오류로 남은 채팅도 CLI가 살아 있으면 서버를 켤 때 다시 붙고, 꺼졌으면 이유를 남긴다 (#365)", async () => {
    const live = `${NAME}-live`; tmux("new-session", "-d", "-s", live, "sh -c 'echo NOW; cat'"); const data = fs.mkdtempSync(path.join(dir, "data-"));
    const database = openDatabase({ dataDir: data } as unknown as AppConfig);
    const projectId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'discovered')").run(data).lastInsertRowid);
    const add = (name: string): number => Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, last_error, title) VALUES (?, 'claude', ?, 'error', '이유', 't')").run(projectId, name).lastInsertRowid);
    const alive = add(live); const dead = add(`${NAME}-dead`);
    const adapter = { id: "claude", displayLabel: "Claude", isBusy: () => false, isReady: () => true, detectApproval: () => null, detectModel: () => null };
    const approvals = { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: () => undefined };
    const manager = new SessionManager(database, [adapter] as never, { setTerminalHandlers: () => undefined, broadcast: () => undefined, terminal: () => undefined } as never, approvals as never, { notify: async () => undefined } as never, { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never);
    manager.restore();
    const state = (id: number): unknown => database.prepare("SELECT status, last_error FROM chats WHERE id = ?").get(id);
    expect(state(alive)).toEqual({ status: "running", last_error: null }); expect(state(dead)).toEqual({ status: "error", last_error: "이유" });
    const exited = new Promise<void>((resolve) => (manager as unknown as { terminals: Map<number, { pty: { onExit(done: () => void): void } }> }).terminals.get(alive)!.pty.onExit(() => resolve()));
    manager.close(); await exited; tmux("kill-session", "-t", `=${live}`); database.close();
  }, 20_000);
});
