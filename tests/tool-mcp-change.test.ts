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

// 목록을 볼 때 이 컴퓨터에 설치된 실제 CLI를 실행하지 않는다.
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), execFile: (...values: unknown[]) => { (values.at(-1) as (error: Error) => void)(new Error("CLI 없음")); } }));

const PROVIDERS = ["claude", "codex", "grok", "antigravity"] as const;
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
  const send = (method: string, url: string, body?: unknown): Promise<Response> => fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const scope = (provider: Provider): string => provider === "claude" ? "project" : "user";
  const count = (table: "bindings" | "entries"): number => database.prepare(`SELECT COUNT(*) FROM credential_vault_${table === "bindings" ? "mcp_bindings" : "entries"}`).pluck().get() as number;
  const secrets = (provider: Provider, project = projectId): Record<string, string> => vault.withMcpEnvironment(provider, project, "test", (value) => ({ ...value }));
  const addProject = (name: string): number => { fs.mkdirSync(path.join(home, name)); return Number(database.prepare("INSERT INTO projects(name, path) VALUES (?, ?)").run(name, path.join(home, name)).lastInsertRowid); };
  const put = async (provider: Provider, body: Record<string, unknown>, name = "docs", expected = 200): Promise<void> => {
    const response = await fetch(`${base}/${provider}/${provider === "claude" ? "project" : "user"}/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId, name, transport: "stdio", command: "node", args: [], cwd: "", url: "", enabled: true, ...body }) });
    expect(response.status, await response.text()).toBe(expected);
  };

  // 라우터 하나를 띄운다. 보관함 없이도 쓸 수 있다.
  const start = async (withVault?: CredentialVault): Promise<void> => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { authUser: { id: 1, username: "admin", role: "admin", accessScope: "standard" }, trustedNetwork: true }); next(); });
    app.use("/api", createToolRouter(database, withVault, path.join(home, ".codex")));
    app.use(((error, _req, res, _next) => { res.status(error.statusCode ?? 500).json({ error: error.message }); }) as express.ErrorRequestHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tools/mcp`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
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
    await start(vault);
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

  for (const provider of PROVIDERS) for (const withVault of [true, false]) {
    it(`연결 방식을 바꾸면 앞 방식의 비밀값이 파일에도 보관함에도 남지 않는다 (${provider}, 보관함 ${withVault ? "있음" : "없음"})`, async () => {
      if (!withVault) { await close(); await start(); }
      const created = await send("POST", "", { provider, projectId, name: "docs", transport: "stdio", command: "node", args: ["a.js"], cwd: "/work", env: { TOKEN: "old-env" } });
      expect(created.status, await created.text()).toBe(201);
      expect(read(provider)).toContain("TOKEN");
      await put(provider, { transport: "http", command: "", url: "https://example.com/mcp", changed: ["transport", "command", "url"] });
      expect(read(provider)).toContain("https://example.com/mcp");
      expect(read(provider)).not.toMatch(/old-env|TOKEN|WAM_VAULT|a\.js|\/work/);
      expect([count("bindings"), count("entries")]).toEqual([0, 0]);

      await put(provider, { transport: "http", command: "", url: "https://example.com/mcp", headers: { Authorization: "old-header" }, changed: ["headers"] });
      expect(read(provider)).toContain("Authorization");
      await put(provider, { changed: ["transport", "command", "url"] });
      expect(read(provider)).toContain("node");
      expect(read(provider)).not.toMatch(/old-header|Authorization|WAM_VAULT|example\.com|http/);
      expect([count("bindings"), count("entries")]).toEqual([0, 0]);
    });
  }

  it("앞 버전이 남긴 다른 방식의 비밀값도 다음에 저장할 때 지운다", async () => {
    write("antigravity", JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp", env: { TOKEN: "old-env" }, timeoutSeconds: 5 } } }));
    write("codex", '[mcp_servers.docs]\nurl = "https://example.com/mcp"\ntool_timeout_sec = 5\n');
    vault.replaceMcpSecrets("codex", projectId, "docs", { TOKEN: "old-env" }, undefined);
    for (const provider of ["antigravity", "codex"] as const) await put(provider, { transport: "http", command: "", url: "https://example.com/v2", changed: ["url"] });
    expect(JSON.parse(read("antigravity"))).toEqual({ mcpServers: { docs: { url: "https://example.com/v2", timeoutSeconds: 5 } } });
    expect(read("codex")).toBe('[mcp_servers.docs]\nurl = "https://example.com/v2"\ntool_timeout_sec = 5\n');
    expect([count("bindings"), count("entries")]).toEqual([0, 0]);
  });

  for (const provider of ["codex", "grok"] as const) {
    it(`모든 프로젝트가 함께 쓰는 서버는 어느 프로젝트에서 바꾸든 옛 비밀값을 지운다 (${provider})`, async () => {
      const other = addProject("other");
      const save = (value: string) => put(provider, { env: { TOKEN: value }, changed: ["env"] });
      const toRemote = { transport: "http", command: "", url: "https://example.com/mcp", changed: ["transport", "command", "url"] };
      write(provider, '[mcp_servers.docs]\ncommand = "node"\n');
      for (const elsewhere of [undefined, other]) {
        await save("old");
        await put(provider, { ...toRemote, projectId: elsewhere });
        expect([count("bindings"), count("entries"), secrets(provider)]).toEqual([0, 0, {}]);
        await put(provider, { changed: ["transport", "command", "url"] });
      }
      // 다른 프로젝트에서 바꾼 값이 처음 등록한 프로젝트에도 쓰인다.
      await save("old");
      await put(provider, { projectId: other, env: { TOKEN: "new" }, changed: ["env"] });
      expect([Object.values(secrets(provider)), Object.values(secrets(provider, other)), count("entries")]).toEqual([["new"], ["new"], 1]);
      await put(provider, { projectId: undefined, env: {}, changed: ["env"] });
      expect([count("bindings"), count("entries")]).toEqual([0, 0]);
      expect(read(provider)).not.toMatch(/TOKEN|WAM_VAULT/);
    });
  }

  it("Claude는 프로젝트마다 파일이 달라 다른 프로젝트의 같은 이름은 건드리지 않는다", async () => {
    const other = addProject("other");
    for (const id of [projectId, other]) expect((await send("POST", "", { provider: "claude", projectId: id, name: "docs", transport: "stdio", command: "node", env: { TOKEN: `v${id}` } })).status).toBe(201);
    await put("claude", { transport: "http", command: "", url: "https://example.com/mcp", changed: ["transport", "command", "url"] });
    expect([secrets("claude"), Object.values(secrets("claude", other)), count("entries")]).toEqual([{}, [`v${other}`], 1]);
  });

  it("보내지 않은 비밀값은 그대로 두고, 빈 객체를 보내면 지운다", async () => {
    for (const provider of PROVIDERS) {
      expect((await send("POST", "", { provider, projectId, name: "docs", transport: "stdio", command: "node", env: { TOKEN: "kept" } })).status).toBe(201);
      const before = read(provider);
      for (const same of [{}, { env: "" }, { env: null }]) await put(provider, { ...same, changed: ["env"] });
      expect(read(provider)).toBe(before);
      if (provider !== "antigravity") expect(Object.values(secrets(provider))).toEqual(["kept"]);
      await put(provider, { env: {}, changed: ["env"] });
      expect(read(provider)).not.toMatch(/TOKEN|env/);
      expect([count("bindings"), count("entries")]).toEqual([0, 0]);
    }
  });

  it("서버 이름이 __proto__나 toString이어도 파일과 보관함에 똑같이 적고 지운다", async () => {
    for (const provider of PROVIDERS) for (const name of ["__proto__", "constructor", "toString"]) {
      const created = await send("POST", "", { provider, projectId, name, transport: "stdio", command: "node", env: { TOKEN: "s" } });
      expect(created.status, await created.text()).toBe(201);
      if (provider === "claude" || provider === "antigravity") expect(Object.keys((JSON.parse(read(provider)) as JsonFile).mcpServers)).toEqual([name]);
      else expect(read(provider)).toContain(`[mcp_servers."${name}"]`);
      await put(provider, { command: "deno", changed: ["command"] }, name);
      expect(read(provider)).toContain("deno");
      expect((await send("DELETE", `/${provider}/${scope(provider)}/${name}?projectId=${projectId}`)).status).toBe(204);
      expect(read(provider)).not.toContain(name);
      expect([provider, name, database.prepare("SELECT provider, server_name, project_id FROM credential_vault_mcp_bindings").all()]).toEqual([provider, name, []]);
    }
  });

  it("비밀값 이름이 __proto__나 toString이어도 잃지 않고 채팅에 넣는다", async () => {
    const names = '{"__proto__":"a","constructor":"b","toString":"c"}';
    for (const provider of PROVIDERS) {
      const created = await send("POST", "", `{"provider":"${provider}","projectId":${projectId},"name":"docs","transport":"stdio","command":"node","env":${names}}`);
      expect(created.status, await created.text()).toBe(201);
      for (const name of ["__proto__", "constructor", "toString"]) expect(read(provider)).toContain(name);
      if (provider === "antigravity") continue;
      const launched = secrets(provider);
      expect(Object.values(launched).sort()).toEqual(["a", "b", "c"]);
      if (provider === "codex") expect(Object.keys(launched).sort()).toEqual(["__proto__", "constructor", "toString"]);
    }
    const refused = await send("PUT", "/codex/user/docs", `{"projectId":${projectId},"transport":"stdio","command":"node","headers":{"__proto__":"x"}}`);
    expect(refused.status).toBe(400);
  });

  it("화면이 본 뒤에 연결 방식이 바뀌었거나 지워진 서버에는 옛 값을 덮어쓰지 않는다", async () => {
    for (const provider of PROVIDERS) {
      expect((await send("POST", "", { provider, projectId, name: "docs", transport: "http", url: "https://example.com/mcp", headers: { Authorization: "kept" } })).status).toBe(201);
      const before = read(provider);
      await put(provider, { cwd: "/b", changed: ["cwd"] }, "docs", 400);
      await put(provider, { cwd: "/b", changed: ["cwd"] }, "gone", 400);
      // 같은 이름으로 새로 더해도 있던 서버를 덮지 않는다.
      const again = await send("POST", "", { provider, projectId, name: "docs", transport: "stdio", command: "node", changed: ["command"] });
      expect([again.status, read(provider)]).toEqual([400, before]);
      if (provider !== "antigravity") expect(Object.values(secrets(provider))).toEqual(["kept"]);
    }
  });

  it("파일이나 보관함 한쪽을 고치지 못하면 둘 다 그대로 둔다", async () => {
    for (const provider of PROVIDERS) {
      expect((await send("POST", "", { provider, projectId, name: "docs", transport: "stdio", command: "node", env: { TOKEN: "kept" } })).status).toBe(201);
      const before = read(provider);
      const saved = [count("bindings"), count("entries")];
      const listed = fs.readdirSync(path.dirname(files()[provider]));
      const original = fs.writeFileSync;
      const full = vi.spyOn(fs, "writeFileSync").mockImplementation((...values: Parameters<typeof fs.writeFileSync>) => { original(...values); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
      expect((await send("DELETE", `/${provider}/${scope(provider)}/docs?projectId=${projectId}`)).status).toBe(500);
      await put(provider, { env: { OTHER: "new" }, changed: ["env"] }, "docs", 500);
      full.mockRestore();
      expect(fs.readdirSync(path.dirname(files()[provider]))).toEqual(listed);
      expect([read(provider), count("bindings"), count("entries")]).toEqual([before, ...saved]);
      if (provider === "antigravity") continue;
      database.exec("CREATE TRIGGER vault_locked BEFORE DELETE ON credential_vault_mcp_bindings BEGIN SELECT RAISE(ABORT, 'locked'); END");
      expect((await send("DELETE", `/${provider}/${scope(provider)}/docs?projectId=${projectId}`)).status).toBe(500);
      database.exec("DROP TRIGGER vault_locked");
      expect([read(provider), count("bindings")]).toEqual([before, saved[0]]);
      expect((await send("DELETE", `/${provider}/${scope(provider)}/docs?projectId=${projectId}`)).status).toBe(204);
    }
  });

  it("깨진 설정 파일의 내용을 오류로 내보내지 않고, 덮어쓰지도 않는다", async () => {
    for (const provider of ["claude", "antigravity"] as const) for (const broken of ['{"mcpServers":{"docs":{"env":{"TOKEN":sk-secret}}}}', '{"mcpServers":["sk-secret"]}', '{"mcpServers":{"docs":"sk-secret"}}']) {
      write(provider, broken);
      const response = await send("PUT", `/${provider}/${scope(provider)}/docs`, { projectId, transport: "stdio", command: "node" });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("secret");
      expect(read(provider)).toBe(broken);
    }
  });

  it("agy 문서대로 serverUrl로 적은 서버를 원격으로 보고, 방식을 바꾸면 OAuth 비밀값과 type까지 지운다", async () => {
    const server = { type: "http", serverUrl: "https://example.com/mcp", headers: { "X-Team": "a" }, oauth: { clientId: "id", clientSecret: "old-secret" }, disabledTools: ["x"] };
    write("antigravity", JSON.stringify({ mcpServers: { docs: server } }));
    const docs = () => (JSON.parse(read("antigravity")) as JsonFile).mcpServers.docs;
    const listed = async () => (await (await fetch(`${base.replace(/mcp$/, "catalog")}?projectId=${projectId}&kinds=mcp`)).json() as { items: Array<{ name: string; provider: string; details: { config: Record<string, unknown> } }> }).items.find((item) => item.provider === "antigravity" && item.name === "docs")!.details.config;
    expect(await listed()).toMatchObject({ type: "http", url: "https://example.com/mcp" });
    await put("antigravity", { transport: "http", command: "", url: "https://example.com/mcp", enabled: false, changed: ["enabled"] });
    expect(docs()).toEqual({ ...server, disabled: true });
    const { serverUrl: _old, ...rest } = server;
    await put("antigravity", { transport: "http", command: "", url: "https://example.com/v2", changed: ["url"] });
    expect(docs()).toEqual({ ...rest, url: "https://example.com/v2", disabled: true });
    await put("antigravity", { enabled: false, changed: ["transport", "command", "url"] });
    expect(docs()).toEqual({ command: "node", disabledTools: ["x"], disabled: true });
    await put("antigravity", { cwd: "/work", enabled: false, changed: ["cwd"] });
    expect(await listed()).toMatchObject({ type: "stdio", command: "node", cwd: "/work" });
  });

  it("프로젝트 설정 파일에 적힌 Codex·Grok 서버를 고치려다 이름이 같은 사용자 서버를 건드리지 않는다", async () => {
    for (const provider of ["codex", "grok"] as const) {
      expect((await send("POST", "", { provider, projectId, name: "docs", transport: "stdio", command: "node", env: { TOKEN: "kept" } })).status).toBe(201);
      const folder = path.join(home, "project", `.${provider}`);
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "config.toml"), '[mcp_servers.docs]\ncommand = "deno"\n');
      const before = read(provider);
      const url = `/${provider}/project/docs`;
      const refused = [await send("PUT", url, { projectId, transport: "stdio", command: "bun" }), await send("POST", `${url}/toggle`, { projectId, enabled: false }), await send("DELETE", `${url}?projectId=${projectId}`)];
      expect(refused.map((response) => response.status)).toEqual([400, 400, 400]);
      expect([read(provider), Object.values(secrets(provider))]).toEqual([before, ["kept"]]);
    }
    const { items } = await (await fetch(`${base.replace(/mcp$/, "catalog")}?projectId=${projectId}&kinds=mcp`)).json() as { items: Array<{ id: string; scope: string; details: { readOnly?: boolean } }> };
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
    expect(items.map((item) => [item.scope, item.details.readOnly === true])).toEqual([["user", false], ["project", true], ["user", false], ["project", true]]);
  });
});
