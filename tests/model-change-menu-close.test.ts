import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { ProviderAdapter } from "../src/server/providers/provider";

const sendTmuxEscape = vi.fn();
const pastePromptToTmux = vi.fn();
const sendTmuxEnter = vi.fn();

vi.mock("../src/server/services/tmux-input", () => ({
  pastePromptToTmux,
  sendTmuxEnter,
  sendTmuxEscape,
  sendTmuxDown: vi.fn(),
  sendTmuxBackspace: vi.fn(),
  sendTmuxLeft: vi.fn(),
  sendTmuxRight: vi.fn(),
  sendTmuxShiftTab: vi.fn(),
  sendTmuxText: vi.fn(),
  scrollTmuxHistory: vi.fn(),
  exitTmuxCopyMode: vi.fn(),
  isTmuxCopyMode: vi.fn(() => false),
  resizeTmuxWindow: vi.fn(),
  exactTmuxTarget: (name: string) => `=${name}:`,
}));

const { openDatabase } = await import("../src/server/core/database");
const { SessionManager } = await import("../src/server/services/session-manager");

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

beforeEach(() => {
  sendTmuxEscape.mockReset();
  pastePromptToTmux.mockReset();
  sendTmuxEnter.mockReset();
});

// 모델 선택이 실패하는 Claude 채팅 하나와, 준비 대기·화면 캡처를 가짜로 바꾼 SessionManager를 만든다.
function buildManager(screen: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-model-close-"));
  temporaryDirectories.push(dataDir);
  const database = openDatabase({ dataDir } as unknown as AppConfig);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'discovered')").run(dataDir);
  const project = database.prepare("SELECT id FROM projects").get() as { id: number };
  database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, busy) VALUES (?, 'claude', 'wamfix_model_close', 'running', 'ui', 0)").run(project.id);
  const chatId = (database.prepare("SELECT id FROM chats").get() as { id: number }).id;
  const applyModelSelection = vi.fn(async () => { throw new Error("Claude 현재 모델 메뉴에서 선택 항목을 찾지 못했습니다."); });
  const adapter = {
    id: "claude",
    displayLabel: "Claude",
    applyModelSelection,
    isModelMenu: (output: string, part: string) => part === "models" && output.includes("Select model"),
    isReady: () => true,
    isBusy: () => false,
    detectApproval: () => null,
  } as unknown as ProviderAdapter;
  const manager = new SessionManager(
    database,
    [adapter],
    { setTerminalHandlers: () => undefined, broadcast: vi.fn(), terminal: vi.fn() } as never,
    { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined } as never,
    { notify: async () => undefined },
    { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never,
  );
  const terminal = { tmuxName: "wamfix_model_close", rows: 36, buffer: "" };
  const internals = manager as unknown as { waitUntilReady: () => Promise<unknown>; captureSnapshot: () => string };
  internals.waitUntilReady = async () => terminal;
  internals.captureSnapshot = () => screen;
  const admin = { id: 1, username: "admin", role: "admin" } as never;
  return { database, manager, chatId, applyModelSelection, admin };
}

describe("모델 적용 실패 시 /model 메뉴 정리 (#236)", () => {
  it("선택에 실패하고 화면이 아직 모델 메뉴면 Esc로 닫은 뒤 원래 오류를 돌려준다", async () => {
    const { database, manager, chatId, applyModelSelection, admin } = buildManager("Select model\n  1. Default (recommended)  Opus 5.6 · For complex work");

    await expect(manager.changeModel(chatId, 2, "alias:opus", "high", admin, "Opus 5.6")).rejects.toThrow("선택 항목을 찾지 못했습니다");

    // 실제 이름이 어댑터까지 전달돼야 새 메뉴 표기에서도 항목을 다시 찾을 수 있다.
    expect(applyModelSelection).toHaveBeenCalledWith(expect.anything(), 2, "high", "alias:opus", "Opus 5.6");
    expect(sendTmuxEscape).toHaveBeenCalledTimes(1);
    expect(sendTmuxEscape).toHaveBeenCalledWith("wamfix_model_close");
    manager.close();
    database.close();
  });

  it("실패 뒤 화면이 모델 메뉴가 아니면 Esc를 보내지 않는다", async () => {
    const { database, manager, chatId, admin } = buildManager("> \n? for shortcuts");

    await expect(manager.changeModel(chatId, 2, "alias:opus", null, admin)).rejects.toThrow("선택 항목을 찾지 못했습니다");

    expect(sendTmuxEscape).not.toHaveBeenCalled();
    manager.close();
    database.close();
  });

  it("창이 여러 단계인 CLI는 창이 남지 않을 때까지 닫고, 닫힌 뒤에는 Esc를 더 보내지 않는다 (#270)", async () => {
    const { manager, chatId } = buildManager("Select reasoning"); const screens = ["Select reasoning", "Select model", "composer", "composer"];
    const inner = manager as unknown as { adapters: Map<string, ProviderAdapter>; captureSnapshot: () => string }; const adapter = inner.adapters.get("claude")!;
    adapter.hasOpenModelMenu = (output) => output.startsWith("Select"); inner.captureSnapshot = () => screens[sendTmuxEscape.mock.calls.length]!;
    await expect(manager.changeModel(chatId, 1, "x", null, { id: 1, username: "a", role: "admin" } as never)).rejects.toThrow("선택 항목을 찾지 못했습니다");
    expect(sendTmuxEscape).toHaveBeenCalledTimes(2);
  });
});
