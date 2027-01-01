import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import type { AppDatabase } from "../src/server/core/database";
import type { GitWorkspaceService } from "../src/server/services/git-workspaces";
import { createInstructionRouter } from "../src/server/routes/instruction-routes";

let closeServer: (() => Promise<void>) | undefined;

afterEach(async () => {
  await closeServer?.();
  closeServer = undefined;
});

// 지침 라우터가 조회하는 프로젝트 경로와 감사 로그만 응답한다.
function stubDatabase(projectPath: string, off: string[] = []): AppDatabase {
  return {
    prepare: (sql: string) => {
      if (sql.includes("SELECT path FROM projects")) return { get: () => ({ path: projectPath }) };
      return { get: () => undefined, run: () => undefined, all: () => sql.includes("provider_preferences") ? off.map((provider) => ({ provider })) : [] };
    },
  } as unknown as AppDatabase;
}

// 인증 사용자를 주입한 테스트용 지침 API를 띄운다.
async function startInstructionApi(projectPath: string, dirs?: { claudeHome: string; codexHome: string; geminiHome?: string }, off: string[] = [], workspaces?: GitWorkspaceService): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: 1, username: "admin", role: "admin" };
    next();
  });
  app.use(createInstructionRouter(stubDatabase(projectPath, off), workspaces, dirs));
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

describe("별도 작업 폴더를 쓰는 채팅의 지침 (#386)", () => {
  it("작업 폴더에서 읽은 지침은 그 작업 폴더에 저장하고 원본 폴더는 건드리지 않는다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-instructions-")); const project = path.join(root, "원본"); const workspace = path.join(root, "작업");
    for (const [folder, text] of [[project, "원본 글"], [workspace, "작업 글"]]) { fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, "AGENTS.md"), text); }
    const baseUrl = await startInstructionApi(project, undefined, [], { workspacePath: () => workspace } as unknown as GitWorkspaceService);
    const read = await (await fetch(`${baseUrl}/instructions?scope=project&name=AGENTS.md&projectId=1&chatId=7`)).json(); expect(read.content).toBe("작업 글");
    // 화면은 chatId를 본문으로 보낸다.
    const saved = await fetch(`${baseUrl}/instructions`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "project", name: "AGENTS.md", projectId: 1, chatId: 7, content: "고친 글" }) }); expect(saved.status).toBe(200);
    expect([project, workspace].map((folder) => fs.readFileSync(path.join(folder, "AGENTS.md"), "utf8"))).toEqual(["원본 글", "고친 글"]);
  });
});

describe("그 사이 바뀐 지침 (#398)", () => {
  it("연 뒤에 바뀐 파일은 409로 알리고, 시각을 보내지 않는 이전 화면은 그대로 저장한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-instructions-"));
    const file = path.join(root, "AGENTS.md");
    const baseUrl = await startInstructionApi(root);
    const read = async (): Promise<any> => (await fetch(`${baseUrl}/instructions?scope=project&name=AGENTS.md&projectId=1`)).json();
    const save = (content: string, modifiedAt?: string | null) => fetch(`${baseUrl}/instructions`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "project", name: "AGENTS.md", projectId: 1, content, modifiedAt }) });

    // 없던 파일이 그 사이 생겼다.
    expect(await read()).toMatchObject({ exists: false, content: "", modifiedAt: null });
    fs.writeFileSync(file, "에이전트가 만든 글");
    expect((await save("내 글", null)).status).toBe(409);
    expect(fs.readFileSync(file, "utf8")).toBe("에이전트가 만든 글");

    const opened = await read();
    const saved = await save("내 글", opened.modifiedAt);
    expect(saved.status).toBe(200);
    const { modifiedAt } = await saved.json();
    expect((await save("이어서 쓴 글", modifiedAt)).status).toBe(200);

    // 연 뒤에 에이전트가 고쳤다.
    fs.writeFileSync(file, "에이전트가 고친 글");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect((await save("늦은 글", modifiedAt)).status).toBe(409);
    expect(fs.readFileSync(file, "utf8")).toBe("에이전트가 고친 글");
    expect((await save("이전 화면의 글")).status).toBe(200);
    expect(fs.readFileSync(file, "utf8")).toBe("이전 화면의 글");
  });
});

describe("전역 지침 경로 (#146)", () => {
  it("전역 Codex 지침은 WAM의 CODEX_HOME에서 읽고 쓰며, 공통 지침 import도 그 파일을 가리킨다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-global-"));
    const claudeHome = path.join(root, "process-home", ".claude");
    const codexHome = path.join(root, "install-home", ".codex");
    fs.mkdirSync(claudeHome, { recursive: true });
    const baseUrl = await startInstructionApi(root, { claudeHome, codexHome });

    const saved = await fetch(`${baseUrl}/instructions`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "global", name: "codex/AGENTS.md", content: "공통 규칙" }) });
    expect(saved.status).toBe(200);
    expect(fs.readFileSync(path.join(codexHome, "AGENTS.md"), "utf8")).toBe("공통 규칙");
    const read = await (await fetch(`${baseUrl}/instructions?scope=global&name=codex/AGENTS.md`)).json();
    expect(read).toMatchObject({ exists: true, content: "공통 규칙" });

    await fetch(`${baseUrl}/instructions/unify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "global" }) });
    const claude = fs.readFileSync(path.join(claudeHome, "CLAUDE.md"), "utf8");
    const importLine = claude.split("\n")[0];
    expect(importLine).toBe("@../../install-home/.codex/AGENTS.md");
    expect(path.resolve(claudeHome, importLine.slice(1))).toBe(path.join(codexHome, "AGENTS.md"));
  });
});

describe("agy 지침 파일 (#224)", () => {
  it("목록에 agy의 전역·프로젝트 지침이 있고 agy가 읽는 폴더에 저장한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-gemini-"));
    const geminiHome = path.join(root, ".gemini"); fs.mkdirSync(geminiHome);
    const baseUrl = await startInstructionApi(root, { claudeHome: path.join(root, ".claude"), codexHome: path.join(root, ".codex"), geminiHome });
    const catalog = await (await fetch(`${baseUrl}/instructions/catalog`)).json();
    expect(catalog.project).toContain("GEMINI.md");
    expect(catalog.global).toEqual(expect.arrayContaining(["antigravity/AGENTS.md", "antigravity/GEMINI.md"]));
    for (const file of ["AGENTS.md", "GEMINI.md"]) {
      const saved = await fetch(`${baseUrl}/instructions`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "global", name: `antigravity/${file}`, content: `${file} 규칙` }) });
      expect(saved.status).toBe(200);
      expect(fs.readFileSync(path.join(geminiHome, file), "utf8")).toBe(`${file} 규칙`);
    }
  });
});

describe("공급자별 지침 파일 목록 (#224)", () => {
  // 끈 공급자를 바꿔 가며 목록을 읽는다.
  const catalog = async (off: string[]): Promise<{ project: string[]; global: string[] }> => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-catalog-"));
    const baseUrl = await startInstructionApi(root, undefined, off);
    const data = await (await fetch(`${baseUrl}/instructions/catalog`)).json();
    await closeServer?.(); closeServer = undefined;
    return data;
  };

  it("네 공급자의 파일을 모두 보여주고, 끈 공급자만 읽는 파일은 숨긴다", async () => {
    const all = await catalog([]);
    expect(all.global).toEqual(["codex/AGENTS.md", "codex/AGENTS.override.md", "claude/CLAUDE.md", "antigravity/AGENTS.md", "antigravity/GEMINI.md", "grok/AGENTS.md"]);
    const withoutGrok = await catalog(["grok"]);
    expect(withoutGrok.global).not.toContain("grok/AGENTS.md");
    expect(withoutGrok.project).toEqual(all.project);
    const grokOnly = await catalog(["codex", "claude", "antigravity"]);
    expect(grokOnly).toEqual({ project: ["AGENTS.md"], global: ["grok/AGENTS.md"] });
  });
});

describe("지침 파일 통합 API", () => {
  it("프로젝트 CLAUDE.md가 AGENTS.md를 import하도록 생성하고 반복 호출은 중복하지 않는다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-instructions-"));
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "## Claude 전용\n\nplan mode를 우선 사용합니다.\n", "utf8");
    const baseUrl = await startInstructionApi(root);

    const first = await fetch(`${baseUrl}/instructions/unify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "project", projectId: 1 }),
    });
    const second = await fetch(`${baseUrl}/instructions/unify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "project", projectId: 1 }),
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ saved: true, name: "CLAUDE.md" });
    await expect(second.json()).resolves.toMatchObject({ saved: false, name: "CLAUDE.md" });
    expect(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")).toContain("공통 에이전트 지침");
    const claude = fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8");
    expect(claude.match(/^@AGENTS\.md$/gm)).toHaveLength(1);
    expect(claude).toContain("plan mode를 우선 사용합니다.");
    fs.rmSync(root, { recursive: true, force: true });
  });
});
