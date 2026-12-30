import { describe, expect, it } from "vitest";
import { nextPreviewNumber } from "../scripts/preview-number.mjs";

const tags = ["v1.0.0-preview.70", "v1.0.0-preview.9", "v0.9.0"];

describe("미리보기 번호 (#328)", () => {
  it("이미 공개한 번호와 GitHub 실행 번호보다 크다", () => {
    expect(nextPreviewNumber({ tags, latestRun: 69, platform: "mac" })).toBe(73);
    expect(nextPreviewNumber({ tags, latestRun: 80, platform: "windows" })).toBe(83);
    expect(nextPreviewNumber({ tags, latestRun: 0, ownRun: 90, platform: "windows-linux" })).toBe(120);
    expect(nextPreviewNumber({ tags: ["v0.9.0"], latestRun: 0, platform: "mac" })).toBe(1);
  });

  it("GitHub 실행이 겹쳐 돌아도 번호가 다르다", () => {
    for (let run = 60; run < 100; run += 1) {
      const numbers = Array.from({ length: 10 }, (_, later) => nextPreviewNumber({ tags, latestRun: 0, ownRun: run + later, platform: "windows-linux" }));
      expect(new Set(numbers).size, String(run)).toBe(10); expect(Math.min(...numbers)).toBeGreaterThan(70);
    }
  });

  it("맥, 윈도우, GitHub에서 어떤 순서로 함께 만들어도 겹치지 않는다", () => {
    for (let run = 60; run < 80; run += 1) for (const seen of [run, run + 1]) {
      const numbers = [nextPreviewNumber({ tags, latestRun: 0, ownRun: run, platform: "windows-linux" }), nextPreviewNumber({ tags, latestRun: seen, platform: "mac" }), nextPreviewNumber({ tags, latestRun: seen, platform: "windows" })];
      expect(Math.min(...numbers)).toBeGreaterThan(70); expect(new Set(numbers).size, `${run} ${seen}`).toBe(3);
    }
  });
});
