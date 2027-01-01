import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { assertGitBranch, GitWorkspaceService, parseGitWorktrees } from "../src/server/services/git-workspaces";
import { hasPlainWorktreeRecords } from "../src/server/core/git-command";
import { SessionManager } from "../src/server/services/session-manager";
import { createVerificationWorkspace } from "../src/server/services/verification-workspaces";
import { WINDOWS } from "./support/platform";

interface Harness {
  root: string;
  repo: string;
  database: AppDatabase;
  service: GitWorkspaceService;
  projectId: number;
  chatIds: number[];
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

// 채팅별 worktree 동작을 실제 Git 명령으로 검증할 임시 저장소와 DB를 만든다.
// linked면 맥의 임시 폴더처럼 링크를 거친 경로로 등록한다.
function createHarness(linked = false): Harness {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-worktrees-")));
  const base = linked ? path.join(root, "link") : root;
  if (linked) { fs.mkdirSync(path.join(root, "real")); fs.symlinkSync(path.join(root, "real"), base, "junction"); }
  const repo = path.join(base, "repo");
  const dataDir = path.join(base, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "초기 내용\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "초기 커밋"], { cwd: repo });

  const config = { dataDir } as AppConfig;
  const database = openDatabase(config);
  const project = database.prepare("INSERT INTO projects(name, path, source) VALUES ('repo', ?, 'manual')").run(repo);
  const projectId = Number(project.lastInsertRowid);
  const chatIds = [1, 2].map((index) => Number(database.prepare(`
    INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'codex', ?, 'stopped', ?)
  `).run(projectId, `test_chat_${index}`, `채팅 ${index}`).lastInsertRowid));
  const service = new GitWorkspaceService(database, config);
  cleanups.push(() => {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, repo, database, service, projectId, chatIds };
}

// 자동 신뢰를 켜지 않은 채, 이 채팅의 폴더 신뢰 질문에 WAM이 대신 답하는지 본다.
function trustsFolder(database: AppDatabase, service: GitWorkspaceService): (chatId: number) => boolean {
  const manager = new SessionManager(database, [], { setTerminalHandlers: () => undefined } as never,
    { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined } as never, {} as never, {} as never);
  manager.setTaskFolders(service);
  return (chatId) => (manager as any).autoResolves(chatId, { requestType: "trust_directory" });
}

describe("GitWorkspaceService", () => {
  it("위임받을 때 WAM이 만들어 준 폴더만 신뢰하고, 나중에 붙인 폴더와 같은 자리의 링크는 묻는다 (#170)", async () => {
    const { database, service, projectId, repo, root } = createHarness(true);
    const trusts = trustsFolder(database, service);
    const branch = "wam/0123abcd/first";
    const folder = await service.ensureTaskWorktree(projectId, branch, "HEAD");
    const external = path.join(root, "outside");
    execFileSync("git", ["worktree", "add", "-q", "-b", "wam/foo/bar", external], { cwd: repo });
    let count = 0;
    const create = (worktree: string, name = branch, project = projectId): number => Number(database.prepare(`INSERT INTO chats(project_id, provider, tmux_name, title, status, origin, worktree_path, git_branch)
      VALUES (?, 'claude', ?, '위임', 'stopped', 'delegation', ?, ?)`).run(project, `child_${++count}`, worktree, name).lastInsertRowid);
    const made = [create(folder), create(folder), create(folder)];
    expect(made.map(trusts)).toEqual([true, true, true]);
    // 브랜치 이름이 WAM이 짓는 모양이어도 사용자가 만든 폴더는 묻는다.
    await service.attachWorktree(projectId, made[0], external);
    expect(database.prepare("SELECT git_branch FROM chats WHERE id = ?").pluck().get(made[0])).toBe("wam/foo/bar");
    // WAM이 만든 폴더라도 이 채팅에 만들어 준 것이 아니면 묻는다.
    await service.attachWorktree(projectId, made[1], await service.ensureTaskWorktree(projectId, "wam/0123abcd/second", "HEAD"));
    // 바깥 폴더에서 시작한 CLI 대화는 목록에 안 보이는 위임 채팅으로 등록된다.
    expect([made[0], made[1], create(external, "wam/foo/bar")].map(trusts)).toEqual([false, false, false]);
    // 사용자가 이어 쓰는 채팅은 위임이 아니다.
    database.prepare("UPDATE chats SET origin = 'user' WHERE id = ?").run(made[2]);
    expect(trusts(made[2])).toBe(false);
    database.prepare("UPDATE chats SET origin = 'delegation' WHERE id = ?").run(made[2]);
    fs.renameSync(folder, `${folder}-old`);
    expect(trusts(made[2])).toBe(false);
    fs.symlinkSync(external, folder, "junction");
    expect(trusts(made[2])).toBe(false);
  });

  it("받은 코드를 확인하려고 만든 폴더도 WAM이 만든 폴더로 신뢰한다 (#170, #211)", async () => {
    const { database, service, repo, root } = createHarness();
    const projectless = path.join(root, "no-project"); fs.mkdirSync(projectless);
    const project = Number(database.prepare("INSERT INTO projects(name, path, source, projectless) VALUES ('프로젝트 없음', ?, 'discovered', 1)").run(projectless).lastInsertRowid);
    const branch = "wam/0123abcd/verify-1";
    execFileSync("git", ["branch", branch], { cwd: repo });
    const bundle = path.join(root, "code.bundle");
    execFileSync("git", ["bundle", "create", "-q", bundle, branch], { cwd: repo });
    const folder = await createVerificationWorkspace(projectless, branch, bundle, true);
    const other = path.join(path.dirname(folder), "chat-1-abc"); fs.mkdirSync(other);
    const trusted = [folder, other].map((worktree, index) => trustsFolder(database, service)(Number(database.prepare(`INSERT INTO chats(project_id, provider, tmux_name, title, status, origin, worktree_path, git_branch)
      VALUES (?, 'claude', ?, '확인', 'stopped', 'delegation', ?, ?)`).run(project, `check_${index}`, worktree, branch).lastInsertRowid)));
    expect(trusted).toEqual([true, false]);
  });

  it("이슈 번호가 포함된 실제 Git 브랜치 이름을 허용한다", () => {
    expect(assertGitBranch("feat/#567")).toBe("feat/#567");
    expect(() => assertGitBranch("--upload-pack=bad")).toThrow("유효하지 않은 브랜치");
  });

  it("porcelain worktree 출력을 브랜치와 detached 상태로 구분한다", () => {
    expect(parseGitWorktrees([
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo-wt",
      "HEAD def456",
      "detached",
    ].join("\n"))).toEqual([
      { path: "/repo", head: "abc123", branch: "main" },
      { path: "/repo-wt", head: "def456", branch: null },
    ]);
  });

  it("프로젝트 공유 checkout을 유지한 채 채팅마다 다른 전용 브랜치를 만든다", async () => {
    const { repo, database, service, projectId, chatIds } = createHarness();
    const first = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/chat-one", create: true, mode: "worktree" });
    const second = await service.switchBranch(projectId, { chatId: chatIds[1], branch: "feature/chat-two", create: true, mode: "worktree" });

    expect(execFileSync("git", ["branch", "--show-current"], { cwd: repo, encoding: "utf8" }).trim()).toBe("main");
    expect(first.branch).toBe("feature/chat-one");
    expect(second.branch).toBe("feature/chat-two");
    expect(first.path).not.toBe(second.path);
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: first.path, encoding: "utf8" }).trim()).toBe("feature/chat-one");
    const rows = database.prepare("SELECT git_branch, worktree_path FROM chats ORDER BY id").all() as Array<{ git_branch: string; worktree_path: string }>;
    expect(rows.map((row) => row.git_branch)).toEqual(["feature/chat-one", "feature/chat-two"]);
    expect(rows.every((row) => Boolean(row.worktree_path))).toBe(true);
  });

  it("git에 없는 로컬 지침을 새 worktree에 복사하고 커밋된 지침은 덮어쓰지 않는다", async () => {
    const { repo, service, projectId, chatIds } = createHarness();
    // CLAUDE.local.md는 git에 올리지 않는 로컬 전용 지침이라 worktree에 체크아웃되지 않는다.
    fs.writeFileSync(path.join(repo, "CLAUDE.local.md"), "로컬 전용 지침", "utf8");
    fs.writeFileSync(path.join(repo, "AGENTS.override.md"), "Codex 로컬 지침", "utf8");
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".claude", "CLAUDE.md"), "디렉터리 지침", "utf8");
    // 반대로 AGENTS.md는 커밋해 두고 원본만 고쳐, worktree의 커밋된 버전이 유지되는지 확인한다.
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "커밋된 지침", "utf8");
    execFileSync("git", ["add", "AGENTS.md"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "지침 추가"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "원본에서만 고친 지침", "utf8");

    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/with-instructions", create: true, mode: "worktree" });

    expect(fs.readFileSync(path.join(workspace.path, "CLAUDE.local.md"), "utf8")).toBe("로컬 전용 지침");
    expect(fs.readFileSync(path.join(workspace.path, "AGENTS.override.md"), "utf8")).toBe("Codex 로컬 지침");
    expect(fs.readFileSync(path.join(workspace.path, ".claude", "CLAUDE.md"), "utf8")).toBe("디렉터리 지침");
    expect(fs.readFileSync(path.join(workspace.path, "AGENTS.md"), "utf8")).toBe("커밋된 지침");
  });

  it("worktree의 고정 profile과 지침 hash·Claude import 정합성을 증거로 남긴다", async () => {
    const { repo, database, service, projectId, chatIds } = createHarness();
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "shared rules\n");
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "@AGENTS.md\n");
    execFileSync("git", ["add", "AGENTS.md", "CLAUDE.md"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "instructions"], { cwd: repo });
    const config = JSON.stringify({ runtime: { provider: "claude" }, instructions: { files: ["AGENTS.md", "CLAUDE.md"] } });
    database.prepare("INSERT INTO agent_presets(id,project_id,name,task_kind,status,active_version) VALUES ('p',?,'profile','implementation','active',1)").run(projectId);
    database.prepare("INSERT INTO agent_preset_versions(id,preset_id,version,config_snapshot_json) VALUES ('pv','p',1,?)").run(config);
    database.prepare("UPDATE chats SET provider='claude',preset_version_id='pv',preset_config_json=? WHERE id=?").run(config, chatIds[0]);
    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/validated", create: true, mode: "worktree" });
    expect(service.validateChatWorkspace(projectId, chatIds[0])).toMatchObject({ status: "valid", profileVersionId: "pv", profilePinned: true, claudeImportsAgents: true, issues: [] });
    fs.writeFileSync(path.join(workspace.path, "AGENTS.md"), "shared rules\r\n"); expect(service.validateChatWorkspace(projectId, chatIds[0]).issues).toEqual([]);
    fs.writeFileSync(path.join(workspace.path, "CLAUDE.md"), "different rules\n");
    const mismatch = service.validateChatWorkspace(projectId, chatIds[0]);
    expect(mismatch.status).toBe("needs_review");
    expect(mismatch.issues).toEqual(expect.arrayContaining(["instruction_mismatch:CLAUDE.md", "claude_agents_import_mismatch"]));
    expect(database.prepare("SELECT workspace_validation_status FROM chats WHERE id=?").get(chatIds[0])).toEqual({ workspace_validation_status: "needs_review" });
  });

  it.skipIf(WINDOWS)("worktree 기록이 다른 폴더를 가리키는 링크면 정리하거나 만들지 않는다", async () => {
    const { root, repo, service, projectId, chatIds } = createHarness(); const outside = path.join(root, "옆"); fs.mkdirSync(path.join(outside, "프로젝트"), { recursive: true });
    fs.symlinkSync(outside, path.join(repo, ".git", "worktrees"));
    await expect(service.ensureTaskWorktree(projectId, "wam/aaaaaaaa/x", "HEAD")).rejects.toThrow("링크가 있어");
    await expect(service.switchBranch(projectId, { chatId: chatIds[0], branch: "new-one", create: true, mode: "worktree" })).rejects.toThrow("링크가 있어");
    expect(fs.readdirSync(outside)).toEqual(["프로젝트"]);
  });

  it("저장소가 정말 이 폴더의 것일 때만 worktree 기록을 건드린다", async () => {
    const { root, repo, service, projectId } = createHarness(); const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], { cwd }); // 최신 Git은 커밋 뒤 뒤에서 기록을 정리해, 아래에서 만드는 기록을 지울 수 있다.
    const other = path.join(root, "other"); fs.mkdirSync(other); git(other, "init", "-q"); git(other, "commit", "-qm", "처음", "--allow-empty"); const victim = path.join(other, ".git", "worktrees", "victim"); fs.mkdirSync(victim, { recursive: true });
    // 정상 저장소의 하위 폴더, 연결된 worktree, 하위 모듈은 그대로 쓸 수 있다.
    fs.mkdirSync(path.join(repo, "sub-folder")); const linked = path.join(root, "linked"); git(repo, "worktree", "add", "-q", linked); git(repo, "submodule", "--quiet", "add", other, "module");
    for (const folder of [repo, path.join(repo, "sub-folder"), linked, path.join(repo, "module")]) expect(await hasPlainWorktreeRecords(folder), folder).toBe(true);
    const record = path.join(repo, ".git", "worktrees", "linked"); fs.writeFileSync(path.join(record, "gitdir"), `${path.relative(record, path.join(linked, ".git"))}\n`); expect(await hasPlainWorktreeRecords(linked)).toBe(true);
    // .git 파일이나 commondir로 옆 저장소를 가리키면 건드리지 않는다.
    const fake = path.join(root, "fake"); fs.mkdirSync(fake); fs.writeFileSync(path.join(fake, ".git"), `gitdir: ${path.join(other, ".git")}\n`); expect(await hasPlainWorktreeRecords(fake)).toBe(false);
    fs.writeFileSync(path.join(repo, ".git", "commondir"), `${path.join(other, ".git")}\n`);
    await expect(service.ensureTaskWorktree(projectId, "wam/aaaaaaaa/x", "HEAD")).rejects.toThrow("다른 저장소를");
    expect(fs.existsSync(victim)).toBe(true);
  });

  it("같은 브랜치를 고른 채팅들은 한 worktree 폴더를 공유한다", async () => {
    const { service, projectId, chatIds } = createHarness();

    const first = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/shared", create: true, mode: "worktree" });
    const second = await service.switchBranch(projectId, { chatId: chatIds[1], branch: "feature/shared", create: false, mode: "worktree" });

    expect(second.path).toBe(first.path);
    expect(second.branch).toBe("feature/shared");
  });

  it("공유 중인 worktree는 한 채팅이 떠나도 폴더를 지우지 않는다", async () => {
    const { service, projectId, chatIds } = createHarness();
    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/shared", create: true, mode: "worktree" });
    await service.switchBranch(projectId, { chatId: chatIds[1], branch: "feature/shared", create: false, mode: "worktree" });

    await service.removeChatWorktree(chatIds[0]);

    expect(fs.existsSync(workspace.path)).toBe(true);
    const remaining = await service.describe(projectId, chatIds[1]);
    expect(remaining.path).toBe(workspace.path);
  });

  it("미커밋 변경이 있는 worktree 정리는 막고 force에서만 지운다", async () => {
    const { service, projectId, chatIds } = createHarness();
    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/cleanup", create: true, mode: "worktree" });
    fs.writeFileSync(path.join(workspace.path, "dirty.txt"), "아직 커밋 안 함", "utf8");

    await expect(service.removeWorktree(projectId, workspace.path)).rejects.toThrow();
    const forced = await service.removeWorktree(projectId, workspace.path, { force: true });

    expect(forced.removed).toBe(true);
    expect(forced.detachedChatIds).toEqual([chatIds[0]]);
    expect(fs.existsSync(workspace.path)).toBe(false);
  });

  it("worktree를 지우면 비게 된 프로젝트 폴더도 함께 치운다", async () => {
    const { service, projectId, chatIds } = createHarness();
    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/tidy", create: true, mode: "worktree" });
    const parent = path.dirname(workspace.path);
    expect(fs.existsSync(parent)).toBe(true);

    await service.removeWorktree(projectId, workspace.path);

    expect(fs.existsSync(workspace.path)).toBe(false);
    expect(fs.existsSync(parent)).toBe(false);
  });

  it("링크를 거친 경로로 등록한 프로젝트도 작업 폴더를 알아보고 정리한다 (#348)", async () => {
    const { root, repo, service, projectId, chatIds } = createHarness(true); const external = path.join(root, "link", "external");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feature/outside", external], { cwd: repo });
    await service.attachWorktree(projectId, chatIds[1], external);
    const { worktrees } = await service.describe(projectId, chatIds[1]); expect(worktrees).toContainEqual(expect.objectContaining({ branch: "feature/outside", assignedChatId: chatIds[1] }));
    await expect(service.removeWorktree(projectId, repo)).rejects.toThrow("기본 checkout");
    const { path: folder } = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/linked", create: true, mode: "worktree" });
    await service.removeWorktree(projectId, folder); expect(fs.existsSync(path.dirname(folder))).toBe(false);
  });

  it("같은 프로젝트에 다른 worktree가 남아 있으면 상위 폴더를 지우지 않는다", async () => {
    const { service, projectId, chatIds } = createHarness();
    const first = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/keep-a", create: true, mode: "worktree" });
    const second = await service.switchBranch(projectId, { chatId: chatIds[1], branch: "feature/keep-b", create: true, mode: "worktree" });

    await service.removeWorktree(projectId, first.path);

    expect(fs.existsSync(first.path)).toBe(false);
    expect(fs.existsSync(second.path)).toBe(true);
    expect(fs.existsSync(path.dirname(second.path))).toBe(true);
  });

  it("실행 중인 채팅이 쓰는 worktree는 정리하지 않는다", async () => {
    const { database, service, projectId, chatIds } = createHarness();
    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/busy", create: true, mode: "worktree" });
    database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(chatIds[0]);

    await expect(service.removeWorktree(projectId, workspace.path, { force: true })).rejects.toThrow("실행 중인 채팅");
    expect(fs.existsSync(workspace.path)).toBe(true);
  });

  it("프로젝트 기본 checkout은 정리 대상에서 제외한다", async () => {
    const { repo, service, projectId } = createHarness();

    await expect(service.removeWorktree(projectId, repo)).rejects.toThrow("기본 checkout");
  });

  it("복사할 로컬 지침이 없어도 worktree 생성은 정상 동작한다", async () => {
    const { service, projectId, chatIds } = createHarness();

    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/no-instructions", create: true, mode: "worktree" });

    expect(workspace.branch).toBe("feature/no-instructions");
    expect(fs.existsSync(path.join(workspace.path, "CLAUDE.local.md"))).toBe(false);
  });

  it("AI가 외부에서 만든 미연결 worktree를 발견해 지정 채팅에 연결한다", async () => {
    const { root, repo, database, service, projectId, chatIds } = createHarness();
    const external = path.join(root, "agent-created-worktree");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feature/agent", external], { cwd: repo });

    const before = await service.describe(projectId, chatIds[0]);
    expect(before.worktrees).toContainEqual(expect.objectContaining({ path: external, branch: "feature/agent", appManaged: false, assignedChatId: null }));
    const attached = await service.attachWorktree(projectId, chatIds[0], external);

    expect(attached.mode).toBe("worktree");
    expect(attached.branch).toBe("feature/agent");
    expect((database.prepare("SELECT worktree_path FROM chats WHERE id = ?").get(chatIds[0]) as { worktree_path: string }).worktree_path).toBe(external);
    fs.writeFileSync(path.join(external, "agent-change.txt"), "외부 변경\n");
    await expect(service.switchBranch(projectId, { chatId: chatIds[0], branch: "main", mode: "shared" })).rejects.toThrow("미커밋 변경사항");
  });

  it("외부 worktree가 쓰는 브랜치는 브랜치 지정만으로 붙일 수 없고 경로 지정으로 공유한다", async () => {
    const { root, repo, service, projectId, chatIds } = createHarness();
    const external = path.join(root, "agent-created-worktree");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feature/agent", external], { cwd: repo });

    // 브랜치만 넘기면 앱 관리 경로에 새로 만들려다 Git이 중복 체크아웃을 막는다.
    await expect(service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/agent", mode: "worktree" })).rejects.toThrow();
    // 채팅 없는 worktree 묶음에서 새 채팅을 시작할 수 있도록, 경로를 직접 지정하면 그 폴더를 그대로 쓴다.
    const attached = await service.attachWorktree(projectId, chatIds[1], external);
    expect(attached.path).toBe(external);
    expect(attached.branch).toBe("feature/agent");
  });

  it("실행 중 채팅 또는 미커밋 변경이 있는 worktree 전환을 차단한다", async () => {
    const { database, service, projectId, chatIds } = createHarness();
    database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(chatIds[0]);
    await expect(service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/running", create: true, mode: "worktree" })).rejects.toThrow("터미널을 종료");

    database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(chatIds[0]);
    const workspace = await service.switchBranch(projectId, { chatId: chatIds[0], branch: "feature/dirty", create: true, mode: "worktree" });
    fs.writeFileSync(path.join(workspace.path, "dirty.txt"), "미커밋\n");
    await expect(service.switchBranch(projectId, { chatId: chatIds[0], branch: "main", mode: "shared" })).rejects.toThrow("미커밋 변경사항");
  });
});

// Git 상태 조회가 멈춘 채팅까지 tmux를 차례로 부르면 채팅 수에 비례해 느려지고, 이름만 주면
// tmux가 접두어가 같은 다른 세션을 고를 수 있다. 실행 중 채팅만 정확 대상으로 조회해야 한다(#124).
describe.skipIf(WINDOWS)("GitWorkspaceService tmux 연결 동기화", () => {
  it("멈춘 채팅은 조회하지 않고 실행 중 채팅만 =이름: 대상으로 조회한다", async () => {
    const harness = createHarness();
    const running = Number(harness.database.prepare(`
      INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'codex', 'test_chat_live', 'running', '실행 중')
    `).run(harness.projectId).lastInsertRowid);
    const fakeBin = path.join(harness.root, "fake-bin");
    const marker = path.join(harness.root, "tmux-calls.log");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, "tmux"), `#!/bin/sh\necho "$*" >> "${marker}"\necho "${harness.repo}"\n`, { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
    cleanups.push(() => { process.env.PATH = originalPath; });

    // 연결할 worktree가 없으면 터미널을 하나도 부르지 않는다(#232).
    await harness.service.describe(harness.projectId, running);
    expect(fs.existsSync(marker)).toBe(false);

    execFileSync("git", ["worktree", "add", "-b", "feat/outside", path.join(harness.root, "outside")], { cwd: harness.repo, stdio: "ignore" });
    await harness.service.describe(harness.projectId, running);

    const calls = fs.readFileSync(marker, "utf8").trim().split("\n");
    expect(calls).toEqual(["display-message -p -t =test_chat_live: #{pane_current_path}"]);
  });
});
