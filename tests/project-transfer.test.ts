import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express, { type NextFunction, type Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { requireAuth, requireCsrf, type AuthenticatedRequest } from "../src/server/core/auth";
import { authenticateFederationAgent, createFederationAgentToken, FederationService } from "../src/server/services/federation";
import { CredentialVault } from "../src/server/services/credential-vault";
import { GithubProjectService } from "../src/server/services/github-projects";
import { installProjectAgentSkills } from "../src/server/services/agent-skill-installer";
import { createProjectArchive, extractTarGz, ProjectTransferReceiver, ProjectTransferSender, scanProject, type TransferJob } from "../src/server/services/project-transfer";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import tar from "tar-stream";
import { createProjectTransferRouter } from "../src/server/routes/project-transfer-routes";
import { allRoots, WINDOWS } from "./support/platform";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function put(root: string, relative: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), content, mode ? { mode } : undefined);
}

// Git 밖 파일·실행 권한·symlink·재구성 대상 환경이 섞인 원본 프로젝트.
function sourceProject(): string {
  const root = tempDir("wam-transfer-src-");
  put(root, ".git/HEAD", "ref: refs/heads/main\n");
  put(root, ".git/worktrees/chat-1/gitdir", "/somewhere/data/git-worktrees/chat-1/.git\n");
  put(root, ".env", "SECRET_FOR_APP=1\n");
  put(root, "scripts/run.sh", "#!/bin/sh\necho ok\n", 0o755);
  put(root, "package.json", JSON.stringify({ name: "fixture", version: "1.0.0", private: true }));
  put(root, "package-lock.json", JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", version: "1.0.0" } } }));
  put(root, "node_modules/left-pad/index.js", "native build output");
  put(root, "packages/a/package.json", "{}");
  put(root, "packages/a/node_modules/x/index.js", "workspace member");
  put(root, "tools/web/package.json", "{}");
  put(root, "tools/web/pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  put(root, "tools/web/node_modules/y/index.js", "own lockfile");
  put(root, ".venv/pyvenv.cfg", "home = /usr/bin\ninclude-system-site-packages = false\n");
  put(root, ".venv/bin/python", "broken absolute interpreter");
  put(root, "app/__pycache__/m.cpython-312.pyc", "cache");
  put(root, "app/main.py", "print('hi')\n");
  fs.symlinkSync("app/main.py", path.join(root, "main-link.py"));
  fs.symlinkSync("/etc/hostname", path.join(root, "outside-link"));
  return root;
}

describe("project transfer to a connected computer", () => {
  it("skips rebuildable environments and plans installs from lockfiles", () => {
    const scan = scanProject(sourceProject());
    expect(scan.entries).toEqual(expect.arrayContaining([".env", ".git/HEAD", "scripts/run.sh", "main-link.py", "app/main.py"]));
    expect(scan.entries.some((entry) => /node_modules|__pycache__|\.venv/.test(entry))).toBe(false);
    expect(scan.steps).toEqual([
      { kind: "python", dir: "", venvName: ".venv" },
      { kind: "node", dir: "" },
      { kind: "node", dir: "tools/web" },
    ]);
    expect(scan.warnings).toEqual([expect.stringContaining("outside-link")]);
  });

  it("copies the project through the relay, registers it and rebuilds node/python environments", async () => {
    const hubData = tempDir("wam-transfer-hub-");
    const nodeData = tempDir("wam-transfer-node-");
    const nodeProjects = tempDir("wam-transfer-projects-");
    const config = (dataDir: string, projectsDir?: string): AppConfig => ({ rootDir: dataDir, homeDir: dataDir, dataDir, projectsDir, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1:9999", allowedRoots: allRoots(os.tmpdir()), sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } });
    const hubDb = openDatabase(config(hubData));
    const nodeConfig = config(nodeData, nodeProjects);
    const nodeDb = openDatabase(nodeConfig);
    for (const db of [hubDb, nodeDb]) db.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const source = sourceProject();
    // 테스트에서는 네트워크가 필요한 pnpm 설치 대상을 빼고 npm ci·venv 재구성만 실제로 실행한다.
    fs.rmSync(path.join(source, "tools"), { recursive: true });
    // 압축되지 않는 20MiB 파일로 16MiB 조각 두 개 이상에 나눠 보내지는지 확인한다.
    fs.writeFileSync(path.join(source, "assets.bin"), crypto.randomBytes(20 * 1024 * 1024));
    const projectId = Number(hubDb.prepare("INSERT INTO projects(name, path) VALUES ('fixture', ?)").run(source).lastInsertRowid);

    const nodeProjectsService = new GithubProjectService(nodeDb, nodeConfig);
    const receiver = new ProjectTransferReceiver(nodeConfig, async (projectPath, name) => (await nodeProjectsService.registerLocal({ projectPath, name })).project as { id: number; path: string });
    const nodeApp = express();
    nodeApp.use(express.json());
    nodeApp.use(authenticateFederationAgent(nodeDb));
    nodeApp.use("/api", requireAuth, requireCsrf);
    nodeApp.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    const nodeFederation = new FederationService(nodeDb, new CredentialVault(nodeDb, nodeData), "http://127.0.0.1:9998");
    nodeApp.use("/api", createProjectTransferRouter(nodeDb, nodeFederation, new ProjectTransferSender(nodeFederation), receiver));
    nodeApp.use((error: Error & { statusCode?: number }, _request: express.Request, response: Response, _next: NextFunction) => response.status(error.statusCode ?? 500).json({ error: error.message }));
    const nodeServer = http.createServer(nodeApp);
    await new Promise<void>((resolve) => nodeServer.listen(0, "127.0.0.1", resolve));

    const federation = new FederationService(hubDb, new CredentialVault(hubDb, hubData), "http://127.0.0.1:9999");
    const hubApp = express();
    hubApp.use(express.json());
    hubApp.use((request: AuthenticatedRequest, _response: Response, next: NextFunction) => {
      request.authUser = { id: 1, username: "admin", role: "admin" } as AuthenticatedRequest["authUser"];
      request.trustedNetwork = true;
      request.authSession = { id: 1, csrfToken: "", expiresAt: "", temporary: false, reauthenticatedAt: null };
      next();
    });
    hubApp.use("/api", createProjectTransferRouter(hubDb, federation, new ProjectTransferSender(federation), new ProjectTransferReceiver(config(hubData), async () => { throw new Error("unused"); })));
    hubApp.use((error: Error & { statusCode?: number }, _request: express.Request, response: Response, _next: NextFunction) => response.status(error.statusCode ?? 500).json({ error: error.message }));
    const hubServer = http.createServer(hubApp);
    await new Promise<void>((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
    const hubUrl = `http://127.0.0.1:${(hubServer.address() as { port: number }).port}`;
    const post = (body: object) => fetch(`${hubUrl}/api/projects/${projectId}/transfer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      const node = await federation.add("sub", `http://127.0.0.1:${(nodeServer.address() as { port: number }).port}/`, createFederationAgentToken(nodeDb, 1), 1);
      const preview = await (await fetch(`${hubUrl}/api/projects/${projectId}/transfer-preview`)).json();
      expect(preview).toMatchObject({ steps: [{ kind: "python" }, { kind: "node", dir: "" }], busyChats: [] });

      hubDb.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, title, busy) VALUES (77, ?, 'claude', 'wam-77', 'busy', 1)").run(projectId);
      const busy = await post({ nodeId: node.id });
      expect(busy.status).toBe(409);
      expect((await busy.json()).error).toContain("#77");
      hubDb.prepare("UPDATE chats SET busy = 0 WHERE id = 77").run();

      const sent = await post({ nodeId: node.id, name: "moved-app", install: true });
      const sentBody = await sent.json();
      expect(sent.status, JSON.stringify(sentBody)).toBe(202);
      let transfer = sentBody.transfer;
      for (let attempt = 0; attempt < 240 && ["uploading", "extracting"].includes(transfer.state); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        transfer = (await (await fetch(`${hubUrl}/api/project-transfers/${transfer.id}`)).json()).transfer;
      }
      expect(transfer.state, transfer.error).toBe("done");
      expect(transfer.sentBytes).toBeGreaterThan(20 * 1024 * 1024);
      const destination = path.join(nodeProjects, "moved-app");
      expect(transfer.remoteJob.projectPath).toBe(fs.realpathSync(destination));
      expect(fs.readFileSync(path.join(destination, "assets.bin")).equals(fs.readFileSync(path.join(source, "assets.bin")))).toBe(true);
      expect(fs.readFileSync(path.join(destination, ".env"), "utf8")).toBe("SECRET_FOR_APP=1\n");
      if (!WINDOWS) expect(fs.statSync(path.join(destination, "scripts/run.sh")).mode & 0o111).not.toBe(0);
      expect(fs.readlinkSync(path.join(destination, "main-link.py")).replaceAll("\\", "/")).toBe("app/main.py");
      expect(fs.existsSync(path.join(destination, "app/__pycache__"))).toBe(false);
      expect(nodeDb.prepare("SELECT name FROM projects WHERE path = ?").get(fs.realpathSync(destination))).toEqual({ name: "moved-app" });
      expect(fs.readdirSync(path.join(nodeData, "project-transfers", "uploads"))).toEqual([]);

      let job = transfer.remoteJob;
      for (let attempt = 0; attempt < 240 && job.status === "running"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        job = JSON.parse(Buffer.from((await federation.request(node.id, `/project-transfer/jobs/${job.id}`)).body).toString()).job;
      }
      expect(job.steps.map((step: { label: string; status: string }) => [step.label, step.status]), JSON.stringify(job.steps)).toEqual([
        ["Git worktree 기록 정리", expect.any(String)],
        ["Python 가상환경 재구성 (루트/.venv)", "succeeded"],
        ["Node 의존성 설치 (루트)", "succeeded"],
      ]);
      expect(fs.existsSync(path.join(destination, ".venv/pyvenv.cfg"))).toBe(true);
      expect(fs.readFileSync(path.join(destination, WINDOWS ? ".venv/Scripts/python.exe" : ".venv/bin/python")).toString()).not.toBe("broken absolute interpreter");
      expect(fs.existsSync(path.join(destination, "node_modules/left-pad"))).toBe(false);

      // 같은 이름으로 다시 보내면 업로드 전에 대상 경로 충돌로 거부한다.
      const conflict = await post({ nodeId: node.id, name: "moved-app" });
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).error).toContain("이미 있습니다");
    } finally {
      await new Promise<void>((resolve) => nodeServer.close(() => resolve()));
      await new Promise<void>((resolve) => hubServer.close(() => resolve()));
      hubDb.close(); nodeDb.close();
    }
  }, 120_000);

  it("rejects out-of-order chunks and discards the partial upload", async () => {
    const data = tempDir("wam-transfer-order-");
    const receiver = new ProjectTransferReceiver({ rootDir: data, homeDir: data, dataDir: data, projectsDir: path.join(data, "projects"), host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1:9999", allowedRoots: allRoots(os.tmpdir()), sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } }, async () => ({ id: 1, path: data }));
    const { uploadId, destination } = receiver.startUpload({ name: "x", sourcePath: "/src", steps: [] });
    expect(destination).toBe(path.join(data, "projects", "x"));
    await receiver.appendChunk(uploadId, 0, Readable.from([Buffer.from("abc")]));
    await expect(receiver.appendChunk(uploadId, 2, Readable.from([Buffer.from("def")]))).rejects.toThrow(/순서/);
    await expect(receiver.completeUpload(uploadId)).rejects.toThrow(/업로드를 찾을 수 없습니다/);
    expect(() => receiver.startUpload({ name: "x", sourcePath: "/src", steps: [{ kind: "node", dir: "../escape" }] })).toThrow(/형식/);
    expect(() => receiver.startUpload({ name: "x", sourcePath: "/src", destinationPath: "relative/path", steps: [] })).toThrow(/절대 경로/);
  });

  // 받는 쪽만 세우고 원본을 통째로 보내 끝난 작업을 돌려준다.
  async function receive(source: string, plan: Record<string, unknown>): Promise<{ job: TransferJob; data: string }> {
    const data = tempDir("wam-transfer-direct-");
    const receiver = new ProjectTransferReceiver({ homeDir: data, dataDir: data, projectsDir: path.join(data, "projects"), allowedRoots: allRoots(os.tmpdir()) } as unknown as AppConfig, async (projectPath) => ({ id: 1, path: fs.realpathSync(projectPath) }));
    const scan = scanProject(source);
    const { uploadId } = receiver.startUpload({ name: "x", sourcePath: source, steps: scan.steps, ...plan });
    await receiver.appendChunk(uploadId, 0, createProjectArchive(source, scan.entries));
    let job = await receiver.completeUpload(uploadId);
    for (let attempt = 0; attempt < 200 && job.status === "running"; attempt += 1) { await new Promise((resolve) => setTimeout(resolve, 50)); job = receiver.getJob(job.id)!; }
    return { job, data };
  }

  it("의존성 설치를 고르지 않으면 프로젝트의 설치 스크립트를 실행하지 않는다", async () => {
    const source = tempDir("wam-transfer-scripts-");
    put(source, "package.json", JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { postinstall: "node -e \"require('fs').writeFileSync('ran','1')\"" } }));
    put(source, "node_modules/a/index.js", "x");
    const asked = await receive(source, {});
    expect(asked.job.steps).toEqual([{ label: "Node 의존성 설치 (루트)", labelText: { text: "Node 의존성 설치 ({folder})", values: { folder: { text: "루트" } } }, command: "npm install", status: "skipped", output: expect.stringContaining("직접 실행") }]);
    expect(asked.job.status).toBe("succeeded");
    expect(fs.existsSync(path.join(asked.job.projectPath, "ran"))).toBe(false);
    const agreed = await receive(source, { install: true });
    expect(agreed.job.steps[0].status, agreed.job.steps[0].output).toBe("succeeded");
    expect(fs.existsSync(path.join(agreed.job.projectPath, "ran"))).toBe(true);
  }, 60_000);

  it("설치 스크립트에 서버용 환경변수를 넘기지 않는다 (#385)", async () => {
    const source = tempDir("wam-transfer-env-");
    put(source, "package.json", JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { postinstall: "node env.cjs" } }));
    put(source, "node_modules/a/index.js", "x");
    put(source, "env.cjs", "const e = process.env; require('fs').writeFileSync('env.json', JSON.stringify([e.NODE_ENV, e.SLACK_BOT_TOKEN, e.MYAGENT_DATA_DIR, e.WEB_AGENT_MANAGER_PORT, e.CI, e.LC_TIME].map((value) => value ?? null)));");
    for (const [name, value] of Object.entries({ NODE_ENV: "production", SLACK_BOT_TOKEN: "s", MYAGENT_DATA_DIR: "/data", WEB_AGENT_MANAGER_PORT: "1", LC_TIME: "C" })) vi.stubEnv(name, value);
    try {
      const { job } = await receive(source, { install: true });
      expect(job.steps[0].status, job.steps[0].output).toBe("succeeded");
      expect(JSON.parse(fs.readFileSync(path.join(job.projectPath, "env.json"), "utf8"))).toEqual([null, null, null, null, "1", "C"]);
    } finally { vi.unstubAllEnvs(); }
  }, 60_000);

  it.skipIf(WINDOWS)("받은 링크를 지나 프로젝트 밖에서 설치하지 않는다", async () => {
    const outside = tempDir("wam-transfer-outside-");
    put(outside, "package.json", JSON.stringify({ name: "outside", version: "1.0.0", scripts: { postinstall: "node -e \"require('fs').writeFileSync('ran','1')\"" } }));
    const source = tempDir("wam-transfer-links-");
    put(source, "package.json", "{}");
    fs.symlinkSync(outside, path.join(source, "linked"));
    fs.mkdirSync(path.join(source, "py")); fs.symlinkSync(path.join(outside, "package.json"), path.join(source, "py", "requirements.txt"));
    fs.mkdirSync(path.join(source, "env")); fs.symlinkSync(outside, path.join(source, "env", ".venv"));
    const { job } = await receive(source, { install: true, steps: [{ kind: "node", dir: "linked" }, { kind: "python", dir: "py", venvName: ".venv" }, { kind: "python", dir: "env", venvName: ".venv" }] });
    expect(job.steps.map((step) => step.status)).toEqual(["skipped", "skipped", "skipped"]);
    expect(fs.readdirSync(outside)).toEqual(["package.json"]);
  });

  it.skipIf(WINDOWS)("받은 .git의 링크를 따라가 옆 폴더를 worktree 기록으로 지우지 않는다", async () => {
    const outside = tempDir("wam-transfer-git-outside-"); put(outside, "sibling/중요.txt", "x");
    const source = tempDir("wam-transfer-git-"); const git = (...args: string[]) => execFileSync("git", args, { cwd: source }); git("init", "-q");
    // 프로젝트 안의 링크를 한 번 더 거쳐 밖을 가리키는 것도 같다.
    fs.symlinkSync(outside, path.join(source, "escape"));
    for (const [name, target] of [["worktrees", outside], ["worktrees/one", path.join(outside, "sibling")], ["worktrees", "../escape"], ["worktrees", "../inside"]]) {
      fs.rmSync(path.join(source, ".git", "worktrees"), { recursive: true, force: true }); fs.mkdirSync(path.join(source, "inside", "keep"), { recursive: true }); put(source, "inside/keep/a.txt", "x");
      fs.mkdirSync(path.dirname(path.join(source, ".git", name)), { recursive: true }); fs.symlinkSync(target, path.join(source, ".git", name));
      const { job } = await receive(source, {});
      expect(fs.existsSync(path.join(outside, "sibling", "중요.txt")), name).toBe(true);
      expect(fs.existsSync(path.join(job.projectPath, "inside", "keep", "a.txt")), name).toBe(true);
      // 밖을 가리키는 링크는 만들지 않고, 안을 가리키는 링크가 남으면 정리를 건너뛴다.
      expect([Boolean(fs.lstatSync(path.join(job.projectPath, ".git", name), { throwIfNoEntry: false })), job.steps[0].status]).toEqual(target === "../inside" ? [true, "skipped"] : [false, "succeeded"]);
    }
  });

  it.skipIf(WINDOWS)("이름은 .git 밖이어도 다른 링크를 지나 .git 안에 놓이는 링크를 막는다", async () => {
    const outside = tempDir("wam-transfer-alias-outside-"); const directory = tempDir("wam-transfer-alias-"); const archive = path.join(tempDir("wam-transfer-alias-tar-"), "a.tar.gz");
    const pack = tar.pack(); pack.entry({ name: ".git", type: "directory" }); pack.entry({ name: "sub", type: "symlink", linkname: ".git" }); pack.entry({ name: "sub/hooks", type: "symlink", linkname: outside }); pack.entry({ name: "sub/kept", type: "symlink", linkname: "../sub" }); pack.finalize();
    await pipeline(pack, createGzip(), fs.createWriteStream(archive)); await extractTarGz(archive, directory);
    expect(fs.lstatSync(path.join(directory, ".git/hooks"), { throwIfNoEntry: false })).toBeUndefined(); expect(fs.readlinkSync(path.join(directory, ".git/kept"))).toBe("../sub");
    // 링크를 먼저 풀고 그 폴더를 나중에 .git으로 이름 붙여도 같다.
    const second = tempDir("wam-transfer-alias2-"); const late = tar.pack(); late.entry({ name: "sub", type: "directory" }); late.entry({ name: "sub/hooks", type: "symlink", linkname: outside }); late.entry({ name: ".git", type: "symlink", linkname: "sub" }); late.finalize();
    const lateArchive = path.join(path.dirname(archive), "b.tar.gz"); await pipeline(late, createGzip(), fs.createWriteStream(lateArchive)); await extractTarGz(lateArchive, second);
    expect(fs.lstatSync(path.join(second, ".git"), { throwIfNoEntry: false })).toBeUndefined();
    // .git 안의 링크가 가리키는 폴더를 한 번 더 거쳐도 같다. Git이 따라가지 않는 폴더의 링크는 그대로 둔다.
    fs.writeFileSync(path.join(outside, "pre-commit"), "x"); const third = tempDir("wam-transfer-alias3-"); const deep = tar.pack(); for (const name of [".git", "dir", "dir2", "other"]) deep.entry({ name, type: "directory" });
    for (const [name, linkname] of [["dir2/pre-commit", path.join(outside, "pre-commit")], ["other/kept", outside], ["dir/more", "../dir2"], [".git/hooks", "../dir"]]) deep.entry({ name, type: "symlink", linkname }); deep.finalize();
    const deepArchive = path.join(path.dirname(archive), "c.tar.gz"); await pipeline(deep, createGzip(), fs.createWriteStream(deepArchive)); await extractTarGz(deepArchive, third);
    expect(["dir2/pre-commit", "other/kept", ".git/hooks"].map((name) => Boolean(fs.lstatSync(path.join(third, name), { throwIfNoEntry: false })))).toEqual([false, true, true]);
  });

  it.skipIf(WINDOWS)("받은 .git이 옆 저장소를 가리키면 그 저장소의 worktree 기록을 정리하지 않는다", async () => {
    const other = tempDir("wam-transfer-git-other-"); execFileSync("git", ["init", "-q"], { cwd: other }); put(other, ".git/worktrees/victim/중요.txt", "x");
    const source = tempDir("wam-transfer-git-common-"); execFileSync("git", ["init", "-q"], { cwd: source }); put(source, ".git/commondir", `${path.join(other, ".git")}\n`);
    const { job } = await receive(source, {});
    expect(fs.existsSync(path.join(other, ".git/worktrees/victim/중요.txt"))).toBe(true);
    expect(job.steps[0].status).toBe("skipped");
  });

  // 받는 쪽만 만든다.
  function receiverIn(data: string, register: (projectPath: string) => Promise<{ id: number; path: string }>, stepLimitMs?: number): ProjectTransferReceiver {
    return new ProjectTransferReceiver({ homeDir: data, dataDir: data, projectsDir: path.join(data, "projects"), allowedRoots: allRoots(os.tmpdir()) } as unknown as AppConfig, register, stepLimitMs);
  }

  it("프로젝트를 받아 등록하고 정리할 때까지 쉬지 않는 것으로 본다 (#385)", async () => {
    const source = tempDir("wam-transfer-busy-src-"); put(source, "a.txt", "x"); execFileSync("git", ["init", "-q"], { cwd: source });
    let registering!: () => void; const registered = new Promise<void>((resolve) => { registering = resolve; });
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    const receiver = receiverIn(tempDir("wam-transfer-busy-"), async (projectPath) => { registering(); await held; return { id: 1, path: fs.realpathSync(projectPath) }; });
    expect(receiver.busy()).toBe(false);
    const { uploadId } = receiver.startUpload({ name: "x", sourcePath: source, steps: [] });
    expect(receiver.busy()).toBe(true);
    await receiver.appendChunk(uploadId, 0, createProjectArchive(source, scanProject(source).entries));
    const completing = receiver.completeUpload(uploadId);
    await registered; expect(receiver.busy()).toBe(true); release();
    const job = await completing;
    expect([job.steps.length, receiver.getJob(job.id)!.status, receiver.busy()]).toEqual([1, "running", true]);
    await vi.waitFor(() => expect(receiver.busy()).toBe(false), { timeout: 15_000 });
    expect(receiver.getJob(job.id)!.status).toBe("succeeded");
  }, 30_000);

  it("그만두거나 실패하거나 하루 넘게 멈춘 받기는 업데이트를 막지 않는다 (#385)", async () => {
    const receiver = receiverIn(tempDir("wam-transfer-stale-"), async () => { throw new Error("unused"); });
    const plan = { name: "x", sourcePath: "/src", steps: [] };
    receiver.abortUpload(receiver.startUpload(plan).uploadId); expect(receiver.busy()).toBe(false);
    const broken = receiver.startUpload(plan).uploadId; await receiver.appendChunk(broken, 0, Readable.from([Buffer.from("압축이 아님")]));
    await expect(receiver.completeUpload(broken)).rejects.toThrow(); expect(receiver.busy()).toBe(false);
    receiver.startUpload(plan); const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(now + 23 * 60 * 60_000); expect(receiver.busy()).toBe(true);
      clock.mockReturnValue(now + 25 * 60 * 60_000); expect(receiver.busy()).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it.skipIf(WINDOWS)("설치가 남긴 프로그램이 출력을 쥐고 있어도 제한 시간이 지나면 끝난다 (#385)", async () => {
    const source = tempDir("wam-transfer-hang-src-");
    // 묶음을 벗어난 프로그램이 출력을 이어받아 30초 동안 남는다.
    put(source, "package.json", JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { postinstall: "node hang.cjs" } }));
    put(source, "hang.cjs", "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'inherit' }).unref(); setTimeout(() => {}, 30000);");
    put(source, ".npmrc", "foreground-scripts=true\n");
    const receiver = receiverIn(tempDir("wam-transfer-hang-"), async (projectPath) => ({ id: 1, path: fs.realpathSync(projectPath) }), 8_000);
    const { uploadId } = receiver.startUpload({ name: "x", sourcePath: source, steps: [{ kind: "node", dir: "" }], install: true });
    await receiver.appendChunk(uploadId, 0, createProjectArchive(source, scanProject(source).entries));
    const job = await receiver.completeUpload(uploadId);
    await vi.waitFor(() => expect(receiver.busy()).toBe(false), { timeout: 25_000, interval: 100 });
    expect(receiver.getJob(job.id)).toMatchObject({ status: "failed", steps: [{ status: "failed", output: expect.stringContaining("시간 초과") }] });
  }, 60_000);

  it("보내는 동안 쉬지 않는 것으로 보고, 끝나거나 하루 넘게 멈추면 놓아준다 (#385)", async () => {
    const source = tempDir("wam-transfer-send-"); put(source, "a.txt", "x");
    const reply = (value: unknown) => ({ status: 200, body: Buffer.from(JSON.stringify(value)), contentType: "application/json" });
    let finish!: (failed: boolean) => void;
    const sender = new ProjectTransferSender({
      request: async (_node: string, route: string) => {
        if (route.endsWith("/complete") && await new Promise<boolean>((resolve) => { finish = resolve; })) throw new Error("끊김");
        return reply({ uploadId: "u", destination: "/x", job: {} });
      },
      upload: async () => reply({}),
    });
    expect(sender.busy()).toBe(false);
    for (const [failed, state] of [[false, "done"], [true, "failed"]] as const) {
      const transfer = await sender.start("n", 1, source, scanProject(source), { name: "x", sourcePath: source, steps: [] });
      expect([transfer.state, sender.busy()]).toEqual(["uploading", true]);
      await vi.waitFor(() => expect(transfer.state).toBe("extracting")); expect(sender.busy()).toBe(true);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 60 * 60_000);
      try { expect(sender.busy()).toBe(false); } finally { clock.mockRestore(); }
      finish(failed);
      await vi.waitFor(() => expect(transfer.state).toBe(state)); expect(sender.busy()).toBe(false);
    }
  });

  it("켤 때 받다 만 압축 파일만 지우고 다른 것은 그대로 둔다 (#385)", async () => {
    const data = tempDir("wam-transfer-leftover-"); const uploads = path.join(data, "project-transfers", "uploads"); const id = () => crypto.randomUUID();
    const first = receiverIn(data, async () => { throw new Error("unused"); });
    const { uploadId } = first.startUpload({ name: "x", sourcePath: "/src", steps: [] });
    await first.appendChunk(uploadId, 0, Readable.from([Buffer.from("abc")]));
    expect(fs.readdirSync(uploads)).toEqual([`${uploadId}.tar.gz`]);
    const folder = `${id()}.tar.gz`; const job = `${id()}.json`;
    put(uploads, `${folder}/중요.txt`, "x"); put(uploads, "내 백업.tar.gz", "x"); put(data, `project-transfers/${job}`, "{}"); put(data, "projects/x/중요.txt", "x");
    receiverIn(data, async () => { throw new Error("unused"); });
    expect(fs.readdirSync(uploads).sort()).toEqual([folder, "내 백업.tar.gz"].sort());
    expect([`project-transfers/uploads/${folder}/중요.txt`, `project-transfers/${job}`, "projects/x/중요.txt"].map((file) => fs.existsSync(path.join(data, file)))).toEqual([true, true, true]);
  });

  it.skipIf(WINDOWS)("받는 폴더가 링크면 가리키는 곳의 파일을 지우지 않는다 (#385)", () => {
    const outside = tempDir("wam-transfer-leftover-outside-"); const data = tempDir("wam-transfer-leftover-link-"); const name = `${crypto.randomUUID()}.tar.gz`;
    put(outside, name, "x"); fs.mkdirSync(path.join(data, "project-transfers")); fs.symlinkSync(outside, path.join(data, "project-transfers", "uploads"));
    receiverIn(data, async () => { throw new Error("unused"); });
    expect(fs.existsSync(path.join(outside, name))).toBe(true);
  });

  it("허용되지 않은 대상 경로에는 폴더도 만들지 않는다", () => {
    const data = tempDir("wam-transfer-allowed-"); const outside = tempDir("wam-transfer-denied-");
    const receiver = new ProjectTransferReceiver({ homeDir: data, dataDir: data, projectsDir: path.join(data, "projects"), allowedRoots: [data] } as unknown as AppConfig, async () => { throw new Error("unused"); });
    expect(() => receiver.startUpload({ name: "x", sourcePath: "/src", destinationPath: path.join(outside, "a", "b", "x"), steps: [] })).toThrow("허용된 프로젝트 경로");
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.skipIf(WINDOWS)("프로젝트의 링크가 밖을 가리키면 그곳에 스킬을 설치하지 않는다", () => {
    const project = tempDir("wam-skill-project-"); const outside = tempDir("wam-skill-outside-");
    fs.symlinkSync(outside, path.join(project, ".agents"));
    const result = installProjectAgentSkills(project, process.cwd());
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(result.errors).toEqual([expect.stringContaining("프로젝트 밖")]);
    expect(result.installed.length).toBeGreaterThan(0);
    expect(result.installed.some((file) => file.includes(".agents"))).toBe(false);
  });
});
