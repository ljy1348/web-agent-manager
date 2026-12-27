import fs from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error 빌드에서만 쓰는 자바스크립트 파일이라 타입 선언이 없다.
import { patchPtySource } from "../scripts/fix-node-pty-mac.mjs";

const source = fs.readFileSync("node_modules/node-pty/src/unix/pty.cc", "utf8");

describe("macOS node-pty 수정(#204)", () => {
  it("설치된 node-pty에 그대로 적용되어 예비·자식 터미널과 kqueue를 닫는다", () => {
    const fixed = patchPtySource(source) as string;
    expect(fixed).not.toContain("for (; count > 0; count--)");
    expect(fixed).toContain("FdCloser low = {{-1, -1, -1}};");
    expect(fixed).toContain("FdCloser slave_closer = {{slave, -1, -1}};");
    expect(fixed).toContain("if (kq != -1) close(kq);");
    expect(fixed).toContain("if (master != -1) close(master);");
  });

  it("부품 코드가 달라지면 조용히 넘어가지 않고 멈춘다", () => {
    expect(() => patchPtySource(patchPtySource(source))).toThrow("예상과 다릅니다");
  });

  it("맥 빌드가 앱을 묶기 전에 고치고, 묶은 앱에서 남는 파일을 검사한다", () => {
    const workflow = fs.readFileSync(".github/workflows/release-desktop.yml", "utf8");
    expect(workflow.indexOf("scripts/fix-node-pty-mac.mjs")).toBeGreaterThan(0);
    expect(workflow.indexOf("scripts/fix-node-pty-mac.mjs")).toBeLessThan(workflow.indexOf("npx electron-builder"));
    expect(fs.readFileSync("scripts/check-desktop-mac.sh", "utf8")).toContain("scripts/check-pty-leak.mjs");
  });
});
