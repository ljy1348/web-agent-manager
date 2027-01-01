import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../src/client");
// window.prompt와 이름만 쓴 prompt 호출. installEvent.prompt처럼 다른 객체의 것은 뺀다.
const PROMPT_CALL = /(?:\b(?:window|globalThis|self)\s*(?:\?\.|\.)\s*|(?<![.\w$]))prompt\s*(?:\?\.)?\(/;

describe("데스크톱 앱이 지원하지 않는 prompt 창(#459)", () => {
  it("화면 코드는 prompt를 부르지 않고 NameDialog를 쓴다", () => {
    const found = fs.readdirSync(ROOT, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.[jt]sx?$/.test(name))
      .filter((name) => PROMPT_CALL.test(fs.readFileSync(path.join(ROOT, name), "utf8")));
    expect(found).toEqual([]);
  });

  it("막는 식이 두 가지 호출을 모두 찾는다", () => {
    for (const call of ['window.prompt("a")', 'window?.prompt("a")', 'const x = prompt("a")']) expect(PROMPT_CALL.test(call), call).toBe(true);
    expect(PROMPT_CALL.test("await installEvent.prompt()")).toBe(false);
  });
});
