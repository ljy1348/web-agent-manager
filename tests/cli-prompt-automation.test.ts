import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { createCliPromptRouter } from "../src/server/routes/cli-prompt-routes";
import { CliPromptAutomation } from "../src/server/services/cli-prompt-automation";
import { CliUpdateService } from "../src/server/services/cli-updates";
import { SessionManager } from "../src/server/services/session-manager";

// Codex 0.157.1 실측 업데이트 안내 화면(경로만 예시로 바꿈). 감지되지 않아 새 채팅·위임이 15초 뒤 조용히 실패했다(#173).
const CODEX_UPDATE_SCREEN = fs.readFileSync(path.join(__dirname, "fixtures/update/codex-0.157.1.txt"), "utf8");
const CODEX_READY_SCREEN = "╭──────╮\n│ >_ OpenAI Codex │\n╰──────╯\n\n› Ask Codex to do anything\n\n  gpt-5.5 high · ~/Projects/sample\n";
const cleanup: string[] = [];
// 설정만 보는 시험에서는 업데이트를 부르지 않는다.
const noUpdates = { isUpdating: () => false, update: async () => { throw new Error("호출되면 안 됩니다."); } };

afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// 실제 스키마가 적용된 임시 데이터베이스를 연다.
function createDatabase(dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-cli-prompt-"))): AppDatabase {
  if (!cleanup.includes(dataDir)) cleanup.push(dataDir);
  return openDatabase({
    rootDir: dataDir, dataDir, homeDir: dataDir, host: "127.0.0.1", port: 0, publicUrl: "",
    allowedRoots: ["/"], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
  });
}

describe("자동 허용 설정 저장 (#394)", () => {
  // 관리자로 로그인한 화면의 요청을 보낸다.
  async function screen() {
    const database = createDatabase(); const automation = new CliPromptAutomation(database, [], { notify: async () => undefined }, noUpdates); const app = express(); app.use(express.json());
    app.use((request, _response, next) => { (request as any).authUser = { id: null, role: "admin" }; next(); }); app.use(createCliPromptRouter(database, automation)); app.use((_error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(500).json({}); });
    const server = app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve)); const { port } = server.address() as { port: number };
    const put = async (body: object): Promise<number> => (await fetch(`http://127.0.0.1:${port}/admin/cli-prompt-settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status;
    return { database, automation, put, close: () => new Promise((resolve) => server.close(resolve)) };
  }
  const off = { autoUpdate: false, autoTrust: false, autoApprove: false, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, approvalWaitMinutes: 60 };

  it("바꿨다고 알려 준 항목만 바꾸고, 알려 주지 않는 옛 화면의 것은 모두 바꾼다", async () => {
    const { automation, put, close } = await screen();
    try {
      // 화면이 읽은 뒤 다른 기기에서 결제 자동 허용을 껐다.
      expect(await put({ ...off, browserAuto: true, autoTrust: true, changed: ["autoTrust"] })).toBe(200); expect(automation.settings()).toEqual({ ...off, autoTrust: true });
      expect(await put({ ...off, browserAuto: true })).toBe(200); expect(automation.settings()).toEqual({ ...off, browserAuto: true });
    } finally { await close(); }
  });

  it("거두는 것과 더 허용하는 것을 함께 저장하다 기록하지 못하면, 거두는 것만 된다", async () => {
    const { database, automation, put, close } = await screen(); const lose = "CREATE TRIGGER lost BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, '기록 실패'); END";
    try {
      automation.updateSettings({ ...off, browserAuto: true, askOutside: false }); database.exec(lose);
      expect(await put({ ...off, browserSites: true, autoApprove: true })).toBe(500); expect(automation.settings()).toEqual(off);
      database.exec("DROP TRIGGER lost"); expect(await put({ ...off, browserSites: true })).toBe(200); expect(automation.settings()).toEqual({ ...off, browserSites: true });
    } finally { await close(); }
  });
});

describe("CLI 시작 화면 자동 처리 정책", () => {
  const codex = { id: "codex", displayLabel: "Codex", cliVersionCommand: { command: "codex", args: ["--version"] }, cliUpdateCommand: { command: "codex", args: ["update"] } } as unknown as ProviderAdapter;

  it("업데이트 안내는 늘 넘기되 설치는 켜 두었을 때만 하고, 나머지는 저장한 정책을 요청 유형별로 적용한다", () => {
    const database = createDatabase();
    const automation = new CliPromptAutomation(database, [codex], { notify: async () => undefined }, noUpdates);
    expect(automation.settings()).toEqual({ autoUpdate: false, autoTrust: false, autoApprove: false, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, approvalWaitMinutes: 60 });
    expect(automation.shouldAutoResolve("cli_update")).toBe(true);
    expect(automation.autoDecision("cli_update")).toBe("decline");
    expect(automation.autoDecision("trust_directory")).toBe("accept");

    expect(automation.updateSettings({ autoUpdate: true, autoTrust: false, autoApprove: false, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, approvalWaitMinutes: 60 })).toEqual({ autoUpdate: true, autoTrust: false, autoApprove: false, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, approvalWaitMinutes: 60 });
    expect(automation.autoDecision("cli_update")).toBe("accept");
    expect(automation.shouldAutoResolve("trust_directory")).toBe(false);
    expect(automation.shouldAutoResolve("terminal_approval")).toBe(false);
    database.close();
  });

  it("기존 설정은 그대로 두고 자동 승인만 꺼진 상태로 추가한 뒤 저장값을 복원한다", () => {
    const first = createDatabase();
    const dir = path.dirname(first.name);
    first.exec("ALTER TABLE cli_prompt_automation_settings DROP COLUMN auto_approve");
    first.exec("INSERT INTO cli_prompt_automation_settings(id, auto_update, auto_trust) VALUES (1, 1, 0)");
    first.close();
    const migrated = createDatabase(dir);
    const policy = new CliPromptAutomation(migrated, [], { notify: async () => undefined }, noUpdates);
    expect(policy.settings()).toEqual({ autoUpdate: true, autoTrust: false, autoApprove: false, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, approvalWaitMinutes: 60 });
    policy.updateSettings({ autoUpdate: false, autoTrust: false, autoApprove: true, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, approvalWaitMinutes: 60 });
    migrated.close();
    const reopened = createDatabase(dir);
    const restored = new CliPromptAutomation(reopened, [], { notify: async () => undefined }, noUpdates);
    expect(restored.shouldAutoResolve("tool_permission_prompt", true)).toBe(true);
    for (const type of ["trust_directory", "confirm_yn", "resume_session_prompt", "model_switch_prompt", "tool_permission_prompt"]) {
      expect(restored.shouldAutoResolve(type)).toBe(false);
    }
    reopened.close();
  });

  it("업데이트는 공급자별로 한 번만 실행하고 결과를 알리며, 실패 뒤에도 채팅마다 바로 재시도하지 않는다", async () => {
    const database = createDatabase();
    const runs: string[] = [];
    const events: string[] = [];
    let finish: (error?: Error) => void = () => undefined;
    let now = 0;
    const automation = new CliPromptAutomation(database, [codex], { notify: async (_id, type) => { events.push(type); } },
      new CliUpdateService([codex], { restartProviderTerminals: () => 1 }, async () => "codex-cli 1.0.0",
        (command, args) => { runs.push(`${command} ${args.join(" ")}`); return new Promise((resolve, reject) => { finish = (error) => error ? reject(error) : resolve(); }); }),
      () => now);

    expect(automation.requestUpdate("codex")).toBe(true);
    expect(automation.requestUpdate("codex")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    finish(new Error("network down"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runs).toEqual(["codex update"]);
    expect(events).toEqual(["cli_auto_update_failed"]);
    expect(automation.requestUpdate("codex")).toBe(false);

    now = 61 * 60_000;
    expect(automation.requestUpdate("codex")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(["cli_auto_update_failed", "cli_auto_update"]);
    const audits = database.prepare("SELECT details FROM audit_logs WHERE action = 'provider.cli_auto_update' ORDER BY id").all() as Array<{ details: string }>;
    expect(audits.map((row) => JSON.parse(row.details).result)).toEqual(["failed", "succeeded"]);
    database.close();
  });
});

describe("CLI 업데이트 안내 화면 감지", () => {
  it("Codex 업데이트 메뉴를 cli_update로 감지하고 어떤 결정이든 이번만 건너뛰기(2번)를 고른다", () => {
    const adapter = new CodexAdapter();
    expect(adapter.detectApproval(CODEX_UPDATE_SCREEN)?.requestType).toBe("cli_update");
    expect(adapter.isReady(CODEX_UPDATE_SCREEN)).toBe(false);
    expect(adapter.resolveApprovalInput("accept", "cli_update", CODEX_UPDATE_SCREEN)).toBe("2\r");
    expect(adapter.resolveApprovalInput("decline", "cli_update", CODEX_UPDATE_SCREEN)).toBe("2\r");
    expect(adapter.resolveApprovalInput("accept", "cli_update", CODEX_READY_SCREEN)).toBeNull();
  });

  it("Grok 업데이트 질문이 화면 마지막 줄일 때만 감지하고 n으로 건너뛴다", () => {
    const adapter = new GrokAdapter();
    const screen = "A new version of Grok Build is available.\nRun `grok update` to get the latest version.\nUpdate now? [Y/n/d] \n\n";
    expect(adapter.detectApproval(screen)?.requestType).toBe("cli_update");
    expect(adapter.resolveApprovalInput("accept", "cli_update", screen)).toBe("n\r");
    const passed = `${screen}Updating skipped.\n❯ `;
    expect(adapter.detectApproval(passed)?.requestType).not.toBe("cli_update");
    expect(adapter.resolveApprovalInput("accept", "cli_update", passed)).toBeNull();
  });
});

// SessionManager가 감지한 화면을 정책에 따라 자동 확정하거나 카드로 안내하는지 확인한다.
function createManager(options: { auto: boolean; screens: string[]; adapter?: ProviderAdapter; taskFolder?: boolean }) {
  const adapter = options.adapter ?? new CodexAdapter();
  const keys: string[] = [];
  const chat = { id: 7, provider: adapter.id, tmux_name: "chat_7", status: "starting" };
  const created: Array<{ requestType: string; notify: boolean }> = [];
  const resolved: Array<{ id: string; decision: string }> = [];
  const updates: string[] = [];
  const database = {
    prepare: (sql: string) => ({
      get: () => sql.includes("FROM chats c JOIN projects") ? chat
        : sql.includes("SELECT request_type FROM approvals WHERE id") ? { request_type: created.at(-1)?.requestType }
          : sql.includes("SELECT status FROM chats") ? { status: chat.status } : undefined,
      run: () => ({ changes: 0 }),
      all: () => [],
    }),
  } as unknown as AppDatabase;
  const approvals = {
    setTerminalDecisionHandler: () => undefined,
    setTerminalLiveCheckHandler: () => undefined,
    createTerminalApproval: (_chatId: number, _provider: string, _summary: string, requestType: string, notify: boolean) => { created.push({ requestType, notify }); return "approval-1"; },
    autoResolve: (id: string, decision: string) => { resolved.push({ id, decision }); },
  };
  const manager = new SessionManager(database, [adapter], { setTerminalHandlers: () => undefined } as never, approvals as never,
    { notify: async () => undefined }, { resolveForChat: () => ({ id: 1, config_dir: null }), environment: () => ({}) } as never);
  manager.setTaskFolders({ ownsTaskFolder: () => options.taskFolder === true });
  manager.setCliPromptAutomation({
    shouldAutoResolve: (requestType: string, permission = false) => requestType === "cli_update" || (options.auto && permission),
    autoDecision: (requestType: string) => requestType === "cli_update" && !options.auto ? "decline" : "accept",
    requestUpdate: (provider: string) => { updates.push(provider); return true; },
  } as never);
  const screens = [...options.screens];
  (manager as any).captureSnapshot = () => screens.length > 1 ? screens.shift() : screens[0];
  (manager as any).terminals.set(chat.id, { tmuxName: chat.tmux_name, buffer: "", approvalFingerprint: null, approvalCandidateFingerprint: null, pty: { write: (key: string) => keys.push(key) } });
  (manager as any).leaveCopyMode = () => undefined;
  return { manager, chat, created, resolved, updates, keys, approvals };
}

describe("업데이트 안내 화면 처리(SessionManager)", () => {
  it("자동화가 켜져 있으면 알림 없이 카드를 만들고 즉시 확정한다", () => {
    const { manager, created, resolved } = createManager({ auto: true, screens: [CODEX_UPDATE_SCREEN] });
    const hint = new CodexAdapter().detectApproval(CODEX_UPDATE_SCREEN)!;
    const fingerprint = `${hint.requestType}:${hint.summary.slice(-500)}`;
    (manager as any).terminals.get(7).approvalCandidateFingerprint = fingerprint;
    (manager as any).confirmTerminalApproval(7, fingerprint);
    expect(created).toEqual([{ requestType: "cli_update", notify: false }]);
    expect(resolved).toEqual([{ id: "approval-1", decision: "accept" }]);
  });

  it("업데이트 설치가 꺼져 있어도 묻지 않고 건너뛰기로 확정한다", () => {
    const { manager, created, resolved } = createManager({ auto: false, screens: [CODEX_UPDATE_SCREEN] });
    const hint = new CodexAdapter().detectApproval(CODEX_UPDATE_SCREEN)!;
    const fingerprint = `${hint.requestType}:${hint.summary.slice(-500)}`;
    (manager as any).terminals.get(7).approvalCandidateFingerprint = fingerprint;
    (manager as any).confirmTerminalApproval(7, fingerprint);
    expect(created).toEqual([{ requestType: "cli_update", notify: false }]);
    expect(resolved).toEqual([{ id: "approval-1", decision: "decline" }]);
  });

  it("카드에서 업데이트를 고르면 백그라운드 업데이트를 요청하고, 건너뛰기는 요청하지 않는다", () => {
    const { manager, updates } = createManager({ auto: false, screens: [CODEX_UPDATE_SCREEN] });
    // Skip 키의 Enter는 실제 tmux로 나가 테스트 환경에서는 세션이 없다는 오류가 난다. 업데이트 요청은 키 전송 전에 끝난다.
    const apply = (decision: string): void => { try { (manager as any).applyTerminalApproval(7, decision, "cli_update"); } catch { /* tmux 없음 */ } };
    apply("decline");
    expect(updates).toEqual([]);
    apply("accept");
    expect(updates).toEqual(["codex"]);
  });

  it("입력 준비 대기 중에는 설정과 상관없이 화면이 넘어갈 때까지 기다린다", async () => {
    for (const auto of [true, false]) {
      const { manager } = createManager({ auto, screens: [CODEX_UPDATE_SCREEN, CODEX_UPDATE_SCREEN, CODEX_READY_SCREEN] });
      await expect((manager as any).waitUntilReady(7, "codex")).resolves.toBeTruthy();
    }
  });
});

describe("이미 사라진 승인 화면", () => {
  it("모든 공급자가 화면에 그 요청이 없으면 승인 번호를 보내지 않는다", () => {
    for (const adapter of [new ClaudeAdapter("", {}), new CodexAdapter(), new GrokAdapter(), new AntigravityAdapter()] as ProviderAdapter[]) {
      for (const type of ["generic_permission_prompt", "terminal_approval", "tool_permission_prompt", "permission", "confirm_yn"]) {
        const { manager, keys } = createManager({ auto: false, adapter, screens: ["대화를 마쳤습니다.\n\n❯ \n"] });
        (manager as any).applyTerminalApproval(7, "accept", type);
        expect(keys, `${adapter.id} ${type}`).toEqual([]);
      }
    }
  });
});

describe("나눠 맡긴 작업의 폴더 신뢰 #170", () => {
  const screen = fs.readFileSync(path.join(__dirname, "fixtures/trust/codex-0.160.0.txt"), "utf8");
  const hooks = fs.readFileSync(path.join(__dirname, "fixtures/trust/claude-2.1.352-hooks.txt"), "utf8");
  const folderOnly = hooks.replace(" and its repository", "").replace(/ This folder is part[^]*? ❯ No, exit/, " ❯ No, exit");
  const grok = fs.readFileSync(path.join(__dirname, "fixtures/trust/grok-1.0.46.txt"), "utf8");
  const agy = fs.readFileSync(path.join(__dirname, "fixtures/antigravity/trust.txt"), "utf8");

  // 화면을 감지해 확정하고, 확정한 결정이 CLI에 어떤 키로 가는지까지 본다. tmux에는 보내지 않는다.
  function confirm(adapter: ProviderAdapter, before: string, taskFolder: boolean) {
    const result = createManager({ auto: false, screens: [before], adapter, taskFolder });
    const manager = result.manager as any;
    const terminal = manager.terminals.get(7);
    manager.sendApprovalInput = (_terminal: unknown, input: string) => result.keys.push(input);
    const { autoResolve } = result.approvals;
    result.approvals.autoResolve = (id, decision) => { autoResolve(id, decision); manager.applyTerminalApproval(7, decision, "trust_directory"); };
    manager.detectTerminalApproval(result.chat, terminal, before);
    clearTimeout(terminal.approvalVerifyTimer);
    manager.confirmTerminalApproval(7, terminal.approvalCandidateFingerprint);
    return result;
  }

  it.each([
    ["Codex", new CodexAdapter(), screen, "1\r"], ["Grok", new GrokAdapter(), grok, "y"], ["Antigravity", new AntigravityAdapter(), agy, "\r"],
    ["Claude(저장소까지)", new ClaudeAdapter("", {}), hooks, "\u001b[B\r"], ["Claude(폴더만)", new ClaudeAdapter("", {}), folderOnly, "\u001b[B\r"],
  ] as const)("%s의 신뢰 질문은 WAM이 만들어 준 작업 폴더에서만 대신 답한다", (_name, adapter, before, keys) => {
    const asked = confirm(adapter, before, false);
    expect(asked.created).toEqual([{ requestType: "trust_directory", notify: true }]);
    expect([asked.resolved, asked.keys]).toEqual([[], []]);
    const approved = confirm(adapter, before, true);
    expect(approved.created).toEqual([{ requestType: "trust_directory", notify: false }]);
    expect(approved.resolved).toEqual([{ id: "approval-1", decision: "accept" }]);
    expect(approved.keys).toEqual([keys]);
  });

  it("보내기 전 준비를 기다리는 동안에도 같은 기준을 쓴다", async () => {
    await expect((createManager({ auto: false, screens: [screen] }).manager as any).waitUntilReady(7, "codex")).rejects.toThrow(/신뢰/);
    const { manager } = createManager({ auto: false, screens: [screen, CODEX_READY_SCREEN], taskFolder: true });
    await expect((manager as any).waitUntilReady(7, "codex")).resolves.toBeTruthy();
    clearTimeout((manager as any).terminals.get(7).approvalVerifyTimer);
  });
});

describe("실행 권한만 자동 승인", () => {
  const adapter = new AntigravityAdapter();
  const approval = fs.readFileSync(path.join(__dirname, "fixtures/antigravity/approval.txt"), "utf8");
  const question = approval.replace("Requesting permission for:", "Pick one").replace("Yes, run command", "Yes");

  // 지연 검증을 마친 시점부터 실제 입력 키와 알림 여부를 확인한다.
  function verify(screens: string[], auto = true) {
    const result = createManager({ adapter, auto, screens });
    const terminal = (result.manager as any).terminals.get(7);
    (result.manager as any).detectTerminalApproval(result.chat, terminal, screens[0]);
    clearTimeout(terminal.approvalVerifyTimer);
    const fingerprint = terminal.approvalCandidateFingerprint;
    (result.manager as any).confirmTerminalApproval(7, fingerprint);
    return result;
  }

  it("Antigravity는 일회 허용 키만 보내고 질문·화면 전환·수동 설정에서는 입력하지 않는다", () => {
    const accepted = verify([approval]);
    expect(accepted.keys).toEqual(["1"]);
    expect(accepted.created).toEqual([{ requestType: "tool_permission_prompt", notify: false }]);
    expect(accepted.resolved).toEqual([{ id: "approval-1", decision: "accept" }]);
    for (const result of [verify([question]), verify([approval], false)]) {
      expect(result.keys).toEqual([]);
      expect(result.created).toEqual([{ requestType: "tool_permission_prompt", notify: true }]);
      expect(result.resolved).toEqual([]);
    }
    expect(verify([approval, question]).keys).toEqual([]);
    expect(verify([approval, approval.replaceAll("probe-file", "other-file")]).keys).toEqual([]);
  });

  it("Claude 및 Codex에서 질문·선택 화면과 권한 요청을 구별한다", () => {
    const claude = new ClaudeAdapter("", {});
    const codex = new CodexAdapter();
    const cli = "Permission Required: Edit file\n1. Allow once\n2. Always allow\n3. Deny\nEnter selection [1-3], or Escape to cancel:";
    expect(claude.detectApproval(cli)?.executionPermission).toBe(true);
    expect(claude.detectApproval(cli.replace("Edit file", "ExitPlanMode"))?.executionPermission).toBe(false);
    expect(claude.detectApproval(cli.replace("Allow once", "Install extension"))?.executionPermission).toBe(false);
    const prompt = "Would you like to approve this command?\n  ls\n> 1. Yes\n  2. No\nEnter to confirm · Esc to cancel";
    expect(codex.detectApproval(prompt)?.executionPermission).toBe(true);
    const network = prompt.replace("Would you like to approve this command?", 'Do you want to approve network access to "example.org"?').replace("1. Yes", "1. Yes, just this once");
    expect(codex.detectApproval(network)?.executionPermission).toBe(true);
    expect(codex.detectApproval(prompt.replace("approve this command", "send input to the existing terminal"))?.executionPermission).toBe(false);
    expect(codex.detectApproval(prompt.replace("approve this command", "continue"))?.executionPermission).toBe(false);
  });
});

describe("기다리는 사이 취소한 자동 입력", () => {
  it("앞선 입력이나 CLI 준비를 기다리는 사이 멈추면 넣지 않는다", async () => {
    const { manager, chat } = createManager({ auto: false, screens: [CODEX_READY_SCREEN] });
    Object.assign(chat, { status: "running", busy: 0 });
    let allowed = true; let ready!: () => void;
    // 앞선 입력을 기다리는 동안
    (manager as any).inputQueues.set(7, new Promise<void>((resolve) => { ready = resolve; }));
    const queued = (manager as any).deliverPromptIfRunning(7, "고쳐 주세요", null, () => allowed);
    allowed = false; ready();
    expect(await queued).toBeNull();
    // 직접 보내는 글도 같다.
    await expect((manager as any).sendPrompt(7, "맡긴 일", null, { allowed: () => false })).rejects.toThrow("그사이 멈춘");
  });
});
