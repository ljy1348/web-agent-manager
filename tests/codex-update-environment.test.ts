import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/server/core/database";
import { codexStandaloneHome, codexUpdateCommand, codexUpdateEnvironment } from "../src/server/providers/codex";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { CliPromptAutomation } from "../src/server/services/cli-prompt-automation";
import { CliUpdateService } from "../src/server/services/cli-updates";
import { linkFolder } from "./support/can-link";

// 운영 서버 실측 구조(#198): 서버 HOME의 ~/.codex에는 8월 standalone(0.148.0)이, 다른 폴더에는 12월 standalone
// (0.177.3)이 있고 PATH의 codex 링크는 뒤쪽 설치본의 current를 가리킨다. 이 상태에서 codex update가
// "Could not detect the Codex installation method"로 실패했다.
const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// 임시 폴더에 standalone 설치본과 PATH 링크를 만든다.
function standaloneLayout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-codex-update-"));
  cleanup.push(root);
  const make = (home: string, version: string) => {
    const release = path.join(home, "packages/standalone/releases", `${version}-x86_64-unknown-linux-musl`);
    fs.mkdirSync(path.join(release, "bin"), { recursive: true });
    fs.writeFileSync(path.join(release, "bin/codex"), "#!/bin/sh\n", { mode: 0o755 });
    linkFolder(release, path.join(home, "packages/standalone/current"));
  };
  const serverHome = path.join(root, "server-home/.codex");
  const otherHome = path.join(root, "other-home/.codex");
  make(serverHome, "0.148.0");
  make(otherHome, "0.177.3");
  fs.mkdirSync(path.join(root, "bin"));
  // 윈도우에서는 PATH에 current 폴더가 바로 들어간다.
  const installed = path.join(otherHome, "packages/standalone/current/bin/codex");
  const pathLink = process.platform === "win32" ? installed : path.join(root, "bin/codex");
  if (pathLink !== installed) fs.symlinkSync(installed, pathLink);
  return { root, serverHome, otherHome, pathLink };
}

describe("Codex 업데이트 환경 (#198)", () => {
  it("standalone 바이너리 경로에서 설치 폴더를 꺼내고, 다른 설치 방식은 무시한다", () => {
    expect(codexStandaloneHome("/home/a/.codex/packages/standalone/releases/0.177.3-x86_64-unknown-linux-musl/bin/codex")).toBe("/home/a/.codex");
    expect(codexStandaloneHome("C:\\Users\\a\\.codex\\packages\\standalone\\releases\\0.177.3\\bin\\codex.exe")).toBe("C:/Users/a/.codex");
    expect(codexStandaloneHome("/usr/lib/node_modules/@openai/codex/bin/codex.js")).toBeNull();
  });

  it("PATH의 codex가 서버 기본 ~/.codex가 아닌 standalone 설치본이면 그 폴더를 CODEX_HOME으로 넘긴다", () => {
    const { serverHome, otherHome, pathLink } = standaloneLayout();
    expect(codexUpdateEnvironment(pathLink, {}, serverHome)).toEqual({ CODEX_HOME: fs.realpathSync(otherHome).replaceAll("\\", "/") });
  });

  it("설치 폴더가 기본 위치와 같거나, CODEX_HOME이 이미 있거나, codex가 없으면 환경을 바꾸지 않는다", () => {
    const { otherHome, pathLink } = standaloneLayout();
    expect(codexUpdateEnvironment(pathLink, {}, fs.realpathSync(otherHome))).toBeUndefined();
    expect(codexUpdateEnvironment(pathLink, { CODEX_HOME: "/custom" }, "/nowhere")).toBeUndefined();
    expect(codexUpdateEnvironment(null, {}, "/nowhere")).toBeUndefined();
    expect(codexUpdateEnvironment("/missing/codex", {}, "/nowhere")).toBeUndefined();
  });

  it("시작 화면 업데이트가 어댑터의 업데이트 환경을 실행 함수에 그대로 넘긴다", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-codex-update-db-"));
    cleanup.push(dataDir);
    const database = openDatabase({
      rootDir: dataDir, dataDir, homeDir: dataDir, host: "127.0.0.1", port: 0, publicUrl: "",
      allowedRoots: ["/"], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" },
    } as never);
    const codex = { id: "codex", displayLabel: "Codex", cliVersionCommand: { command: "codex", args: ["--version"] }, cliUpdateCommand: { command: "codex", args: ["update"], env: { CODEX_HOME: "/other/.codex" } } } as unknown as ProviderAdapter;
    const calls: unknown[] = [];
    const automation = new CliPromptAutomation(database, [codex], { notify: async () => undefined },
      new CliUpdateService([codex], { restartProviderTerminals: () => 0 }, async () => null, async (command, args, env) => { calls.push({ command, args, env }); }));
    expect(automation.requestUpdate("codex")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toEqual([{ command: "codex", args: ["update"], env: { CODEX_HOME: "/other/.codex" } }]);
    database.close();
  });

  it("Volta·npm 글로벌 설치본은 각 패키지 관리자 명령으로, standalone은 codex update로 고른다 (#340)", () => {
    const fakeFind = (name: string) => (name === "volta" || name === "npm" ? `/usr/bin/${name}` : null);
    expect(codexUpdateCommand("C:\\Users\\a\\AppData\\Local\\Volta\\bin\\codex.cmd", {}, "/nowhere", fakeFind))
      .toEqual({ command: "volta", args: ["install", "@openai/codex@latest"] });
    expect(codexUpdateCommand("/home/a/.volta/tools/image/packages/@openai/codex/bin/codex", {}, "/nowhere", fakeFind))
      .toEqual({ command: "volta", args: ["install", "@openai/codex@latest"] });
    expect(codexUpdateCommand("/usr/local/lib/node_modules/@openai/codex/bin/codex.js", {}, "/nowhere", fakeFind))
      .toEqual({ command: "npm", args: ["install", "-g", "@openai/codex@latest"] });
    const { otherHome, pathLink, serverHome } = standaloneLayout();
    expect(codexUpdateCommand(pathLink, {}, serverHome, fakeFind))
      .toEqual({ command: "codex", args: ["update"], env: { CODEX_HOME: fs.realpathSync(otherHome).replaceAll("\\", "/") } });
  });
});
