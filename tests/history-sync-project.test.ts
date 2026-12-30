import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { chatRecentAt } from "../src/server/core/chat-recency";
import { openDatabase } from "../src/server/core/database";
import type { AppConfig } from "../src/server/core/config";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { isLabWorkspace, HistorySynchronizer } from "../src/server/services/history-sync";
import { GitWorkspaceService } from "../src/server/services/git-workspaces";
import { createProjectlessWorkspace, mergeProjectlessProjects, projectlessProject, projectlessWorkspace } from "../src/server/services/projectless";
import { HistoryCache } from "../src/server/services/history-cache";
import { ApprovalService } from "../src/server/services/approval";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import type { RealtimeHub } from "../src/server/services/realtime";
import type { Notifier } from "../src/server/services/notifier";

// history-sync가 채팅을 어느 프로젝트에 귀속시키는지 고정한다. 세션 JSONL의 cwd는 레코드마다 갱신되므로
// 에이전트가 Bash로 `cd` 한 번만 해도 값이 바뀌는데, 예전 구현은 그 값으로 매 동기화(2초)마다 기존 채팅을
// 재귀속시키고 없는 경로면 프로젝트까지 새로 만들었다. 그 결과 채팅이 하위 디렉터리 프로젝트로 튕겨나간 뒤
// 자기 자신을 worktree 소유자로 찾아 영구 고착됐다(실사용 보고, 2026-08-14 채팅 #257).

const temporaryDirs: string[] = [];

function makeDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirs.push(directory);
  return fs.realpathSync(directory);
}

// 지정한 cwd를 기록한 Claude 세션 JSONL 한 줄을 쓴다.
function writeSession(historyRoot: string, sessionId: string, cwd: string, timestamp: string): string {
  const file = path.join(historyRoot, `${sessionId}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: "user", sessionId, cwd, message: { content: "작업 요청" }, timestamp }));
  return file;
}

function buildSynchronizer(config: AppConfig, historyRoot: string, adapter: ProviderAdapter = new ClaudeAdapter("", {})) {
  const database = openDatabase(config);
  const realtime = { broadcast: () => undefined } as unknown as RealtimeHub;
  const notifications: Notifier = { notify: async () => undefined };
  (adapter as { historyRoot: string }).historyRoot = historyRoot;
  const approvals = new ApprovalService(config, database, realtime, notifications);
  const accounts = new AgentAccountService(config, database);
  const sync = new HistorySynchronizer(config, database, [adapter], realtime, notifications, new HistoryCache(), approvals, accounts);
  return { database, sync };
}

afterEach(() => {
  while (temporaryDirs.length) fs.rmSync(temporaryDirs.pop()!, { recursive: true, force: true });
});

describe("history-sync 외부 대화 표시 (#142)", () => {
  // WAM 밖(Claude 앱·Codex 앱·터미널)에서 한 대화는 기본적으로 목록에서 숨기고(#61), Windows 노드에서만 일반 채팅으로 보인다.
  for (const [showExternalChats, origin] of [[undefined, "delegation"], [false, "delegation"], [true, "user"]] as const) {
    it(`showExternalChats=${showExternalChats}이면 새로 발견한 외부 대화를 origin=${origin}으로 등록한다`, () => {
      const projectDir = makeDir("wam-project-");
      const historyRoot = makeDir("wam-history-");
      const dataDir = makeDir("wam-data-");
      const config = { dataDir, allowedRoots: [projectDir], showExternalChats } as unknown as AppConfig;
      writeSession(historyRoot, `external-${origin}`, projectDir, "2026-09-27T00:00:00.000Z");
      const { database, sync } = buildSynchronizer(config, historyRoot);
      sync.syncAll(false);
      expect(database.prepare("SELECT origin, status FROM chats").all()).toEqual([{ origin, status: "stopped" }]);
    });
  }
});

describe("프로젝트 없는 데스크톱 앱 대화 (#104)", () => {
  // 앱이 만드는 폴더 모양과 홈 폴더를 갖춘 임시 환경을 만든다.
  function setup(showExternalChats = true) {
    const root = makeDir("wam-projectless-");
    const historyRoot = makeDir("wam-history-");
    const homeDir = path.join(root, "home");
    const config = { dataDir: makeDir("wam-data-"), projectsDir: path.join(homeDir, "Projects"), homeDir, allowedRoots: [root], showExternalChats } as unknown as AppConfig;
    const folder = (relative: string): string => { const target = path.join(homeDir, relative); fs.mkdirSync(target, { recursive: true }); return target; };
    folder("Projects");
    return { config, historyRoot, folder, ...buildSynchronizer(config, historyRoot) };
  }
  const scratch = (id: string): string => `Library/Application Support/Claude/scratch-workspaces/acc/org/scratch-2026-12-22-${id}`;

  it("대화를 한 프로젝트에 모으고 원래 폴더에서 이어지게 하며, 지울 때 폴더를 남긴다", async () => {
    const { config, historyRoot, folder, database, sync } = setup();
    const first = folder(scratch("a1"));
    const second = folder(scratch("b2"));
    writeSession(historyRoot, "s1", first, "2026-12-22T00:00:00.000Z");
    // 작업 중 하위 폴더로 옮겨가도 다시 열 때는 처음 폴더를 쓴다.
    writeSession(historyRoot, "s2", folder(`${scratch("b2")}/src`), "2026-12-22T00:00:00.000Z");
    sync.syncAll(false);
    expect(database.prepare("SELECT name, projectless FROM projects").all()).toEqual([{ name: "프로젝트 없음", projectless: 1 }]);
    expect(database.prepare("SELECT worktree_path AS folder FROM chats ORDER BY provider_session_id").all()).toEqual([{ folder: first }, { folder: second }]);

    const chat = database.prepare("SELECT id FROM chats WHERE provider_session_id = 's1'").get() as { id: number };
    expect(await new GitWorkspaceService(database, config).removeChatWorktree(chat.id)).toEqual({ worktreeRemoved: false, worktreePath: null, branch: null });
    expect(fs.existsSync(first)).toBe(true);
  });

  it("직접 등록한 프로젝트 안의 폴더는 그 프로젝트에 둔다", () => {
    const { historyRoot, folder, database, sync } = setup();
    database.prepare("INSERT INTO projects(name, path, source) VALUES ('직접 등록', ?, 'manual')").run(folder("Library/Application Support/Claude"));
    writeSession(historyRoot, "s3", folder(scratch("c3")), "2026-12-22T00:00:00.000Z");
    sync.syncAll(false);
    expect(database.prepare("SELECT p.name FROM chats c JOIN projects p ON p.id = c.project_id WHERE provider_session_id = 's3'").get()).toEqual({ name: "직접 등록" });
  });

  it("WAM에서 시작한 채팅에 기록을 붙이고, 채팅 없이 남은 기록도 전용 폴더에서 이어지게 한다 (#104)", () => {
    const { config, historyRoot, database, sync } = setup();
    const project = projectlessProject(database, config);
    const insert = (name: string) => Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'claude', ?, 'running', '새 채팅')").run(project.id, name).lastInsertRowid);
    const [first, second] = [insert("t1"), insert("t2")];
    const folders = [first, second].map((id) => createProjectlessWorkspace(project.path, id, new Date(2026, 11, 2)));
    expect(folders[0]).toMatch(/2026-12-02[\\/]chat-/);
    [first, second].forEach((id, index) => database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(folders[index], id));
    // 나중에 시작한 채팅의 기록이 먼저 생겨도 폴더로 구분해 각자에게 붙는다.
    writeSession(historyRoot, "s-second", folders[1], "2026-12-22T00:00:00.000Z");
    sync.syncAll(false);
    writeSession(historyRoot, "s-first", folders[0], "2026-12-22T00:00:01.000Z");
    sync.syncAll(false);
    expect(database.prepare("SELECT id, provider_session_id AS session, worktree_path AS folder FROM chats ORDER BY id").all())
      .toEqual([{ id: first, session: "s-first", folder: folders[0] }, { id: second, session: "s-second", folder: folders[1] }]);

    const left = createProjectlessWorkspace(project.path, 999);
    fs.mkdirSync(path.join(left, "src"));
    writeSession(historyRoot, "s-left", path.join(left, "src"), "2026-12-22T00:00:02.000Z");
    sync.syncAll(false);
    expect(database.prepare("SELECT project_id AS project, worktree_path AS folder FROM chats WHERE provider_session_id = 's-left'").get()).toEqual({ project: project.id, folder: left });
    expect(database.prepare("SELECT COUNT(*) AS count FROM projects").get()).toEqual({ count: 1 });
  });

  // agy는 작업 폴더를 기록 파일이 아니라 요약 DB에만 남기고 대화 ID도 미리 정할 수 없어 따로 확인한다.
  it("agy로 시작한 채팅도 폴더로 구분해 각자에게 기록을 붙인다 (#104)", () => {
    const root = makeDir("wam-projectless-");
    const appData = makeDir("wam-agy-");
    const config = { dataDir: makeDir("wam-data-"), projectsDir: root, homeDir: root, allowedRoots: [root] } as unknown as AppConfig;
    const adapter = new AntigravityAdapter();
    // 이 컴퓨터의 실제 agy 기록을 읽지 않게 기록 위치를 임시 폴더로 바꾼다.
    adapter.historyRootsFor = () => [path.join(appData, "brain")];
    const { database, sync } = buildSynchronizer(config, path.join(appData, "brain"), adapter);
    const project = projectlessProject(database, config);
    const chats = ["t1", "t2"].map((name) => {
      const id = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'antigravity', ?, 'running', '새 채팅')").run(project.id, name).lastInsertRowid);
      const folder = createProjectlessWorkspace(project.path, id);
      database.prepare("UPDATE chats SET worktree_path = ? WHERE id = ?").run(folder, id);
      return { id, folder };
    });
    const summaries = new Database(path.join(appData, "conversation_summaries.db"));
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, parent_conversation_id TEXT, last_modified_time TEXT)");
    // 나중에 시작한 채팅의 기록이 먼저 생겨도 서로 바뀌지 않아야 한다.
    for (const [session, folder] of [["agy-second", chats[1].folder], ["agy-first", chats[0].folder]]) {
      summaries.prepare("INSERT INTO conversation_summaries VALUES (?, '', ?, 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-22 09:54:32.569217052+00:00')").run(session, JSON.stringify([pathToFileURL(folder).href]));
      const logs = path.join(appData, "brain", session, ".system_generated", "logs");
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-22T09:54:30Z", content: "<USER_REQUEST>\n같은 질문\n</USER_REQUEST>" })}\n`);
      sync.syncAll(false);
    }
    summaries.close();
    expect(database.prepare("SELECT id, provider_session_id AS session, worktree_path AS folder FROM chats ORDER BY id").all())
      .toEqual([{ ...chats[0], session: "agy-first" }, { ...chats[1], session: "agy-second" }]);
    expect(database.prepare("SELECT COUNT(*) AS count FROM projects").get()).toEqual({ count: 1 });
  });

  it("서버를 시작하면 채팅이 없어도 '프로젝트 없음'이 준비된다 (#104)", () => {
    const { database, sync } = setup();
    sync.start(60_000, 60_000);
    sync.stop();
    expect(database.prepare("SELECT name, active FROM projects WHERE projectless = 1").all()).toEqual([{ name: "프로젝트 없음", active: 1 }]);
  });

  it("홈 폴더 대화가 있어도 홈 아래의 다른 폴더는 각자 프로젝트가 된다", () => {
    const { historyRoot, folder, database, sync } = setup();
    writeSession(historyRoot, "a-home", folder("."), "2026-12-22T00:00:00.000Z");
    sync.syncAll(false);
    writeSession(historyRoot, "b-shop", folder("dev/shop"), "2026-12-22T00:00:00.000Z");
    writeSession(historyRoot, "c-shop-sub", folder("dev/shop/api"), "2026-12-22T00:00:00.000Z");
    sync.syncAll(false);
    expect(database.prepare("SELECT name FROM projects ORDER BY name").all()).toEqual([{ name: "home" }, { name: "shop" }]);
  });

  it("홈을 포함하는 상위 폴더에서 대화했어도 다른 폴더를 흡수하지 않는다 (#122)", () => {
    const { config, historyRoot, folder, database, sync } = setup();
    writeSession(historyRoot, "a-root", path.dirname(config.homeDir), "2026-12-22T00:00:00.000Z");
    sync.syncAll(false);
    writeSession(historyRoot, "b-shop", folder("dev/shop"), "2026-12-22T00:00:00.000Z");
    sync.syncAll(false);
    expect(database.prepare("SELECT count(*) AS n FROM projects WHERE name = 'shop'").get()).toEqual({ n: 1 });
  });

  it("예전 버전이 홈 프로젝트에 묶은 채팅을 시작할 때 원래 폴더로 옮긴다 (#122)", () => {
    const { historyRoot, folder, database, sync } = setup();
    const home = folder(".");
    const homeId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('home', ?, 'discovered')").run(home).lastInsertRowid);
    const hiddenPath = folder("dev/hidden");
    database.prepare("INSERT INTO projects(name, path, source, active) VALUES ('hidden', ?, 'manual', 0)").run(hiddenPath);
    // 0.8.2가 남긴 상태: 폴더와 상관없이 모두 홈 프로젝트에 묶여 있다.
    const absorbed = (name: string, cwd: string, status = "stopped", later?: string): void => {
      const file = writeSession(historyRoot, name, cwd, "2026-12-22T00:00:00.000Z");
      if (later) fs.appendFileSync(file, `\n${JSON.stringify({ type: "user", sessionId: name, cwd: later, message: { content: "이동" }, timestamp: "2026-12-22T00:01:00.000Z" })}`);
      database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, history_file) VALUES (?, 'claude', ?, ?, ?, ?, ?)").run(homeId, name, name, status, name, file);
    };
    const gone = folder("dev/gone");
    absorbed("home-chat", home, "stopped", folder("dev/shop"));
    absorbed("shop-chat", folder("dev/shop"));
    absorbed("scratch-chat", folder(scratch("1")));
    absorbed("running-chat", folder("dev/live"), "running");
    absorbed("hidden-chat", hiddenPath);
    absorbed("gone-chat", gone);
    fs.rmSync(gone, { recursive: true });
    sync.start(); sync.stop();
    // 작업 중 cd로 옮겨 간 채팅, 실행 중인 채팅, 정리한 프로젝트나 없어진 폴더의 채팅은 그대로 둔다.
    const where = (id: string) => database.prepare("SELECT p.name, c.worktree_path AS folder FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.provider_session_id = ?").get(id);
    expect(where("home-chat")).toEqual({ name: "home", folder: null });
    expect(where("shop-chat")).toEqual({ name: "shop", folder: null });
    expect(where("scratch-chat")).toEqual({ name: "프로젝트 없음", folder: folder(scratch("1")) });
    expect(where("running-chat")).toEqual({ name: "home", folder: null });
    expect(where("hidden-chat")).toEqual({ name: "home", folder: null });
    expect(where("gone-chat")).toEqual({ name: "home", folder: null });
  });

  it("예전에 대화마다 등록된 프로젝트를 옮기되 다른 데이터가 연결된 프로젝트는 그대로 둔다", () => {
    const { config, folder, database } = setup();
    const add = (name: string, target: string): number => {
      const id = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES (?, ?, 'discovered')").run(name, target).lastInsertRowid);
      database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title) VALUES (?, 'codex', ?, ?, 'stopped', ?)").run(id, name, name, name);
      return id;
    };
    const workspace = folder("Documents/Codex/2026-12-21/new-chat");
    add("new-chat", workspace);
    const kept = add("hello-3", folder("Documents/Codex/2026-12-22/hello-3"));
    add("shop", folder("dev/shop"));
    database.prepare("INSERT INTO project_preview_targets(project_id, url, viewport_width, viewport_height) VALUES (?, 'http://127.0.0.1:3000', 1280, 720)").run(kept);
    expect(mergeProjectlessProjects(database, config)).toBe(1);
    expect(mergeProjectlessProjects(database, config)).toBe(0);
    expect(database.prepare("SELECT p.name, c.worktree_path AS folder FROM chats c JOIN projects p ON p.id = c.project_id ORDER BY c.id").all())
      .toEqual([{ name: "프로젝트 없음", folder: workspace }, { name: "hello-3", folder: null }, { name: "shop", folder: null }]);
    expect(database.prepare("SELECT 1 FROM projects WHERE path = ?").get(workspace)).toBeUndefined();
    expect(database.pragma("foreign_key_check")).toEqual([]);
  });

  it("윈도우·맥의 앱 폴더와 Codex에서 바꾼 위치만 알아본다", () => {
    const user = "C:\\Users\\me";
    const claudeRoot = `${user}\\AppData\\Local\\Claude-Data\\claude_x\\scratch-workspaces\\a\\b\\scratch-2026-12-18-1b9ecc`;
    expect(projectlessWorkspace("claude", `${claudeRoot}\\src`, null)).toBe(claudeRoot);
    expect(projectlessWorkspace("codex", `${user}\\Documents\\Codex\\2026-12-22\\hello-3`, null)).toBe(`${user}\\Documents\\Codex\\2026-12-22\\hello-3`);
    expect(projectlessWorkspace("codex", "/Users/me/Documents/Codex/2026-12-22/hello", null)).toBe("/Users/me/Documents/Codex/2026-12-22/hello");
    for (const other of ["/Users/me/Documents/Codex", "/Users/me/Documents/Codex/my-app", "/Users/me/dev/scratch-workspaces/app"]) {
      expect(projectlessWorkspace("codex", other, null)).toBeNull();
      expect(projectlessWorkspace("claude", other, null)).toBeNull();
    }
    const codexHome = makeDir("wam-codex-home-");
    const custom = makeDir("wam-codex-custom-");
    const history = path.join(codexHome, "sessions", "2026", "12", "22", "rollout.jsonl");
    const workspace = path.join(custom, "2026-12-22", "hello");
    expect(projectlessWorkspace("codex", workspace, history)).toBeNull();
    fs.writeFileSync(path.join(codexHome, "config.toml"), `model = "x"\n[desktop]\nprojectlessWorkspaceRoot = '${custom}'\n`);
    expect(projectlessWorkspace("codex", workspace, history)).toBe(workspace);
    expect(projectlessWorkspace("codex", path.join(custom, "my-app"), history)).toBeNull();
  });
});

describe("history-sync 프로젝트 귀속", () => {
  it("작업 중 cwd가 하위 디렉터리로 바뀌어도 채팅이 원래 프로젝트에 남고 새 프로젝트를 만들지 않는다", () => {
    const projectDir = makeDir("wam-project-");
    const historyRoot = makeDir("wam-history-");
    const dataDir = makeDir("wam-data-");
    const nested = path.join(projectDir, "artifacts");
    fs.mkdirSync(nested, { recursive: true });
    const config = { dataDir, allowedRoots: [projectDir] } as unknown as AppConfig;
    const sessionId = "cd-moves-cwd";
    const file = writeSession(historyRoot, sessionId, projectDir, "2026-08-14T00:00:00.000Z");
    const { database, sync } = buildSynchronizer(config, historyRoot);

    sync.syncAll(false);
    const before = database.prepare("SELECT project_id FROM chats WHERE provider_session_id = ?").get(sessionId) as { project_id: number };
    expect(database.prepare("SELECT path FROM projects").all()).toEqual([{ path: projectDir }]);

    // 에이전트가 `cd artifacts`를 실행한 뒤의 기록. 이후 레코드의 cwd가 하위 경로로 바뀐다.
    fs.appendFileSync(file, `\n${JSON.stringify({ type: "user", sessionId, cwd: nested, message: { content: "하위 경로에서 조사" }, timestamp: "2026-08-14T00:00:01.000Z" })}`);
    sync.syncAll(false);

    const after = database.prepare("SELECT project_id FROM chats WHERE provider_session_id = ?").get(sessionId) as { project_id: number };
    expect(after.project_id).toBe(before.project_id);
    expect(database.prepare("SELECT path FROM projects").all()).toEqual([{ path: projectDir }]);
  });

  it("등록된 프로젝트의 하위 경로에서 발견된 새 세션은 상위 프로젝트에 귀속된다", () => {
    const projectDir = makeDir("wam-project-");
    const historyRoot = makeDir("wam-history-");
    const dataDir = makeDir("wam-data-");
    // 실험 worktree·평가 작업공간처럼 앱이 만든 임시 경로에서 CLI가 도는 상황이다.
    const worktree = path.join(projectDir, "data", "experiment-worktrees", "run-1");
    fs.mkdirSync(worktree, { recursive: true });
    const config = { dataDir, allowedRoots: [projectDir] } as unknown as AppConfig;
    const { database, sync } = buildSynchronizer(config, historyRoot);

    writeSession(historyRoot, "root-session", projectDir, "2026-08-14T00:00:00.000Z");
    sync.syncAll(false);
    const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(projectDir) as { id: number };

    writeSession(historyRoot, "experiment-session", worktree, "2026-08-14T00:00:02.000Z");
    sync.syncAll(false);

    const chat = database.prepare("SELECT project_id FROM chats WHERE provider_session_id = ?").get("experiment-session") as { project_id: number };
    expect(chat.project_id).toBe(project.id);
    expect(database.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 1 });
  });

  // 이 INSERT 경로에 오는 건 MyAgent가 만든 적 없는 외부 CLI 세션뿐이다. 일반 목록에 쌓이면 실제
  // 채팅이 묻히므로(실측 #61: 목록 100건 중 77건) 목록에서 빠지는 origin으로 등록해야 한다.
  it("웹에서 만들지 않은 세션은 목록에서 빠지는 origin으로 등록한다", () => {
    const projectDir = makeDir("wam-project-");
    const historyRoot = makeDir("wam-history-");
    const dataDir = makeDir("wam-data-");
    const config = { dataDir, allowedRoots: [projectDir] } as unknown as AppConfig;
    const { database, sync } = buildSynchronizer(config, historyRoot);

    writeSession(historyRoot, "outside-session", projectDir, "2026-08-22T00:00:00.000Z");
    sync.syncAll(false);

    const chat = database.prepare("SELECT origin, tmux_name FROM chats WHERE provider_session_id = ?")
      .get("outside-session") as { origin: string; tmux_name: string };
    expect(chat.origin).toBe("delegation");
    // 웹에서 만든 채팅과 tmux 이름 규칙이 달라, 생성 경로를 사후에도 구분할 수 있어야 한다.
    expect(chat.tmux_name.startsWith("web_agent_manager_chat_")).toBe(false);
  });

  it("정리한 프로젝트의 세션은 새 기록이 쌓여도 다시 채팅으로 등록되지 않는다", () => {
    const projectDir = makeDir("wam-project-");
    const historyRoot = makeDir("wam-history-");
    const dataDir = makeDir("wam-data-");
    const config = { dataDir, allowedRoots: [projectDir] } as unknown as AppConfig;
    const sessionId = "cleaned-up";
    const file = writeSession(historyRoot, sessionId, projectDir, "2026-08-14T00:00:00.000Z");
    const { database, sync } = buildSynchronizer(config, historyRoot);

    sync.syncAll(false);
    expect(database.prepare("SELECT COUNT(*) AS n FROM chats").get()).toEqual({ n: 1 });

    // 사용자가 프로젝트를 삭제(soft delete)하고 딸려 있던 채팅도 지운 상태.
    database.prepare("UPDATE projects SET active = 0 WHERE path = ?").run(projectDir);
    database.prepare("DELETE FROM chats").run();

    // 같은 세션에 기록이 더 쌓여도 정리된 상태가 유지돼야 한다.
    fs.appendFileSync(file, `\n${JSON.stringify({ type: "user", sessionId, cwd: projectDir, message: { content: "추가 작업" }, timestamp: "2026-08-14T00:00:06.000Z" })}`);
    sync.syncAll(false);

    expect(database.prepare("SELECT COUNT(*) AS n FROM chats").get()).toEqual({ n: 0 });
  });

  it("worktree 경로로 등록된 채팅은 그 소유 채팅의 프로젝트로 계속 귀속된다", () => {
    const projectDir = makeDir("wam-project-");
    const worktreeDir = makeDir("wam-worktree-");
    const historyRoot = makeDir("wam-history-");
    const dataDir = makeDir("wam-data-");
    const config = { dataDir, allowedRoots: [projectDir, worktreeDir] } as unknown as AppConfig;
    const { database, sync } = buildSynchronizer(config, historyRoot);

    writeSession(historyRoot, "owner-session", projectDir, "2026-08-14T00:00:00.000Z");
    sync.syncAll(false);
    const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(projectDir) as { id: number };
    // 사용자가 만든 worktree 채팅은 아직 세션이 붙기 전이라 provider_session_id가 비어 있다.
    database.prepare(`
      INSERT INTO chats(project_id, provider, tmux_name, status, title, worktree_path, git_branch, created_at, updated_at)
      VALUES (?, 'claude', 'web_agent_manager_wt', 'stopped', '워크트리 작업', ?, 'feature/x', ?, ?)
    `).run(project.id, worktreeDir, "2026-08-14T00:00:00.000Z", "2026-08-14T00:00:00.000Z");

    writeSession(historyRoot, "worktree-session", worktreeDir, "2026-08-14T00:00:03.000Z");
    sync.syncAll(false);

    const chat = database.prepare("SELECT project_id, worktree_path FROM chats WHERE provider_session_id = ?").get("worktree-session") as { project_id: number; worktree_path: string };
    expect(chat.project_id).toBe(project.id);
    expect(chat.worktree_path).toBe(worktreeDir);
    // worktree 경로가 별도 프로젝트로 등록되면 원본 화면에서 답변이 보이지 않는다.
    expect(database.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 1 });
  });
});

describe("실험실 작업공간 세션 제외", () => {
  it("실험 worktree와 평가 작업공간 경로만 랩 세션으로 판정한다", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-lab-scope-"));
    const worktree = path.join(dataDir, "experiment-worktrees", "run-1");
    const evaluation = path.join(dataDir, "evaluation-workspaces", "eval-1");
    const normal = path.join(dataDir, "git-worktrees", "13", "200");
    for (const dir of [worktree, evaluation, normal]) fs.mkdirSync(dir, { recursive: true });

    expect(isLabWorkspace(worktree, dataDir)).toBe(true);
    expect(isLabWorkspace(evaluation, dataDir)).toBe(true);
    // 채팅 전용 worktree는 사람이 여는 작업이라 계속 채팅으로 남아야 한다.
    expect(isLabWorkspace(normal, dataDir)).toBe(false);
    expect(isLabWorkspace(dataDir, dataDir)).toBe(false);

    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe("CLI가 스스로 옮긴 작업 폴더 따라가기 (#267)", () => {
  // 저장소와 worktree, 그 저장소에서 시작한 Claude 대화를 만든다.
  function setup() {
    const root = makeDir("wam-follow-"); const historyRoot = makeDir("wam-history-"); const dataDir = makeDir("wam-data-");
    const [repo, tree] = [path.join(root, "repo"), path.join(root, "tree")]; fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd: repo });
    git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "첫 커밋"); git("worktree", "add", "-q", "-b", "feat/x", tree);
    const { database, sync } = buildSynchronizer({ dataDir, allowedRoots: [root] } as unknown as AppConfig, historyRoot);
    database.prepare("INSERT INTO projects(name, path, source) VALUES ('repo', ?, 'manual')").run(repo);
    let minute = 0;
    // 대화가 이 폴더에서 이어진 것처럼 기록을 덧붙인다.
    const work = (cwd: string) => {
      const file = path.join(historyRoot, "s.jsonl");
      fs.appendFileSync(file, `${JSON.stringify({ type: "user", uuid: `u${minute}`, sessionId: "s", cwd, message: { content: `요청 ${minute}` }, timestamp: `2026-12-27T00:${String(minute++).padStart(2, "0")}:00.000Z` })}\n`);
      sync.syncAll(false);
      return database.prepare("SELECT c.id, p.path AS project, c.worktree_path AS folder, c.git_branch AS branch FROM chats c JOIN projects p ON p.id = c.project_id").all() as any[];
    };
    return { database, repo, tree, work };
  }

  it("worktree로 들어가면 폴더와 브랜치가 따라가고, 나오면 돌아온다. 하위 폴더 이동은 무시한다", () => {
    const { database, repo, tree, work } = setup();
    expect(work(repo)).toMatchObject([{ project: repo, folder: null }]);
    database.prepare("UPDATE chats SET git_branch = 'main'").run();
    expect(work(tree)).toMatchObject([{ project: repo, folder: tree, branch: "feat/x" }]);
    database.prepare("UPDATE chats SET git_branch = 'dev'").run();
    expect(work(tree)).toMatchObject([{ folder: tree, branch: "feat/x" }]);
    expect(work(path.join(repo, "src"))).toMatchObject([{ project: repo, folder: tree }]);
    expect(work(repo)).toMatchObject([{ project: repo, folder: null }]);
    expect(database.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 1 });
  });

  it("WAM이 옮긴 채팅은 기록에 남은 옛 폴더로 되돌리지 않는다", () => {
    const { database, repo, tree, work } = setup();
    const [{ id }] = work(tree);
    database.prepare("UPDATE chats SET worktree_path = NULL, git_branch = 'main' WHERE id = ?").run(id);
    database.prepare("INSERT INTO chat_moves(chat_id, from_path, to_path, status) VALUES (?, ?, ?, 'done')").run(id, tree, repo);
    expect(work(tree)).toMatchObject([{ folder: null, branch: "main" }]);
  });
});

describe("임시 폴더에서 한 대화 (#330)", () => {
  // 운영체제 임시 폴더를 흉내 낸 폴더를 쓴다.
  function setup() {
    const temporary = makeDir("wam-os-temp-");
    const work = makeDir("wam-work-");
    const historyRoot = makeDir("wam-history-");
    const config = { dataDir: makeDir("wam-data-"), projectsDir: path.join(work, "Projects"), homeDir: work, allowedRoots: [temporary, work], temporaryRoots: [temporary], showExternalChats: true } as unknown as AppConfig;
    const folder = (base: string, name: string): string => { const target = path.join(base, name); fs.mkdirSync(target, { recursive: true }); return target; };
    return { temporary, work, historyRoot, config, folder, ...buildSynchronizer(config, historyRoot) };
  }

  it("프로젝트를 만들지 않고 '프로젝트 없음'에 모으되, 직접 등록한 프로젝트는 그대로 쓴다", () => {
    const { temporary, work, historyRoot, folder, database, sync } = setup();
    const scratch = folder(temporary, "claude-501/s/1/scratchpad/verify");
    const registered = folder(temporary, "my-demo");
    database.prepare("INSERT INTO projects(name, path, source) VALUES ('my-demo', ?, 'manual')").run(registered);
    writeSession(historyRoot, "scratch", scratch, "2026-12-29T00:00:00.000Z");
    writeSession(historyRoot, "demo", registered, "2026-12-29T00:00:00.000Z");
    writeSession(historyRoot, "shop", folder(work, "shop"), "2026-12-29T00:00:00.000Z");
    sync.syncAll(false);
    const where = (id: string) => database.prepare("SELECT p.name, c.worktree_path AS folder FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.provider_session_id = ?").get(id);
    expect(where("scratch")).toEqual({ name: "프로젝트 없음", folder: scratch });
    expect(where("demo")).toEqual({ name: "my-demo", folder: null });
    expect(where("shop")).toEqual({ name: "shop", folder: null });
    expect(database.prepare("SELECT 1 FROM projects WHERE path = ?").get(scratch)).toBeUndefined();
  });

  it("이미 등록된 임시 폴더 프로젝트는 채팅을 옮기고 목록에서 치운다", () => {
    const { temporary, config, folder, database } = setup();
    const add = (name: string, source: string, chat: boolean): string => {
      const target = folder(temporary, name);
      const id = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES (?, ?, ?)").run(name, target, source).lastInsertRowid);
      if (chat) database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title) VALUES (?, 'grok', ?, ?, 'stopped', ?)").run(id, name, name, name);
      return target;
    };
    const gpt = add("gpt", "discovered", true);
    add("empty", "discovered", false);
    add("kept", "manual", true);
    expect(mergeProjectlessProjects(database, config)).toBe(2);
    expect(database.prepare("SELECT p.name, c.worktree_path AS folder FROM chats c JOIN projects p ON p.id = c.project_id ORDER BY c.id").all())
      .toEqual([{ name: "프로젝트 없음", folder: gpt }, { name: "kept", folder: null }]);
    expect(database.prepare("SELECT name FROM projects WHERE projectless = 0").all()).toEqual([{ name: "kept" }]);
  });
});

describe("최근 대화 순서 (#329)", () => {
  it("기록 파일이나 상태만 바뀐 채팅은 위로 올라오지 않고, 시각 형식이 달라도 순서가 맞는다", () => {
    const projectDir = makeDir("wam-project-");
    const historyRoot = makeDir("wam-history-");
    const { database, sync } = buildSynchronizer({ dataDir: makeDir("wam-data-"), allowedRoots: [projectDir], showExternalChats: true } as unknown as AppConfig, historyRoot);
    const order = (): unknown[] => database.prepare(`SELECT provider_session_id AS id FROM chats c ORDER BY ${chatRecentAt("c")} DESC`).pluck().all();
    // 파일은 모두 방금 썼으므로 파일 수정 시각으로는 순서를 알 수 없다.
    writeSession(historyRoot, "new", projectDir, "2026-12-29T03:00:00.000Z");
    writeSession(historyRoot, "middle", projectDir, "2026-12-29T02:00:00.000Z");
    writeSession(historyRoot, "old", projectDir, "2026-12-29T01:00:00.000Z");
    sync.syncAll(false);
    database.prepare("UPDATE chats SET created_at = '2026-12-01 00:00:00'").run();
    expect(order()).toEqual(["new", "middle", "old"]);
    // 저절로 닫히거나 브랜치가 바뀐 경우
    database.prepare("UPDATE chats SET status = 'stopped', updated_at = CURRENT_TIMESTAMP WHERE provider_session_id = 'old'").run();
    expect(order()).toEqual(["new", "middle", "old"]);
    // 사용자가 방금 보낸 채팅은 답이 기록되기 전에도 맨 위로 온다. SQLite 형식은 공백을 쓴다.
    database.prepare("UPDATE chats SET last_user_activity_at = '2026-12-29 04:00:00' WHERE provider_session_id = 'middle'").run();
    expect(order()).toEqual(["middle", "new", "old"]);
  });

  it("기록에 메시지 시각이 없는 Grok도 다시 읽었다고 위로 올라오지 않는다", () => {
    const projectDir = makeDir("wam-project-");
    const historyRoot = makeDir("wam-history-");
    const session = path.join(historyRoot, encodeURIComponent(projectDir), "0198b0d4-0000-7000-8000-000000000001");
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(path.join(session, "chat_history.jsonl"), JSON.stringify({ type: "user", content: [{ type: "text", text: "<user_query>\n작업 요청\n</user_query>" }], prompt_index: 0 }));
    fs.writeFileSync(path.join(session, "summary.json"), JSON.stringify({ info: { id: path.basename(session), cwd: projectDir }, created_at: "2026-12-20T00:00:00Z", updated_at: "2026-12-20T01:00:00Z" }));
    const { database, sync } = buildSynchronizer({ dataDir: makeDir("wam-data-"), allowedRoots: [projectDir], showExternalChats: true } as unknown as AppConfig, historyRoot, new GrokAdapter());
    sync.syncAll(false);
    expect(database.prepare("SELECT conversation_at FROM chats").pluck().all()).toEqual(["2026-12-20T01:00:00Z"]);
    // 오래 걸린 답은 질문한 때가 아니라 끝난 때로 정렬한다(#359).
    fs.writeFileSync(path.join(session, "updates.jsonl"), JSON.stringify({ params: { update: { sessionUpdate: "user_message_chunk", _meta: { promptIndex: 0 } }, _meta: { agentTimestampMs: Date.parse("2026-12-20T00:10:00Z") } } }));
    fs.writeFileSync(path.join(session, "events.jsonl"), [{ ts: "2026-12-20T00:10:00.000Z", type: "turn_started" }, { ts: "2026-12-20T00:50:00.000Z", type: "turn_ended", outcome: "completed" }].map((event) => JSON.stringify(event)).join("\n"));
    const later = new Date(Date.now() + 5_000); fs.utimesSync(path.join(session, "events.jsonl"), later, later); fs.utimesSync(path.join(session, "chat_history.jsonl"), later, later);
    sync.syncAll(true);
    expect(database.prepare("SELECT conversation_at FROM chats").pluck().all()).toEqual(["2026-12-20T00:50:00.000Z"]);
  });

  it("대화 시각을 저장하지 않던 버전의 채팅은 시작할 때 기록에서 읽어 채운다", () => {
    const projectDir = makeDir("wam-project-");
    const historyRoot = makeDir("wam-history-");
    const { database, sync } = buildSynchronizer({ dataDir: makeDir("wam-data-"), allowedRoots: [projectDir], showExternalChats: true } as unknown as AppConfig, historyRoot);
    writeSession(historyRoot, "s1", projectDir, "2026-12-29T03:00:00.000Z");
    sync.syncAll(false);
    database.prepare("UPDATE chats SET conversation_at = NULL").run();
    sync.start(); sync.stop();
    expect(database.prepare("SELECT conversation_at FROM chats").pluck().get()).toBe("2026-12-29T03:00:00.000Z");
  });
});
