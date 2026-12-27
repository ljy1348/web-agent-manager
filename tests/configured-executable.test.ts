import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configuredExecutable, resolveExecutableCommand } from "../src/server/core/windows-command";
import { CodexAppServerClient } from "../src/server/providers/codex-app-server";
import { findExecutable } from "../src/server/services/agent-integration";
import { resolveTerminalExecutable } from "../src/server/services/direct-terminal";

let directory = "";
afterEach(() => { vi.unstubAllEnvs(); if (directory) fs.rmSync(directory, { recursive: true, force: true }); directory = ""; });

// PATH에 없는 폴더에 가짜 codex를 만든다. app-server로 실행되면 초기화 요청에 응답한다.
function installFakeCodex(): string {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-codex-path-"));
  const file = path.join(directory, "my-codex");
  fs.writeFileSync(file, `#!${process.execPath}
import { createInterface } from "node:readline";
if (process.argv[2] !== "app-server") process.exit(1);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined) console.log(JSON.stringify({ id: message.id, result: {} }));
});
`, { mode: 0o755 });
  return file;
}

describe("CODEX_CLI_PATH로 지정한 실행 파일 (#122)", () => {
  it("찾기와 실행이 모두 지정한 파일을 쓰고 다른 명령에는 영향을 주지 않는다", () => {
    const file = installFakeCodex();
    vi.stubEnv("CODEX_CLI_PATH", file);
    expect(findExecutable("codex")).toBe(file);
    expect(resolveExecutableCommand("codex", ["exec"], () => null, "linux").command).toBe(file);
    expect(resolveTerminalExecutable("codex", "darwin")).toBe(file);
    expect(resolveExecutableCommand("claude", [], () => null, "linux").command).toBe("claude");
    expect(configuredExecutable("claude")).toBeNull();
  });

  it("지정한 파일이 없으면 기존처럼 이름으로 실행한다", () => {
    vi.stubEnv("CODEX_CLI_PATH", "/없는/폴더/codex");
    expect(resolveExecutableCommand("codex", [], () => null, "linux").command).toBe("codex");
    expect(resolveTerminalExecutable("codex", "linux")).toBe("codex");
  });

  it.skipIf(process.platform === "win32")("PATH에 없는 codex로도 app-server에 연결한다", async () => {
    vi.stubEnv("CODEX_CLI_PATH", installFakeCodex());
    vi.stubEnv("PATH", "/없는/폴더");
    const client = await CodexAppServerClient.connect({ clientVersion: "0.0.0" } as never);
    client.close();
  });
});
