import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { RealtimeHub } from "../src/server/services/realtime";
import { SlackNotifier } from "../src/server/services/slack";
import { ApprovalService, PromptChangedError } from "../src/server/services/approval";
import type { Notifier } from "../src/server/services/notifier";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { lateAnswerKit } from "./late-answer-kit";

// 테스트마다 격리된 임시 데이터 디렉터리로 실제 스키마를 그대로 생성한다.
function createTestDatabase(): AppDatabase {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-approval-"));
  process.env.WEB_AGENT_MANAGER_DATA_DIR = dataDir;
  return openDatabase(loadConfig());
}

// httpServer.on("upgrade", ...)만 등록하면 되므로 실제 서버 없이 최소 스텁으로 대체한다.
function fakeHttpServer(): Server {
  return { on: () => undefined } as unknown as Server;
}

function createChat(database: AppDatabase): number {
  database.prepare("INSERT OR IGNORE INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(name, path) VALUES ('p', '/tmp/p')").run();
  const project = database.prepare("SELECT id FROM projects WHERE path = '/tmp/p'").get() as { id: number };
  database.prepare(`
    INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title)
    VALUES (?, 'claude', 's1', 'tmux1', 'running', 't')
  `).run(project.id);
  return (database.prepare("SELECT id FROM chats WHERE tmux_name = 'tmux1'").get() as { id: number }).id;
}

describe("ApprovalService.handleClaudeHook 중복 방지", () => {
  it("질문에 글로 답한 것만 사용자가 말한 것으로 센다 (#372)", async () => {
    const database = createTestDatabase(); const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const wrote = async (plan: string, answer?: string): Promise<number> => {
      const asked = service.handleClaudeHook({ session_id: "s1", tool_name: "ExitPlanMode", tool_input: { plan } }, chatId); const { id } = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string };
      service.decide(id, "decline", { id: 1, username: "admin", role: "admin" }, answer); await asked;
      return (database.prepare("SELECT user_wrote_at AS at FROM chats WHERE id = ?").get(chatId) as { at: number }).at;
    };
    expect(await wrote("하나")).toBe(0); expect(await wrote("둘", "이어서 해")).toBeGreaterThan(0);
  });

  it("쉬는 채팅에서 승인이 떠 있어 미뤄 둔 글을, 승인에 답하거나 카드를 닫으면 보낸다 (#449)", async () => {
    const database = createTestDatabase(); const chatId = createChat(database); const user = { id: 1, username: "admin", role: "admin" } as const; const kit = lateAnswerKit(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), { notify: async () => undefined }); service.setResolvedHandler((id) => kit.queue.scheduleDrain(id, 5));
    try {
      for (const [index, finish] of [(id: string) => service.decide(id, "accept", user), (id: string) => service.dismiss(id, user)].entries()) {
        service.createTerminalApproval(chatId, "codex", `Allow command? echo ${index}`, "permission", true); const { id } = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string };
        const queued = kit.queue.enqueue(chatId, `미뤄 둔 글 ${index}`, null); const status = (): unknown => database.prepare("SELECT status FROM chat_prompt_queue WHERE id = ?").pluck().get(queued.id);
        await kit.queue.drainNext(chatId); expect(status()).toBe("queued"); finish(id); await vi.waitFor(() => expect(status()).toBe("sent"));
      }
    } finally { kit.close(); }
  });

  it("같은 채팅에 같은 tool_name+tool_input의 재시도 훅이 오면 새 승인을 만들지 않고 기존 요청에 합류한다", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const input = { session_id: "s1", tool_name: "ExitPlanMode", tool_input: { plan: "내용", planFilePath: "/x.md" } };

    const first = service.handleClaudeHook(input, chatId);
    const second = service.handleClaudeHook(input, chatId);

    const pending = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").all();
    expect(pending).toHaveLength(1);

    const id = (pending[0] as { id: string }).id;
    service.decide(id, "decline", { id: 1, username: "admin", role: "admin" });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "사용자가 권한을 거부했습니다.", interrupt: false } } });
    expect(secondResult).toEqual(firstResult);

    const resolved = database.prepare("SELECT status FROM approvals").all();
    expect(resolved).toEqual([{ status: "declined" }]);
  });

  it("tool_input이 다르면(진짜 다른 요청) 각각 별도 승인으로 만든다", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const first = service.handleClaudeHook({ session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } }, chatId);
    const second = service.handleClaudeHook({ session_id: "s1", tool_name: "Bash", tool_input: { command: "pwd" } }, chatId);

    const pending = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").all() as { id: string }[];
    expect(pending).toHaveLength(2);
    for (const row of pending) service.decide(row.id, "accept", { id: 1, username: "admin", role: "admin" });
    await Promise.all([first, second]);
  });

  it("권한 요청 앱 푸시에 채팅 번호·제목·공급자를 실어 누르면 그 채팅으로 이동하게 한다 (#150)", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    database.prepare("UPDATE chats SET title = '이력서 자동화' WHERE id = ?").run(chatId);
    const calls: Array<{ eventType: string; presentation?: { push?: { title: string; body: string; chatId?: number } } }> = [];
    const notifier: Notifier = { notify: async (_id, eventType, _text, presentation) => { calls.push({ eventType, presentation }); } };
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), notifier);

    service.createTerminalApproval(chatId, "codex", "Allow command? rm -f /tmp/x", "permission", true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls[0].presentation?.push).toMatchObject({ title: `권한 요청 · #${chatId} · 이력서 자동화`, chatId });
    expect(calls[0].presentation?.push?.body).toMatch(/^Codex · /);
  });

  it("위임 자식 채팅의 권한 요청 푸시는 승인 카드가 보이는 부모 채팅으로 이동시킨다 (#150)", async () => {
    const database = createTestDatabase();
    const parentId = createChat(database);
    const projectId = (database.prepare("SELECT project_id FROM chats WHERE id = ?").get(parentId) as { project_id: number }).project_id;
    const childId = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, origin) VALUES (?, 'codex', 'tmux-child', 'running', '하위', 'delegation')").run(projectId).lastInsertRowid);
    database.prepare(`INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status, baseline_message_count)
      VALUES ('d1', 'k1', ?, ?, '하위 작업', 'sent', 0)`).run(parentId, childId);
    const calls: Array<{ presentation?: { push?: { body: string; chatId?: number } } }> = [];
    const notifier: Notifier = { notify: async (_id, _eventType, _text, presentation) => { calls.push({ presentation }); } };
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), notifier);

    service.createTerminalApproval(childId, "codex", "Allow command?", "permission", true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls[0].presentation?.push?.chatId).toBe(parentId);
    expect(calls[0].presentation?.push?.body).toContain(`위임(부모 #${parentId})`);
  });

  it("터미널 승인 알림에는 resume 요약 내용을 포함한다", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const calls: Array<{ eventType: string; text: string }> = [];
    const notifier: Notifier = { notify: async (_id, eventType, text) => { calls.push({ eventType, text }); } };
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), notifier);

    service.createTerminalApproval(chatId, "claude", "1. Resume from summary (recommended)\n2. Resume full session as-is", "resume_session_prompt", true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toHaveLength(1);
    expect(calls[0].eventType).toBe("approval_requested");
    expect(calls[0].text).toContain("요청: 1. Resume from summary");
  });

  // 예전에는 살아있는 훅 요청의 닫기를 에러로 막았는데, 답변 전송과 닫기밖에 없는 질문 카드에서는
  // 답하지 않으려는 사용자가 훅 9분 타임아웃까지 갇혔다. 이제는 막지 않고 거부로 전달한다.
  // interrupt=false여야 한다 — 취소(cancel)로 보내면 질문 하나를 닫았을 뿐인데 진행 중인 턴 전체가
  // 중단된다.
  it("작업 중인 Claude 훅 요청도 닫기로 거부되어 즉시 풀리고 작업은 중단되지 않는다", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(chatId);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const pendingResult = service.handleClaudeHook({ session_id: "s1", tool_name: "AskUserQuestion", tool_input: { question: "선택" } }, chatId);
    const approval = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string };

    service.dismiss(approval.id, { id: 1, username: "admin", role: "admin" });

    await expect(pendingResult).resolves.toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "사용자가 이 요청을 닫았습니다.", interrupt: false },
      },
    });
    expect(database.prepare("SELECT status, decision FROM approvals WHERE id = ?").get(approval.id)).toEqual({ status: "declined", decision: "decline" });
  });

  it("완료된 채팅에 남은 Claude 훅 요청은 닫고 HTTP 대기도 해제한다", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const pendingResult = service.handleClaudeHook({ session_id: "s1", tool_name: "AskUserQuestion", tool_input: { question: "선택" } }, chatId);
    const approval = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string };

    database.prepare("UPDATE chats SET busy = 0, updated_at = datetime('now', '+1 second') WHERE provider_session_id = 's1'").run();

    service.dismiss(approval.id, { id: 1, username: "admin", role: "admin" });

    await expect(pendingResult).resolves.toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "이미 완료되어 닫힌 요청입니다.", interrupt: false },
      },
    });
    expect(database.prepare("SELECT status, decision FROM approvals WHERE id = ?").get(approval.id)).toEqual({ status: "dismissed", decision: "dismiss" });
  });

  it("Claude 턴 완료 정리는 훅 승인만 종료한다", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const terminalId = service.createTerminalApproval(chatId, "claude", "선택", "confirm_yn", false);
    const hookResult = service.handleClaudeHook({ session_id: "s1", tool_name: "AskUserQuestion", tool_input: { question: "선택" } }, chatId);

    service.closeCompletedClaudeApprovals(chatId, "Claude 응답이 완료되어 자동으로 정리되었습니다.");

    await expect(hookResult).resolves.toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "Claude 응답이 완료되어 자동으로 정리되었습니다.", interrupt: false },
      },
    });
    expect(database.prepare("SELECT status FROM approvals WHERE request_type = 'permission'").get()).toEqual({ status: "declined" });
    expect(database.prepare("SELECT status FROM approvals WHERE id = ?").get(terminalId)).toEqual({ status: "pending" });
  });

  // 터미널 승인의 키 입력은 지금 화면에 그 프롬프트가 실제로 떠 있을 때만 나가야 한다. 이미 지나간
  // 화면에 키를 보내면 그 입력이 승인 응답이 아니라 진행 중인 작업에 그대로 먹힌다.
  it("화면에서 이미 지나간 터미널 승인은 닫아도 키를 보내지 않는다", () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const decisions: string[] = [];
    service.setTerminalDecisionHandler((_chatId, decision) => decisions.push(decision));
    service.setTerminalLiveCheckHandler(() => false);
    const id = service.createTerminalApproval(chatId, "codex", "선택", "terminal_approval", false);

    service.dismiss(id, { id: 1, username: "admin", role: "admin" });

    expect(decisions).toEqual([]);
    expect(database.prepare("SELECT status, decision FROM approvals WHERE id = ?").get(id)).toEqual({ status: "dismissed", decision: "dismiss" });
  });

  it("터미널 폭만 바뀌어 읽힌 범위가 달라지면 카드만 바꾸고 다시 알리지 않는다", () => {
    const database = createTestDatabase(); const chatId = createChat(database); const notify = vi.fn(async () => undefined);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), { notify });
    const tail = `${"긴 명령의 뒷부분 ".repeat(12)}\n❯ 1. Yes\n  2. No`;
    const first = service.createTerminalApproval(chatId, "codex", `Would you like to run the following command?\n${tail}`);
    expect(service.createTerminalApproval(chatId, "codex", tail)).not.toBe(first);
    expect(notify).toHaveBeenCalledTimes(1);
    service.createTerminalApproval(chatId, "codex", tail.replace("긴 명령", "딴 명령").replace("1. Yes", "1. Yes, proceed"));
    expect(notify).toHaveBeenCalledTimes(2);
  });

  // 옛 카드의 "허용"이 그 뒤에 뜬 다른 명령에 전달됐다.
  it("화면의 요청이 바뀌었으면 옛 카드의 답을 보내지 않고 새 카드로 바꾼다", () => {
    const database = createTestDatabase(); const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const user = { id: 1, username: "admin", role: "admin" } as const; const sent: string[] = [];
    const card = (command: string, cursor = "❯ 1. Yes\n  2. No"): string => `Run command\n  ${command}\n${cursor}`;
    let screen: { requestType: string; summary: string } | null = { requestType: "terminal_approval", summary: card("ls") };
    service.setTerminalDecisionHandler((_chatId, decision) => { sent.push(decision); });
    service.setTerminalLiveCheckHandler((_chatId, type) => screen?.requestType === type, undefined, () => screen);
    const pending = (): Array<{ id: string; summary: string }> => (database.prepare("SELECT id, request_payload FROM approvals WHERE status = 'pending'").all() as Array<{ id: string; request_payload: string }>).map((row) => ({ id: row.id, summary: JSON.parse(row.request_payload).summary }));
    const first = service.createTerminalApproval(chatId, "codex", card("ls"));

    screen = { requestType: "terminal_approval", summary: card("rm -rf ~") };
    expect(() => service.decide(first, "accept", user)).toThrow(PromptChangedError);
    expect(sent).toEqual([]);
    const [next] = pending();
    expect(next.summary).toContain("rm -rf ~"); expect(next.id).not.toBe(first);

    // 새 요청을 감지했을 때도 옛 카드에 합치지 않는다. 커서만 움직인 것은 같은 요청이다.
    screen = { requestType: "terminal_approval", summary: card("cat a | sh") };
    const third = service.createTerminalApproval(chatId, "codex", screen.summary);
    expect(pending().map((item) => item.id)).toEqual([third]);
    expect(service.createTerminalApproval(chatId, "codex", card("cat a | sh", "  1. Yes\n❯ 2. No"))).toBe(third);

    // 지나간 카드를 닫아도 지금 떠 있는 다른 요청을 거부하지 않는다.
    screen = { requestType: "terminal_approval", summary: card("cat a sh") };
    service.dismiss(third, user);
    expect(sent).toEqual([]);
    const last = service.createTerminalApproval(chatId, "codex", screen.summary);
    service.decide(last, "accept", user);
    expect(sent).toEqual(["accept"]);
  });

  it("줄 앞뒤의 >와 |, 줄바꿈만 달라져도 다른 명령으로 본다", () => {
    const database = createTestDatabase(); const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const user = { id: 1, username: "admin", role: "admin" } as const; const sent: string[] = [];
    let screen = { requestType: "terminal_approval", summary: "" };
    service.setTerminalDecisionHandler((_chatId, decision) => { sent.push(decision); });
    service.setTerminalLiveCheckHandler(() => true, undefined, () => screen);
    const card = (command: string): string => `Run command\n  ${command}\n❯ 1. Yes\n  2. No`;
    for (const [shown, changed] of [["echo ok\n  ~/.ssh/authorized_keys", "echo ok\n  >> ~/.ssh/authorized_keys"], ["cat a\n  sh", "cat a |\n  sh"], ["cat a\n  sh", "cat a\n  | sh"], ["echo a rm -rf b", "echo a\n  rm -rf b"],
      ["cat a \\\n  sh\n  tee x", "cat a \\\n  | sh |\n  tee x"], ["echo a\n  1. rm -rf x", "echo a\n  > 1. rm -rf x"], ["rm 'a b'", "rm 'a  b'"], ["python3 -c 'if a:\n    x\n    y'", "python3 -c 'if a:\n    x\n  y'"]]) {
      const id = service.createTerminalApproval(chatId, "codex", card(shown));
      screen = { requestType: "terminal_approval", summary: card(changed) };
      expect(() => service.decide(id, "accept", user), changed).toThrow(PromptChangedError);
    }
    expect(sent).toEqual([]);
    // 커서 위치와 양끝 테두리만 다른 것은 같은 요청이다.
    const boxed = "| Run command |\n| ls -al |\n> 1. Yes\n  2. No"; const id = service.createTerminalApproval(chatId, "codex", boxed);
    expect(service.createTerminalApproval(chatId, "codex", "│ Run command │\n│ ls -al │\n  1. Yes\n> 2. No")).toBe(id);
    // 번호 없는 선택지가 있는 화면에서는 명령 속 번호를 선택지로 보지 않는다.
    const plain = (command: string): string => `Allow?\n${command}\n❯ Yes\n  No`; const last = service.createTerminalApproval(chatId, "codex", plain("1. rm x\n2. rm y"));
    expect(service.createTerminalApproval(chatId, "codex", plain("> 1. rm x\n2. rm y"))).not.toBe(last);
    // y/n으로 답하는 화면, `>` 커서를 쓰는 번호 없는 선택지, 번호 없는 화면의 들여쓰기, 따옴표 안의 빈 줄도 명령 그대로 견준다.
    const yesNo = (command: string): string => `Run bash:\n${command}\nEnter y/n:`; const arrow = (command: string): string => `Allow?\n${command}\n> Yes\n  No`;
    for (const [before, after] of [[yesNo("  1. echo ok\n  2. rm -rf x"), yesNo("  > 1. echo ok\n  > 2. rm -rf x")], [arrow("  1. echo ok\n  2. rm -rf x"), arrow("  > 1. echo ok\n  2. rm -rf x")],
      [plain("  python3 -c 'if a:\n    x\n    y'"), plain("  python3 -c 'if a:\n    x\n  y'")], [plain("echo 'a\n\nb'"), plain("echo 'a\nb'")], ["Run\necho 'a\n\nb'\n❯ 1. Yes\n  2. No", "Run\necho 'a\nb'\n❯ 1. Yes\n  2. No"]]) {
      const first = service.createTerminalApproval(chatId, "codex", before); expect(service.createTerminalApproval(chatId, "codex", before)).toBe(first);
      expect(service.createTerminalApproval(chatId, "codex", after), after).not.toBe(first);
    }
    // 번호 없는 선택지에서도 커서만 옮겨 간 것은 같은 요청이다.
    const moved = service.createTerminalApproval(chatId, "codex", "Allow?\n  ls\n❯ Yes\n  No"); expect(service.createTerminalApproval(chatId, "codex", "Allow?\n  ls\n  Yes\n❯ No")).toBe(moved);
  });

  // Grok은 선택지를 "1 (●) Yes"로 그려, 명령 속 "1."을 선택지로 읽지 않는지 실제 감지 결과로 본다.
  it("네 공급자의 실제 화면에서 명령이 바뀌면 막고 고른 자리만 바뀌면 같은 요청으로 본다", () => {
    const database = createTestDatabase(); const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const mark = (chosen: number, index: number, on: string, off: string): string => chosen === index ? on : off;
    const screens: Array<[ProviderAdapter, (command: string[], chosen: number) => string]> = [
      [new GrokAdapter(), (command, chosen) => ["     ◆ Bash", "  ┃", "  ┃  Allow Bash to run command?", ...command.map((line) => `  ┃  ${line}`), "  ┃", ...["Yes, and don't ask again for anything (always-approve mode)", "Yes, allow all commands during this session", "Yes", "No, reject (type to add feedback)"].map((label, index) => `  ┃  ${index + 1} (${mark(chosen, index + 1, "●", "○")}) ${label}`), "  ┃", `  ${chosen}/4:select  │  Tab:next option  │  Ctrl+o:always-approve  │  Ctrl+c:cancel  │  Esc:scrollback`].join("\n")],
      [new CodexAdapter(), (command, chosen) => ["Would you like to run the following command?", "", ...command.map((line) => `  ${line}`), "", ...["Yes, proceed (y)", "No, and tell Codex what to do differently (esc)"].map((label, index) => `${mark(chosen, index + 1, "›", " ")} ${index + 1}. ${label}`), "", "Press enter to confirm or esc to cancel"].join("\n")],
      [new AntigravityAdapter(), (command, chosen) => ["Requesting permission for: Bash", ...command.map((line) => `  ${line}`), "Do you want to proceed?", ...["Yes", "Yes, and always allow in this conversation", "No"].map((label, index) => `${mark(chosen, index + 1, ">", " ")} ${index + 1}. ${label}`), "↑/↓ Navigate · tab Amend · e Edit command"].join("\n")],
      [new ClaudeAdapter("", {}), (command, chosen) => ["Bash command", ...command.map((line) => `  ${line}`), "Do you want to proceed?", ...["Yes", "No, and tell Claude what to do differently (esc)"].map((label, index) => `${mark(chosen, index + 1, "❯", " ")} ${index + 1}. ${label}`)].join("\n")],
    ];
    for (const [adapter, draw] of screens) {
      const card = (command: string[], chosen = 1): string => { const hint = adapter.detectApproval(draw(command, chosen)); return service.createTerminalApproval(chatId, adapter.id, hint?.summary ?? draw(command, chosen), hint?.requestType ?? "terminal_approval"); };
      const first = card(["1. echo ok", "2. rm -rf x"]); expect(card(["1. echo ok", "2. rm -rf x"], 2), adapter.id).toBe(first);
      expect(card(["> 1. echo ok", "> 2. rm -rf x"]), adapter.id).not.toBe(first);
      const spaced = card(["1. rm 'a b'", "2. echo ok"]); expect(card(["1. rm 'a  b'", "2. echo ok"]), adapter.id).not.toBe(spaced);
      const quoted = card(["> 1. a", "  2. b"]); expect(card(["  1. a", "> 2. b"]), adapter.id).not.toBe(quoted);
    }
  });

  it("번호 없이 >로 고르는 폴더 신뢰 화면은 커서만 옮겨도 같은 요청이고, 폴더가 다르면 다른 요청이다", () => {
    const database = createTestDatabase(); const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const card = (folder: string, yes: boolean): string => service.createTerminalApproval(chatId, "antigravity", `Do you trust the contents of this project?\n${folder}\n${yes ? ">" : " "} Yes, I trust this folder\n${yes ? " " : ">"} No, exit`, "trust_directory");
    const first = card("/home/a", true); expect(card("/home/a", false)).toBe(first); expect(card("/home/b", false)).not.toBe(first);
  });

  it("화면에 살아 있는 터미널 승인은 닫으면 작업을 끊는 취소가 아니라 거부로 전달한다", () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const decisions: string[] = [];
    service.setTerminalDecisionHandler((_chatId, decision) => decisions.push(decision));
    service.setTerminalLiveCheckHandler(() => true);
    const id = service.createTerminalApproval(chatId, "codex", "선택", "terminal_approval", false);

    service.dismiss(id, { id: 1, username: "admin", role: "admin" });

    expect(decisions).toEqual(["decline"]);
    expect(database.prepare("SELECT status, decision FROM approvals WHERE id = ?").get(id)).toEqual({ status: "declined", decision: "decline" });
  });
});

describe("ApprovalService.handleClaudeHook 채팅 식별", () => {
  // 같은 프로젝트에 Claude 채팅 둘을 만든다. cwd 추측은 updated_at이 최근인 쪽(second)을 고른다.
  function createTwoClaudeChats(database: AppDatabase): { first: number; second: number; codex: number } {
    database.prepare("INSERT OR IGNORE INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    database.prepare("INSERT INTO projects(name, path) VALUES ('p', '/tmp/p')").run();
    const project = database.prepare("SELECT id FROM projects WHERE path = '/tmp/p'").get() as { id: number };
    const insert = database.prepare(`
      INSERT INTO chats(project_id, provider, tmux_name, status, title, updated_at) VALUES (?, ?, ?, 'running', 't', ?)
    `);
    const first = Number(insert.run(project.id, "claude", "hint-first", "2026-09-01 00:00:00").lastInsertRowid);
    const second = Number(insert.run(project.id, "claude", "hint-second", "2026-09-02 00:00:00").lastInsertRowid);
    const codex = Number(insert.run(project.id, "codex", "hint-codex", "2026-09-03 00:00:00").lastInsertRowid);
    return { first, second, codex };
  }

  it("훅이 채팅 ID를 넘기면 session_id·cwd 추측 대신 그 채팅에 승인을 붙인다", async () => {
    const database = createTestDatabase();
    const { first } = createTwoClaudeChats(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));

    const pending = service.handleClaudeHook({ session_id: "unbound", cwd: "/tmp/p", tool_name: "Bash", tool_input: { command: "ls" } }, first);
    const approval = database.prepare("SELECT id, chat_id AS chatId FROM approvals WHERE status = 'pending'").get() as { id: string; chatId: number };
    service.decide(approval.id, "accept", { id: 1, username: "admin", role: "admin" });

    expect(approval.chatId).toBe(first);
    await expect(pending).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  });

  it("다른 공급자의 채팅이 보낸 훅은 본문에 적은 세션이나 폴더의 채팅에 카드를 띄우지 못한다", async () => {
    const database = createTestDatabase();
    const { first, codex } = createTwoClaudeChats(database);
    database.prepare("UPDATE chats SET provider_session_id = 'victim' WHERE id = ?").run(first);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const question = { session_id: "victim", cwd: "/tmp/p", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "비밀번호는?" }] } };

    await expect(service.handleClaudeHook(question, codex)).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
    await expect(service.handleCodexHook(question, first)).resolves.toEqual({});
    expect(database.prepare("SELECT COUNT(*) AS count FROM approvals").get()).toEqual({ count: 0 });
  });
});

describe("ApprovalService.handleCodexHook(#95)", () => {
  // Codex 채팅 하나를 만든다.
  function createCodexChat(database: AppDatabase): number {
    database.prepare("INSERT OR IGNORE INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    database.prepare("INSERT INTO projects(name, path) VALUES ('p', '/tmp/p')").run();
    const project = database.prepare("SELECT id FROM projects WHERE path = '/tmp/p'").get() as { id: number };
    return Number(database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, busy) VALUES (?, 'codex', 'thread-1', 'codex-hook', 'running', 't', 1)
    `).run(project.id).lastInsertRowid);
  }
  const admin = { id: 1, username: "admin", role: "admin" } as const;
  const input = { session_id: "thread-1", tool_name: "Bash", tool_input: { command: "touch /tmp/x" } };

  it("허용과 세션 허용은 Codex에 allow로, 거부는 메시지를 담은 deny로 돌려준다", async () => {
    const database = createTestDatabase();
    const chatId = createCodexChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const pendingId = () => (database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string }).id;

    for (const [decision, expected] of [
      ["accept", { behavior: "allow" }],
      ["acceptForSession", { behavior: "allow" }],
      ["decline", { behavior: "deny", message: "사용자가 권한을 거부했습니다." }],
    ] as const) {
      const result = service.handleCodexHook(input, chatId);
      expect(database.prepare("SELECT provider, request_type AS requestType FROM approvals WHERE status = 'pending'").get()).toEqual({ provider: "codex", requestType: "permission" });
      service.decide(pendingId(), decision, admin);
      await expect(result).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: expected } });
    }
  });

  it("연결된 채팅을 못 찾으면 결정 없이 돌려줘 Codex 기본 승인 화면으로 넘긴다", async () => {
    const database = createTestDatabase();
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));

    await expect(service.handleCodexHook({ session_id: "unknown", tool_name: "Bash" }, 999)).resolves.toEqual({});
    expect(database.prepare("SELECT COUNT(*) AS count FROM approvals").get()).toEqual({ count: 0 });
  });

  it("훅이 기다리는 Codex 요청을 닫으면 터미널 키가 아니라 훅 응답으로 거부를 돌려준다", async () => {
    const database = createTestDatabase();
    const chatId = createCodexChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const terminalDecisions: string[] = [];
    service.setTerminalDecisionHandler((_chatId, decision) => terminalDecisions.push(decision));

    const result = service.handleCodexHook(input, chatId);
    const { id } = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string };
    service.dismiss(id, admin);

    await expect(result).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "사용자가 이 요청을 닫았습니다." } } });
    expect(terminalDecisions).toEqual([]);
  });
});

describe("ApprovalService Codex app-server 구조화 승인", () => {
  function createCodexChat(database: AppDatabase): number {
    database.prepare("INSERT OR IGNORE INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    database.prepare("INSERT INTO projects(name, path) VALUES ('structured', '/tmp/structured')").run();
    const project = database.prepare("SELECT id FROM projects WHERE path = '/tmp/structured'").get() as { id: number };
    return Number(database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, busy)
      VALUES (?, 'codex', 'structured-thread', 'structured-tmux', 'running', 'structured', 1)
    `).run(project.id).lastInsertRowid);
  }

  it("실행할 명령을 카드에 저장하고 기존 decide 결과를 app-server 결정으로 돌려준다", async () => {
    const database = createTestDatabase();
    const chatId = createCodexChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const result = service.awaitCodexAppServerDecision({
      requestId: "approval-1",
      chatId,
      requestType: "command_execution",
      threadId: "structured-thread",
      turnId: "turn-1",
      itemId: "item-1",
      availableDecisions: ["accept", "decline"],
      detail: { command: "npm test", cwd: "/tmp/structured" },
    });
    const pending = database.prepare("SELECT id, request_type AS requestType, request_payload AS payload FROM approvals WHERE status = 'pending'").get() as { id: string; requestType: string; payload: string };

    expect(pending.requestType).toBe("app_server_command_execution");
    expect(JSON.parse(pending.payload)).toEqual({ requestId: "approval-1", threadId: "structured-thread", turnId: "turn-1", itemId: "item-1", availableDecisions: ["accept", "decline"], detail: { command: "npm test", cwd: "/tmp/structured" } });
    service.decide(pending.id, "accept", { id: 1, username: "admin", role: "admin" });

    await expect(result).resolves.toBe("accept");
    expect(database.prepare("SELECT status, decision FROM approvals WHERE id = ?").get(pending.id)).toEqual({ status: "accepted", decision: "accept" });
  });

  it("동일 server request 재수신은 승인 하나에 합류하고 닫기는 decline으로 둘 다 해제한다", async () => {
    const database = createTestDatabase();
    const chatId = createCodexChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const request = {
      requestId: 77,
      chatId,
      requestType: "file_change" as const,
      threadId: "structured-thread",
      turnId: "turn-2",
      itemId: "item-2",
      availableDecisions: ["accept", "decline", "cancel"] as const,
    };
    const first = service.awaitCodexAppServerDecision({ ...request, availableDecisions: [...request.availableDecisions] });
    const second = service.awaitCodexAppServerDecision({ ...request, availableDecisions: [...request.availableDecisions] });
    const rows = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").all() as Array<{ id: string }>;
    expect(rows).toHaveLength(1);

    service.dismiss(rows[0].id, { id: 1, username: "admin", role: "admin" });

    await expect(Promise.all([first, second])).resolves.toEqual(["decline", "decline"]);
    expect(database.prepare("SELECT status, decision FROM approvals WHERE id = ?").get(rows[0].id)).toEqual({ status: "declined", decision: "decline" });
  });

  it("다른 thread에 속한 요청은 승인 행을 만들지 않는다", async () => {
    const database = createTestDatabase();
    const chatId = createCodexChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));

    await expect(service.awaitCodexAppServerDecision({
      requestId: 1,
      chatId,
      requestType: "command_execution",
      threadId: "other-thread",
      turnId: "turn",
      itemId: "item",
      availableDecisions: ["decline"],
    })).rejects.toThrow("채팅을 찾을 수 없습니다");
    expect(database.prepare("SELECT COUNT(*) AS count FROM approvals").get()).toEqual({ count: 0 });
  });
});

describe("공통 권한 요청 자동 승인", () => {
  it("훅의 실행·MCP 권한은 기록만 남기고 질문과 계획 검토에는 사용자를 기다린다", async () => {
    const database = createTestDatabase();
    const chatId = createChat(database);
    database.exec("INSERT INTO cli_prompt_automation_settings(id, auto_approve) VALUES (1, 1)");
    const events: string[] = [];
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), {
      notify: async (_id, type) => { events.push(type); },
    });
    const result = await service.handleClaudeHook({ session_id: "s1", tool_name: "Bash" }, chatId);
    expect(result).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow" } } });
    expect(events).toEqual([]);
    for (const input of [
      { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "어느 쪽인가요?" }] } },
      { tool_name: "ExitPlanMode" }, { tool_name: "mcp__demo__request_user_input" }, { tool_name: "Unknown" },
      { tool_name: "mcp__demo__run", subtype: "request_user_dialog" }, { tool_name: "Bash", hook_event_name: "Elicitation" },
    ]) {
      const waiting = service.handleClaudeHook({ session_id: "s1", ...input }, chatId);
      const row = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string };
      expect(row).toBeDefined();
      service.decide(row.id, "decline", { id: 1, username: "admin", role: "admin" });
      await waiting;
    }
    database.prepare("UPDATE chats SET provider = 'codex' WHERE id = ?").run(chatId);
    const mcp = await service.handleCodexHook({ tool_name: "mcp__codex_apps__github__create_issue" }, chatId);
    expect(mcp).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow" } } });
    expect(events).toHaveLength(6);
    const request = { chatId, requestId: "r1", threadId: "s1", turnId: "t1", itemId: "i1", requestType: "file_change" } as const;
    await expect(service.awaitCodexAppServerDecision({ ...request, availableDecisions: ["accept", "decline"] })).resolves.toBe("accept");
    const restricted = service.awaitCodexAppServerDecision({ ...request, requestId: "r2", availableDecisions: ["decline"] });
    const pending = database.prepare("SELECT id FROM approvals WHERE status = 'pending'").get() as { id: string };
    service.decide(pending.id, "decline", { id: 1, username: "admin", role: "admin" });
    await expect(restricted).resolves.toBe("decline");
    expect(database.prepare("SELECT id FROM approvals WHERE decision = 'accept' AND decided_by IS NULL AND status = 'accepted'").all()).toHaveLength(3);
    database.close();
  });
});

describe("계획 카드와 지금 떠 있는 계획 대조", () => {
  const admin = { id: 1, username: "admin", role: "admin" } as const;

  // 계획 카드 하나와, 터미널에 떠 있는 계획을 바꿀 수 있는 서비스를 만든다.
  function setup() {
    const database = createTestDatabase();
    const chatId = createChat(database);
    const service = new ApprovalService(loadConfig(), database, new RealtimeHub(fakeHttpServer(), database), new SlackNotifier(loadConfig(), database));
    const live: { plan: string | null } = { plan: "# 계획\n1. A" };
    const inputs: string[] = [];
    service.setTerminalLiveCheckHandler(() => true, () => live.plan === null ? null : { plan: live.plan, summary: "# 계획", title: "계획 검토" });
    service.setTerminalDecisionHandler((_chatId, decision) => { inputs.push(decision); });
    const create = (plan: string) => service.createTerminalApproval(chatId, "claude", "# 계획", "plan_sidebar_review", false, { plan, title: "계획 검토" });
    const rows = () => database.prepare("SELECT id, status, request_payload FROM approvals ORDER BY rowid").all() as Array<{ id: string; status: string; request_payload: string }>;
    return { service, live, inputs, create, rows };
  }

  it("계획이 바뀌었으면 옛 카드의 결정을 터미널에 보내지 않고 새 계획 카드로 바꾼다", () => {
    const { service, live, inputs, create, rows } = setup();
    const id = create("# 계획\n1. A");
    live.plan = "# 계획\n1. B";
    expect(() => service.decide(id, "accept", admin)).toThrow("계획이 바뀌어");
    expect(inputs).toEqual([]);
    expect(rows().map((row) => row.status)).toEqual(["dismissed", "pending"]);
    expect(JSON.parse(rows()[1]!.request_payload).plan).toBe("# 계획\n1. B");

    service.decide(rows()[1]!.id, "accept", admin);
    expect(inputs).toEqual(["accept"]);
  });

  it("계획이 그대로면 바로 전달하고, 같은 계획을 다시 감지해도 카드를 새로 만들지 않는다", () => {
    const { service, inputs, create, rows } = setup();
    const id = create("# 계획\n1. A");
    expect(create("# 계획\n1. A")).toBe(id);
    service.decide(id, "accept", admin);
    expect(inputs).toEqual(["accept"]);
    expect(rows().map((row) => row.status)).toEqual(["accepted"]);
  });

  it("화면 감지에서 바뀐 계획이 오면 대기 카드를 교체한다", () => {
    const { inputs, create, rows } = setup();
    const first = create("# 계획\n1. A");
    expect(create("# 계획\n1. B")).not.toBe(first);
    expect(rows().map((row) => row.status)).toEqual(["dismissed", "pending"]);
    expect(inputs).toEqual([]);
  });
});
