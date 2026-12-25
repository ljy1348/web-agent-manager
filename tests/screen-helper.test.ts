import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ScreenHelper } from "../src/server/services/screen/screen-helper";
import { WINDOWS_SCREEN_HELPER } from "../src/server/services/screen/windows-helper";

let helper: ScreenHelper | null = null;
afterEach(() => { helper?.stop(); helper = null; });
// 도우미 대신 답하는 작은 프로그램으로 주고받기만 확인한다. 실제 화면은 scripts/check-screen-control.ts가 본다.
function fake(body: string): ScreenHelper {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wam-screen-")), "fake.cjs");
  fs.writeFileSync(file, `const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");\n${body}`);
  helper = new ScreenHelper(path.dirname(file), { file: process.execPath, args: [file] });
  return helper;
}
const LOOP = (reply: string): string => `say({ ready: true, admin: true }); require("readline").createInterface({ input: process.stdin }).on("line", (line) => { const request = JSON.parse(line); ${reply} });`;

describe("화면 도우미 연결(#216)", () => {
  it("요청마다 짝이 맞는 답을 돌려주고 프로그램은 한 번만 켠다", async () => {
    const screen = fake(LOOP(`setTimeout(() => say({ id: request.id, result: { done: request.steps.length, pid: process.pid } }), request.steps.length === 1 ? 30 : 0);`));
    const [one, two] = await Promise.all([screen.act([{ type: "wait", ms: 1 }]), screen.act([{ type: "text", text: "한글" }, { type: "key", keys: "enter" }])]) as Array<{ done: number; pid: number }>;
    expect([one!.done, two!.done]).toEqual([1, 2]);
    expect(one!.pid).toBe(two!.pid);
    expect(screen.admin).toBe(true);
  });

  it("도우미의 오류를 그대로 알리고, 꺼지면 다음 요청 때 다시 켠다", async () => {
    const screen = fake(LOOP(`if (request.op === "shot") process.exit(1); say({ id: request.id, error: "창이 바뀌었습니다." });`));
    await expect(screen.act([])).rejects.toThrow("창이 바뀌었습니다.");
    await expect(screen.shot("x.png")).rejects.toThrow("꺼졌습니다");
    await expect(screen.act([])).rejects.toThrow("창이 바뀌었습니다.");
  });

  it("윈도우 도우미는 한글이 깨지지 않게 BOM으로 시작하고 여기 문자열이 중간에 끊기지 않는다", () => {
    expect(WINDOWS_SCREEN_HELPER.startsWith("\ufeff")).toBe(true);
    expect(WINDOWS_SCREEN_HELPER.match(/^'@/gm)).toHaveLength(1);
  });
});
