import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";

const sendTmuxEscape = vi.fn();
vi.mock("../src/server/services/tmux-input", async (original) => ({ ...await original<object>(), sendTmuxEscape, exitTmuxCopyMode: vi.fn(), isTmuxCopyMode: vi.fn(() => false) }));
const { openDatabase } = await import("../src/server/core/database");
const { SessionManager } = await import("../src/server/services/session-manager");

it("바로 보내는 동안 CLI 대기열을 숨기되, 실제로 비워졌는지는 계속 확인한다 (#184)", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-queue-hidden-"));
  const database = openDatabase({ dataDir } as AppConfig);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', '/tmp/p')").run();
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy) VALUES (1, 1, 'claude', 'cli-queue-hidden', 'running', 'ui', 1)").run();
  let items = ["보낼 요청"];
  const adapter = { id: "claude", readCliQueue: () => items, cliSendNowKey: () => "escape" };
  const manager = new SessionManager(database, [adapter] as never, { setTerminalHandlers: () => undefined, broadcast: () => undefined } as never,
    { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined } as never, { notify: async () => undefined }, {} as never);
  (manager as unknown as { terminals: Map<number, unknown> }).terminals.set(1, { tmuxName: "cli-queue-hidden", buffer: "" });
  vi.spyOn(manager as unknown as { captureSnapshot: () => string }, "captureSnapshot").mockReturnValue("");
  const user = { id: 1, username: "admin", role: "admin" as const };

  const seen: number[] = [];
  sendTmuxEscape.mockImplementation(() => { seen.push(manager.cliQueue(1).items.length); setTimeout(() => { items = []; }, 250); });
  expect(manager.cliQueue(1).items).toEqual(["보낼 요청"]);
  await manager.withCliQueueHidden(1, () => manager.sendCliQueueNowWhenListed(1, user));
  expect(sendTmuxEscape).toHaveBeenCalledTimes(1);
  expect(items).toEqual([]);

  // 누를 때 있던 글이 나갔으면, 그 뒤에 들어온 글이 남아 있어도 보낸 것이다(#294).
  items = ["먼저 넣은 요청"];
  sendTmuxEscape.mockImplementationOnce(() => { items = ["방금 다른 세션이 보낸 글"]; });
  await manager.sendCliQueueNow(1, user);

  // 두 요청이 겹치면 둘 다 끝날 때까지 숨기고, 실패해도 숨김이 남지 않는다.
  items = ["남은 요청"];
  let finish = (): void => undefined;
  const slow = manager.withCliQueueHidden(1, () => new Promise<void>((resolve) => { finish = resolve; }));
  await expect(manager.withCliQueueHidden(1, async () => { throw new Error("실패"); })).rejects.toThrow("실패");
  seen.push(manager.cliQueue(1).items.length);
  finish();
  await slow;
  expect(seen).toEqual([0, 0]);
  expect(manager.cliQueue(1).items).toEqual(["남은 요청"]);
  database.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

it("agy가 켤 때 한 번 알려 준 중복 열기를 그 터미널이 끝날 때까지 기억한다 (#296)", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "open-elsewhere-"));
  const database = openDatabase({ dataDir } as AppConfig);
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', '/tmp/p')").run();
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'antigravity', 'open-elsewhere', 'running', 'ui')").run();
  let screen = "중복";
  const adapter = { id: "antigravity", openElsewhere: (context: { screen: string }) => context.screen === "중복" ? { where: "terminal", blocked: false } : null };
  const manager = new SessionManager(database, [adapter] as never, { setTerminalHandlers: () => undefined, broadcast: () => undefined } as never,
    { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined } as never, { notify: async () => undefined }, {} as never);
  const { terminals } = manager as unknown as { terminals: Map<number, unknown> };
  vi.spyOn(manager as unknown as { captureSnapshot: () => string }, "captureSnapshot").mockImplementation(() => screen);
  expect(manager.openElsewhere(1)).toBeNull();
  terminals.set(1, { tmuxName: "open-elsewhere" });
  expect(manager.openElsewhere(1)).toEqual({ where: "terminal", blocked: false });
  screen = "다른 화면";
  expect(manager.openElsewhere(1)).toEqual({ where: "terminal", blocked: false });
  terminals.set(1, { tmuxName: "open-elsewhere" });
  expect(manager.openElsewhere(1)).toBeNull();
  database.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
