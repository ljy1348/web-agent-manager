import { describe, expect, it } from "vitest";
import { parseNumstat } from "../src/server/routes/git-routes";

describe("파일별 변경 줄 수(#130)", () => {
  it("일반·이름 변경·바이너리·한글 파일을 구분한다", () => {
    const stats = parseNumstat("12\t3\tsrc/a.ts\0" + "1\t0\t\0old name.ts\0new name.ts\0" + "-\t-\tlogo.png\0" + "2\t2\t문서/안내.md\0");
    expect([...stats]).toEqual([["src/a.ts", { additions: 12, deletions: 3 }], ["new name.ts", { additions: 1, deletions: 0 }], ["문서/안내.md", { additions: 2, deletions: 2 }]]);
  });

  it("빈 출력은 빈 결과다", () => expect(parseNumstat("").size).toBe(0));
});
