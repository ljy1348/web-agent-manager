import { spawn } from "node:child_process";
import http, { type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// 훅을 실제로 실행한다. 서버는 물어 올 때마다 잠시 뒤 연결을 끊는다.
async function run(script: string, args: string[], input: unknown, environment: Record<string, string> = {}) {
  const asked: IncomingHttpHeaders[] = [];
  const server = http.createServer((request) => { asked.push(request.headers); setTimeout(() => request.socket.destroy(), 1_000); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  const child = spawn(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), path.resolve("scripts", script), ...args.map((arg) => arg === "URL" ? url : arg)],
    { env: { ...process.env, WEB_AGENT_MANAGER_CHAT_REF: "1.x", WEB_AGENT_MANAGER_WORKSPACE: os.tmpdir(), ...Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, value === "URL" ? url : value])) } });
  let output = ""; child.stdout.on("data", (chunk) => { output += chunk; }); child.stdin.end(JSON.stringify(input));
  const startedAt = Date.now();
  await new Promise((resolve) => child.on("close", resolve)); server.closeAllConnections(); server.close();
  return { asked, output, seconds: (Date.now() - startedAt) / 1_000 };
}

describe("답을 기다리는 훅 (#432)", () => {
  // 36초까지 기다려 주는 CLI라면 훅은 30초 앞선 6초쯤에 스스로 끝내야 한다.
  it.concurrent("연결이 자꾸 끊겨도 처음 정한 기한을 늘리지 않고, CLI가 끊기 전에 막는다", async () => {
    const event = { cwd: os.tmpdir(), tool_name: "Read", tool_input: { file_path: path.join(os.homedir(), "..", "outside.txt") } };
    const { asked, output, seconds } = await run("tool-guard-bridge.ts", ["claude", "URL", "36"], event);
    expect(asked.length).toBeGreaterThan(1);
    expect(new Set(asked.map((headers) => headers["x-wam-hook-deadline"])).size).toBe(1);
    expect(Number(asked[0]["x-wam-hook-deadline"]) - Number(asked[0]["x-wam-hook-started"])).toBe(6_000);
    expect(output).toContain('"deny"'); expect(seconds).toBeLessThan(15);
  }, 40_000);

  it.concurrent("Codex 권한 훅은 답을 받지 못하면 아무것도 쓰지 않아 CLI가 직접 묻게 하고, Claude는 막는다", async () => {
    const input = { tool_name: "Bash", tool_input: { command: "ls" } };
    const [codex, claude] = await Promise.all([run("claude-permission-bridge.ts", ["URL", "34"], input), run("claude-permission-bridge.ts", ["34"], input, { WEB_AGENT_MANAGER_HOOK_URL: "URL" })]);
    expect(codex.asked[0]["x-wam-hook-deadline"]).toBeDefined(); expect(codex.output).toBe("");
    expect(claude.output).toContain('"deny"');
  }, 40_000);
});
