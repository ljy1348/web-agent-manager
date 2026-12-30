import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { agentSocketPath, isNamedPipe } from "../src/server/core/agent-socket";

// 빌드한 서버를 임시 폴더에서 켜고, 시험 계정으로 실제 화면과 브라우저를 처음부터 끝까지 써 본다(#371).
// 이 컴퓨터 안에서만 열린다. 사용: npx tsx scripts/check-test-access.ts <시험 파일> [device-test 선택지…]
const PASSWORD = crypto.randomBytes(18).toString("base64url");

async function main(): Promise<number> {
  const [scenario, ...options] = process.argv.slice(2);
  const root = process.cwd(); const temporary = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "wam-access-"));
  for (const name of ["data", "home"]) fs.mkdirSync(path.join(temporary, name), { mode: 0o700 });
  const port = await new Promise<number>((resolve, reject) => { const probe = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port: free } = probe.address() as net.AddressInfo; probe.close(() => resolve(free)); }); });
  const base = `http://127.0.0.1:${port}`; let output = "";
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", HOME: path.join(temporary, "home"), USERPROFILE: path.join(temporary, "home"), TMUX_TMPDIR: temporary, WEB_AGENT_MANAGER_PORT: String(port), WEB_AGENT_MANAGER_HOST: "127.0.0.1", WEB_AGENT_MANAGER_DATA_DIR: path.join(temporary, "data"), WEB_AGENT_MANAGER_PROJECTS_DIR: path.join(temporary, "projects"), WEB_AGENT_MANAGER_UPDATE_CHECK: "0" };
  const server = spawn(process.execPath, ["dist/server/src/server/index.js"], { cwd: root, env });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { output += chunk; });
  try {
    for (let attempt = 0; attempt < 160 && !await fetch(`${base}/health`).then((reply) => reply.ok, () => false); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 250));
    const post = async (url: string, body: unknown, headers: Record<string, string> = {}, method = "POST"): Promise<Response> => {
      const reply = await fetch(`${base}/api${url}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      if (!reply.ok) throw new Error(`${url} ${reply.status} ${await reply.text()}`);
      return reply;
    };
    // 화면에 나온 설정 코드로 첫 관리자를 만들고, 관리자로서 시험 접속을 켠다.
    const setupCode = /설정 코드[^A-Za-z0-9]*([A-Za-z0-9-]{4,})/.exec(output)?.[1];
    output = "";
    await post("/auth/setup", { setupCode, username: "check-admin", password: PASSWORD });
    const login = await post("/auth/login", { username: "check-admin", password: PASSWORD });
    const cookie = login.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
    const { csrfToken } = await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json() as { csrfToken: string };
    await post("/admin/test-access", { enabled: true }, { cookie, "x-csrf-token": csrfToken }, "PUT");
    // 도구를 부를 채팅. CLI를 켜지 않고 기록만 둔다.
    const database = new Database(path.join(temporary, "data", "web-agent-manager.sqlite")); const folder = path.join(temporary, "projects", "caller"); fs.mkdirSync(folder, { recursive: true });
    const project = Number(database.prepare("INSERT INTO projects(name, path) VALUES ('caller', ?)").run(folder).lastInsertRowid);
    const chat = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (?, 'claude', 'caller', 'stopped', 'caller')").run(project).lastInsertRowid);
    const ref = `${chat}.${crypto.randomBytes(32).toString("base64url")}`; database.prepare("UPDATE chats SET caller_ref_hash = ? WHERE id = ?").run(crypto.createHash("sha256").update(ref).digest("hex"), chat); database.close();
    // 전용 브라우저를 받지 않고 이 컴퓨터의 크롬으로 확인한다.
    await post(`/chats/${chat}/browser/app`, { useInstalled: true }, { cookie, "x-csrf-token": csrfToken });
    const bridge = agentSocketPath(path.join(temporary, "data"));
    if (!isNamedPipe(bridge) && !fs.existsSync(bridge)) throw new Error("임시 서버의 에이전트 연결을 찾지 못했습니다.");
    const call = (method: string, params: Record<string, unknown>): Promise<string> => new Promise((resolve) => {
      execFile(process.execPath, ["dist/server/scripts/web-agent-manager-agent.js", "call", method, JSON.stringify(params)], { cwd: root, env: { ...env, WEB_AGENT_MANAGER_BRIDGE_SOCKET: bridge, WEB_AGENT_MANAGER_CHAT_ID: String(chat), WEB_AGENT_MANAGER_CHAT_REF: ref } }, (error, stdout, stderr) => resolve(error ? `오류: ${stderr}${stdout}` : stdout));
    });
    const client = spawn(process.execPath, [path.join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/device-test.ts", base, scenario, ...options], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
    client.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      const verifier = /지문: ([0-9a-f]{64})/.exec(String(chunk))?.[1];
      if (verifier) void call("tests.access", { action: "create", verifier }).then((made) => console.log("[만듦]", made.trim()));
    });
    const code = await new Promise<number>((resolve) => client.once("exit", (value) => resolve(value ?? 1)));
    const after = new Database(path.join(temporary, "data", "web-agent-manager.sqlite"), { readonly: true });
    const left = after.prepare("SELECT (SELECT COUNT(*) FROM users WHERE access_scope = 'test_only') AS users, (SELECT COUNT(*) FROM projects WHERE active = 2) AS projects, (SELECT COUNT(*) FROM audit_logs WHERE action = 'test_access.cleaned') AS cleaned").get() as { users: number; projects: number; cleaned: number };
    const profiles = fs.readdirSync(path.join(temporary, "data", "browser-profiles")).filter((name) => fs.existsSync(path.join(temporary, "data", "browser-profiles", name)));
    console.log("[기록]", after.prepare("SELECT action, details FROM audit_logs WHERE action LIKE 'test_access.%'").all()); after.close();
    console.log("[남은 것]", left, profiles);
    const clean = !left.users && !left.projects && left.cleaned === 1 && !profiles.length;
    if (code || !clean) console.error(output.slice(-4_000));
    return code || (clean ? 0 : 1);
  } catch (error) { console.error(error, output.slice(-4_000)); return 1; }
  finally { server.kill("SIGTERM"); await new Promise((resolve) => { if (server.exitCode !== null) resolve(null); else server.once("exit", resolve); setTimeout(resolve, 5_000).unref(); }); fs.rmSync(temporary, { recursive: true, force: true }); }
}
void main().then((code) => { process.exitCode = code; });
