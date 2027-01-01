import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { automaticMessage } from "../src/client/message-display";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import type { HistoryMessage } from "../src/server/providers/provider";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { buildContinuationPrompt, buildContinuationTranscript, CONTINUATION_MAX_CHARACTERS } from "../src/server/services/chat-continuation";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { ConversationBranchService } from "../src/server/services/conversation-branch";
import { HistoryCache } from "../src/server/services/history-cache";
import { projectProfileLaunch } from "../src/server/services/project-profile-launch";
import { plainText } from "../src/shared/i18n";

const tempDirs: string[] = [];
afterEach(() => { while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); });

// 정리할 대화 메시지 하나를 만든다.
const message = (role: HistoryMessage["role"], content: string, kind = "text"): HistoryMessage => ({ id: content.slice(0, 20), role, kind, content, createdAt: "2026-12-23T00:00:00.000Z" });

// 실제 Codex 기록이 있는 채팅과 추가 Claude 계정을 준비한다.
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-continue-")); tempDirs.push(dir);
  const projectDir = path.join(dir, "project"); const worktree = path.join(dir, "worktree");
  fs.mkdirSync(projectDir); fs.mkdirSync(worktree);
  const config = { dataDir: dir, homeDir: dir, allowedRoots: [dir] } as unknown as AppConfig;
  const database = openDatabase(config);
  const projectId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('demo', ?, 'manual')").run(projectDir).lastInsertRowid);
  const user = { id: Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('admin', 'x', 'admin')").run().lastInsertRowid), username: "admin", role: "admin" as const };
  const accounts = new AgentAccountService(config, database);
  const work = accounts.create("claude", "회사");
  const history = path.join(dir, "rollout-2026-12-23T00-00-00-s1.jsonl");
  fs.writeFileSync(history, [
    { type: "session_meta", payload: { id: "s1", cwd: worktree, timestamp: "2026-12-23T00:00:00Z" } },
    { type: "response_item", timestamp: "2026-12-23T00:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "결제 오류를 고쳐줘" }] } },
    { type: "response_item", timestamp: "2026-12-23T00:00:02Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "원인을 찾았습니다" }] } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const chatId = Number(database.prepare(`INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file, model, worktree_path, git_branch)
    VALUES (?, 'codex', 's1', 'src', 'running', '결제', ?, 'gpt-6.1-sol', ?, 'fix/pay')`).run(projectId, history, worktree).lastInsertRowid);
  const start = vi.fn();
  const service = new ConversationBranchService(database, [new CodexAdapter(), new ClaudeAdapter("", {})], accounts, { start } as never, new HistoryCache(), { broadcast: () => undefined });
  return { database, projectDir, worktree, user, work, chatId, start, service };
}

describe("다른 계정·공급자로 이어하기 (#127)", () => {
  it("질문과 답변만 남기고 도구 출력을 뺀다", () => {
    const text = buildContinuationTranscript({ chatId: 7, label: "Claude", title: "작업" }, [
      message("user", "첫 요청"), message("assistant", "찾는 중\n[도구: Bash]\nsecret-output", "text"), message("user", "도구 결과 본문", "tool_result"),
      message("tool", "도구 원문"), message("assistant", "끝났습니다", "turn_end"),
    ])!;
    expect(text).toContain("첫 요청"); expect(text).toContain("찾는 중"); expect(text).toContain("끝났습니다");
    for (const hidden of ["secret-output", "도구 결과 본문", "도구 원문"]) expect(text).not.toContain(hidden);
    expect(buildContinuationTranscript({ chatId: 7, label: "Claude" }, [message("tool", "x")])).toBeNull();
  });

  it("긴 대화는 첫 요청과 최근 대화를 남기고 중간을 뺀다", () => {
    const text = buildContinuationTranscript({ chatId: 7, label: "Claude" }, [message("user", "목적: 결제"), ...Array.from({ length: 60 }, (_, index) => message("assistant", `${index}번째 ${"가".repeat(2_000)}`)), message("user", "마지막 요청")])!;
    expect(text.length).toBeLessThan(CONTINUATION_MAX_CHARACTERS + 1_000);
    expect(text).toContain("목적: 결제"); expect(text).toContain("마지막 요청"); expect(text).toContain("59번째"); expect(text).not.toContain("## Claude\n\n0번째"); expect(text).toMatch(/중간 메시지 \d+개 생략/);
  });

  it("같은 작업 폴더에 새 채팅을 만들고 원래 채팅은 바꾸지 않는다", () => {
    const { database, projectDir, worktree, user, work, chatId, start, service } = setup();
    const before = database.prepare("SELECT * FROM chats WHERE id = ?").get(chatId);
    const { chat, prompt } = service.continueChat(chatId, user, { provider: "claude", accountId: work.id, instruction: " 테스트까지 끝내줘 " });
    expect(chat).toMatchObject({ provider: "claude", account_id: work.id, worktree_path: worktree, git_branch: "fix/pay", title: "결제 (이어서)", provider_session_id: null, history_file: null, model: null });
    expect(start).toHaveBeenCalledWith(chat.id, false);
    expect(database.prepare("SELECT * FROM chats WHERE id = ?").get(chatId)).toEqual(before);
    const relative = `.web-agent-manager-uploads/${chat.id}/continued-from-${chatId}.md`;
    expect(prompt).toContain(`[첨부: ${relative}]`);
    for (const root of [projectDir, worktree]) expect(fs.readFileSync(path.join(root, relative), "utf8")).toContain("결제 오류를 고쳐줘");
    expect(automaticMessage({ role: "user", content: prompt } as never)).toMatchObject({ label: `채팅 #${chatId}에서 이어받음`, summary: "테스트까지 끝내줘" });
  });

  it("다른 공급자의 계정, 작업 중인 채팅, 시작 실패는 새 채팅을 남기지 않는다", () => {
    const { database, user, work, chatId, start, service } = setup();
    const count = () => (database.prepare("SELECT COUNT(*) AS n FROM chats").get() as { n: number }).n;
    expect(() => service.continueChat(chatId, user, { provider: "codex", accountId: work.id })).toThrow();
    start.mockImplementationOnce(() => { throw new Error("실행 실패"); });
    expect(() => service.continueChat(chatId, user, { provider: "claude" })).toThrow("실행 실패");
    database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(chatId);
    expect(() => service.continueChat(chatId, user, { provider: "claude" })).toThrow("작업 중인 채팅");
    expect(count()).toBe(1);
  });

  it("이어받은 채팅도 원래 채팅의 권한 제한을 받고, 지킬 수 없는 공급자로는 이어가지 않는다", () => {
    const { database, projectDir, user, chatId, service } = setup();
    const save = (permissions: object): void => { database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = ?").run(JSON.stringify({ taskKind: "implementation", permissions, runtime: { model: "gpt-6.1-sol" } }), chatId); };
    const configOf = (id: number) => projectProfileLaunch((database.prepare("SELECT preset_config_json AS config FROM chats WHERE id = ?").get(id) as { config: string | null }).config, projectDir);
    save({ sandbox: "read-only", approvalMode: "on-request" });
    for (const provider of ["codex", "claude"] as const) expect(configOf(service.continueChat(chatId, user, { provider }).chat.id)).toMatchObject({ sandbox: "read-only", approvalMode: "on-request", model: null });
    // 같은 폴더에서 이어가므로 추가 쓰기 경로도 남는다.
    save({ sandbox: "workspace-write", additionalWritePaths: [projectDir] });
    expect(configOf(service.continueChat(chatId, user, { provider: "claude" }).chat.id)).toMatchObject({ sandbox: "workspace-write", additionalWritePaths: [fs.realpathSync(projectDir)] });
    save({ sandbox: "workspace-write", disallowedTools: ["Bash"] });
    const count = (): unknown => database.prepare("SELECT COUNT(*) AS n FROM chats").get(); const before = count();
    expect(service.continuationProblem(chatId, "claude")).toBeNull();
    expect(plainText(service.continuationProblem(chatId, "codex")!)).toContain("지킬 수 없어");
    expect(() => service.continueChat(chatId, user, { provider: "codex" })).toThrow("지킬 수 없어");
    expect(count()).toEqual(before);
  });

  it("할 일이 없으면 정리만 하고 기다리게 한다", () => {
    const prompt = buildContinuationPrompt({ chatId: 3, label: "Codex" }, "[첨부: a.md]", "  ");
    expect(prompt).toContain("다음 지시를 기다리세요");
    expect(automaticMessage({ role: "user", content: prompt } as never)?.summary).toBe("지난 대화를 읽고 정리");
  });

  it("첫 메시지는 폴더 신뢰 확인 동안 대기열에 남았다가 확인한 뒤 한 번만 나간다", async () => {
    const { database, user, chatId } = setup();
    let trusted = false;
    const dispatch = vi.fn(async () => { if (!trusted) throw new Error("이 작업 폴더를 신뢰할지 묻고 있습니다"); });
    const queue = new ChatPromptQueueService(database, { broadcast: () => undefined } as never, dispatch as never, { subscribeIdle: false });
    const item = queue.enqueue(chatId, "첫 메시지", user);
    const delivering = queue.deliverFirst(chatId, item.id, { timeoutMs: 5_000, intervalMs: 10 });
    await vi.waitFor(() => expect(dispatch.mock.calls.length).toBeGreaterThan(1));
    expect(queue.list(chatId)).toMatchObject([{ id: item.id, status: "queued" }]);
    trusted = true;
    expect(await delivering).toBe(true);
    const calls = dispatch.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dispatch.mock.calls.length).toBe(calls);
    // 사용자가 대기열에서 취소하면 더 시도하지 않는다.
    trusted = false;
    const cancelled = queue.enqueue(chatId, "취소할 메시지", user);
    const waiting = queue.deliverFirst(chatId, cancelled.id, { timeoutMs: 5_000, intervalMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    queue.cancel(chatId, cancelled.id);
    expect(await waiting).toBe(false);
    queue.close();
  });
});
