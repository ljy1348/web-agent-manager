import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import type { ProviderAdapter } from "../src/server/providers/provider";

const tmuxMocks = vi.hoisted(() => ({
  pastePromptToTmux: vi.fn(),
  sendTmuxEnter: vi.fn(),
  sendTmuxBackspace: vi.fn(),
  sendTmuxEscape: vi.fn(),
}));

vi.mock("../src/server/services/tmux-input", () => ({
  ...tmuxMocks,
  sendTmuxLeft: vi.fn(),
  sendTmuxRight: vi.fn(),
  sendTmuxShiftTab: vi.fn(),
  sendTmuxText: vi.fn(),
  scrollTmuxHistory: vi.fn(() => false),
  exitTmuxCopyMode: vi.fn(),
  resizeTmuxWindow: vi.fn(),
}));

const { openDatabase } = await import("../src/server/core/database");
const { SessionManager } = await import("../src/server/services/session-manager");
const { claudeQueuedPromptRecorded } = await import("../src/server/providers/claude");

const temporaryDirectories: string[] = [];

// 실제 PTY 없이 공급자별 준비·제출 상태 전환만 제어하는 SessionManager를 만든다.
function buildManager(initialScreen: string, provider: "codex" | "claude" = "codex", readPromptDraft?: (output: string) => string | null) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-prompt-submit-data-"));
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-prompt-submit-project-"));
  temporaryDirectories.push(dataDir, projectPath);
  const database = openDatabase({ dataDir } as unknown as AppConfig);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'discovered')").run(projectPath);
  const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(projectPath) as { id: number };
  database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, busy) VALUES (?, ?, 'web-agent-manager-test-prompt-submit', 'running', 'ui', 0)").run(project.id, provider);
  const chatId = (database.prepare("SELECT id FROM chats").get() as { id: number }).id;
  let screen = initialScreen;
  const adapter = {
    id: provider,
    displayLabel: provider === "codex" ? "Codex" : "Claude",
    promptQuirks: { pasteSubmitDelayMs: provider === "claude" ? 160 : undefined, verifyPromptSubmission: true },
    isReady: (output: string) => output.trim() === "ready",
    isBusy: (output: string) => output.trim() === "busy",
    isInitializing: (output: string) => output.trim() === "initializing",
    detectApproval: () => null,
    ...(readPromptDraft ? { readPromptDraft } : {}),
  } as unknown as ProviderAdapter;
  const realtime = { setTerminalHandlers: () => undefined, broadcast: vi.fn() };
  const approvals = {
    setTerminalDecisionHandler: () => undefined,
    setTerminalLiveCheckHandler: () => undefined,
    createTerminalApproval: vi.fn(() => "auto-approval-id"),
    autoResolve: vi.fn(),
  };
  const manager = new SessionManager(database, [adapter], realtime as never, approvals as never, { notify: async () => undefined }, { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never);
  const terminal = {
    pty: { write: vi.fn(), resize: vi.fn() },
    screen: { visibleText: () => screen },
    rows: 36,
    buffer: "",
    approvalFingerprint: null,
    approvalCandidateFingerprint: null,
    tmuxName: "web-agent-manager-test-prompt-submit",
  };
  (manager as unknown as { terminals: Map<number, unknown> }).terminals.set(chatId, terminal);
  return { database, manager, chatId, adapter, setScreen: (value: string) => { screen = value; } };
}

// 테스트가 확인할 현재 busy 값을 읽는다.
function chatBusy(database: ReturnType<typeof openDatabase>, chatId: number): number {
  return (database.prepare("SELECT busy FROM chats WHERE id = ?").get(chatId) as { busy: number }).busy;
}

beforeEach(() => {
  vi.useFakeTimers();
  tmuxMocks.pastePromptToTmux.mockReset();
  tmuxMocks.sendTmuxEnter.mockReset();
  tmuxMocks.sendTmuxBackspace.mockReset();
  tmuxMocks.sendTmuxEscape.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

describe("터미널 진단 스냅샷", () => {
  it("같은 화면에서 서버 DB 상태와 어댑터 판정·대기 승인 정보를 읽기 전용으로 보존한다", () => {
    const { database, manager, chatId } = buildManager("busy", "codex", (output) => output === "busy" ? "남은 초안" : null);
    database.prepare(`
      INSERT INTO approvals(id, chat_id, provider, request_type, request_payload, status)
      VALUES ('approval-snapshot', ?, 'codex', 'terminal_approval', '{}', 'pending')
    `).run(chatId);

    const snapshot = manager.captureTerminalDiagnostic(chatId);

    expect(snapshot).toMatchObject({
      schemaVersion: 1,
      serverPid: process.pid,
      chat: { id: chatId, provider: "codex", status: "running", busy: false },
      terminal: { attached: true, rows: 36, copyMode: false },
      classification: { isBusy: true, isReady: false, promptDraft: "남은 초안", approval: null, permissionMode: null },
      pendingApprovals: [{ id: "approval-snapshot", requestType: "terminal_approval", status: "pending" }],
      screen: "busy",
    });
    expect(new Date(snapshot.capturedAt).toString()).not.toBe("Invalid Date");
    expect(chatBusy(database, chatId)).toBe(0);
    database.close();
  });

  it("연결된 터미널이 없으면 빈 파일 대신 명확한 오류를 낸다", () => {
    const { database, manager, chatId } = buildManager("ready");
    (manager as unknown as { terminals: Map<number, unknown> }).terminals.delete(chatId);

    expect(() => manager.captureTerminalDiagnostic(chatId)).toThrow("실행 중인 터미널이 없어");
    database.close();
  });
});

// 실제 화면에서 확인한 동작을 단순화한다: "> "는 입력창, "panel"은 명령이 연 창이다(#107).
describe("슬래시 명령 전송", () => {
  const draft = (screen: string): string | null => screen.startsWith("> ") ? screen.slice(2) : screen === "ready" ? "" : null;
  // 붙여넣기는 입력창에 글을 넣고, Enter는 넘겨받은 다음 화면으로 바꾼다.
  function build(onEnter: (typed: string) => string, provider: "codex" | "claude" = "codex") {
    const built = buildManager("ready", provider, draft);
    if (provider === "codex") Object.assign(built.adapter.promptQuirks!, { slashCommandConfirmDelayMs: 200 });
    let typed = "";
    tmuxMocks.pastePromptToTmux.mockImplementation((_name: string, text: string) => { typed = text; built.setScreen(`> ${text}`); });
    tmuxMocks.sendTmuxEnter.mockImplementation(() => built.setScreen(onEnter(typed)));
    tmuxMocks.sendTmuxEscape.mockImplementation(() => built.setScreen("ready"));
    const scan = () => (built.manager as unknown as { syncTerminalBusy(chat: unknown): void }).syncTerminalBusy({ id: built.chatId, provider });
    const send = async (text: string) => { const sending = built.manager.sendPrompt(built.chatId, text, null); await vi.advanceTimersByTimeAsync(8_000); await sending; };
    return { ...built, scan, send };
  }

  it("한 번에 실행되면 두 번째 Enter로 열린 메뉴의 첫 항목을 고르지 않는다", async () => {
    const { database, send } = build(() => "panel");
    await send("/permissions");
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    database.close();
  });

  it("첫 Enter가 자동완성만 확정해 명령이 남아 있으면 한 번 더 보낸다", async () => {
    let presses = 0;
    const { database, send } = build((typed) => (presses += 1) === 1 ? `> ${typed}` : "panel");
    await send("/status");
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(2);
    database.close();
  });

  it.each(["codex", "claude"] as const)("창만 연 명령은 작업 중을 풀고 다음 메시지를 보낼 때 창을 닫는다(%s)", async (provider) => {
    const { database, chatId, send } = build((typed) => typed.startsWith("/") ? "panel" : "busy", provider);
    // 화면이 더 바뀌지 않아도 주기 검사를 기다리지 않고 스스로 풀린다.
    await send("/status");
    expect(chatBusy(database, chatId)).toBe(0);
    expect(tmuxMocks.sendTmuxEscape).not.toHaveBeenCalled();

    await send("이어서 해줘");
    expect(tmuxMocks.sendTmuxEscape).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenLastCalledWith(expect.any(String), "이어서 해줘");
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("명령이 실제 작업을 시작했으면 도중의 낯선 화면으로 작업 중을 끄지 않는다", async () => {
    const { database, manager, chatId, scan, send, setScreen } = build(() => "busy");
    await send("/compact");
    scan();
    setScreen("panel");
    scan();
    expect(chatBusy(database, chatId)).toBe(1);
    // 그 화면은 작업이 띄운 질문일 수 있으므로 다음 메시지를 보내도 Escape로 닫지 않는다.
    const sending = manager.sendPrompt(chatId, "다음 질문", null).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    await sending;
    expect(tmuxMocks.sendTmuxEscape).not.toHaveBeenCalled();
    database.close();
  });

  it("일반 메시지로 시작한 작업은 낯선 화면이 나와도 작업 중을 유지하고 Escape를 보내지 않는다", async () => {
    const { database, chatId, scan, send, setScreen } = build(() => "busy");
    await send("작업해줘");
    setScreen("panel");
    await vi.advanceTimersByTimeAsync(5_000);
    scan();
    expect(chatBusy(database, chatId)).toBe(1);
    expect(tmuxMocks.sendTmuxEscape).not.toHaveBeenCalled();
    database.close();
  });

  it("준비 명령이 필요한 명령은 준비 명령을 먼저 보내고, 반영되지 않으면 열린 창을 닫고 원래 명령을 보낸다", async () => {
    for (const supported of [true, false]) {
      tmuxMocks.sendTmuxEscape.mockReset();
      tmuxMocks.pastePromptToTmux.mockReset();
      let enabled = false;
      const { database, adapter, send } = build((typed) => {
        if (typed !== "/goal") return "busy";
        enabled = supported;
        return supported ? "ready" : "panel";
      });
      Object.assign(adapter, { slashCommandPrelude: () => ({ command: "/goal", applied: () => enabled }) });
      await send("/goal 테스트를 모두 고쳐줘");
      expect(tmuxMocks.pastePromptToTmux.mock.calls.map((call) => call[1])).toEqual(["/goal", "/goal 테스트를 모두 고쳐줘"]);
      expect(tmuxMocks.sendTmuxEscape).toHaveBeenCalledTimes(supported ? 0 : 1);
      database.close();
    }
  });
});

describe("Codex 채팅 제출 확인", () => {
  it("resume 초기화 화면이 끝나기 전에는 composer가 보여도 질문을 붙여넣지 않는다", async () => {
    const draftReader = (output: string): string | null => output.startsWith("> ") ? output.slice(2) : output.trim() === "initializing" || output.trim() === "ready" ? "" : null;
    const { database, manager, chatId, setScreen } = buildManager("initializing", "codex", draftReader);
    tmuxMocks.pastePromptToTmux.mockImplementation((_name: string, text: string) => setScreen(`> ${text}`));
    setTimeout(() => setScreen("ready"), 300);
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "재개 뒤 질문", null);
    await vi.advanceTimersByTimeAsync(200);
    expect(tmuxMocks.pastePromptToTmux).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;

    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    database.close();
  });

  it("첫 Enter 뒤 작업중 화면이면 즉시 제출 성공으로 처리한다", async () => {
    const { database, manager, chatId } = buildManager("busy");

    await manager.sendPrompt(chatId, "짧은 질문", null);

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    expect(chatBusy(database, chatId)).toBe(1);
    expect(database.prepare("SELECT chat_id AS chatId, prompt FROM chat_history_claims").get())
      .toEqual({ chatId, prompt: "짧은 질문" });
    database.close();
  });

  it("본문이 입력창에 남으면 Enter를 한 번만 재시도한다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready");
    tmuxMocks.sendTmuxEnter.mockImplementation(() => {
      setScreen(tmuxMocks.sendTmuxEnter.mock.calls.length === 1 ? "draft" : "busy");
    });

    const sending = manager.sendPrompt(chatId, "재시도 질문", null);
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(2);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("새 세션 MCP 부팅 busy 중에도 composer에 프롬프트가 남으면 Enter를 재시도한다", async () => {
    const draftReader = (output: string): string | null => {
      if (output.trim() === "busy") return "전송되지 않은 위임 프롬프트";
      if (output.trim() === "ready") return "";
      return null;
    };
    const { database, manager, chatId, setScreen } = buildManager("ready", "codex", draftReader);
    tmuxMocks.sendTmuxEnter.mockImplementation(() => {
      setScreen(tmuxMocks.sendTmuxEnter.mock.calls.length === 1 ? "busy" : "ready");
    });

    const sending = manager.sendPrompt(chatId, "새 Codex 위임", null);
    await vi.advanceTimersByTimeAsync(3_000);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(2);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("기존 Codex 세션은 busy 화면만으로 성공 처리하지 않고 실제 새 user 기록을 확인한다", async () => {
    const { database, manager, chatId, adapter, setScreen } = buildManager("ready", "codex");
    const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-prompt-history-"));
    temporaryDirectories.push(historyDir);
    const historyFile = path.join(historyDir, "session.json");
    let users = [{ id: "old-user", content: "이전 질문" }];
    const persist = () => fs.writeFileSync(historyFile, JSON.stringify(users));
    persist();
    adapter.parseHistoryFile = () => ({
      sessionId: "session-1",
      provider: "codex",
      title: "기존 세션",
      cwd: historyDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      historyFile,
      messages: users.map((item) => ({ id: item.id, role: "user" as const, kind: "message", content: item.content, createdAt: new Date().toISOString() })),
    });
    database.prepare("UPDATE chats SET history_file = ?, provider_session_id = 'session-1' WHERE id = ?").run(historyFile, chatId);
    tmuxMocks.sendTmuxEnter.mockImplementation(() => {
      setScreen("busy");
      if (tmuxMocks.sendTmuxEnter.mock.calls.length === 2) {
        users = [...users, { id: "new-user", content: "실제 질문" }];
        persist();
      }
    });

    const sending = manager.sendPrompt(chatId, "실제 질문", null);
    await vi.advanceTimersByTimeAsync(2_000);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(2);
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("Enter를 세 번 더 시도해도 제출되지 않으면 초안을 지우고 busy를 원복한다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready");
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("draft"));
    const sending = manager.sendPrompt(chatId, "실패😀", null).then(() => null, (error: Error) => error);

    await vi.advanceTimersByTimeAsync(7_000);
    const error = await sending;

    expect(error?.message).toContain("제출을 확인하지 못했습니다");
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(4);
    expect(tmuxMocks.sendTmuxBackspace).toHaveBeenCalledWith("web-agent-manager-test-prompt-submit", 3);
    expect(chatBusy(database, chatId)).toBe(0);
    expect((database.prepare("SELECT COUNT(*) AS count FROM chat_history_claims").get() as { count: number }).count).toBe(0);
    database.close();
  });

  it("원장 추적 전송은 ACK가 모호해도 Enter를 반복하거나 초안을 지우지 않는다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready");
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("draft"));
    const sending = manager.sendPrompt(chatId, "한 번만 시도", null, { trackedDelivery: true }).then(() => null, (error: Error) => error);

    await vi.advanceTimersByTimeAsync(7_000);
    const error = await sending;

    expect(error?.name).toBe("PromptDeliveryUnknownError");
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    expect((database.prepare("SELECT COUNT(*) AS count FROM chat_history_claims").get() as { count: number }).count).toBe(1);
    expect(chatBusy(database, chatId)).toBe(0);
    database.close();
  });
});

describe("Claude 채팅 제출 확인", () => {
  it("붙여넣기 직후 Enter가 소비돼 초안이 남으면 한 번만 재시도한다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready", "claude");
    tmuxMocks.sendTmuxEnter.mockImplementation(() => {
      setScreen(tmuxMocks.sendTmuxEnter.mock.calls.length === 1 ? "draft" : "busy");
    });

    const sending = manager.sendPrompt(chatId, "긴 위임 프롬프트", null);
    await vi.advanceTimersByTimeAsync(2_500);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(2);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("초기화 중인 terminal map이 있어도 빈 입력 프롬프트가 나타난 뒤 붙여넣는다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("booting", "claude");
    setTimeout(() => setScreen("ready"), 300);
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "준비 뒤 전송", null);
    await vi.advanceTimersByTimeAsync(200);
    expect(tmuxMocks.pastePromptToTmux).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;

    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("Enter를 세 번 더 시도해도 제출되지 않으면 Claude 오류로 남기고 초안을 지운다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready", "claude");
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("draft"));
    const sending = manager.sendPrompt(chatId, "실패 위임", null).then(() => null, (error: Error) => error);

    await vi.advanceTimersByTimeAsync(7_500);
    const error = await sending;

    expect(error?.message).toContain("Claude가 메시지 제출을 확인하지 못했습니다");
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(4);
    expect(tmuxMocks.sendTmuxBackspace).toHaveBeenCalledTimes(1);
    expect(chatBusy(database, chatId)).toBe(0);
    database.close();
  });
});

// 채팅 #257 교착의 회귀 방어다. 입력창에 미전송 초안이 남으면 isReady·isBusy가 동시에 false여서 예전에는
// 준비 대기가 15초마다 타임아웃하며 상태를 error로 덮어써 웹에서 복구할 수 없었다. 이제는 초안이 남은
// 입력창도 입력 가능으로 보고, 남은 글자를 지운 뒤 새 입력으로 덮어쓴다.
describe("입력창에 남은 초안 덮어쓰기", () => {
  const draftReader = (output: string): string | null => {
    const screen = output.trim();
    if (screen === "draft") return "남은초안";
    if (screen === "ready" || screen === "busy") return "";
    return null;
  };

  it("초안이 남아 준비·작업중이 모두 아닌 화면에서도 초안을 지우고 전송한다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("draft", "claude", draftReader);
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "새 질문", null);
    await vi.advanceTimersByTimeAsync(2_500);
    await sending;

    expect(tmuxMocks.sendTmuxBackspace).toHaveBeenCalledWith("web-agent-manager-test-prompt-submit", 4);
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledWith("web-agent-manager-test-prompt-submit", "새 질문");
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  // #100: 화면에서는 첫 줄만 읽히므로 그 글자 수만 지우면 앞부분이 남아 새 글과 이어 붙었다.
  it("여러 줄 초안도 첫 줄 길이만 지우지 않고 입력창이 빌 때까지 지운 뒤 붙여넣는다", async () => {
    let composer = `${"가".repeat(60)}\n${"나".repeat(76)}`;
    let submitted = false;
    const { database, manager, chatId } = buildManager("draft", "codex", () => submitted ? "" : composer.split("\n")[0]!);
    tmuxMocks.sendTmuxBackspace.mockImplementation((_name: string, count: number) => { composer = [...composer].slice(0, -count).join(""); });
    tmuxMocks.pastePromptToTmux.mockImplementation((_name: string, text: string) => { composer += text; });
    tmuxMocks.sendTmuxEnter.mockImplementation(() => { submitted = true; });

    const sending = manager.sendPrompt(chatId, "새 질문", null);
    await vi.advanceTimersByTimeAsync(2_500);
    await sending;

    expect(composer).toBe("새 질문");
    database.close();
  });

  it("실행 표식 없이 composer 초안만 남았으면 고착된 busy를 대기 상태로 내린다", () => {
    const { database, manager, chatId } = buildManager("draft", "codex", draftReader);
    database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(chatId);
    const chat = (manager as unknown as { getChat(id: number): unknown }).getChat(chatId);

    (manager as unknown as { syncTerminalBusy(chat: unknown, snapshot: string): void }).syncTerminalBusy(chat, "draft");

    expect(chatBusy(database, chatId)).toBe(0);
    database.close();
  });

  it("입력창이 비어 있으면 지울 초안이 없어 백스페이스를 보내지 않는다", async () => {
    const { database, manager, chatId } = buildManager("busy", "claude", draftReader);

    const sending = manager.sendPrompt(chatId, "작업 중 추가 입력", null);
    await vi.advanceTimersByTimeAsync(2_500);
    await sending;

    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledWith("web-agent-manager-test-prompt-submit", "작업 중 추가 입력");
    database.close();
  });

  it("입력창이 없는 승인·메뉴 화면에서는 전송하지 않고 이유를 알린다", async () => {
    const { database, manager, chatId } = buildManager("menu", "claude", draftReader);

    const sending = manager.sendPrompt(chatId, "보내면 안 되는 입력", null).then(() => null, (error: Error) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    const error = await sending;

    expect(error?.message).toContain("CLI가 입력 가능한 상태가 되지 않았습니다");
    expect(tmuxMocks.pastePromptToTmux).not.toHaveBeenCalled();
    database.close();
  });

  it("살아 있는 CLI에 글을 넣지 못해도 채팅은 하던 상태로 두고, 오류로 남아 있었으면 되돌린다 (#365)", async () => {
    const { database, manager, chatId } = buildManager("menu", "claude", draftReader);
    const state = (): unknown => database.prepare("SELECT status, last_error, busy FROM chats WHERE id = ?").get(chatId);
    for (const status of ["running", "error"]) {
      database.prepare("UPDATE chats SET status = ?, busy = ? WHERE id = ?").run(status, status === "running" ? 1 : 0, chatId);
      const sending = manager.sendPrompt(chatId, "보내면 안 되는 입력", null).then(() => null, (error: Error) => error);
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await sending)?.message).toContain("CLI가 입력 가능한 상태가 되지 않았습니다");
      expect(state()).toEqual({ status: "running", last_error: null, busy: status === "running" ? 1 : 0 });
    }
    database.close();
  });

  it("고를 것 없이 남은 한도 안내는 전송을 막지 않고, 실제 메뉴는 막는다 (#362)", async () => {
    const { database, manager, chatId, adapter, setScreen } = buildManager("ready", "codex", draftReader);
    let requestType = "session_limit_notice"; adapter.detectApproval = () => ({ requestType, summary: "try again at 2:15 PM" });
    tmuxMocks.pastePromptToTmux.mockImplementation(() => setScreen("draft")); tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));
    const sending = manager.sendPrompt(chatId, "이어서 해 줘", null); await vi.advanceTimersByTimeAsync(3_000); await sending;
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1);

    requestType = "rate_limit_options"; setScreen("ready"); database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(chatId);
    const blocked = manager.sendPrompt(chatId, "막혀야 하는 글", null).then(() => null, (error: Error) => error); await vi.advanceTimersByTimeAsync(3_000);
    expect((await blocked)?.message).toContain("승인 요청이 떠 있어"); expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1);
    database.close();
  });

  it("CLI가 스스로 띄운 선택 창에는 글을 넣지 않고 바로 이유를 알리며 채팅을 오류로 두지 않는다(#205)", async () => {
    const { database, manager, chatId, adapter } = buildManager("menu", "claude", draftReader);
    adapter.isMenuOpen = (output: string) => output.trim() === "menu";

    const sending = manager.sendPrompt(chatId, "보내면 안 되는 입력", null).then(() => null, (error: Error) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    const error = await sending;

    expect(error?.message).toContain("선택 창을 띄우고 있어");
    expect(tmuxMocks.pastePromptToTmux).not.toHaveBeenCalled();
    expect(database.prepare("SELECT status, busy FROM chats WHERE id = ?").get(chatId)).toEqual({ status: "running", busy: 0 });
    database.close();
  });

  it("CLI의 첫 실행 화면은 시간이 다 될 때까지 기다리지 않고 바로 이유를 알리며, 스치는 화면은 기다렸다 보낸다(#258)", async () => {
    const { database, manager, chatId, adapter, setScreen } = buildManager("startup", "claude", draftReader);
    adapter.readStartupBlocker = (output: string) => output.trim() === "startup" ? "setup" : null;

    const sending = manager.sendPrompt(chatId, "보내면 안 되는 입력", null).then(() => null, (error: Error) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await sending)?.message).toContain("첫 설정이 끝나지 않아");
    expect(tmuxMocks.pastePromptToTmux).not.toHaveBeenCalled();
    expect(database.prepare("SELECT status, busy FROM chats WHERE id = ?").get(chatId)).toEqual({ status: "running", busy: 0 });

    tmuxMocks.pastePromptToTmux.mockImplementation(() => setScreen("draft"));
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));
    const retry = manager.sendPrompt(chatId, "다시 보낸 입력", null);
    await vi.advanceTimersByTimeAsync(800);
    setScreen("ready");
    await vi.advanceTimersByTimeAsync(3_000);
    await retry;
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1);
    database.close();
  });
});

describe("위임 채팅 origin 승격", () => {
  it("사람이 직접 보낸 프롬프트는 origin을 user로 승격한다", async () => {
    const { database, manager, chatId } = buildManager("busy");
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'hash', 'admin')").run();
    database.prepare("UPDATE chats SET origin = 'delegation' WHERE id = ?").run(chatId);

    await manager.sendPrompt(chatId, "직접 이어서 작업하세요.", { id: 1, username: "admin", role: "admin" });

    expect((database.prepare("SELECT origin FROM chats WHERE id = ?").get(chatId) as { origin: string }).origin).toBe("user");
    expect((database.prepare("SELECT last_user_activity_at AS value FROM chats WHERE id = ?").get(chatId) as { value: string | null }).value).not.toBeNull();
    database.close();
  });

  it("실제 제출이 실패해도 웹 사용자의 전송 시각은 즉시 남긴다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready", "codex");
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'hash', 'admin')").run();
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("draft"));

    const sending = manager.sendPrompt(chatId, "실패해도 활동", { id: 1, username: "admin", role: "admin" }).then(() => null, (error: Error) => error);
    const activity = (database.prepare("SELECT last_user_activity_at AS value FROM chats WHERE id = ?").get(chatId) as { value: string | null }).value;
    expect(activity).not.toBeNull();
    await vi.advanceTimersByTimeAsync(7_000);
    expect((await sending)?.message).toContain("제출을 확인하지 못했습니다");
    database.close();
  });

  it("user가 null인 시스템 자동 입력은 origin을 바꾸지 않는다", async () => {
    const { database, manager, chatId } = buildManager("busy");
    database.prepare("UPDATE chats SET origin = 'delegation' WHERE id = ?").run(chatId);

    await manager.sendPrompt(chatId, "위임 작업입니다.", null);

    expect((database.prepare("SELECT origin FROM chats WHERE id = ?").get(chatId) as { origin: string }).origin).toBe("delegation");
    database.close();
  });
});

// #98 회귀 방어: Codex 전송 확인이 실제 제출을 실패로 오판하거나(대기열·기록 지연), 작업 중 후속 입력을
// 확인하지 않던 문제. 실패는 글이 입력창에 계속 남아 있을 때만 판정한다.
describe("전송 확인 증거 확대(#98)", () => {
  // "draft"면 보낸 글이 입력창에 남은 상태, "ready"·"busy"면 빈 입력창, "menu"면 입력창이 없는 화면이다.
  const draftReader = (output: string): string | null => {
    const screen = output.trim();
    if (screen === "draft") return "보낸 질문";
    if (screen === "ready" || screen === "busy") return "";
    return null;
  };

  it("기록 있는 Codex 채팅은 JSONL 기록이 늦어도 입력창이 비워지면 성공 처리하고 입력을 지우지 않는다", async () => {
    const { database, manager, chatId, adapter, setScreen } = buildManager("ready", "codex", draftReader);
    const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-prompt-history-"));
    temporaryDirectories.push(historyDir);
    const historyFile = path.join(historyDir, "session.json");
    fs.writeFileSync(historyFile, "[]");
    // 대기열에 들어간 질문은 한참 뒤에야 기록된다(실측 #1061: 7.6초). 여기서는 끝까지 기록하지 않는다.
    adapter.parseHistoryFile = () => ({ sessionId: "s", provider: "codex", title: "t", cwd: historyDir, createdAt: "", updatedAt: "", historyFile, messages: [] });
    database.prepare("UPDATE chats SET history_file = ?, provider_session_id = 's' WHERE id = ?").run(historyFile, chatId);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => setScreen("draft"));
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "보낸 질문", null);
    await vi.advanceTimersByTimeAsync(1_500);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("작업 중 후속 입력도 글이 입력창에 남으면 Enter를 재시도해 대기열에 넣는다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("busy", "codex", draftReader);
    database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(chatId);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => setScreen("draft"));
    tmuxMocks.sendTmuxEnter.mockImplementation(() => {
      if (tmuxMocks.sendTmuxEnter.mock.calls.length >= 2) setScreen("busy");
    });

    const sending = manager.sendPrompt(chatId, "보낸 질문", null);
    await vi.advanceTimersByTimeAsync(2_500);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(2);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    database.close();
  });

  it("UserPromptSubmit 훅이 오면 입력창을 판독할 수 없는 화면이어도 바로 성공 처리한다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready", "codex", draftReader);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => setScreen("draft"));
    tmuxMocks.sendTmuxEnter.mockImplementation(() => {
      setScreen("menu");
      manager.notePromptSubmitted(chatId);
    });

    const sending = manager.sendPrompt(chatId, "보낸 질문", null);
    await vi.advanceTimersByTimeAsync(500);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    database.close();
  });

  it("입력창이 사라진 화면에서 글이 남았다는 증거가 없으면 지우지 않고 성공으로 둔다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready", "codex", draftReader);
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("menu"));

    const sending = manager.sendPrompt(chatId, "보낸 질문", null).then(() => "ok", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(7_000);

    expect(await sending).toBe("ok");
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    database.close();
  });

  it("붙여넣은 글이 입력창에 보이기 전에는 Enter를 보내지 않는다", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready", "codex", draftReader);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => { setTimeout(() => setScreen("draft"), 300); });
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "보낸 질문", null);
    await vi.advanceTimersByTimeAsync(250);
    expect(tmuxMocks.sendTmuxEnter).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    database.close();
  });

  it("붙여넣은 글이 보이기를 기다리는 사이 멈추면 Enter를 누르지 않고 글을 지운다 (#274)", async () => {
    const { database, manager, chatId, setScreen } = buildManager("ready", "codex", draftReader);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => { setTimeout(() => setScreen("draft"), 300); });
    tmuxMocks.sendTmuxBackspace.mockImplementation(() => setScreen("ready"));
    let allowed = true;
    const sending = manager.deliverPromptIfRunning(chatId, "멈춘 작업", null, () => allowed);
    await vi.advanceTimersByTimeAsync(150); expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1); allowed = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await sending).toBeNull();
    expect(tmuxMocks.sendTmuxEnter).not.toHaveBeenCalled(); expect(tmuxMocks.sendTmuxBackspace).toHaveBeenCalled();
    database.close();
  });

  // 초기화 화면에서 전송을 시작해, 글을 늦게 보여주거나 놓치는 막 켜진 CLI를 흉내 낸다(#194).
  function openingTerminal(onPaste: (count: number, setScreen: (value: string) => void) => void) {
    const built = buildManager("initializing", "claude", (output) => output.startsWith("> ") ? output.slice(2) : output === "ready" ? "" : null);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => onPaste(tmuxMocks.pastePromptToTmux.mock.calls.length, built.setScreen));
    tmuxMocks.sendTmuxEnter.mockImplementation(() => built.setScreen("busy"));
    setTimeout(() => built.setScreen("ready"), 300);
    return built;
  }

  it("막 켜진 CLI가 글을 1초 넘게 늦게 보여줘도 보인 뒤에만 Enter를 누른다 (#194)", async () => {
    const { database, manager, chatId } = openingTerminal((_count, setScreen) => { setTimeout(() => setScreen("> 이어서 해줘"), 3_000); });
    const sending = manager.sendPrompt(chatId, "이어서 해줘", null);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledOnce();
    expect(tmuxMocks.sendTmuxEnter).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    await sending;
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledOnce();
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledOnce();
    database.close();
  });

  it("막 켜진 CLI가 첫 붙여넣기를 놓치면 한 번 더 붙여 넣는다 (#194)", async () => {
    const { database, manager, chatId } = openingTerminal((count, setScreen) => { if (count === 2) setScreen("> 이어서 해줘"); });
    const sending = manager.sendPrompt(chatId, "이어서 해줘", null);
    await vi.advanceTimersByTimeAsync(15_000);
    await sending;
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(2);
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledOnce();
    database.close();
  });

  it("끝내 글이 들어가지 않으면 전송 성공으로 보지 않고 오류를 알린다 (#194)", async () => {
    const { database, manager, chatId } = openingTerminal(() => undefined);
    const sending = expect(manager.sendPrompt(chatId, "이어서 해줘", null)).rejects.toThrow("아직 켜지는 중이라");
    await vi.advanceTimersByTimeAsync(30_000);
    await sending;
    expect(tmuxMocks.sendTmuxEnter).not.toHaveBeenCalled();
    expect(chatBusy(database, chatId)).toBe(0);
    database.close();
  });

  it("CLI가 줄바꿈·연속 공백을 다르게 기록해도 같은 질문의 JSONL 기록을 제출 증거로 인정한다", async () => {
    const { database, manager, chatId, adapter, setScreen } = buildManager("ready", "codex");
    const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-prompt-history-"));
    temporaryDirectories.push(historyDir);
    const historyFile = path.join(historyDir, "session.json");
    let recorded: string[] = [];
    const persist = () => fs.writeFileSync(historyFile, JSON.stringify(recorded));
    persist();
    adapter.parseHistoryFile = () => ({ sessionId: "s", provider: "codex", title: "t", cwd: historyDir, createdAt: "", updatedAt: "", historyFile,
      messages: recorded.map((content, index) => ({ id: `u${index}`, role: "user" as const, kind: "message", content, createdAt: "" })) });
    database.prepare("UPDATE chats SET history_file = ?, provider_session_id = 's' WHERE id = ?").run(historyFile, chatId);
    tmuxMocks.sendTmuxEnter.mockImplementation(() => {
      setScreen("busy");
      recorded = ["첫 줄 둘째 줄"];
      persist();
    });

    const sending = manager.sendPrompt(chatId, "첫 줄\n\n둘째   줄", null);
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    database.close();
  });
});

// 실사용 #1095: 작업 중인 Claude에 보낸 후속 입력이 0.3초 만에 대기열에 들어갔는데(JSONL queue-operation
// enqueue) 훅도 user 기록도 없고 입력창 판독이 6초 내내 "글이 남음"으로 틀려 실패로 판정됐고, 실패 처리가
// 진행 중인 턴의 busy까지 껐다.
describe("Claude 작업 중 입력 제출 확인(#103)", () => {
  // 붙여넣은 뒤로는 입력창 판독이 계속 보낸 글이 남았다고 읽는 화면(대기열 표시 오판)을 흉내 낸다.
  const misreadingDraft = (output: string): string | null => output.trim() === "draft" ? "보낸 질문" : "";
  const enqueueLine = (content: string, at: number) => JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: new Date(at).toISOString(), sessionId: "s", content });

  // 작업 중인 Claude 채팅과 기록 파일을 준비한다.
  function buildBusyClaude() {
    const built = buildManager("busy", "claude", misreadingDraft);
    const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-claude-queue-"));
    temporaryDirectories.push(historyDir);
    const historyFile = path.join(historyDir, "session.jsonl");
    fs.writeFileSync(historyFile, `${JSON.stringify({ type: "user", message: { content: "원래 질문" } })}\n`);
    built.adapter.hasQueuedPrompt = claudeQueuedPromptRecorded;
    built.database.prepare("UPDATE chats SET busy = 1, history_file = ? WHERE id = ?").run(historyFile, built.chatId);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => built.setScreen("draft"));
    return { ...built, historyFile };
  }

  it("입력창 판독이 글이 남았다고 틀려도 JSONL 대기열 기록이 생기면 성공으로 보고 busy를 유지한다", async () => {
    const { database, manager, chatId, historyFile } = buildBusyClaude();
    tmuxMocks.sendTmuxEnter.mockImplementation(() => fs.appendFileSync(historyFile, `${enqueueLine("보낸 질문", Date.now())}\n`));

    const sending = manager.sendPrompt(chatId, "보낸 질문", null);
    await vi.advanceTimersByTimeAsync(1_500);
    await sending;

    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxBackspace).not.toHaveBeenCalled();
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("작업 중이던 채팅은 후속 입력 제출 확인이 끝내 실패해도 진행 중인 턴의 busy를 끄지 않는다", async () => {
    const { database, manager, chatId } = buildBusyClaude();
    const sending = manager.sendPrompt(chatId, "보낸 질문", null).then(() => null, (error: Error) => error);

    await vi.advanceTimersByTimeAsync(7_500);
    const error = await sending;

    expect(error?.message).toContain("Claude가 메시지 제출을 확인하지 못했습니다");
    expect(chatBusy(database, chatId)).toBe(1);
    database.close();
  });

  it("보낸 시각 이후·같은 내용의 enqueue만 인정하고 이전 기록·다른 내용·remove는 무시한다", () => {
    const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-claude-queue-"));
    temporaryDirectories.push(historyDir);
    const historyFile = path.join(historyDir, "session.jsonl");
    const sentAt = Date.parse("2026-09-11T05:54:54.400Z");
    fs.writeFileSync(historyFile, [
      "잘린 앞 조각",
      enqueueLine("보낸 질문", sentAt - 60_000),
      enqueueLine("다른 질문", sentAt + 300),
      JSON.stringify({ type: "queue-operation", operation: "remove", timestamp: new Date(sentAt + 400).toISOString(), content: "보낸 질문" }),
    ].join("\n"));
    expect(claudeQueuedPromptRecorded(historyFile, "보낸 질문", sentAt)).toBe(false);

    fs.appendFileSync(historyFile, `\n${enqueueLine("보낸\n  질문", sentAt + 325)}\n`);
    expect(claudeQueuedPromptRecorded(historyFile, "보낸 질문", sentAt)).toBe(true);
    expect(claudeQueuedPromptRecorded(path.join(historyDir, "없는파일.jsonl"), "보낸 질문", sentAt)).toBe(false);
  });
});

describe("자동 승인 메뉴와 작업 중 입력 경합 방지", () => {
  it("붙여넣기 직후 권한 승인 메뉴가 뜨면 메뉴에 Enter를 쏘지 않고 자동 승인 완료 뒤 다시 붙여넣는다", async () => {
    const draftReader = (output: string): string | null => {
      const s = output.trim();
      if (s === "busy" || s === "ready") return "";
      if (s === "draft") return "후속 질문";
      return null;
    };
    const { database, manager, chatId, adapter, setScreen } = buildManager("busy", "claude", draftReader);
    database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(chatId);
    adapter.detectApproval = (output: string) => output.trim() === "approval"
      ? { requestType: "tool_permission_prompt", summary: "Run command", executionPermission: true }
      : null;
    manager.setCliPromptAutomation({
      shouldAutoResolve: (requestType, executionPermission) => requestType === "tool_permission_prompt" && Boolean(executionPermission),
      autoDecision: () => "accept",
      requestUpdate: () => false,
    });

    // 첫 붙여넣기 직후 승인 메뉴가 끼어들어 입력창이 사라지고, 350ms 뒤 자동 승인이 끝나 busy(입력창 복구)로 돌아온다.
    tmuxMocks.pastePromptToTmux.mockImplementation(() => {
      if (tmuxMocks.pastePromptToTmux.mock.calls.length === 1) {
        setScreen("approval");
        setTimeout(() => setScreen("busy"), 350);
      } else {
        setScreen("draft");
      }
    });
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "후속 질문", null);
    await vi.advanceTimersByTimeAsync(2_500);
    await sending;

    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(2);
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    database.close();
  });

  it("chat.busy여도 입력창이 잠시 사라진(readPromptDraft === null) 전환 상태면 입력창 복구를 기다린 뒤 붙여넣는다", async () => {
    const draftReader = (output: string): string | null => {
      const s = output.trim();
      if (s === "busy" || s === "ready") return "";
      if (s === "draft") return "안씹히는 질문";
      return null;
    };
    const { database, manager, chatId, setScreen } = buildManager("transition", "claude", draftReader);
    database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(chatId);
    setTimeout(() => setScreen("busy"), 250);
    tmuxMocks.pastePromptToTmux.mockImplementation(() => setScreen("draft"));
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "안씹히는 질문", null);
    await vi.advanceTimersByTimeAsync(150);
    expect(tmuxMocks.pastePromptToTmux).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await sending;

    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    database.close();
  });

  it("동일한 실행 권한 프롬프트가 자동 승인 뒤에도 화면에 남아 있으면 3초 뒤 재시도해 15초 타임아웃 없이 복구한다", async () => {
    const draftReader = (output: string): string | null => {
      const s = output.trim();
      if (s === "busy" || s === "ready") return "";
      if (s === "draft") return "복구 후 질문";
      return null;
    };
    const { database, manager, chatId, adapter, setScreen } = buildManager("approval", "claude", draftReader);
    adapter.detectApproval = (output: string) => output.trim() === "approval"
      ? { requestType: "tool_permission_prompt", summary: "Run same command", executionPermission: true }
      : null;
    adapter.resolveApprovalInput = () => "1";
    manager.setCliPromptAutomation({
      shouldAutoResolve: (requestType, executionPermission) => requestType === "tool_permission_prompt" && Boolean(executionPermission),
      autoDecision: () => "accept",
      requestUpdate: () => false,
    });

    // 첫 자동 승인 키("1")는 TUI 전환 중 누락됐다고 가정하고, 두 번째 자동 승인 시 화면이 ready로 넘어간다.
    const terminal = (manager as unknown as { terminals: Map<number, { pty: { write: ReturnType<typeof vi.fn> } }> }).terminals.get(chatId)!;
    let approvalWrites = 0;
    terminal.pty.write.mockImplementation((input: string) => {
      if (input === "1") {
        approvalWrites += 1;
        if (approvalWrites >= 2) setScreen("ready");
      }
    });
    tmuxMocks.pastePromptToTmux.mockImplementation(() => setScreen("draft"));
    tmuxMocks.sendTmuxEnter.mockImplementation(() => setScreen("busy"));

    const sending = manager.sendPrompt(chatId, "복구 후 질문", null);
    await vi.advanceTimersByTimeAsync(6_000);
    await sending;

    expect(approvalWrites).toBe(2);
    expect(tmuxMocks.pastePromptToTmux).toHaveBeenCalledTimes(1);
    expect(tmuxMocks.sendTmuxEnter).toHaveBeenCalledTimes(1);
    database.close();
  });
});
