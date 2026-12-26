import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensurePtyHelperExecutable } from "../src/server/core/pty-helper";
import { WINDOWS } from "./support/platform";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// 실행 권한 없는 spawn-helper가 든 설치 폴더를 만든다.
function installRoot(): { root: string; helper: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-pty-"));
  roots.push(root);
  const helper = path.join(root, "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper");
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, "", { mode: 0o644 });
  return { root, helper };
}

// 실행 권한은 유닉스에만 있다.
describe.skipIf(WINDOWS)("macOS 터미널 실행 파일 권한 (#144)", () => {
  it("macOS에서 실행 권한이 없을 때만 한 번 준다", () => {
    const { root, helper } = installRoot();
    expect(ensurePtyHelperExecutable(root, "darwin", "arm64")).toBe(true);
    expect(fs.statSync(helper).mode & 0o777).toBe(0o755);
    expect(ensurePtyHelperExecutable(root, "darwin", "arm64")).toBe(false);
  });

  it("다른 운영체제이거나 파일이 없으면 건드리지 않는다", () => {
    const { root, helper } = installRoot();
    expect(ensurePtyHelperExecutable(root, "linux", "arm64")).toBe(false);
    expect(ensurePtyHelperExecutable(root, "darwin", "x64")).toBe(false);
    expect(fs.statSync(helper).mode & 0o777).toBe(0o644);
  });
});
