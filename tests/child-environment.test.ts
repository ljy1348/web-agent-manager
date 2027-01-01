import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childEnvironment, serverOnlyVariables } from "../src/server/core/child-environment";
import { CodexAppServerClient } from "../src/server/providers/codex-app-server";
import { killDirectTerminal, spawnDirectTerminal } from "../src/server/services/direct-terminal";
import { startTmuxSession } from "../src/server/services/tmux-input";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
// 서버만 쓰는 값과, CLI가 로그인·실행·통신에 쓰는 값
const SERVER = { NODE_ENV: "production", WEB_AGENT_MANAGER_ONE_TIME_CODE_SECRET: "s", MYAGENT_DATA_DIR: "/data", SLACK_BOT_TOKEN: "s", NTFY_TOPIC: "s" };
const KEPT = { VOLTA_HOME: "/volta", HTTPS_PROXY: "http://proxy:1", LC_TIME: "C", CLAUDE_CONFIG_DIR: "/claude", CODEX_HOME: "/codex", GROK_HOME: "/grok", ANTHROPIC_BASE_URL: "http://ai", NODE_OPTIONS: "--no-warnings" };
// 채팅에 일부러 넘기는 값. 서버의 환경에 다른 값이 있어도 이 값이 가야 한다.
const ADDED = { WEB_AGENT_MANAGER_CHAT_ID: "7", SLACK_USER_TOKEN: "MCP에 등록한 값" };
let folder = ""; let out = "";

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-env-")); out = path.join(folder, "env.json");
  for (const [name, value] of Object.entries({ ...SERVER, ...KEPT, WEB_AGENT_MANAGER_CHAT_ID: "1", SLACK_USER_TOKEN: "서버 값" })) vi.stubEnv(name, value);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

// 받은 환경변수를 파일로 남기고 잠시 떠 있는 프로그램
const WRITE = "const fs=require('fs');fs.writeFileSync(process.argv[1]+'.tmp',JSON.stringify(process.env));fs.renameSync(process.argv[1]+'.tmp',process.argv[1]);setTimeout(()=>{},60000)";
const received = async (): Promise<Record<string, string>> => {
  await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true), { timeout: 10_000, interval: 50 });
  return JSON.parse(fs.readFileSync(out, "utf8"));
};
const check = (env: Record<string, string>): void => {
  expect(env).toMatchObject({ ...KEPT, ...ADDED });
  expect(env.PATH ?? env.Path).toBeTruthy();
  for (const name of Object.keys(SERVER)) expect(env, name).not.toHaveProperty(name);
};

describe("띄우는 프로그램에 서버용 환경변수를 넘기지 않기 (#385)", () => {
  it("WAM 서버용 환경변수만 고른다", () => {
    expect(serverOnlyVariables(["PATH", "WEB_AGENT_MANAGER_ONE_TIME_CODE_SECRET", "NODE_ENV", "NODE_OPTIONS", "SLACK_BOT_TOKEN", "NODE_ENV", "MYAGENT_DATA_DIR"])).toEqual(["WEB_AGENT_MANAGER_ONE_TIME_CODE_SECRET", "NODE_ENV", "SLACK_BOT_TOKEN", "MYAGENT_DATA_DIR"]);
  });

  it("먼저 빼고 나서 더한다", () => {
    expect(childEnvironment({ WEB_AGENT_MANAGER_CHAT_ID: "7" }, { PATH: "/bin", HOME: "/home/a", NODE_ENV: "production", WEB_AGENT_MANAGER_CHAT_ID: "1", WEB_AGENT_MANAGER_PORT: "1" })).toEqual({ PATH: "/bin", HOME: "/home/a", WEB_AGENT_MANAGER_CHAT_ID: "7" });
  });

  it("직접 띄운 터미널", async () => {
    spawnDirectTerminal("wam-env-test", process.execPath, ["-e", WRITE, out], { cwd: folder, env: ADDED, cols: 80, rows: 24 });
    try { check(await received()); } finally { killDirectTerminal("wam-env-test"); }
  }, 20_000);

  it.skipIf(!hasTmux)("tmux 터미널. 예전 서버가 띄운 tmux에만 남은 값도 뺀다", async () => {
    // 쓰고 있는 tmux를 건드리지 않게 따로 켠다.
    vi.stubEnv("TMUX", undefined); vi.stubEnv("TMUX_TMPDIR", folder);
    const start = (name: string, args: string[]) => startTmuxSession(name, { cwd: folder, env: ADDED, cols: 80, rows: 24, command: process.execPath, args });
    try {
      expect(start("first", ["-e", "setTimeout(()=>{},60000)"])).toMatchObject({ status: 0 });
      expect(spawnSync("tmux", ["set-environment", "-g", "MYAGENT_OLD_SECRET", "s"]).status).toBe(0);
      expect(start("second", ["-e", WRITE, out])).toMatchObject({ status: 0 });
      const env = await received();
      check(env); expect(env).not.toHaveProperty("MYAGENT_OLD_SECRET");
    } finally { for (const name of ["first", "second"]) spawnSync("tmux", ["kill-session", "-t", `=${name}`], { stdio: "ignore" }); }
  }, 20_000);

  it.skipIf(process.platform === "win32")("app-server로 띄운 Codex", async () => {
    const file = path.join(folder, "my-codex");
    fs.writeFileSync(file, `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined) console.log(JSON.stringify({ id: message.id, result: {} }));
});
`, { mode: 0o755 });
    vi.stubEnv("CODEX_CLI_PATH", file);
    const client = await CodexAppServerClient.connect({ clientVersion: "0.0.0", environment: ADDED });
    try { check(await received()); } finally { client.close(); }
  }, 20_000);
});
