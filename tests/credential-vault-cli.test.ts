import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changedJsonServer } from "../src/server/services/mcp-change";
import { changeTomlServer, setTomlServerEnabled, tomlServerBlock } from "../src/server/services/toml-mcp";

const roots: string[] = [];
const secret = "wam-real-cli-secret-must-not-print";

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function temporaryRoot(provider: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wam-vault-${provider}-cli-`));
  roots.push(root);
  return root;
}

function installed(command: string): boolean {
  return spawnSync(command, ["--version"], { stdio: "ignore", timeout: 5_000 }).status === 0;
}

function output(result: ReturnType<typeof spawnSync>): string {
  return `${String(result.stdout ?? "")}\n${String(result.stderr ?? "")}`;
}

describe("설치된 공급자 CLI의 vault 참조 실사용 smoke", () => {
  it.skipIf(!installed("codex"))("Codex가 env_vars/env_http_headers 설정을 실제로 파싱하고 원문을 출력하지 않는다", () => {
    const root = temporaryRoot("codex");
    fs.writeFileSync(path.join(root, "config.toml"), `${tomlServerBlock({
      name: "vault-stdio",
      command: "/bin/true",
      envVars: ["VAULT_TOKEN"],
    }, "codex")}\n\n${tomlServerBlock({
      name: "vault-http",
      url: "https://example.com/mcp",
      envHttpHeaders: { Authorization: "WAM_VAULT_HEADER" },
    }, "codex")}\n`, { mode: 0o600 });
    const result = spawnSync("codex", ["mcp", "get", "vault-stdio", "--json"], {
      env: { ...process.env, CODEX_HOME: root, VAULT_TOKEN: secret, WAM_VAULT_HEADER: `Bearer ${secret}` },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, output(result)).toBe(0);
    expect(output(result)).toContain("vault-stdio");
    expect(output(result)).not.toContain(secret);
    const httpResult = spawnSync("codex", ["mcp", "get", "vault-http", "--json"], {
      env: { ...process.env, CODEX_HOME: root, VAULT_TOKEN: secret, WAM_VAULT_HEADER: `Bearer ${secret}` },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(httpResult.status, output(httpResult)).toBe(0);
    expect(output(httpResult)).not.toContain(secret);
  });

  it.skipIf(!installed("claude"))("Claude가 .mcp.json ${VAR} 참조를 실제로 읽고 원문을 출력하지 않는다", () => {
    const root = temporaryRoot("claude");
    const project = path.join(root, "project");
    const configDir = path.join(root, "config");
    fs.mkdirSync(project);
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: {
      "vault-test": { type: "stdio", command: "/bin/true", env: { VAULT_TOKEN: "\${VAULT_TOKEN}" } },
    } }, null, 2)}\n`, { mode: 0o600 });
    const result = spawnSync("claude", ["mcp", "get", "vault-test"], {
      cwd: project,
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, VAULT_TOKEN: secret },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, output(result)).toBe(0);
    expect(output(result)).toContain("vault-test");
    expect(output(result)).not.toContain(secret);
  });

  it.skipIf(!installed("grok"))("Grok이 config.toml ${VAR} 참조를 실제로 읽되 WAM 상태 조회에는 원문 환경을 주입하지 않는다", () => {
    const root = temporaryRoot("grok");
    fs.writeFileSync(path.join(root, "config.toml"), `${tomlServerBlock({
      name: "vault-test",
      command: "/bin/true",
      env: { VAULT_TOKEN: "\${VAULT_TOKEN}" },
    }, "grok")}\n`, { mode: 0o600 });
    const environment: NodeJS.ProcessEnv = { ...process.env, GROK_HOME: root };
    delete environment.VAULT_TOKEN;
    const result = spawnSync("grok", ["mcp", "list", "--json"], {
      env: environment,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, output(result)).toBe(0);
    expect(output(result)).toContain("vault-test");
    expect(output(result)).not.toContain(secret);
  });
});

// 우리 파서로만 다시 읽으면 우리가 잘못 아는 문법을 놓친다. 고친 파일을 실제 CLI가 읽는지 본다(#399).
const INLINE = 'mcp_servers = { old = { command = "/bin/true" } }\n';
const written = (headers: string): string => `# 내 설정
[mcp_servers.docs] # 문서
command = '/bin/true'
startup_timeout_sec = 30

[mcp_servers.docs.env]
ROOT = "C:\\\\data"

[mcp_servers.web]
url = "https://example.com/mcp"
${headers} = { X-Team = "a" }
`;

// 값 고치기, 끄기, 방식 바꾸기, 새로 더하기를 차례로 한 파일을 만든다.
function edited(provider: "codex" | "grok"): string {
  let text = changeTomlServer(written(provider === "grok" ? "headers" : "http_headers"), "docs", { args: ["a b", 'say "hi"'], cwd: "/tmp" }, provider);
  text = changeTomlServer(text, "web", { url: "https://example.com/v2" }, provider);
  text = setTomlServerEnabled(text, "web", false);
  text = changeTomlServer(text, "new.one", { command: "/bin/true", env: { KEY: "v" } }, provider);
  return changeTomlServer(changeTomlServer(text, "moved", { command: "/bin/true", args: ["x"] }, provider), "moved", { remote: true, url: "https://example.com/moved" }, provider);
}

describe("도구 화면이 고친 MCP 설정을 설치된 CLI가 읽는다 (#399)", () => {
  it.skipIf(!installed("codex"))("Codex", () => {
    const root = temporaryRoot("codex");
    const get = (text: string, name: string) => {
      fs.writeFileSync(path.join(root, "config.toml"), text);
      const result = spawnSync("codex", ["mcp", "get", name, "--json"], { env: { ...process.env, CODEX_HOME: root }, encoding: "utf8", timeout: 20_000 });
      expect(result.status, output(result)).toBe(0);
      return JSON.parse(result.stdout);
    };
    const text = edited("codex");
    expect(get(text, "docs")).toMatchObject({ enabled: true, startup_timeout_sec: 30, transport: { type: "stdio", command: "/bin/true", args: ["a b", 'say "hi"'], cwd: "/tmp" } });
    expect(get(text, "web")).toMatchObject({ enabled: false, transport: { type: "streamable_http", url: "https://example.com/v2" } });
    expect(get(text, "new.one")).toMatchObject({ transport: { command: "/bin/true" } });
    expect(get(text, "moved")).toMatchObject({ transport: { url: "https://example.com/moved" } });
    for (const inline of [INLINE, "mcp_servers = { }\n"]) expect(get(changeTomlServer(inline, "docs", { command: "/bin/true", args: ["x"] }, "codex"), "docs")).toMatchObject({ transport: { args: ["x"] } });
  }, 60_000);

  it.skipIf(!installed("grok"))("Grok", () => {
    const root = temporaryRoot("grok");
    const list = (text: string): string => {
      fs.writeFileSync(path.join(root, "config.toml"), text);
      const result = spawnSync("grok", ["mcp", "list", "--json"], { env: { ...process.env, GROK_HOME: root }, encoding: "utf8", timeout: 20_000 });
      expect(result.status, output(result)).toBe(0);
      return result.stdout;
    };
    const all = list(edited("grok"));
    for (const name of ["docs", "web", "new.one", "moved", "https://example.com/v2"]) expect(all).toContain(name);
    expect(list(changeTomlServer(INLINE, "docs", { command: "/bin/true" }, "grok"))).toContain("docs");
  }, 60_000);

  it.skipIf(!installed("claude"))("Claude", () => {
    const root = temporaryRoot("claude");
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    const servers = { docs: changedJsonServer({ command: "/bin/true", timeout: 60000, env: { ROOT: "/data" } }, { cwd: "/tmp", args: ["a b"] }) };
    fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
    const result = spawnSync("claude", ["mcp", "get", "docs"], { cwd: project, env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, "config") }, encoding: "utf8", timeout: 20_000 });
    expect(result.status, output(result)).toBe(0);
    expect(output(result)).toContain("a b");
  }, 60_000);
});
