import { describe, expect, it } from "vitest";
import { nextPreviewNumber } from "../scripts/preview-number.mjs";

const tags = ["v1.0.0-preview.70", "v1.0.0-preview.9", "v0.9.0"];

describe("미리보기 번호 (#328)", () => {
  it("사용자 컴퓨터에서 만들면 공개한 번호와 GitHub 실행 번호보다 크다", () => {
    expect(nextPreviewNumber({ tags, latestRun: 69, platform: "mac" })).toBe(71);
    expect(nextPreviewNumber({ tags, latestRun: 80, platform: "windows" })).toBe(82);
    expect(nextPreviewNumber({ tags: ["v0.9.0"], latestRun: 0, platform: "mac" })).toBe(1);
  });

  it("GitHub 실행 번호가 뒤처졌으면 앞지르고, 맥과 윈도우를 함께 시작해도 겹치지 않는다", () => {
    expect(nextPreviewNumber({ tags, latestRun: 0, ownRun: 90, platform: "mac" })).toBe(90);
    for (let run = 60; run < 80; run += 1) for (const [first, second] of [["mac", "windows"], ["windows", "mac"]]) {
      const numbers = [nextPreviewNumber({ tags, latestRun: 0, ownRun: run, platform: first }), nextPreviewNumber({ tags, latestRun: 0, ownRun: run + 1, platform: second })];
      expect(Math.min(...numbers)).toBeGreaterThan(70); expect(numbers[0]).not.toBe(numbers[1]);
    }
  });
});
