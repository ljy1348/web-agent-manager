import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exactTmuxTarget, startTmuxSession } from "../src/server/services/tmux-input";
import { WINDOWS } from "./support/platform";

// 실제 tmux로, 사용 중인 서버와 분리한 소켓에서 확인한다.
const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
let folder = "";
const names = ["secret first", "secret-next"];
const tmux = (...args: string[]): string => spawnSync("tmux", args, { encoding: "utf8" }).stdout;

beforeAll(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-tmux-")); delete process.env.TMUX; process.env.TMUX_TMPDIR = folder; });
afterAll(() => {
  for (const name of names) spawnSync("tmux", ["kill-session", "-t", `=${name}`], { stdio: "ignore" });
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(WINDOWS)("CLI를 띄우는 tmux 명령", () => {
  it("비밀값을 프로세스 목록과 tmux 서버 환경에 남기지 않고, 환경과 인자는 그대로 전한다", async () => {
    const odd = "~/a \"b\" 'c' $HOME ${HOME} \\n \\ #{pid} %if ; {\n\t둘째 줄 \u001b[0m 한글;";
    const long = "가나다".repeat(10_000); const out = path.join(folder, "out.json");
    const script = "require('fs').writeFileSync(process.argv[1], JSON.stringify([process.env.REF, process.env.OTHER, process.argv.slice(2), process.cwd()])); setTimeout(() => {}, 60000)";
    const start = (name: string, env: Record<string, string>, args: string[]) => startTmuxSession(name, { cols: 100, rows: 20, cwd: folder, env, command: process.execPath, args });
    expect(start(names[0], { REF: `secret-value ${odd}` }, ["-e", script, out, odd, "~", "", long, "끝;"])).toMatchObject({ status: 0 });
    // tmux 서버를 처음 띄운 명령은 서버가 살아 있는 동안 남는다.
    const server = tmux("display-message", "-p", "-t", exactTmuxTarget(names[0]), "#{pid}").trim(); expect(server).toMatch(/^\d+$/);
    const listed = spawnSync("ps", ["-ww", "-o", "args=", "-p", server], { encoding: "utf8" }).stdout; expect(listed).toContain("tmux"); expect(listed).not.toContain("secret-value");
    expect(tmux("show-environment", "-g")).not.toContain("secret-value");
    await expect.poll(() => fs.existsSync(out) && fs.readFileSync(out, "utf8").endsWith("]"), { timeout: 10_000 }).toBe(true);
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toEqual([`secret-value ${odd}`, null, [odd, "~", "", long, "끝;"], fs.realpathSync(folder)]);
    expect(start(names[1], { OTHER: "1" }, ["-e", script, path.join(folder, "next.json")])).toMatchObject({ status: 0 });
    await expect.poll(() => fs.existsSync(path.join(folder, "next.json")) && fs.readFileSync(path.join(folder, "next.json"), "utf8").slice(0, 10), { timeout: 10_000 }).toBe('[null,"1",');
    const again = start(names[1], {}, ["-e", ""]); expect(again.status).not.toBe(0); expect(again.stderr).toContain("duplicate session");
  });
});
