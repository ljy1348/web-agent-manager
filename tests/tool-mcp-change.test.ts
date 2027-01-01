import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createToolRouter } from "../src/server/routes/tool-routes";
import { CredentialVault } from "../src/server/services/credential-vault";
import type { Provider } from "../src/shared/types";

type JsonFile = { mcpServers: Record<string, Record<string, unknown>> };

// 도구 화면의 저장이 네 공급자 모두 바꾼 항목만 고치는지 라우트로 확인한다(#399).
describe("MCP 설정은 바꾼 항목만 고친다 (#399)", () => {
  let home: string;
  let projectId: number;
  let database: AppDatabase;
  let vault: CredentialVault;
  let base: string;
  let close: () => Promise<void>;
  const files = (): Record<Provider, string> => ({
    claude: path.join(home, "project", ".mcp.json"), codex: path.join(home, ".codex", "config.toml"),
    grok: path.join(home, ".grok", "config.toml"), antigravity: path.join(home, ".gemini", "config", "mcp_config.json"),
  });
  const write = (provider: Provider, content: string): void => { fs.mkdirSync(path.dirname(files()[provider]), { recursive: true }); fs.writeFileSync(files()[provider], content); };
  const read = (provider: Provider): string => fs.readFileSync(files()[provider], "utf8");
  // 화면이 보내는 모양으로 저장한다. 화면은 모든 칸의 값과 바꾼 칸의 이름을 함께 보낸다.
  const put = async (provider: Provider, body: Record<string, unknown>, name = "docs", expected = 200): Promise<void> => {
    const response = await fetch(`${base}/${provider}/${provider === "claude" ? "project" : "user"}/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId, name, transport: "stdio", command: "node", args: [], cwd: "", url: "", enabled: true, ...body }) });
    expect(response.status, await response.text()).toBe(expected);
  };

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mcp-change-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    fs.mkdirSync(path.join(home, "project"));
    const dataDir = path.join(home, "data");
    fs.mkdirSync(dataDir);
    database = openDatabase({ dataDir } as AppConfig);
    vault = new CredentialVault(database, dataDir);
    projectId = Number(database.prepare("INSERT INTO projects(name, path) VALUES ('p', ?)").run(path.join(home, "project")).lastInsertRowid);
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { authUser: { id: 1, username: "admin", role: "admin", accessScope: "standard" }, trustedNetwork: true }); next(); });
    app.use("/api", createToolRouter(database, vault, path.join(home, ".codex")));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tools/mcp`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterEach(async () => { vi.restoreAllMocks(); await close(); database.close(); fs.rmSync(home, { recursive: true, force: true }); });

  it("보관함에 비밀값이 있어도 다른 칸을 고칠 때 손으로 적은 env와 헤더를 지우지 않는다", async () => {
    const stdio = (secret: string) => `[mcp_servers.docs]\ncommand = "node"\nenv = { ROOT = "/data"${secret} }\nstartup_timeout_sec = 30\n`;
    const remote = (header: string, secret: string) => `\n[mcp_servers.web]\nurl = "https://example.com/mcp"\n${header} = { X-Team = "a"${secret} }\n`;
    const codexVars = 'env_vars = ["TOKEN", "HOME_KEY"]\n';
    vault.replaceMcpSecrets("codex", projectId, "docs", { TOKEN: "s1" }, undefined);
    vault.replaceMcpSecrets("codex", projectId, "web", undefined, { Authorization: "s2" });
    const codex = `${stdio("")}${codexVars}${remote("http_headers", "")}env_http_headers = { Authorization = "WAM_VAULT_X" }\n`;
    write("codex", codex);
    vault.replaceMcpSecrets("grok", projectId, "docs", { TOKEN: "s3" }, undefined);
    vault.replaceMcpSecrets("grok", projectId, "web", undefined, { Authorization: "s4" });
    const grok = `${stdio(', TOKEN = "${WAM_VAULT_Y}"')}${remote("headers", ', Authorization = "${WAM_VAULT_Z}"')}`;
    write("grok", grok);
    for (const [provider, before] of [["codex", codex], ["grok", grok]] as const) {
      await put(provider, { cwd: "/work", changed: ["cwd"] });
      await put(provider, { transport: "http", command: "", url: "https://example.com/v2", changed: ["url"] }, "web");
      const next = read(provider);
      expect(next.replace('cwd = "/work"\n', "").replace("/v2", "/mcp")).toBe(before);
      expect(next).toContain('cwd = "/work"');
      expect(next).toContain('url = "https://example.com/v2"');
    }
  });

  it("Claude와 agy도 모르는 설정과 손으로 적은 값을 그대로 둔다", async () => {
    const servers = { docs: { command: "node", args: ["a b"], env: { ROOT: "/data" }, timeout: 60000 }, web: { type: "http", url: "https://example.com/mcp", headers: { "X-Team": "a" }, headersHelper: "/bin/h" } };
    vault.replaceMcpSecrets("claude", projectId, "docs", { TOKEN: "s" }, undefined);
    for (const provider of ["claude", "antigravity"] as const) {
      write(provider, JSON.stringify({ future: 1, mcpServers: servers }));
      await put(provider, { cwd: "/work", args: ["a b"], changed: ["cwd"] });
      await put(provider, { transport: "http", command: "", url: "https://example.com/v2", changed: ["url"] }, "web");
      expect(JSON.parse(read(provider))).toEqual({ future: 1, mcpServers: { docs: { ...servers.docs, cwd: "/work" }, web: { ...servers.web, url: "https://example.com/v2" } } });
    }
  });

  it("비운 칸은 지우고, 바꾼 항목을 알려 주지 않는 이전 화면은 보낸 값을 모두 적는다", async () => {
    write("codex", '[mcp_servers.docs]\ncommand = "node"\ncwd = "/old"\nargs = ["x"]\nstartup_timeout_sec = 30\n');
    write("claude", JSON.stringify({ mcpServers: { docs: { command: "node", cwd: "/old", args: ["x"], timeout: 1 } } }));
    write("antigravity", JSON.stringify({ mcpServers: { docs: { command: "node", cwd: "/old", args: ["x"], timeout: 1 } } }));
    const json = (provider: Provider) => (JSON.parse(read(provider)) as JsonFile).mcpServers.docs;
    for (const provider of ["codex", "claude", "antigravity"] as const) await put(provider, { args: ["x"], changed: ["cwd"] });
    expect(read("codex")).toBe('[mcp_servers.docs]\ncommand = "node"\nargs = ["x"]\nstartup_timeout_sec = 30\n');
    expect([json("claude"), json("antigravity")]).toEqual([{ command: "node", args: ["x"], timeout: 1 }, { command: "node", args: ["x"], timeout: 1 }]);
    for (const provider of ["codex", "claude", "antigravity"] as const) await put(provider, { command: "deno", args: ["y"], cwd: "/new" });
    expect(read("codex")).toBe('[mcp_servers.docs]\ncommand = "deno"\nargs = ["y"]\nstartup_timeout_sec = 30\ncwd = "/new"\n');
    expect(json("claude")).toMatchObject({ command: "deno", args: ["y"], cwd: "/new", timeout: 1 });
    // 꼭 있어야 하는 칸을 비우면 저장하지 않는다.
    const before = read("codex");
    await put("codex", { command: "", changed: ["command"] }, "docs", 400);
    expect(read("codex")).toBe(before);
  });

  it("서버 목록을 { } 하나로 적은 파일에도 새 서버를 맞는 문법으로 더한다", async () => {
    for (const [before, after] of [
      ['mcp_servers = { }\nmodel = "x"\n', 'mcp_servers = { docs = { command = "node" } }\nmodel = "x"\n'],
      ['mcp_servers = { old = { command = "a" } }\nmodel = "x"\n', 'mcp_servers = { old = { command = "a" }, docs = { command = "node" } }\nmodel = "x"\n'],
    ]) {
      write("codex", before);
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "codex", projectId, name: "docs", transport: "stdio", command: "node" }) });
      expect(response.status, await response.text()).toBe(201);
      expect(read("codex")).toBe(after);
    }
  });

  it("파일의 주인을 지키고, 바꿀 권한이 없어도 저장은 한다", async () => {
    write("claude", JSON.stringify({ mcpServers: { docs: { command: "node" } } }));
    const { uid, gid } = fs.statSync(files().claude);
    const chown = vi.spyOn(fs, "chownSync").mockImplementation(() => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); });
    await put("claude", { cwd: "/work", changed: ["cwd"] });
    expect(chown).toHaveBeenCalledWith(expect.any(String), uid, gid);
    expect((JSON.parse(read("claude")) as JsonFile).mcpServers.docs).toEqual({ command: "node", cwd: "/work" });
    expect(fs.readdirSync(path.dirname(files().claude))).toEqual([".mcp.json"]);
  });
});
