import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import express from "express";
import { WINDOWS } from "./support/platform";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import type { AppConfig } from "../src/server/core/config";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { withoutUrlSecrets } from "../src/server/core/git-command";
import { createGitRouter, run, withoutHiddenDiffs } from "../src/server/routes/git-routes";
import { CAN_LINK, linkFolder, NO_FILE_LINK } from "./support/can-link";

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

// 민감 파일이 있는 임시 git 저장소와 역할·내부망 여부를 주입한 Git 라우터를 준비한다.
function createHarness(options: { trustedNetwork: boolean; role?: "admin" | "user" } = { trustedNetwork: false }): {
  database: AppDatabase;
  repoPath: string;
  projectId: number;
  baseUrl: string;
  server: Server;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-git-sensitive-"));
  const repoPath = path.join(root, "repo");
  fs.mkdirSync(repoPath, { recursive: true });
  const git = (args: string[]): void => { execFileSync("git", args, { cwd: repoPath }); };
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "test"]);
  git(["remote", "add", "origin", "https://user:ghp_leakedtoken@github.com/org/repo.git"]);
  fs.writeFileSync(path.join(repoPath, "tracked.txt"), "원본 내용\n");
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoPath, "src", "index.ts"), "export const ok = 1;\n");
  git(["add", "tracked.txt", "src/index.ts"]);
  git(["commit", "-q", "-m", "init"]);
  fs.writeFileSync(path.join(repoPath, ".env"), "SECRET=super-secret-token\n");

  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const config: AppConfig = {
    rootDir: root,
    homeDir: root,
    dataDir,
    host: "127.0.0.1",
    port: 0,
    publicUrl: "http://127.0.0.1:0",
    allowedRoots: [root],
    sessionTtlHours: 1,
    runtimeEnabled: false,
    slack: {},
    ntfy: { serverUrl: "https://ntfy.sh" },
  };
  const database = openDatabase(config);
  const role = options.role ?? "user";
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (?, ?, 'x', ?)").run(role === "admin" ? 1 : 2, role, role);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('repo', ?, 'manual')").run(repoPath);
  const project = database.prepare("SELECT id FROM projects WHERE path = ?").get(repoPath) as { id: number };

  const app = express();
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: role === "admin" ? 1 : 2, username: role, role };
    request.trustedNetwork = options.trustedNetwork;
    next();
  });
  app.use("/api", createGitRouter(database));
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    response.status(400).json({ error: error instanceof Error ? error.message : "오류" });
  });
  const server = app.listen(0);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  cleanup.push(() => { server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, repoPath, projectId: project.id, baseUrl, server };
}

describe("Git blob/diff는 파일 API와 같은 민감 경로 정책을 따른다", () => {
  it("외부망에서는 blob으로 .env와 .git/config를 읽지 못한다", async () => {
    const { projectId, baseUrl } = createHarness({ trustedNetwork: false, role: "admin" });

    const envResponse = await fetch(`${baseUrl}/api/projects/${projectId}/git/blob?path=${encodeURIComponent(".env")}`);
    const envBody = await envResponse.text();
    const gitResponse = await fetch(`${baseUrl}/api/projects/${projectId}/git/blob?path=${encodeURIComponent(".git/config")}`);
    const gitBody = await gitResponse.text();

    expect(envResponse.status).toBe(400);
    expect(envBody).not.toContain("SECRET=super-secret-token");
    expect(envBody).toContain("일반 파일 기능으로 접근할 수 없는 경로입니다.");
    expect(gitResponse.status).toBe(400);
    expect(gitBody).not.toContain("ghp_leakedtoken");
    expect(gitBody).toContain("일반 파일 기능으로 접근할 수 없는 경로입니다.");
  });

  it("관리자가 아니면 내부망에서도 blob을 읽지 못하고 diff에서 민감 파일을 빼고 본다 (#176)", async () => {
    const { projectId, baseUrl } = createHarness({ trustedNetwork: true, role: "user" });
    expect((await fetch(`${baseUrl}/api/projects/${projectId}/git/blob?path=${encodeURIComponent("src/index.ts")}`)).status).toBe(403);
    const diff = await fetch(`${baseUrl}/api/projects/${projectId}/git/diff`);
    expect(diff.status).toBe(200);
    expect(await diff.text()).not.toContain("super-secret-token");
  });

  it("외부망에서는 diff로 untracked .env 원문을 읽지 못한다", async () => {
    const { projectId, baseUrl } = createHarness({ trustedNetwork: false, role: "user" });

    const response = await fetch(`${baseUrl}/api/projects/${projectId}/git/diff?file=${encodeURIComponent(".env")}`);
    const body = await response.text();

    expect(response.status).toBe(400);
    expect(body).not.toContain("SECRET=super-secret-token");
    expect(body).toContain("일반 파일 기능으로 접근할 수 없는 경로입니다.");
  });

  it("외부망 전체 diff에도 .env 내용이 포함되지 않는다", async () => {
    const { projectId, baseUrl, repoPath } = createHarness({ trustedNetwork: false, role: "user" });
    fs.writeFileSync(path.join(repoPath, "tracked.txt"), "수정된 내용\n");

    const response = await fetch(`${baseUrl}/api/projects/${projectId}/git/diff`);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.diff).toContain("tracked.txt");
    expect(data.diff).not.toContain("SECRET=super-secret-token");
    expect(data.diff).not.toContain(".env");
  });

  it("외부망에서도 일반 소스 파일 blob·diff는 그대로 조회된다", async () => {
    const { projectId, baseUrl, repoPath } = createHarness({ trustedNetwork: false, role: "admin" });
    fs.writeFileSync(path.join(repoPath, "src", "index.ts"), "export const ok = 2;\n");

    const blob = await fetch(`${baseUrl}/api/projects/${projectId}/git/blob?path=${encodeURIComponent("src/index.ts")}`);
    const blobData = await blob.json();
    const diff = await fetch(`${baseUrl}/api/projects/${projectId}/git/diff?file=${encodeURIComponent("src/index.ts")}`);
    const diffData = await diff.json();

    expect(blob.status).toBe(200);
    expect(blobData.lines.join("\n")).toContain("export const ok = 2;");
    expect(diff.status).toBe(200);
    expect(diffData.diff).toContain("src/index.ts");
    expect(diffData.diff).toContain("+export const ok = 2;");
  });

  it("내부망에서는 .env blob·diff를 허용한다", async () => {
    const { projectId, baseUrl } = createHarness({ trustedNetwork: true, role: "admin" });

    const blob = await fetch(`${baseUrl}/api/projects/${projectId}/git/blob?path=${encodeURIComponent(".env")}`);
    const blobData = await blob.json();
    const diff = await fetch(`${baseUrl}/api/projects/${projectId}/git/diff?file=${encodeURIComponent(".env")}`);
    const diffData = await diff.json();

    expect(blob.status).toBe(200);
    expect(blobData.lines.join("\n")).toContain("SECRET=super-secret-token");
    expect(diff.status).toBe(200);
    expect(diffData.diff).toContain("SECRET=super-secret-token");
  });

  it("외부망에서는 커밋된 .env를 rev blob으로도 읽지 못한다", async () => {
    const { projectId, baseUrl, repoPath } = createHarness({ trustedNetwork: false, role: "admin" });
    execFileSync("git", ["add", "-f", ".env"], { cwd: repoPath });
    execFileSync("git", ["commit", "-q", "-m", "secret"], { cwd: repoPath });

    const response = await fetch(`${baseUrl}/api/projects/${projectId}/git/blob?path=${encodeURIComponent(".env")}&rev=HEAD`);
    const body = await response.text();

    expect(response.status).toBe(400);
    expect(body).not.toContain("SECRET=super-secret-token");
  });

  it("커밋 조회와 변경 검토에서도 민감 파일을 빼고, 원격 주소의 토큰을 지운다", async () => {
    const { projectId, baseUrl, repoPath } = createHarness({ trustedNetwork: true, role: "user" });
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoPath, encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(repoPath, "src", ".env"), "SECRET=super-secret-token\n");
    fs.writeFileSync(path.join(repoPath, "src", "index.ts"), "export const ok = 2;\n");
    git("add", "-f", "src"); git("commit", "-q", "-m", "secret");
    const get = async (route: string): Promise<any> => (await fetch(`${baseUrl}/api/projects/${projectId}/git${route}`)).json();
    const commit = await get("/commit/HEAD");
    expect(commit).toMatchObject({ commit: { subject: "secret" }, hiddenFiles: 1, diff: expect.stringContaining("+export const ok = 2;") });
    expect(JSON.stringify(commit)).not.toContain("super-secret-token");
    // 파일 하나의 식별자로는 내용을 읽을 수 없다.
    expect(JSON.stringify(await get(`/commit/${git("rev-parse", "HEAD:src/.env")}`))).not.toContain("super-secret-token");
    git("rm", "-q", "--cached", "src/.env"); git("mv", "src/index.ts", "src/main.ts"); git("commit", "-q", "-m", "remove");
    const removed = await get("/commit/HEAD");
    expect(removed.diff).toContain("src/main.ts"); expect(JSON.stringify(removed)).not.toContain("super-secret-token");

    git("add", "-f", "src/.env"); git("commit", "-q", "-m", "again");
    fs.writeFileSync(path.join(repoPath, "src", ".env"), "SECRET=super-secret-token-2\n");
    fs.writeFileSync(path.join(repoPath, "src", "main.ts"), "export const ok = 3;\n");
    for (const folder of ["src", "src/", "."]) expect(JSON.stringify(await get(`/review?file=${encodeURIComponent(folder)}`)), folder).not.toContain("super-secret-token");
    expect((await get("/review?file=src/main.ts")).diff).toContain("+export const ok = 3;");

    const { remotes } = await get("");
    expect(remotes).toContain("https://github.com/org/repo.git"); expect(remotes).not.toContain("ghp_leakedtoken");
    expect(withoutUrlSecrets("origin\thttps://a:p@ss@host/r.git?token=x (fetch)\norigin\tgit@host:r.git (push)")).toBe("origin\thttps://host/r.git (fetch)\norigin\tgit@host:r.git (push)");
  });

  it("PR 변경 내용에서도 민감 파일을 빼고, 이름을 바꾼 파일은 옛 이름도 본다", async () => {
    const mail = (hash: string, body: string): string => `From ${hash.repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] 변경\n\n---\n 1 file changed\n\n${body}-- \n2.43.0\n\n`;
    const file = (from: string, to: string, text: string, extra = ""): string => `diff --git ${from} ${to}\n${extra}index 1..2 100644\n--- ${from}\n+++ ${to}\n@@ -1 +1 @@\n-diff --git a/x b/x\n+${text}\n`;
    const patch = mail("a", file("a/config/.env", "b/config/.env", "SECRET=one") + file("a/src/a.ts", "b/src/a.ts", "보여줄 줄 1"))
      + mail("b", file("a/src/b.ts", "b/src/b.ts", "보여줄 줄 2") + file("a/.env", "b/env.txt", "SECRET=two", "similarity index 90%\nrename from .env\nrename to env.txt\n"))
      + mail("c", file('"a/\\355\\225\\234/.env"', '"b/\\355\\225\\234/.env"', "SECRET=three") + "diff --git a/.env.key b/.env.key\nnew file mode 100644\nindex 0..1\nBinary files /dev/null and b/.env.key differ\n" + "diff --git a/이상한 줄\nSECRET=four\n")
      + mail("d", file("a/src/d.ts", "b/src/d.ts", "보여줄 줄 3"));
    const allowed = (name: string): boolean => !name.split("/").some((part) => part.startsWith(".env"));
    const result = withoutHiddenDiffs(patch, allowed);
    expect(result.hiddenFiles).toBe(5); expect(result.diff).not.toContain("SECRET");
    for (const text of ["보여줄 줄 1", "보여줄 줄 2", "보여줄 줄 3", `From ${"c".repeat(40)}`, `From ${"d".repeat(40)}`]) expect(result.diff).toContain(text);
    expect(withoutHiddenDiffs(patch, () => true).hiddenFiles).toBe(1);

    // 실제 Git이 만든 패치와 경로로도 확인한다. gh는 이 패치를 그대로 돌려주는 가짜로 바꾼다.
    const { projectId, baseUrl, repoPath } = createHarness({ trustedNetwork: true, role: "user" });
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: repoPath, encoding: "utf8" });
    fs.mkdirSync(path.join(repoPath, "한글 폴더")); fs.writeFileSync(path.join(repoPath, "한글 폴더", ".env"), "SECRET=super-secret-token\n"); fs.writeFileSync(path.join(repoPath, "한글 폴더", "메모 1.md"), "보이는 메모\n");
    git("add", "-f", "."); git("commit", "-q", "-m", "secret"); git("mv", ".env", "env.txt"); git("commit", "-q", "-m", "rename");
    const real = git("format-patch", "--stdout", "HEAD~2"); expect(withoutHiddenDiffs(real, allowed).hiddenFiles).toBe(3);
    if (WINDOWS) return; // 윈도우는 셸 스크립트로 만든 가짜 gh를 실행하지 못한다.
    const bin = path.join(repoPath, "..", "bin"); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(repoPath, "..", "pr.patch"), real);
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\ncat "${path.join(repoPath, "..", "pr.patch")}"\n`, { mode: 0o755 });
    const original = process.env.PATH; process.env.PATH = `${bin}:${original}`;
    try {
      const body = await (await fetch(`${baseUrl}/api/projects/${projectId}/github/pr/3/diff`)).json() as { diff: string; hiddenFiles: number };
      expect(body.diff).toContain("+보이는 메모"); expect(body.diff).not.toContain("super-secret-token"); expect(body.hiddenFiles).toBe(3);
    } finally { process.env.PATH = original; }
  });

  it("Git 명령이 실패했을 때의 문구에도 원격 주소의 토큰을 남기지 않는다", async () => {
    const failure = await run(process.execPath, ["-e", "console.error(\"fatal: could not read Password for 'https://ghp_leakedtoken@example.test'\"); process.exit(1)"], os.tmpdir()).catch((error: Error & { stderr: string }) => error) as Error & { stderr: string };
    expect(failure.message).toContain("could not read Password for 'https://example.test'");
    // 서버 기록에는 stack이 남는다(#431).
    expect(`${failure.message}${failure.stderr}${failure.stack}`).not.toContain("ghp_leakedtoken");
  });

  it("관리자는 내부망에서 커밋의 모든 파일을 본다", async () => {
    const { projectId, baseUrl, repoPath } = createHarness({ trustedNetwork: true, role: "admin" });
    execFileSync("git", ["add", "-f", ".env"], { cwd: repoPath }); execFileSync("git", ["commit", "-q", "-m", "secret"], { cwd: repoPath });
    expect(await (await fetch(`${baseUrl}/api/projects/${projectId}/git/commit/HEAD`)).json()).toMatchObject({ hiddenFiles: 0, diff: expect.stringContaining("super-secret-token") });
  });

  it.for(["폴더", "파일"])("외부망에서는 %s 링크로 가리킨 민감 파일 blob도 차단한다", async (kind, { skip }) => {
    skip(kind === "파일" && !CAN_LINK, NO_FILE_LINK);
    const { projectId, baseUrl, repoPath } = createHarness({ trustedNetwork: false, role: "admin" });
    fs.mkdirSync(path.join(repoPath, ".ssh")); fs.writeFileSync(path.join(repoPath, ".ssh", "memo.txt"), "SECRET=super-secret-token");
    if (kind === "파일") fs.symlinkSync(path.join(repoPath, ".env"), path.join(repoPath, "public-name")); else linkFolder(path.join(repoPath, ".ssh"), path.join(repoPath, "public"));

    const response = await fetch(`${baseUrl}/api/projects/${projectId}/git/blob?path=${encodeURIComponent(kind === "파일" ? "public-name" : "public/memo.txt")}`);
    const body = await response.text();

    expect(response.status).toBe(400);
    expect(body).not.toContain("SECRET=super-secret-token");
    expect(body).toContain("접근할 수 없");
  });
});
