import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// 빌드한 서버를 빈 임시 폴더에서 실제로 켜 본다. 소스로만 도는 테스트는 빌드 뒤에만 나는 오류를 못 잡는다(#198).
const root = process.cwd();
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "wam-built-"));
for (const name of ["data", "home", "cwd"]) fs.mkdirSync(path.join(temporary, name), { mode: 0o700 });
for (const name of ["dist", "node_modules", "package.json", "skills"]) fs.symlinkSync(path.join(root, name), path.join(temporary, "cwd", name));

// 비어 있는 포트 하나를 고른다.
const port = await new Promise((resolve, reject) => {
  const probe = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
});
let output = "";
let exited = null;
const child = spawn(process.execPath, ["dist/server/src/server/index.js"], {
  cwd: path.join(temporary, "cwd"),
  env: {
    PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", HOME: path.join(temporary, "home"), TMUX_TMPDIR: temporary,
    WEB_AGENT_MANAGER_PORT: String(port), WEB_AGENT_MANAGER_HOST: "127.0.0.1", WEB_AGENT_MANAGER_DATA_DIR: path.join(temporary, "data"),
  },
});
for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
const closed = new Promise((resolve) => child.once("exit", (code) => { exited = code ?? 1; resolve(); }));

let healthy = false;
for (let attempt = 0; attempt < 120 && !healthy && exited === null; attempt += 1) {
  healthy = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false);
  if (!healthy) await new Promise((resolve) => setTimeout(resolve, 250));
}
// 켜진 직후의 뒤쪽 작업에서 죽지 않는지도 잠깐 본다.
if (healthy) await new Promise((resolve) => setTimeout(resolve, 2_000));
const passed = healthy && exited === null;
if (exited === null) { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 5_000).unref(); }
await closed;
fs.rmSync(temporary, { recursive: true, force: true });
if (!passed) {
  console.error(`빌드한 서버가 켜지지 않습니다.\n${output.slice(-3_000)}`);
  process.exit(1);
}
console.log("빌드한 서버 실행 검사 통과");
