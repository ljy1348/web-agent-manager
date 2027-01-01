import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { bridgeCommand } from "../src/server/services/runtime-files";
import { isWindowsScript, resolveCommand, resolvePtyCommand, tomlArg } from "../src/server/core/windows-command";

describe("Windows 스크립트형 CLI 실행 (#143)", () => {
  it("Linux·macOS와 Windows .exe는 그대로 실행한다", () => {
    expect(resolveCommand("/usr/bin/codex", ["app-server"], "linux")).toEqual({ command: "/usr/bin/codex", args: ["app-server"], verbatim: false });
    expect(resolveCommand("C:\\Tools\\codex.exe", ["app-server"], "win32")).toEqual({ command: "C:\\Tools\\codex.exe", args: ["app-server"], verbatim: false });
  });

  it("Windows .cmd·.bat은 cmd.exe로 감싸고 공백·따옴표 인자만 따옴표 처리한다", () => {
    const resolved = resolveCommand("C:\\Users\\my name\\AppData\\Roaming\\npm\\codex.cmd", ["mcp", "add", "web-agent-manager", "--env", "SOCK=\\\\.\\pipe\\wam-1", "--", "node", "C:\\Program Files\\wam\\agent.js"], "win32", "C:\\Windows\\system32\\cmd.exe");
    expect(resolved.command).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(resolved.verbatim).toBe(true);
    expect(resolved.args).toEqual(["/d", "/s", "/c", "\"\"C:\\Users\\my name\\AppData\\Roaming\\npm\\codex.cmd\" mcp add web-agent-manager --env SOCK=\\\\.\\pipe\\wam-1 -- node \"C:\\Program Files\\wam\\agent.js\"\""]);
    expect(isWindowsScript("claude.CMD")).toBe(true);
    expect(isWindowsScript("gh.exe")).toBe(false);
  });

  it("로그인 터미널(node-pty)에는 명령줄 문자열을 넘긴다", () => {
    expect(resolvePtyCommand("C:\\npm\\claude.cmd", ["auth", "login", "--claudeai"], "win32", "cmd.exe")).toEqual({ file: "cmd.exe", args: "/d /s /c \"\"C:\\npm\\claude.cmd\" auth login --claudeai\"" });
    expect(resolvePtyCommand("/usr/bin/claude", ["auth", "login"], "linux")).toEqual({ file: "/usr/bin/claude", args: ["auth", "login"] });
  });

  // Codex 훅 설정처럼 따옴표가 든 인자가 깨져 Windows에서 CLI가 켜지자마자 꺼졌다(#246).
  const tricky = ["hooks.Stop=[{hooks=[{type='command',command='''& 'C:\\Program Files\\node.exe' 'a b''''}]}]", String.raw`hooks.Stop=[{hooks=[{type="command",command="& 'C:\\Program Files\\node.exe' \"a b\""}]}]`, "100% & <끝> | ^", String.raw`C:\폴더 이름\ `.trimEnd(), "", "(괄호) 'x'"];

  it("따옴표와 특수 문자는 두 번 막아 넘긴다", () => {
    const { args } = resolveCommand("C:\\npm\\codex.cmd", ["-c", 'a="b c"'], "win32", "cmd.exe");
    expect(args.at(-1)).toBe(String.raw`""C:\npm\codex.cmd" -c ^^^"a=\^^^"b^^^ c\^^^"^^^""`);
  });

  // cmd가 명령줄을 한 번 읽을 때 하는 일. 따옴표 밖의 ^는 다음 글자를 살리고, &는 명령을 끊는다.
  const cmdPass = (line: string): string => {
    let quoted = false; let out = "";
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index];
      if (char === '"') quoted = !quoted;
      else if (!quoted && char === "^") { index += 1; out += line[index] ?? ""; continue; }
      else if (!quoted && /[&|<>]/.test(char)) return out;
      out += char;
    }
    return out;
  };

  // npm의 codex.cmd를 다른 도구가 한 번 더 감싸면 훅 설정의 &에서 잘려 Codex가 켜지자마자 꺼졌다(#314).
  it("Codex 설정은 cmd를 몇 번 거쳐도 잘리지 않는다", () => {
    vi.stubEnv("NODE_ENV", "production");
    const command = bridgeCommand({ rootDir: "C:\\Program Files\\R&D (O'Brien)" } as AppConfig, "hook-event-bridge", ["http://127.0.0.1:1/x"], "powershell");
    vi.unstubAllEnvs();
    expect(command).toMatch(/^& '.*O''Brien/);
    for (const value of [`hooks.Stop=[{hooks=[{type='command',command=${tomlArg(command)},timeout=10}]}]`, `model_reasoning_effort=${tomlArg("high")}`]) {
      const { args } = resolveCommand("C:\\npm\\codex.cmd", ["-c", value], "win32", "cmd.exe");
      let line = args.at(-1)!.slice(1, -1);
      for (let depth = 1; depth <= 4; depth += 1) {
        line = cmdPass(line);
        expect(line).toBe(`"C:\\npm\\codex.cmd" -c "${value}"`);
      }
    }
  });

  it("작은따옴표로 적을 수 없는 값만 큰따옴표를 쓴다", () => {
    expect(["high", "it's", "a\nb"].map(tomlArg)).toEqual(["'high'", `'''it's'''`, JSON.stringify("a\nb")]);
  });

  it.runIf(process.platform === "win32")("Windows에서 .cmd를 거쳐도 인자가 그대로 도착한다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-cmd-"));
    try {
      fs.writeFileSync(path.join(dir, "show.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
      fs.writeFileSync(path.join(dir, "show.cmd"), `@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "${process.execPath}" "%~dp0show.js" %*\r\n`);
      const run = resolveCommand(path.join(dir, "show.cmd"), tricky);
      expect(JSON.parse(spawnSync(run.command, run.args, { encoding: "utf8", windowsVerbatimArguments: run.verbatim }).stdout)).toEqual(tricky);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("인자 속 줄바꿈이 cmd.exe의 다른 명령이 되지 않는다", () => {
    const { args } = resolvePtyCommand("C:\\npm\\grok.cmd", ["--rules", "# 규칙\r\ncalc.exe\n&whoami", "--model", "m"], "win32", "cmd.exe");
    expect(String(args)).not.toMatch(/[\r\n]/); expect(String(args)).toContain("--model m");
    expect(resolvePtyCommand("C:\\grok.exe", ["a\nb"], "win32").args).toEqual(["a\nb"]);
    expect(() => resolvePtyCommand("C:\\npm\\grok.cmd", ["a\0b"], "win32")).toThrow("쓸 수 없는 문자");
  });
});
