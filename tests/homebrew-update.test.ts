import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCliUpdate } from "../src/server/services/homebrew-update";
import { WINDOWS } from "./support/platform";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// Homebrew처럼 bin의 링크가 패키지 폴더의 실행 파일을 가리키는 구조를 만든다.
function homebrew(file: string, command: string): { prefix: string; link: string } {
  const prefix = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-homebrew-")));
  dirs.push(prefix);
  const target = path.join(prefix, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.writeFileSync(target, "", { mode: 0o755 });
  const link = path.join(prefix, "bin", command);
  fs.symlinkSync(target, link);
  return { prefix, link };
}

// Homebrew는 Windows에 없다.
describe.skipIf(WINDOWS)("CLI 업데이트 명령 고르기 (#143)", () => {
  it("Homebrew로 설치한 CLI는 그 패키지를 brew로 올린다", () => {
    const { prefix, link } = homebrew("Caskroom/antigravity-cli/1.6.2/.homebrew-command-wrappers/agy", "agy");
    fs.writeFileSync(path.join(prefix, "bin", "brew"), "", { mode: 0o755 });
    expect(resolveCliUpdate({ command: "agy", args: ["update"] }, () => link)).toMatchObject({ command: path.join(prefix, "bin", "brew"), args: ["upgrade", "--cask", "antigravity-cli"] });
  });

  it("brew가 옆에 없으면 PATH의 brew를 쓴다", () => {
    const { link } = homebrew("Caskroom/claude-code@latest/2.1.0/claude", "claude");
    expect(resolveCliUpdate({ command: "claude", args: ["update"] }, () => link)).toMatchObject({ command: "brew", args: ["upgrade", "--cask", "claude-code@latest"] });
  });

  it("다른 방법으로 설치했거나 찾지 못하면 CLI 자체 업데이트를 그대로 쓴다", () => {
    const launch = { command: "codex", args: ["update"], env: { CODEX_HOME: "/data/codex" } };
    const { link } = homebrew("lib/node_modules/@openai/codex/bin/codex.js", "codex");
    expect(resolveCliUpdate(launch, () => link)).toBe(launch);
    expect(resolveCliUpdate(launch, () => null)).toBe(launch);
    expect(resolveCliUpdate(launch, () => "/no/such/codex")).toBe(launch);
  });
});
