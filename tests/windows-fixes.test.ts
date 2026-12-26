import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import * as tar from "tar-stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveExecutableCommand } from "../src/server/core/windows-command";
import { isInsideRoot, stripWindowsVerbatimPrefix } from "../src/server/core/security";
import { windowsExtraBinDirs } from "../src/server/services/agent-integration";
import { bridgeCommand } from "../src/server/services/runtime-files";
import { createProjectArchive, extractTarGz, pythonVenvExecutable, systemPythonCommand } from "../src/server/services/project-transfer";
import { credentialFile } from "../src/server/services/credential-sync";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { claudeConfigDirForHistoryFile, readClaudeSessionDisplayNames } from "../src/server/providers/claude";
import { codexReasoningEffort, CodexStructuredTransportService, type CodexStructuredTransportCallbacks } from "../src/server/services/codex-structured-transport";
import { SessionManager } from "../src/server/services/session-manager";
import { openDatabase } from "../src/server/core/database";
import { loadConfig, type AppConfig } from "../src/server/core/config";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import type { CodexStructuredConnector } from "../src/server/providers/codex-structured-session";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Windows 실행·경로·가져오기 수정 회귀 테스트", () => {
  it("resolveExecutableCommand는 Windows의 .cmd/.bat 래퍼만 cmd.exe로 감싸고 .exe는 직접 실행한다", () => {
    const cmdWrapped = resolveExecutableCommand(
      "codex",
      ["--version"],
      () => "C:\\Users\\user\\AppData\\Roaming\\npm\\codex.cmd",
      "win32",
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(cmdWrapped).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "\"\"C:\\Users\\user\\AppData\\Roaming\\npm\\codex.cmd\" --version\""],
      verbatim: true,
    });

    const nativeExe = resolveExecutableCommand(
      "agy",
      ["models"],
      () => "C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.exe",
      "win32",
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(nativeExe).toEqual({
      command: "C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.exe",
      args: ["models"],
      verbatim: false,
    });
  });

  it("windowsExtraBinDirs는 공식 Windows agy·claude·grok 설치 경로를 포함한다", () => {
    const dirs = windowsExtraBinDirs(
      { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
      "C:\\Users\\Alice",
      "win32",
    );
    expect(dirs).toContain("C:\\Users\\Alice\\AppData\\Local\\agy\\bin");
    expect(dirs).toContain("C:\\Users\\Alice\\.local\\bin");
    expect(dirs).toContain("C:\\Users\\Alice\\.grok\\bin");
    expect(dirs).toContain("C:\\Users\\Alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin");
    expect(dirs).toContain("C:\\Users\\Alice\\AppData\\Roaming\\npm");
  });

  it("bridgeCommand는 공백이 들어간 Node·tsx 경로도 따옴표로 안전하게 감싼다", () => {
    const command = bridgeCommand({ rootDir: "C:\\Program Files\\WAM" } as AppConfig, "claude-permission-bridge", ["http://127.0.0.1:14003/hook"]);
    expect(command).toMatch(/^"[^"]+" "[^"]+" "http:\/\/127\.0\.0\.1:14003\/hook"$/);
    expect(command).toContain("Program Files");
    // Windows의 Codex는 훅을 PowerShell로 실행한다(#246).
    expect(bridgeCommand({ rootDir: "/홍's 폴더" } as AppConfig, "hook-event-bridge", ["http://127.0.0.1:1/x"], "powershell")).toMatch(/^& '[^']*(?:''[^']*)*' '[^']*(?:''[^']*)*' 'http:\/\/127\.0\.0\.1:1\/x'$/);
  });

  it("stripWindowsVerbatimPrefix와 isInsideRoot는 \\\\?\\ 접두사와 Windows 대소문자 차이를 안전하게 정규화한다", () => {
    expect(stripWindowsVerbatimPrefix("\\\\?\\C:\\Users\\Alice\\project")).toBe("C:\\Users\\Alice\\project");
    expect(stripWindowsVerbatimPrefix("\\\\?\\UNC\\server\\share\\repo")).toBe("\\\\server\\share\\repo");
    expect(stripWindowsVerbatimPrefix("/home/alice/repo")).toBe("/home/alice/repo");

    expect(isInsideRoot("C:\\Users\\Alice\\workspace\\app", "c:\\users\\alice\\workspace", path.win32)).toBe(true);
    expect(isInsideRoot("\\\\?\\c:\\users\\alice\\workspace\\app", "C:\\Users\\Alice\\workspace", path.win32)).toBe(true);
    expect(isInsideRoot("C:\\Users\\Alice\\workspace2", "C:\\Users\\Alice\\workspace", path.win32)).toBe(false);
  });

  it("AntigravityAdapter.historyRootsFor는 CLI와 데스크톱 brain 경로를 모두 반환한다", () => {
    const adapter = new AntigravityAdapter();
    const roots = adapter.historyRootsFor(null);
    expect(roots.some((entry) => entry.endsWith(path.join(".gemini", "antigravity-cli", "brain")))).toBe(true);
    expect(roots.some((entry) => entry.endsWith(path.join(".gemini", "antigravity", "brain")))).toBe(true);
    const custom = adapter.historyRootsFor("/custom/antigravity");
    expect(custom).toEqual([path.join("/custom/antigravity", ".gemini", "antigravity-cli", "brain")]);
  });

  it("Claude 세션 표시 이름은 JSONL 파일의 소속 .claude 설정 디렉터리에서 읽는다", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wam-claude-cfg-"));
    tempDirs.push(tmp);
    const configDir = path.join(tmp, "custom-claude");
    const jsonl = path.join(configDir, "projects", "C--Users-Alice-app", "sess-1.jsonl");
    fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(configDir, "sessions", "1234.json"), JSON.stringify({
      sessionId: "sess-1",
      name: "윈도우 세션 이름",
      updatedAt: 1000,
    }));
    expect(claudeConfigDirForHistoryFile(jsonl)).toBe(configDir);
    expect(readClaudeSessionDisplayNames(configDir).get("sess-1")).toBe("윈도우 세션 이름");
  });

  it("Windows에서도 Codex를 기본으로 실제 CLI 터미널에서 실행한다 (#246)", () => {
    vi.stubEnv("WEB_AGENT_MANAGER_CODEX_APP_SERVER_ONLY", undefined);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(loadConfig()).toMatchObject({ codexAppServerOnly: false, terminalBackend: "direct" });
      vi.stubEnv("WEB_AGENT_MANAGER_CODEX_APP_SERVER_ONLY", "1");
      expect(loadConfig().codexAppServerOnly).toBe(true);
    } finally { platform.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("한글과 공백이 든 경로에서도 압축을 풀고 한글 파일 이름을 지킨다 (#246)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-한글 경로-")); tempDirs.push(root);
    const source = path.join(root, "보낼 폴더"); const target = path.join(root, "받을 폴더"); const file = path.join(root, "묶음 파일.tar.gz");
    fs.mkdirSync(path.join(source, "하위"), { recursive: true }); fs.mkdirSync(target);
    fs.writeFileSync(path.join(source, "하위", "설명 문서.md"), "내용"); fs.writeFileSync(path.join(source, "a.txt"), "a");
    await pipeline(createProjectArchive(source, ["하위/설명 문서.md", "a.txt"]), fs.createWriteStream(file));
    await extractTarGz(file, target);
    expect(fs.readFileSync(path.join(target, "하위", "설명 문서.md"), "utf8")).toBe("내용");
    expect(fs.readFileSync(path.join(target, "a.txt"), "utf8")).toBe("a");
  });

  it("받을 폴더 밖을 가리키는 압축은 풀지 않는다 (#246)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-tar-")); tempDirs.push(root);
    const target = path.join(root, "받을 폴더"); const file = path.join(root, "a.tar.gz"); fs.mkdirSync(target);
    const extractWith = async (add: (pack: tar.Pack) => void): Promise<void> => {
      const pack = tar.pack(); add(pack); pack.finalize();
      await pipeline(pack, createGzip(), fs.createWriteStream(file));
      await extractTarGz(file, target);
    };
    await expect(extractWith((pack) => pack.entry({ name: "../밖.txt" }, "x"))).rejects.toThrow("폴더 밖");
    // Windows는 링크를 만들 권한이 없으면 링크를 빼고 풀어 밖으로 나갈 길이 없다.
    await extractWith((pack) => { pack.entry({ name: "link", type: "symlink", linkname: ".." }); pack.entry({ name: "link/밖.txt" }, "x"); }).catch((error) => expect(String(error)).toContain("폴더 밖"));
    expect(fs.existsSync(path.join(root, "밖.txt"))).toBe(false);
  });

  it("프로젝트 가져오기 Python 명령은 Windows와 Linux 플랫폼 규칙을 구분한다", () => {
    expect(pythonVenvExecutable("C:\\repo\\.venv", "win32")).toBe("C:\\repo\\.venv\\Scripts\\python.exe");
    expect(pythonVenvExecutable("/repo/.venv", "linux")).toBe(path.join("/repo/.venv", "bin", "python"));

    expect(systemPythonCommand((name) => (name === "python" ? "C:\\Python312\\python.exe" : null), "win32")).toBe("python");
    expect(systemPythonCommand((name) => (name === "py" ? "C:\\Windows\\py.exe" : null), "win32")).toBe("py");
    expect(systemPythonCommand(() => null, "linux")).toBe("python3");
  });

  it("GitHub CLI 인증 파일은 Windows에서 %APPDATA%\\GitHub CLI\\hosts.yml을 우선 사용한다", () => {
    const winDirs = { homeDir: "C:\\Users\\Alice", codexHome: "C:\\Users\\Alice\\.codex" };
    const winFile = credentialFile("github", winDirs, { APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" }, "win32");
    expect(winFile).toBe("C:\\Users\\Alice\\AppData\\Roaming\\GitHub CLI\\hosts.yml");
    const ghOverride = credentialFile("github", winDirs, { GH_CONFIG_DIR: "D:\\gh-config" }, "win32");
    expect(ghOverride).toBe("D:\\gh-config\\hosts.yml");
    const linuxFile = credentialFile("github", { homeDir: "/home/alice", codexHome: "/home/alice/.codex" }, {}, "linux");
    expect(linuxFile).toBe(path.join("/home/alice", ".config", "gh", "hosts.yml"));
  });

  it("Codex app-server는 chats.model에서 모델 ID와 추론 강도(extra-high→xhigh)를 turn/start로 전달한다", async () => {
    expect(codexReasoningEffort("gpt-5.6-sol high")).toBe("high");
    expect(codexReasoningEffort("gpt-5.6-sol extra-high")).toBe("xhigh");
    expect(codexReasoningEffort("gpt-5.6-sol xhigh")).toBe("xhigh");
    expect(codexReasoningEffort("gpt-5.6-sol")).toBeNull();
    expect(codexReasoningEffort(null)).toBeNull();

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-codex-effort-"));
    tempDirs.push(root);
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir);
    const database = openDatabase({ dataDir, homeDir: root } as AppConfig);
    const projectId = Number(database.prepare("INSERT INTO projects(name,path) VALUES ('p',?)").run(root).lastInsertRowid);
    const chatId = Number(database.prepare("INSERT INTO chats(project_id,provider,tmux_name,status,title,model) VALUES (?,'codex','c','stopped','t','gpt-5.6-sol extra-high')").run(projectId).lastInsertRowid);
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const connector: CodexStructuredConnector = async () => ({
      request: async (method, params) => {
        calls.push({ method, params });
        if (method === "thread/start") return { thread: { id: "thread-effort" } };
        if (method === "turn/start") return { turn: { id: "turn-effort", status: "inProgress" } };
        return {};
      },
      close: () => undefined,
    });
    const callbacks: CodexStructuredTransportCallbacks = {
      onStatus: () => undefined,
      onBusy: () => undefined,
      onEvent: () => undefined,
      onHistorySignal: () => undefined,
    };
    const transport = new CodexStructuredTransportService(
      database,
      new AgentAccountService({ dataDir, homeDir: root } as AppConfig, database),
      { awaitCodexAppServerDecision: async () => "decline", closeChatApprovals: () => undefined },
      undefined,
      callbacks,
      { enabled: false, maxNewChats: 0, readiness: { snapshot: () => ({}) }, connector, appServerOnly: true },
    );
    expect(transport.ownsForSend(chatId)).toBe(true);
    await transport.send(chatId, "cmd-effort", "테스트");
    expect(calls.find((call) => call.method === "turn/start")?.params).toMatchObject({
      threadId: "thread-effort",
      model: "gpt-5.6-sol",
      effort: "xhigh",
    });
    database.close();
  });

  it("SessionManager.changeModel은 고정 runtime.model 프로필의 app-server 채팅 변경을 거부하고 일반 채팅만 반영한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-pinned-model-"));
    tempDirs.push(root);
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir);
    const database = openDatabase({ dataDir, homeDir: root } as AppConfig);
    const projectId = Number(database.prepare("INSERT INTO projects(name,path) VALUES ('p',?)").run(root).lastInsertRowid);
    const pinnedChatId = Number(database.prepare(
      "INSERT INTO chats(project_id,provider,tmux_name,status,title,model,preset_config_json) VALUES (?,'codex','c1','stopped','pinned','profile-model',?)",
    ).run(projectId, JSON.stringify({
      taskKind: "analysis",
      runtime: { model: "profile-model" },
      permissions: { sandbox: "read-only", approvalMode: "never", additionalWritePaths: [] },
    })).lastInsertRowid);
    const editableChatId = Number(database.prepare(
      "INSERT INTO chats(project_id,provider,tmux_name,status,title,model) VALUES (?,'codex','c2','stopped','normal','gpt-5.6-sol medium')",
    ).run(projectId).lastInsertRowid);

    const broadcasts: Array<{ type: string; payload: unknown }> = [];
    const manager = new SessionManager(
      database,
      [],
      { setTerminalHandlers: () => undefined, broadcast: (type: string, payload: unknown) => broadcasts.push({ type, payload }) } as never,
      { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined } as never,
      { notify: async () => undefined },
      new AgentAccountService({ dataDir, homeDir: root } as AppConfig, database),
      undefined,
      { ownsForSend: () => true } as never,
    );
    const userId = Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('admin', 'hash', 'admin')").run().lastInsertRowid);
    const admin = { id: userId, username: "admin", role: "admin" } as never;

    await expect(manager.changeModel(pinnedChatId, 1, "gpt-5.6-sol", "high", admin)).rejects.toThrow("고정 project profile 모델(profile-model)");
    expect((database.prepare("SELECT model FROM chats WHERE id=?").get(pinnedChatId) as { model: string }).model).toBe("profile-model");
    expect(broadcasts).toEqual([]);

    await manager.changeModel(editableChatId, 1, "gpt-5.6-sol", "extra-high", admin);
    expect((database.prepare("SELECT model FROM chats WHERE id=?").get(editableChatId) as { model: string }).model).toBe("gpt-5.6-sol extra-high");
    expect(broadcasts).toEqual([{ type: "chat_model", payload: { chatId: editableChatId, model: "gpt-5.6-sol extra-high" } }]);
    database.close();
  });
});
