import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createToolRouter, listSkills } from "../src/server/routes/tool-routes";
import { mode } from "./support/platform";

describe("도구 탭의 agy MCP와 공급자별 스킬(#229)", () => {
  let home: string;
  let database: AppDatabase;
  let base: string;
  let close: () => Promise<void>;
  const file = () => path.join(home, ".gemini", "config", "mcp_config.json");
  const saved = () => JSON.parse(fs.readFileSync(file(), "utf8"));
  const call = (url: string, method: string, body?: object) => fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "wam-agy-tools-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    database = openDatabase({ dataDir: home } as AppConfig);
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { authUser: { id: 1, username: "admin", role: "admin", accessScope: "standard" }, trustedNetwork: true }); next(); });
    app.use("/api", createToolRouter(database, undefined, path.join(home, ".codex")));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tools/mcp`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterEach(async () => { vi.restoreAllMocks(); await close(); database.close(); fs.rmSync(home, { recursive: true, force: true }); });

  it("다른 서버와 모르는 설정을 지키면서 추가·끄기·수정·삭제한다", async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ future: 1, mcpServers: { slack: { command: "npx", env: { TOKEN: "t" } } } }));
    expect((await call("", "POST", { provider: "antigravity", name: "docs", transport: "stdio", command: "node", args: ["a.js"], env: { KEY: "v" } })).status).toBe(201);
    expect(saved()).toEqual({ future: 1, mcpServers: { slack: { command: "npx", env: { TOKEN: "t" } }, docs: { command: "node", args: ["a.js"], env: { KEY: "v" } } } });
    expect(fs.statSync(file()).mode & 0o777).toEqual(mode(0o600));
    expect((await call("/antigravity/user/docs/toggle", "POST", { enabled: false })).status).toBe(200);
    expect(saved().mcpServers.docs.disabled).toBe(true);
    expect((await call("/antigravity/user/docs", "PUT", { transport: "http", url: "https://example.com/mcp" })).status).toBe(200);
    // 요청에 적지 않은 것(꺼 둔 상태, env)은 그대로 둔다(#399).
    expect(saved().mcpServers.docs).toEqual({ url: "https://example.com/mcp", env: { KEY: "v" }, disabled: true });
    expect((await call("/antigravity/user/docs", "PUT", { transport: "http", url: "https://example.com/mcp", enabled: true })).status).toBe(200);
    expect(saved().mcpServers.docs).toEqual({ url: "https://example.com/mcp", env: { KEY: "v" } });
    expect((await call("", "POST", { provider: "antigravity", name: "old", transport: "sse", url: "https://example.com/sse" })).ok).toBe(false);
    expect((await call("/antigravity/user/docs", "DELETE")).status).toBe(204);
    expect(Object.keys(saved().mcpServers)).toEqual(["slack"]);
  });

  it("깨진 설정 파일은 덮어쓰지 않는다", async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), "{깨짐");
    expect((await call("", "POST", { provider: "antigravity", name: "docs", transport: "stdio", command: "node" })).ok).toBe(false);
    expect(fs.readFileSync(file(), "utf8")).toBe("{깨짐");
  });

  it("네 공급자의 스킬을 각자 읽는 폴더와 부르는 방법으로 보여준다", () => {
    const project = path.join(home, "project");
    const add = (dir: string) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "SKILL.md"), "# 설명\n"); };
    const wam = path.join(home, "wam", "delegate");
    add(wam);
    for (const dir of [".claude", ".codex", ".grok", ".gemini/config"]) {
      fs.mkdirSync(path.join(home, dir, "skills"), { recursive: true });
      fs.symlinkSync(wam, path.join(home, dir, "skills", "delegate"));
    }
    add(path.join(home, ".codex", "skills", ".system", "imagegen"));
    add(path.join(project, ".agents", "skills", "review"));
    const names = (provider: "claude" | "codex" | "grok" | "antigravity") => listSkills(provider, project).map((item) => item.command);
    expect(names("claude")).toEqual(["/delegate"]);
    expect(names("codex")).toEqual(["$review", "$delegate"]);
    expect(names("grok")).toEqual(["/review", "/delegate"]);
    expect(names("antigravity")).toEqual(["/review", "/delegate"]);
  });
});
