import { describe, expect, it } from "vitest";
import { changeTomlServer, readTomlMcpServers, removeTomlServerBlock, type TomlMcpServer } from "../src/server/services/toml-mcp";

const setTomlServerEnabled = (text: string, name: string, enabled: boolean): string => changeTomlServer(text, name, { enabled }, "codex");

// 실제 `grok mcp add -e ... --header ...`가 남긴 형식(따옴표 없는 이름 + 서브테이블). 우리 자동 연동이
// 정확히 이 파일을 만들기 때문에, 여기서 깨지면 도구 카탈로그에 유령 서버가 올라온다.
const GROK_CONFIG = `[mcp_servers.web-agent-manager]
command = "/usr/bin/node"
args = [
    "/home/ubuntu/myagent/dist/server/scripts/web-agent-manager-agent.js",
    "--mcp",
]
enabled = true

[mcp_servers.web-agent-manager.env]
WEB_AGENT_MANAGER_BRIDGE_SOCKET = "/tmp/wam.sock"

[mcp_servers.remote-api]
url = "https://example.com/mcp"
enabled = true

[mcp_servers.remote-api.headers]
Authorization = "Bearer T"
`;

// WAM이 직접 쓰는 형식(따옴표 있는 이름 + inline 표기, Codex는 http_headers).
const WAM_CONFIG = `[mcp_servers."web-agent-manager"]
command = "node"
args = ["agent.js", "--mcp"]
env = { A = "b" }
http_headers = { Authorization = "Bearer T" }
`;

describe("MCP config.toml 파싱", () => {
  it("따옴표 없는 이름의 env·headers 서브테이블을 별개 서버로 오인하지 않는다", () => {
    const servers = readTomlMcpServers(GROK_CONFIG);
    expect(servers.map((server) => server.name)).toEqual(["web-agent-manager", "remote-api"]);
    expect(servers[0].env).toEqual({ WEB_AGENT_MANAGER_BRIDGE_SOCKET: "/tmp/wam.sock" });
    expect(servers[0].command).toBe("/usr/bin/node");
    // CLI는 긴 명령의 args를 여러 줄로 쓴다. 한 줄만 읽으면 args가 비고, 그 상태로 도구 화면에서
    // 저장·토글하면 블록을 다시 쓰면서 실행 인자가 사라진다.
    expect(servers[0].args).toEqual(["/home/ubuntu/myagent/dist/server/scripts/web-agent-manager-agent.js", "--mcp"]);
    expect(servers[1].headers).toEqual({ Authorization: "Bearer T" });
  });

  it("따옴표 있는 이름과 inline env·http_headers도 같은 구조로 읽는다", () => {
    const servers = readTomlMcpServers(WAM_CONFIG);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: "web-agent-manager", args: ["agent.js", "--mcp"], env: { A: "b" }, headers: { Authorization: "Bearer T" } });
  });

  it("이름에 점이 있어도 서브테이블 접미사와 구분한다", () => {
    const servers = readTomlMcpServers(`[mcp_servers."foo.bar"]\ncommand = "node"\n\n[mcp_servers."foo.bar".env]\nA = "b"\n\n[mcp_servers.env]\ncommand = "x"\n`);
    expect(servers.map((server) => server.name)).toEqual(["foo.bar", "env"]);
    expect(servers[0].env).toEqual({ A: "b" });
  });

  it("서버를 지우면 그 서버의 서브테이블까지 함께 사라지고 다른 서버는 남는다", () => {
    const remaining = removeTomlServerBlock(GROK_CONFIG, "web-agent-manager");
    expect(remaining).not.toContain("web-agent-manager");
    expect(readTomlMcpServers(remaining).map((server) => server.name)).toEqual(["remote-api"]);
    expect(readTomlMcpServers(remaining)[0].headers).toEqual({ Authorization: "Bearer T" });
  });
});

// 사람이 손으로 고친 설정. 모르는 항목, 주석, 하위 표, 빈칸이 섞여 있다.
const HAND_WRITTEN = `# 내 설정
model = "gpt-5.5"

[mcp_servers.docs]   # 문서 검색
command = 'C:\\Tools\\docs.exe'
args = ["--path", 'C:\\Users\\me\\문서', "a, b", "say \\"hi\\""] # 인자
startup_timeout_sec = 30
enabled_tools = ["search", "read"]
env = { ROOT = "C:\\\\data", TOKEN_NAME = "a,b=\\"c\\"" }

[mcp_servers.docs.tools.search]
approval_mode = "approve"

# 다른 서버
[mcp_servers."other.one"]
url   =   "https://example.com/mcp"

[projects."/work/shop"]
trust_level = "trusted"
`;
const docs = (text: string): TomlMcpServer => readTomlMcpServers(text).find((server) => server.name === "docs")!;

describe("MCP 설정을 고쳐도 모르는 항목을 지우지 않는다 (#399)", () => {
  it("역슬래시, 쉼표, 따옴표가 든 값을 그대로 읽고, 다시 저장해도 한 글자도 바뀌지 않는다", () => {
    expect(docs(HAND_WRITTEN)).toEqual({
      name: "docs", command: "C:\\Tools\\docs.exe", args: ["--path", "C:\\Users\\me\\문서", "a, b", "say \"hi\""],
      env: { ROOT: "C:\\data", TOKEN_NAME: "a,b=\"c\"" },
    });
    let text = HAND_WRITTEN;
    for (let turn = 0; turn < 3; turn += 1) text = changeTomlServer(text, "docs", docs(text), "codex");
    expect(text).toBe(HAND_WRITTEN);
  });

  it("끄고 켜면 enabled 한 줄만 바뀐다", () => {
    const off = setTomlServerEnabled(HAND_WRITTEN, "docs", false);
    expect(off.split("\n").filter((line) => !HAND_WRITTEN.split("\n").includes(line))).toEqual(["enabled = false"]);
    expect(off.replace("enabled = false\n", "")).toBe(HAND_WRITTEN);
    expect(docs(off).enabled).toBe(false);
    expect(setTomlServerEnabled(off, "docs", true)).toBe(off.replace("enabled = false", "enabled = true"));
    expect(setTomlServerEnabled(HAND_WRITTEN, "docs", true)).toBe(HAND_WRITTEN);
  });

  it("값을 고치면 그 값만 바뀌고 주석과 하위 표와 다른 블록이 남는다", () => {
    const next = changeTomlServer(HAND_WRITTEN, "docs", { args: ["--path", "D:\\새 폴더"], cwd: "/work" }, "codex");
    expect(docs(next)).toMatchObject({ args: ["--path", "D:\\새 폴더"], cwd: "/work", env: { ROOT: "C:\\data" } });
    const changed = next.split("\n").filter((line) => !HAND_WRITTEN.split("\n").includes(line));
    expect(changed).toEqual(["args = [\"--path\", \"D:\\\\새 폴더\"] # 인자", "cwd = \"/work\""]);
  });

  it("연결 방식을 바꾸면 앞 방식의 항목만 지운다", () => {
    const next = changeTomlServer(HAND_WRITTEN, "docs", { remote: true, url: "https://docs.example/mcp", headers: { "X-Key": "v" } }, "codex");
    expect(docs(next)).toEqual({ name: "docs", url: "https://docs.example/mcp", headers: { "X-Key": "v" } });
    expect(next).toContain("startup_timeout_sec = 30");
    expect(next).toContain("[mcp_servers.docs.tools.search]");
  });

  it("지우면 그 서버와 하위 표만 없어진다", () => {
    const next = removeTomlServerBlock(HAND_WRITTEN, "docs");
    expect(next).toBe(HAND_WRITTEN.slice(0, HAND_WRITTEN.indexOf("[mcp_servers.docs]")) + HAND_WRITTEN.slice(HAND_WRITTEN.indexOf("# 다른 서버")));
  });

  it("윈도우 줄바꿈과 점으로 이은 이름, { }로 적은 서버도 그 방식대로 고친다", () => {
    const crlf = HAND_WRITTEN.replaceAll("\n", "\r\n");
    const off = setTomlServerEnabled(crlf, "docs", false);
    expect(off.replace("enabled = false\r\n", "")).toBe(crlf);
    expect(off.replaceAll("\r\n", "")).not.toContain("\n");
    for (const text of ["mcp_servers.docs.command = \"node\"\nmodel = \"x\"\n", "[mcp_servers]\ndocs = { command = \"node\", tool_timeout_sec = 5 }\n", "[mcp_servers.docs]\ncommand = \"node\""]) {
      const next = setTomlServerEnabled(text, "docs", false);
      expect(readTomlMcpServers(next)).toEqual([{ name: "docs", command: "node", enabled: false }]);
      expect(readTomlMcpServers(removeTomlServerBlock(next, "docs"))).toEqual([]);
    }
  });

  it("읽지 못하는 줄이 있으면 바꾸지 않고 알린다", () => {
    const broken = `${HAND_WRITTEN}\n[mcp_servers.bad]\nargs = ["닫지 않음\n`;
    expect(docs(broken).command).toBe("C:\\Tools\\docs.exe");
    for (const change of [() => setTomlServerEnabled(broken, "docs", false), () => removeTomlServerBlock(broken, "docs"), () => changeTomlServer(broken, "docs", { command: "x" }, "codex")]) expect(change).toThrow("읽지 못하는 줄");
  });

  it("새 서버는 파일 끝에 더하고 공급자마다 맞는 헤더 이름을 쓴다", () => {
    const server = { url: "https://r.example", headers: { "X-A": "1" } };
    expect(changeTomlServer("a = 1", "remote", server, "codex")).toBe("a = 1\n\n[mcp_servers.\"remote\"]\nurl = \"https://r.example\"\nhttp_headers = { X-A = \"1\" }\n");
    expect(changeTomlServer("", "remote", server, "grok")).toContain("\nheaders = { X-A = \"1\" }");
  });

  it("따옴표 없는 글과 배열 안의 겹친 이름처럼 CLI가 거부할 파일은 고치지 않는다", () => {
    for (const line of ["command = node", "startup_timeout_sec = 30s", "enabled = yes", "count = 01", "rules = [{ a = 1, a = 2 }]", "rules = [[{ b = { a = 1, a = 2 } }]]"]) {
      expect(() => changeTomlServer(`[mcp_servers.docs]\nurl = "https://a.example"\n${line}\n`, "docs", { cwd: "/b" }, "codex"), line).toThrow("읽지 못하는 줄");
    }
    const valid = ["1_000", "-0", "+1.5e-3", "6.02E23", "inf", "-nan", "0xDEAD_beef", "0o755", "0b1010", "1979-05-27", "1979-05-27T07:32:00Z", "1979-05-27 07:32:00.5+09:00", "07:32:00", "true", "[{ a = 1 }, { a = 2 }]"];
    const text = `[mcp_servers.docs]\ncommand = "node"\n${valid.map((value, index) => `k${index} = ${value}\n`).join("")}`;
    expect(changeTomlServer(text, "docs", { cwd: "/b" }, "codex")).toBe(`${text}cwd = "/b"\n`);
  });

  it("비밀값을 지우거나 바꾸면 빈 표와 다른 공급자의 이름으로 적힌 것까지 함께 바뀐다", () => {
    const server = '[mcp_servers.docs]\ncommand = "node"\n';
    for (const env of ["env = {}\n", "env = { A = \"old\" }\nenv_vars = [\"B\"]\n", "\n[mcp_servers.docs.env]\n", "\n[[mcp_servers.docs.env_vars]]\nname = \"B\"\n"]) expect(changeTomlServer(server + env, "docs", { env: null }, "codex").trim(), env).toBe(server.trim());
    const remote = '[mcp_servers.docs]\nurl = "https://a.example"\n';
    expect(changeTomlServer(`${remote}headers = { A = "1" }\n`, "docs", { headers: { A: "1" } }, "codex")).toBe(`${remote}http_headers = { A = "1" }\n`);
    expect(changeTomlServer(`${remote}http_headers = { A = "1" }\n`, "docs", { headers: { A: "1" } }, "grok")).toBe(`${remote}headers = { A = "1" }\n`);
    // 연결 방식을 정한 저장은 앞 방식의 항목을 어떤 모양으로 적었든 지운다.
    const mixed = `${server}[mcp_servers.docs.env]\nA = "old"\n`;
    for (const provider of ["codex", "grok"] as const) expect(changeTomlServer(mixed, "docs", { remote: true, url: "https://a.example" }, provider).trim()).toBe(remote.trim());
    expect(changeTomlServer(`${remote}bearer_token_env_var = "T"\noauth = { client_id = "x" }\nstartup_timeout_sec = 3\n`, "docs", { remote: false, command: "node" }, "codex")).not.toMatch(/bearer|oauth|url/);
  });

  it("CLI가 거부할 겹친 표가 있는 파일은 고치지 않는다", () => {
    for (const text of [`${WAM_CONFIG}\n${WAM_CONFIG}`, "mcp_servers.docs.command = \"node\"\n\n[mcp_servers.docs]\ncwd = \"/a\"\n", "mcp_servers = { }\n\n[mcp_servers.docs]\ncommand = \"node\"\n"]) expect(() => changeTomlServer(text, "docs", { cwd: "/b" }, "codex")).toThrow("바꾸지 않았습니다");
  });
});
