import { describe, expect, it } from "vitest";
import { nextPreviewNumber } from "../scripts/preview-number.mjs";

describe("미리보기 번호 (#328)", () => {
  it("공개된 가장 높은 번호의 바로 다음을 쓴다", () => {
    expect(nextPreviewNumber(["v1.0.0-preview.9", "v1.0.0-preview.74", "v1.0.0-preview.72", "v0.9.0"])).toBe(75);
    expect(nextPreviewNumber(["v0.9.0"])).toBe(1);
  });
});
