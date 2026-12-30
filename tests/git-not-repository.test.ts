import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../src/client/api";
import { isNotRepository, isUncommittedWorkspace } from "../src/client/lib/git-repository";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createGitRouter } from "../src/server/routes/git-routes";
import { GitWorkspaceService } from "../src/server/services/git-workspaces";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

// 폴더 하나를 프로젝트로 등록한 서버를 띄우고, 네 가지 Git 조회의 상태 코드와 응답을 돌려준다.
async function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-no-git-"))); const folder = path.join(root, "문서 모음"); fs.mkdirSync(folder);
  const config = { dataDir: path.join(root, "data") } as AppConfig; fs.mkdirSync(config.dataDir);
  const database = openDatabase(config);
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', ?)").run(folder);
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (7, 1, 'codex', 't', 'stopped', '채팅')").run();
  const app = express();
  app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "u", role: "admin" } as AuthenticatedRequest["authUser"]; next(); });
  app.use(createGitRouter(database, new GitWorkspaceService(database, config)));
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
  const server = app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve));
  cleanups.push(() => { server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const read = async () => Promise.all(["git/workspace?chatId=7", "git/workspaces", "git", "git/changes?stats=1"].map(async (url) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/1/${url}`);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }));
  return { folder, read };
}

describe("Git 저장소가 아닌 프로젝트 (#160)", () => {
  it("오류 대신 저장소가 아니라고 알리고, git init 뒤에는 바로 저장소로 답한다", async () => {
    const { folder, read } = await setup();
    const before = await read();
    expect(before.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect(before.every(({ body }) => isNotRepository(body))).toBe(true);
    expect(before[1].body).toEqual({ repository: false, workspaces: [] });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: folder });
    const after = await read();
    expect(after.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect(after.some(({ body }) => isNotRepository(body))).toBe(false);
    expect(after[0].body).toMatchObject({ branch: "main", path: folder });
  });

  it("망가진 저장소와 사라진 폴더는 그대로 오류로 알린다", async () => {
    const { folder, read } = await setup();
    fs.writeFileSync(path.join(folder, ".git"), "gitdir: /없는/폴더\n");
    expect((await read()).map(({ status }) => status)).toEqual([400, 400, 400, 400]);
    fs.rmSync(folder, { recursive: true });
    expect((await read()).map(({ status }) => status)).toEqual([400, 400, 400, 400]);
  });

  it("예전 버전의 컴퓨터가 준 Git 오류 글도 알아본다", () => {
    expect(isNotRepository(new Error("fatal: not a git repository (or any of the parent directories): .git"))).toBe(true);
    for (const other of [null, undefined, {}, { workspaces: [] }, new Error("연결되지 않습니다")]) expect(isNotRepository(other)).toBe(false);
  });

  it("커밋하지 않은 변경은 번역한 글이 아니라 서버가 보낸 한국어 문장으로 알아본다 (#280)", () => {
    const original = "미커밋 변경사항을 정리한 뒤 작업공간을 전환하세요.";
    expect(isUncommittedWorkspace(new ApiError("Commit or discard your changes before switching.", 400, original))).toBe(true);
    // 원문을 따로 주지 않는 오류도 전처럼 본다.
    expect(isUncommittedWorkspace(new Error(original))).toBe(true);
    for (const other of [null, undefined, new Error("연결되지 않습니다"), new ApiError("미커밋", 400, "다른 오류")]) expect(isUncommittedWorkspace(other)).toBe(false);
  });
});
