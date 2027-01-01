import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import { ApprovalService, MOVE_CHAT_TOOL, rememberedFolder } from "../src/server/services/approval";
import { ChatMoveService } from "../src/server/services/chat-move";
import { GitWorkspaceService, readWorktree } from "../src/server/services/git-workspaces";
import { ANTIGRAVITY_HOOK_NAME, installAntigravityHooks, prepareRuntimeFiles } from "../src/server/services/runtime-files";
import { PROVIDER_IDS } from "../src/shared/providers";
import { approvalActions } from "../src/client/lib/approvals";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()?.(); });
const admin = { id: 1, username: "admin", role: "admin" } as any;

// worktree 하나를 가진 저장소와 공급자별 채팅을 만든다.
function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-move-")));
  const [repo, tree, dataDir, outside] = ["repo", "tree", "data", "outside"].map((name) => path.join(root, name));
  for (const folder of [repo, dataDir, outside]) fs.mkdirSync(folder);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd: repo });
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "첫 커밋"); git("worktree", "add", "-q", "-b", "feat/x", tree);
  const config = { dataDir, rootDir: root, port: 1, publicUrl: "http://x" } as AppConfig;
  const database = openDatabase(config);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  const projectId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('repo', ?, 'manual')").run(repo).lastInsertRowid);
  const chats = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, ?, ?, 'running', '채팅')")
    .run(projectId, provider, `t-${provider}`).lastInsertRowid)]));
  const broadcast = vi.fn();
  const approvals = new ApprovalService(config, database, { broadcast } as any, { notify: vi.fn(async () => undefined) } as any);
  const workspaces = new GitWorkspaceService(database, config);
  const calls: string[] = []; const state = { background: false };
  const sessions = {
    stop: vi.fn(async (id: number, _user: unknown, keepEmpty?: boolean) => { calls.push(`stop:${keepEmpty}`); database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(id); }),
    start: vi.fn((id: number, resume?: boolean) => { calls.push(`start:${resume}:${(database.prepare("SELECT worktree_path AS p FROM chats WHERE id = ?").get(id) as any).p}`); database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(id); }),
  };
  const notifyAgent = vi.fn(); const approve = vi.fn(async (): Promise<"allowed" | "declined" | "expired"> => "allowed");
  const moves = new ChatMoveService({ database, workspaces, sessions, hasBackgroundWork: () => state.background, realtime: { broadcast } as any, notifyAgent, approve, adapters: [new CodexAdapter([], {}), new GrokAdapter(), new AntigravityAdapter()] as any });
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, repo, tree, outside, config, database, projectId, chats, approvals, workspaces, moves, calls, state, notifyAgent, approve, sessions };
}
const chatRow = (w: ReturnType<typeof world>, id: number) => w.database.prepare("SELECT * FROM chats WHERE id = ?").get(id) as any;
const pending = (w: ReturnType<typeof world>) => w.database.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at, rowid").all() as any[];

describe("채팅 작업 폴더 옮기기(#267)", () => {
  it("쉬는 채팅은 껐다가 새 폴더에서 이어 켜고, 미커밋 변경은 그대로 둔다", async () => {
    const w = world(); const id = w.chats.claude;
    fs.writeFileSync(path.join(w.repo, "dirty.txt"), "x");
    fs.mkdirSync(path.join(w.repo, ".web-agent-manager-uploads", String(id)), { recursive: true });
    fs.writeFileSync(path.join(w.repo, ".web-agent-manager-uploads", String(id), "a.png"), "x");
    expect(await w.moves.request(id, w.tree, admin)).toMatchObject({ state: "moved", branch: "feat/x" });
    expect(w.calls).toEqual(["stop:true", `start:true:${w.tree}`]);
    expect(chatRow(w, id)).toMatchObject({ worktree_path: w.tree, git_branch: "feat/x" });
    expect(fs.existsSync(path.join(w.repo, "dirty.txt"))).toBe(true);
    expect(fs.existsSync(path.join(w.tree, ".web-agent-manager-uploads", String(id), "a.png"))).toBe(true);
    // 원래 폴더로도 돌아온다.
    await w.moves.request(id, w.repo, admin);
    expect(chatRow(w, id)).toMatchObject({ worktree_path: null, git_branch: "main" });
  });

  it("일하는 중이거나 뒤에서 도는 작업, 답할 승인이 있으면 끝날 때까지 끄지 않는다", async () => {
    const w = world(); const id = w.chats.codex;
    w.database.prepare("UPDATE chats SET busy = 1 WHERE id = ?").run(id);
    expect((await w.moves.request(id, w.tree, admin)).state).toBe("scheduled");
    expect((await w.workspaces.describe(w.projectId, id)).move).toMatchObject({ path: w.tree, status: "pending" });
    w.database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(id); w.state.background = true;
    await w.moves.applyPending(); expect(w.calls).toEqual([]);
    w.state.background = false;
    w.database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES ('a', ?, 'codex', 'permission', '{}')").run(id);
    await w.moves.applyPending(); expect(w.calls).toEqual([]);
    w.database.prepare("DELETE FROM approvals").run();
    await w.moves.applyPending(); expect(w.calls).toEqual(["stop:true", `start:true:${w.tree}`]);
  });

  it("에이전트가 부르면 턴이 끝난 뒤 사용자에게 묻고, 허용해야 옮긴다", async () => {
    const w = world(); const id = w.chats.claude;
    expect((await w.moves.request(id, w.tree, null)).state).toBe("scheduled");
    expect(w.approve).not.toHaveBeenCalled();
    await w.moves.applyPending();
    expect(w.approve).toHaveBeenCalledWith(id, w.tree); expect(w.calls).toEqual([]);
    await w.moves.applyPending();
    expect(w.calls).toEqual(["stop:true", `start:true:${w.tree}`]);
    expect(w.notifyAgent).toHaveBeenCalledWith(id, expect.stringContaining(w.tree));
    // 거부하면 그대로 있고 요청도 사라진다.
    w.calls.length = 0; w.approve.mockResolvedValueOnce("declined");
    await w.moves.request(id, w.repo, null); await w.moves.applyPending();
    await vi.waitFor(() => expect(w.notifyAgent).toHaveBeenLastCalledWith(id, expect.stringContaining("허용하지 않았습니다")));
    await w.moves.applyPending(); expect(w.calls).toEqual([]); expect(chatRow(w, id).worktree_path).toBe(w.tree);
    // 제때 답하지 못한 것은 거부했다고 알리지 않는다(#432).
    w.approve.mockResolvedValueOnce("expired");
    await w.moves.request(id, w.repo, null); await w.moves.applyPending();
    await vi.waitFor(() => expect(w.notifyAgent).toHaveBeenLastCalledWith(id, expect.stringContaining("거부한 것은 아닙니다")));
    await w.moves.applyPending(); expect(w.calls).toEqual([]);
    await expect(w.moves.request(id, w.outside, null)).rejects.toThrow("worktree가 아닙니다");
  });

  it("옮기는 중에 온 다른 요청은 이유를 알리고 받지 않으며, 끝난 뒤에는 새 자리에서 다시 옮긴다", async () => {
    const w = world(); const id = w.chats.claude; const second = path.join(w.root, "tree2");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/y", second], { cwd: w.repo });
    let release = (): void => undefined; const stop = w.sessions.stop.getMockImplementation()!;
    w.sessions.stop.mockImplementationOnce(async (...args) => { await new Promise<void>((resolve) => { release = resolve; }); await stop(...args); });
    const first = w.moves.request(id, w.tree, admin); await vi.waitFor(() => expect(w.sessions.stop).toHaveBeenCalled());
    // 원래 폴더로 되돌리는 요청도 이미 끝난 것처럼 답하지 않는다.
    for (const folder of [second, w.repo]) await expect(w.moves.request(id, folder, admin)).rejects.toThrow("옮기는 중");
    release(); expect(await first).toMatchObject({ state: "moved", path: w.tree }); expect(chatRow(w, id).worktree_path).toBe(w.tree);
    expect(await w.moves.request(id, second, admin)).toMatchObject({ state: "moved" });
    expect(w.database.prepare("SELECT from_path, to_path, status FROM chat_moves WHERE chat_id = ?").get(id)).toEqual({ from_path: w.tree, to_path: second, status: "done" });
  });

  it("기록을 옮기지 못하면 원래 폴더에서 다시 켜고 이유를 남긴다", async () => {
    const w = world(); const id = w.chats.antigravity;
    w.database.prepare("UPDATE chats SET provider_session_id = 'x', history_file = '/none/transcript.jsonl' WHERE id = ?").run(id);
    expect((await w.moves.request(id, w.tree, admin)).state).toBe("scheduled");
    expect(chatRow(w, id)).toMatchObject({ worktree_path: null, status: "running" });
    expect((await w.workspaces.describe(w.projectId, id)).move).toMatchObject({ status: "failed" });
  });

  it("Codex는 이어 켤 때와 분기할 때 작업 폴더를 넘긴다", () => {
    const adapter = new CodexAdapter([], {});
    for (const args of [adapter.createLaunch("/work/tree").args, adapter.createLaunch("/work/tree", "id").args, adapter.createForkLaunch("/work/tree", "id").args]) expect(args[args.indexOf("-C") + 1]).toBe("/work/tree");
  });

  it("Grok 기록을 새 폴더 자리로 옮긴다", () => {
    const w = world(); const sessions = path.join(w.root, "sessions"); const from = path.join(sessions, encodeURIComponent(w.repo), "id1");
    fs.mkdirSync(from, { recursive: true });
    fs.writeFileSync(path.join(from, "summary.json"), JSON.stringify({ info: { id: "id1", cwd: w.repo }, git_root_dir: `${w.repo}/`, head_branch: "main" })); fs.writeFileSync(path.join(from, "chat_history.jsonl"), "{}");
    const moved = new GrokAdapter().relocateSession({ sessionId: "id1", historyFile: path.join(from, "chat_history.jsonl") }, w.repo, w.tree)!;
    expect(moved).toBe(path.join(sessions, encodeURIComponent(w.tree), "id1", "chat_history.jsonl"));
    expect(JSON.parse(fs.readFileSync(path.join(path.dirname(moved), "summary.json"), "utf8")).info).toEqual({ id: "id1", cwd: w.tree });
    expect(fs.existsSync(from)).toBe(false);
  });

  it("agy 대화 파일에 적힌 폴더만 바꾼다", () => {
    const w = world(); const id = "bf39479f-bf1c-4660-813d-63bca508b76f"; const app = path.join(w.root, "agy");
    const field = (tag: number, body: Buffer) => { const size = body.length > 127 ? [body.length % 128 | 128, body.length >> 7] : [body.length]; return Buffer.concat([Buffer.from([tag * 8 + 2, ...size]), body]); };
    const uri = (folder: string) => Buffer.from(pathToFileURL(folder).href);
    const blob = (folder: string) => Buffer.concat([field(1, Buffer.concat([field(1, uri(folder)), field(2, uri(folder)), field(4, Buffer.from("main"))])), field(3, Buffer.from(`${w.repo} 글`)), field(7, uri(folder)), Buffer.from([88, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1])]);
    fs.mkdirSync(path.join(app, "conversations"), { recursive: true });
    const file = new Database(path.join(app, "conversations", `${id}.db`)); file.exec("CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB)"); file.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(blob(w.repo));
    const target = `${w.tree}${"-긴이름".repeat(10)}`;
    new AntigravityAdapter().relocateSession({ sessionId: id, historyFile: path.join(app, "brain", id, ".system_generated", "logs", "transcript.jsonl") }, w.repo, target);
    expect((file.prepare("SELECT data FROM trajectory_metadata_blob").get() as any).data).toEqual(blob(target).subarray(0));
    file.close();
  });

  it("다른 채팅이 쓰는 worktree도 읽고, 브랜치를 Git 없이 알아낸다", () => {
    const w = world();
    expect(readWorktree(w.tree)).toEqual({ main: w.repo, branch: "feat/x" });
    expect(readWorktree(w.repo)).toBeNull();
  });
});

describe("작업 폴더 밖 접근 확인(#268)", () => {
  it("네 공급자 모두 자동 승인을 켜 두어도 묻고, 답을 훅에 돌려준다", async () => {
    const w = world();
    w.database.prepare("INSERT OR REPLACE INTO cli_prompt_automation_settings(id, auto_approve) VALUES (1, 1)").run();
    for (const provider of PROVIDER_IDS) {
      const asked = w.approvals.handleOutsideAccess(provider, w.chats[provider], { tool_name: "Bash", tool_input: { command: "x" }, outside: [path.join(w.outside, "a")] });
      await vi.waitFor(() => expect(pending(w)).toHaveLength(1));
      const [card] = pending(w);
      expect(approvalActions(card).map((item) => item.decision)).toEqual(["accept", "acceptForSession", "acceptAllFolders", "decline"]);
      w.approvals.decide(card.id, provider === "codex" ? "decline" : "accept", admin);
      expect((await asked).decision).toBe(provider === "codex" ? "deny" : "allow");
    }
  });

  it("계속 허용한 폴더는 그 채팅에서만 다시 묻지 않고, 함께 떠 있던 같은 폴더 카드도 풀린다", async () => {
    const w = world(); const ask = (chat: number, file: string) => w.approvals.handleOutsideAccess("claude", chat, { tool_name: "Read", tool_input: { file_path: file }, outside: [file] });
    const [first, second] = [ask(w.chats.claude, path.join(w.outside, "a")), ask(w.chats.claude, path.join(w.outside, "b"))];
    await vi.waitFor(() => expect(pending(w)).toHaveLength(2));
    w.approvals.decide(pending(w)[0].id, "acceptForSession", admin);
    expect([(await first).decision, (await second).decision]).toEqual(["allow", "allow"]);
    expect(await ask(w.chats.claude, path.join(w.outside, "c"))).toEqual({});
    void w.approvals.handleOutsideAccess("codex", w.chats.codex, { outside: [path.join(w.outside, "c")] });
    await vi.waitFor(() => expect(pending(w)).toHaveLength(1));
  });

  it("네 공급자 모두 모든 폴더 허용은 누른 채팅에만 적용되고, 기다리던 카드를 풀며, 끄면 다시 묻는다(#293)", async () => {
    const w = world();
    for (const provider of PROVIDER_IDS) {
      const ask = (file: string) => w.approvals.handleOutsideAccess(provider, w.chats[provider], { tool_name: "Read", tool_input: { file_path: file }, outside: [file] });
      const waiting = [ask(path.join(w.outside, "a")), ask("/etc/hosts")];
      await vi.waitFor(() => expect(pending(w)).toHaveLength(2));
      expect(() => w.approvals.acceptAllFolders(pending(w)[0].id, { ...admin, role: "user" } as typeof admin)).toThrow("관리자만");
      w.approvals.acceptAllFolders(pending(w)[0].id, admin);
      expect((await Promise.all(waiting)).map((item) => item.decision)).toEqual(["allow", "allow"]);
      expect(await ask("/etc/passwd")).toEqual({});
      const others = w.database.prepare("SELECT COUNT(*) AS count FROM chats WHERE allow_outside = 1 AND id <> ?").get(w.chats[provider]) as { count: number };
      expect(others.count).toBe(0);
      w.approvals.setAllowOutside(w.chats[provider], false, admin);
      const again = ask("/etc/passwd");
      await vi.waitFor(() => expect(pending(w)).toHaveLength(1));
      w.approvals.decide(pending(w)[0].id, "decline", admin);
      expect((await again).decision).toBe("deny");
    }
  });

  it("다른 worktree면 허용하면서 채팅을 옮길 수 있다", async () => {
    const w = world(); const move = vi.fn(async () => ({ state: "scheduled" }));
    w.approvals.setWorktreeHandlers(async (_chat, folder) => (await w.workspaces.findWorktree(w.projectId, folder))?.path ?? null, move);
    const asked = w.approvals.handleOutsideAccess("claude", w.chats.claude, { tool_name: "Edit", outside: [path.join(w.tree, "new.ts")] });
    await vi.waitFor(() => expect(pending(w)).toHaveLength(1));
    expect(approvalActions(pending(w)[0]).map((item) => item.decision)).toContain("acceptAndMove");
    await w.approvals.acceptAndMove(pending(w)[0].id, admin);
    expect((await asked).decision).toBe("allow");
    expect(move).toHaveBeenCalledWith(w.chats.claude, w.tree, admin);
  });

  it("작업 폴더와 이 채팅의 첨부는 묻지 않고, 설정을 끄면 묻지 않는다", async () => {
    const w = world(); const id = w.chats.claude;
    w.database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(w.tree, id);
    expect(await w.approvals.handleOutsideAccess("claude", id, { outside: [path.join(w.tree, "a"), path.join(w.repo, ".web-agent-manager-uploads", String(id), "b")] })).toEqual({});
    // WAM이 준 공용 기억과, 토론 참가자가 검토할 원본 채팅의 작업 폴더도 묻지 않는다.
    expect(await w.approvals.handleOutsideAccess("antigravity", w.chats.antigravity, { outside: [path.join(w.config.dataDir, "shared-memory", String(w.projectId), "AGENTS.md")] })).toEqual({});
    w.database.prepare("INSERT INTO discussions(id, source_chat_id, topic, max_rounds, created_at) VALUES ('d', ?, 't', 5, 'x')").run(id);
    w.database.prepare("INSERT INTO discussion_participants(discussion_id, seat, provider, chat_id) VALUES ('d', 1, 'grok', ?)").run(w.chats.grok);
    expect(await w.approvals.handleOutsideAccess("grok", w.chats.grok, { outside: [path.join(w.tree, "a")] })).toEqual({});
    // 경로가 아무리 많아도 마지막 것까지 본다.
    void w.approvals.handleOutsideAccess("claude", id, { outside: [...Array.from({ length: 40 }, (_, index) => path.join(w.tree, `f${index}`)), "/etc/hosts"] });
    await vi.waitFor(() => expect(pending(w).map((card) => JSON.parse(card.request_payload).outside)).toEqual([["/etc/hosts"]]));
    w.database.prepare("INSERT OR REPLACE INTO cli_prompt_automation_settings(id, ask_outside) VALUES (1, 0)").run();
    expect(await w.approvals.handleOutsideAccess("claude", id, { outside: ["/etc/hosts"] })).toEqual({});
  });

  it("작업 폴더를 나가려면 먼저 묻고, 허용한 뒤에는 새 자리에서 다시 묻지 않는다", async () => {
    const w = world(); const id = w.chats.claude; w.database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(w.tree, id);
    const leave = w.approvals.handleOutsideAccess("claude", id, { tool_name: "ExitWorktree", outside: [w.repo] });
    await vi.waitFor(() => expect(pending(w)).toHaveLength(1));
    expect(approvalActions(pending(w)[0]).map((item) => item.decision)).toEqual(["accept", "decline"]);
    // 모든 폴더를 허용해도 채팅을 옮기는 요청은 그대로 남아 따로 답을 기다린다(#303).
    expect(() => w.approvals.acceptAllFolders(pending(w)[0].id, admin)).toThrow("접근 요청이 아닙니다");
    w.approvals.setAllowOutside(id, true, admin); expect(pending(w)).toHaveLength(1); w.approvals.setAllowOutside(id, false, admin);
    w.approvals.decide(pending(w)[0].id, "accept", admin); expect((await leave).decision).toBe("allow");
    expect(await w.approvals.handleOutsideAccess("claude", id, { tool_name: "Bash", outside: [w.repo] })).toEqual({});
    // 에이전트가 요청한 이동 카드는 턴이 끝나도 닫히지 않는다.
    void w.approvals.handleOutsideAccess("claude", id, { tool_name: MOVE_CHAT_TOOL, outside: [w.outside] });
    await vi.waitFor(() => expect(pending(w)).toHaveLength(1));
    w.approvals.closeCompletedClaudeApprovals(id, "끝"); expect(pending(w)).toHaveLength(1);
  });

  it("훅은 CLI가 지금 있는 폴더가 아니라 WAM이 켠 폴더를 기준으로 네 공급자 모두 묻는다", async () => {
    const w = world(); const asked: any[] = [];
    const server = http.createServer((request, response) => { let body = ""; request.on("data", (chunk) => { body += chunk; }); request.on("end", () => { asked.push(JSON.parse(body)); response.end(JSON.stringify({ decision: "deny", reason: "거부" })); }); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); cleanups.push(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as any).port}/x`;
    // 훅을 실제로 실행해 서버에 물은 위치를 돌려준다. 묻지 않았으면 null이다.
    const hook = async (provider: string, cwd: string, tool: string, input: unknown) => {
      asked.length = 0;
      const event = provider === "antigravity" ? { cwd, toolCall: { name: tool, args: input } } : { cwd, tool_name: tool, tool_input: input };
      const child = spawn(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), path.resolve("scripts/tool-guard-bridge.ts"), provider, url], { env: { ...process.env, WEB_AGENT_MANAGER_CHAT_REF: "1.x", WEB_AGENT_MANAGER_WORKSPACE: w.tree } });
      let output = ""; child.stdout.on("data", (chunk) => { output += chunk; }); child.stdin.end(JSON.stringify(event));
      await new Promise((resolve) => child.on("close", resolve));
      expect(output.includes('"deny"')).toBe(asked.length > 0);
      return asked[0]?.outside ?? null;
    };
    for (const provider of PROVIDER_IDS) {
      expect(await hook(provider, w.tree, "Bash", { command: "npm test" })).toBeNull();
      // 자리를 옮긴 뒤나 명령의 실행 폴더만 밖으로 정한 때(Codex workdir)도 묻는다.
      expect(await hook(provider, w.repo, "Bash", { command: "ls" })).toEqual([w.repo]);
    }
    expect(await hook("claude", w.repo, "Edit", { file_path: path.join(w.repo, "a.ts") })).toEqual([path.join(w.repo, "a.ts")]);
    expect(await hook("claude", w.repo, "ExitWorktree", { action: "keep" })).toEqual([w.tree]);
    expect(await hook("claude", w.tree, "EnterWorktree", { path: w.repo })).toEqual([w.repo]);
    expect(await hook("claude", w.repo, "WebSearch", { query: "x" })).toBeNull();
    // 프로젝트의 스킬 폴더에는 WAM 설치 폴더를 가리키는 링크가 있다. 읽을 때는 묻지 않고 고치려면 묻는다(#286).
    const skill = path.join(w.tree, "SKILL.md");
    const source = path.resolve("skills", "web-agent-manager-delegate", "SKILL.md");
    fs.symlinkSync(source, skill);
    expect(await hook("grok", w.tree, "read_file", { target_file: skill })).toBeNull();
    expect(await hook("claude", w.tree, "Edit", { file_path: skill })).toEqual([source]);
  }, 60_000);

  it("루트나 홈처럼 넓은 폴더는 계속 허용할 수 없다", () => {
    const w = world();
    expect(rememberedFolder("/", w.root)).toBeNull();
    expect(rememberedFolder(w.root, w.root)).toBeNull();
    expect(rememberedFolder(path.join(w.root, "none.txt"), w.root)).toBeNull();
    expect(rememberedFolder(path.join(w.outside, "x", "y.txt"), w.root)).toBe(w.outside);
    fs.mkdirSync(path.join(w.tree, "src"));
    expect(rememberedFolder(path.join(w.tree, "src", "a.ts"), w.root)).toBe(w.tree);
  });

  it("네 공급자 설정에 도구 실행 전 훅을 넣고, agy의 다른 훅은 건드리지 않는다", () => {
    const w = world(); const files = prepareRuntimeFiles(w.config); const home = path.join(w.root, "home"); const file = path.join(home, ".gemini", "config", "hooks.json");
    expect(JSON.parse(fs.readFileSync(files.claudeSettingsFile, "utf8")).hooks.PreToolUse[0].hooks[0].command).toContain("tool-guard-bridge");
    expect(files.codexHookArgs.join(" ")).toMatch(/hooks\.PreToolUse=.*tool-guard-bridge/);
    expect(JSON.stringify(files.grokHooks.hooks.PreToolUse)).toContain('"failClosed":true');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ mine: { enabled: false } }));
    installAntigravityHooks(files.antigravityHooks, home);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.mine).toEqual({ enabled: false }); expect(JSON.stringify(saved[ANTIGRAVITY_HOOK_NAME])).toContain("tool-guard-bridge");
    fs.writeFileSync(file, "{ 깨짐"); expect(() => installAntigravityHooks(files.antigravityHooks, home)).toThrow(); expect(fs.readFileSync(file, "utf8")).toBe("{ 깨짐");
  });
});
