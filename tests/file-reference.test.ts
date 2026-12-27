import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { bareFileNameFromInlineCode, extractFileLine, projectFileFromInlineCode, sessionArtifactPathFromHref } from "../src/client/lib/file-links";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createFileRouter } from "../src/server/routes/file-routes";
import { resolveSessionArtifactPath } from "../src/server/services/session-artifacts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  delete process.env.WEB_AGENT_MANAGER_DATA_DIR;
});

// 프로젝트 폴더와 데이터베이스를 갖춘 임시 환경을 만든다.
function sandbox(files: string[]): { root: string; base: string; database: AppDatabase; projectId: number } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-file-ref-")));
  const root = path.join(base, "project");
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), file);
  }
  process.env.WEB_AGENT_MANAGER_DATA_DIR = path.join(base, "data");
  const database = openDatabase(loadConfig());
  cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }), () => database.close());
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'hash', 'admin')").run();
  const projectId = Number(database.prepare("INSERT INTO projects(name, path, active) VALUES ('p', ?, 1)").run(root).lastInsertRowid);
  return { root, base, database, projectId };
}

// 접속망을 정해 파일 API를 띄운다.
async function serve(database: AppDatabase, network: { trustedNetwork?: boolean; mfa?: "enabled" | "verified" }): Promise<string> {
  const app = express();
  app.use((request: AuthenticatedRequest, _response, next) => {
    Object.assign(request, { authUser: { id: 1, username: "admin", role: "admin" }, ...network });
    next();
  });
  app.use(createFileRouter(database));
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: (error as Error).message }); });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// 표기별로 찾은 파일 목록을 돌려준다.
async function resolve(url: string, projectId: number, references: string[]): Promise<string[][]> {
  const response = await fetch(`${url}/projects/${projectId}/files/resolve?${references.map((item) => `ref=${encodeURIComponent(item)}`).join("&")}`);
  return ((await response.json()) as { results: Array<{ matches: string[] }> }).results.map((item) => item.matches);
}

describe("답변에 적힌 파일 표기 찾기(#131)", () => {
  it("적힌 위치에 있으면 그 파일만, 없으면 끝이 같은 파일을 모두 찾는다", async () => {
    const { database, projectId } = sandbox(["README.md", "docs/README.md", "apply/회사/이력서.pdf", "src/a/index.ts", "src/b/index.ts", "node_modules/x/only.ts"]);
    const url = await serve(database, { trustedNetwork: true });
    expect(await resolve(url, projectId, ["README.md", "회사/이력서.pdf", "이력서.pdf", "index.ts", "a/index.ts", "../a/index.ts", "력서.pdf", "only.ts", "없음.md"])).toEqual([
      ["README.md"], ["apply/회사/이력서.pdf"], ["apply/회사/이력서.pdf"], ["src/a/index.ts", "src/b/index.ts"], ["src/a/index.ts"], ["src/a/index.ts"], [], [], [],
    ]);
  });

  it("프로젝트 밖으로 나가는 표기와 절대 경로는 파일이 있어도 알려 주지 않는다", async () => {
    const { base, database, projectId } = sandbox(["a.md"]);
    fs.writeFileSync(path.join(base, "secret.txt"), "x");
    const url = await serve(database, { trustedNetwork: true });
    expect(await resolve(url, projectId, ["../secret.txt", "a/../../secret.txt", path.join(base, "secret.txt")])).toEqual([[], [], []]);
  });

  it("숨김 폴더는 외부망에서 MFA로 확인했을 때만 열고 민감한 경로는 계속 막는다", async () => {
    const files = [".artifacts/sheet.png", ".env", ".git/config", ".ssh/id.txt", ".npmrc", ".claude/note.md", "app/.env.local"];
    const { database, projectId } = sandbox(files);
    const read = async (url: string, route = "preview"): Promise<number[]> => Promise.all(files.map(async (file) => (await fetch(`${url}/projects/${projectId}/files/${route}?path=${encodeURIComponent(file)}`)).status));
    expect(await read(await serve(database, {}))).toEqual([400, 400, 400, 400, 400, 400, 400]);
    expect(await read(await serve(database, { mfa: "enabled" }))).toEqual([400, 400, 400, 400, 400, 400, 400]);
    const verified = await serve(database, { mfa: "verified" });
    expect(await read(verified)).toEqual([200, 400, 400, 400, 400, 400, 400]);
    expect(await read(verified, "download")).toEqual([200, 400, 400, 400, 400, 400, 400]);
    expect(await resolve(verified, projectId, ["sheet.png", "config", "id.txt", ".env.local"])).toEqual([[".artifacts/sheet.png"], [], [], []]);
    // 읽기만 풀어 준다. 숨김 경로에 올리는 것은 MFA로도 안 된다.
    const form = new FormData();
    form.append("files", new Blob(["x"]), "new.txt");
    expect((await fetch(`${verified}/projects/${projectId}/files/upload?path=.artifacts`, { method: "POST", body: form })).status).toBe(400);
    expect(await read(await serve(database, { trustedNetwork: true }))).toEqual([200, 200, 200, 200, 200, 200, 200]);
  });

  it("새 Claude 임시 폴더는 대화 기록의 environment 항목에 적힌 것만 연다", () => {
    const { base, database, projectId } = sandbox(["a.md"]);
    const tmp = path.join(base, "tmp");
    const file = (id: string): string => path.join(tmp, "claude-0", "s", id, "scratchpad", "shot.png");
    for (const id of ["111", "222"]) {
      fs.mkdirSync(path.dirname(file(id)), { recursive: true });
      fs.writeFileSync(file(id), "x");
    }
    const history = path.join(base, "history.jsonl");
    fs.writeFileSync(history, [
      { type: "attachment", attachment: { type: "environment", snapshot: { scratchpadDirectory: "/tmp/claude-0/s/111/scratchpad" } } },
      // 모델이 쓴 글이나 도구 결과에 다른 채팅의 경로가 나와도 권한을 주지 않는다.
      { type: "assistant", message: { content: [{ type: "text", text: '"scratchpadDirectory":"/tmp/claude-0/s/222/scratchpad"' }] }, snapshot: { scratchpadDirectory: "/tmp/claude-0/s/222/scratchpad" } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    const chatId = Number(database.prepare("INSERT INTO chats(project_id, provider, provider_session_id, history_file, tmux_name, status, title) VALUES (?, 'claude', 'session-12345', ?, 't', 'running', 'c')").run(projectId, history).lastInsertRowid);
    const open = (id: string): string => resolveSessionArtifactPath(database, undefined, projectId, chatId, file(id), { tmpDirs: [tmp] }).target;
    expect(open("111")).toBe(file("111"));
    expect(() => open("222")).toThrow();
  });

  it("줄 범위를 알아듣고, 이름만 적힌 표기는 확인할 후보로만 넘긴다", () => {
    expect(projectFileFromInlineCode("src/a.service.ts:296-300", "/p")).toEqual({ path: "src/a.service.ts", line: 296 });
    expect(extractFileLine("2026-11.md:15,21")).toBe(15);
    expect(bareFileNameFromInlineCode("마스터-이력서.md:145")).toEqual({ name: "마스터-이력서.md", line: 145 });
    for (const text of ["agent.example.com", ".env", "src/a.ts", "a.ts b.ts", "fn(a.ts)", "https://a.ts"]) expect(bareFileNameFromInlineCode(text)).toBeNull();
    const context = { provider: "claude", providerSessionId: "session-12345" };
    expect(sessionArtifactPathFromHref("/tmp/claude-0/s/111/scratchpad/a/shot.png", context)).toBe("/tmp/claude-0/s/111/scratchpad/a/shot.png");
    expect(sessionArtifactPathFromHref("/tmp/claude-0/s/111/scratchpad/.env", context)).toBeNull();
    expect(sessionArtifactPathFromHref("/tmp/claude-0/s/111/scratchpad/shot.png", { ...context, provider: "codex" })).toBeNull();
  });
});
