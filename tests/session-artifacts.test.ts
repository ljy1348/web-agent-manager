import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { createFileRouter } from "../src/server/routes/file-routes";
import { assertSafeArtifactRelativePath, claudeProjectSlug, resolveSessionArtifactPath } from "../src/server/services/session-artifacts";

const tempDirs: string[] = [];
const openDatabases: AppDatabase[] = [];
let closeServer: (() => Promise<void>) | undefined;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestDatabase(sandbox: string): AppDatabase {
  process.env.WEB_AGENT_MANAGER_DATA_DIR = sandbox;
  const database = openDatabase(loadConfig());
  openDatabases.push(database);
  return database;
}

async function startArtifactApi(database: AppDatabase, userId: number): Promise<string> {
  const app = express();
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: userId, username: "admin", role: "admin" };
    next();
  });
  app.use("/api", createFileRouter(database));
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    response.status(400).json({ error: error instanceof Error ? error.message : "오류" });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  closeServer = () => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  if (closeServer) {
    await closeServer();
    closeServer = undefined;
  }
  while (openDatabases.length) {
    openDatabases.pop()!.close();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  delete process.env.WEB_AGENT_MANAGER_DATA_DIR;
});

describe("세션 전용 외부 산출물 화이트리스트(Claude scratchpad·Antigravity brain)", () => {
  it("Claude 세션의 scratchpad 산출물만 허용하고 다른 세션·심볼릭 링크·민감 파일은 차단한다", () => {
    const sandbox = makeTempDir("wam-artifact-claude-");
    const projectDir = path.join(sandbox, "workspace", "my_app");
    const fakeTmp = path.join(sandbox, "tmp");
    fs.mkdirSync(projectDir, { recursive: true });

    const database = makeTestDatabase(sandbox);
    const projectId = Number(
      database.prepare("INSERT INTO projects(name, path, active) VALUES (?, ?, 1)").run("my_app", projectDir).lastInsertRowid,
    );
    const sessionId = "4e917b75-ea24-4d9f-9a0e-78baa9ce8a04";
    const otherSessionId = "11111111-2222-3333-4444-555555555555";
    const chatId = Number(
      database.prepare(
        "INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title) VALUES (?, 'claude', ?, 't1', 'running', 'claude')",
      ).run(projectId, sessionId).lastInsertRowid,
    );

    const slug = claudeProjectSlug(fs.realpathSync(projectDir));
    const scratchpadDir = path.join(fakeTmp, "claude-0", slug, sessionId, "scratchpad", "ui-check");
    const otherScratchpadDir = path.join(fakeTmp, "claude-0", slug, otherSessionId, "scratchpad");
    fs.mkdirSync(scratchpadDir, { recursive: true });
    fs.mkdirSync(otherScratchpadDir, { recursive: true });

    const validImage = path.join(scratchpadDir, "r1-list.png");
    const hiddenFile = path.join(scratchpadDir, ".env");
    const keyFile = path.join(scratchpadDir, "server.pem");
    const otherSessionImage = path.join(otherScratchpadDir, "other.png");
    const outsideSecret = path.join(sandbox, "outside.txt");
    const escapingSymlink = path.join(scratchpadDir, "escape.png");
    fs.writeFileSync(validImage, PNG_HEADER);
    fs.writeFileSync(hiddenFile, "SECRET=1");
    fs.writeFileSync(keyFile, "PRIVATE KEY");
    fs.writeFileSync(otherSessionImage, PNG_HEADER);
    fs.writeFileSync(outsideSecret, "secret");
    fs.symlinkSync(outsideSecret, escapingSymlink);

    const resolved = resolveSessionArtifactPath(database, undefined, projectId, chatId, validImage, { tmpDirs: [fakeTmp] });
    expect(resolved.relativePath).toBe("ui-check/r1-list.png");

    expect(() => resolveSessionArtifactPath(database, undefined, projectId, chatId, otherSessionImage, { tmpDirs: [fakeTmp] })).toThrow("허용된 세션 산출물 경로가 아닙니다.");
    expect(() => resolveSessionArtifactPath(database, undefined, projectId, chatId, escapingSymlink, { tmpDirs: [fakeTmp] })).toThrow("허용된 세션 산출물 경로가 아닙니다.");
    expect(() => resolveSessionArtifactPath(database, undefined, projectId, chatId, hiddenFile, { tmpDirs: [fakeTmp] })).toThrow("숨김 경로");
    expect(() => resolveSessionArtifactPath(database, undefined, projectId, chatId, keyFile, { tmpDirs: [fakeTmp] })).toThrow("민감한 산출물");
    expect(() => resolveSessionArtifactPath(database, undefined, projectId, chatId, outsideSecret, { tmpDirs: [fakeTmp] })).toThrow("허용된 세션 산출물 경로가 아닙니다.");

    // scratchpad 디렉터리 자체가 외부 디렉터리로 심볼릭 링크된 탈출도 거부한다.
    const symlinkSessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const symlinkChatId = Number(
      database.prepare(
        "INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title) VALUES (?, 'claude', ?, 't1b', 'running', 'claude-sym')",
      ).run(projectId, symlinkSessionId).lastInsertRowid,
    );
    const unrelatedDir = path.join(sandbox, "unrelated");
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedDir, "private.txt"), "top-secret");
    const symlinkSessionParent = path.join(fakeTmp, "claude-0", slug, symlinkSessionId);
    fs.mkdirSync(symlinkSessionParent, { recursive: true });
    const symlinkScratchpad = path.join(symlinkSessionParent, "scratchpad");
    fs.symlinkSync(unrelatedDir, symlinkScratchpad);
    expect(() => resolveSessionArtifactPath(database, undefined, projectId, symlinkChatId, path.join(symlinkScratchpad, "private.txt"), { tmpDirs: [fakeTmp] })).toThrow("허용된 세션 산출물 경로가 아닙니다.");
  });

  it("같은 파일로 열리는 다른 표기로도 민감한 산출물을 열 수 없다", () => {
    for (const name of ["ID_RSA", "id_r\u200bsa", "ＩＤ_rsa", "\u200b.env", "a/\u200d.system_generated/log"]) expect(() => assertSafeArtifactRelativePath(name), name).toThrow();
    expect(() => assertSafeArtifactRelativePath("보고서/결과.md")).not.toThrow();
  });

  it("Antigravity 세션의 brain 아티팩트는 허용하되 .system_generated 내부 로그는 차단한다", () => {
    const sandbox = makeTempDir("wam-artifact-agy-");
    const projectDir = path.join(sandbox, "proj");
    const fakeHome = path.join(sandbox, "home");
    fs.mkdirSync(projectDir, { recursive: true });

    const sessionId = "75715824-fa68-46bd-a279-b4d7e9b8cd79";
    const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", sessionId);
    const logsDir = path.join(brainDir, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, "transcript.jsonl");
    const reportFile = path.join(brainDir, "report.md");
    fs.writeFileSync(transcriptFile, "{}\n");
    fs.writeFileSync(reportFile, "# Report\n");

    const database = makeTestDatabase(sandbox);
    const projectId = Number(
      database.prepare("INSERT INTO projects(name, path, active) VALUES (?, ?, 1)").run("proj", projectDir).lastInsertRowid,
    );
    const chatId = Number(
      database.prepare(
        "INSERT INTO chats(project_id, provider, provider_session_id, history_file, tmux_name, status, title) VALUES (?, 'antigravity', ?, ?, 't2', 'running', 'agy')",
      ).run(projectId, sessionId, transcriptFile).lastInsertRowid,
    );

    const resolved = resolveSessionArtifactPath(database, undefined, projectId, chatId, reportFile, { homeDirs: [fakeHome] });
    expect(resolved.relativePath).toBe("report.md");
    expect(() => resolveSessionArtifactPath(database, undefined, projectId, chatId, transcriptFile, { homeDirs: [fakeHome] })).toThrow("숨김 경로");
  });

  it("HTTP 라우트는 시그니처 검증된 이미지만 inline으로 열고 위장 파일·비이미지 파일은 attachment로 내려받는다", async () => {
    const sandbox = makeTempDir("wam-artifact-http-");
    const projectDir = path.join(sandbox, "proj");
    fs.mkdirSync(projectDir, { recursive: true });

    const sessionId = `test-session-${Date.now()}`;
    const brainDir = path.join(sandbox, "appdata", "brain", sessionId);
    const logsDir = path.join(brainDir, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, "transcript.jsonl");
    const validPng = path.join(brainDir, "shot.png");
    const spoofedPng = path.join(brainDir, "spoofed.png");
    const markdownFile = path.join(brainDir, "summary.md");
    fs.writeFileSync(transcriptFile, "{}\n");
    fs.writeFileSync(validPng, PNG_HEADER);
    fs.writeFileSync(spoofedPng, "<html><script>alert(1)</script></html>");
    fs.writeFileSync(markdownFile, "# Summary\n");

    const database = makeTestDatabase(sandbox);
    const userId = Number(
      database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('admin', 'hash', 'admin')").run().lastInsertRowid,
    );
    const projectId = Number(
      database.prepare("INSERT INTO projects(name, path, active) VALUES (?, ?, 1)").run("proj", projectDir).lastInsertRowid,
    );
    const chatId = Number(
      database.prepare(
        "INSERT INTO chats(project_id, provider, provider_session_id, history_file, tmux_name, status, title) VALUES (?, 'antigravity', ?, ?, 't3', 'running', 'agy')",
      ).run(projectId, sessionId, transcriptFile).lastInsertRowid,
    );

    const baseUrl = await startArtifactApi(database, userId);
    const endpoint = (targetPath: string, download = false) =>
      `${baseUrl}/api/projects/${projectId}/chats/${chatId}/artifacts/content?path=${encodeURIComponent(targetPath)}${download ? "&download=1" : ""}`;

    const inlineRes = await fetch(endpoint(validPng));
    expect(inlineRes.status).toBe(200);
    expect(inlineRes.headers.get("content-disposition")).toContain("inline");
    expect(inlineRes.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(inlineRes.headers.get("x-content-type-options")).toBe("nosniff");

    const downloadRes = await fetch(endpoint(validPng, true));
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("content-disposition")).toContain("attachment");

    const spoofedRes = await fetch(endpoint(spoofedPng));
    expect(spoofedRes.status).toBe(200);
    expect(spoofedRes.headers.get("content-disposition")).toContain("attachment");

    const mdRes = await fetch(endpoint(markdownFile));
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-disposition")).toContain("attachment");

    const blockedRes = await fetch(endpoint(transcriptFile));
    expect(blockedRes.status).toBe(400);
  });
});
