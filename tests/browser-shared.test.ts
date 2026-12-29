import { describe, expect, it } from "vitest";
import { withoutQueries } from "../src/shared/browser";

describe("에이전트에게 전하는 오류 글 (#292)", () => {
  it("글 안의 주소에서도 물음표와 # 뒤를 빼고 코드 위치는 남긴다", () => {
    for (const [text, expected] of [
      ["at run (https://a.com/app.js?v=SECRET:10:5)", "at run (https://a.com/app.js:10:5)"],
      ["GET https://a.com/cb#access_token=SECRET 실패", "GET https://a.com/cb 실패"],
      ["\"/reset?token=SECRET&x=1\" 요청 실패", "\"/reset\" 요청 실패"],
      ["https://a.com/x?SECRET", "https://a.com/x"],
      ["<a class=\"w-[10px]\" href=\"/go?next=SECRET&amp;b=2\">", "<a class=\"w-[10px]\" href=\"/go\">"],
      ["값이 a ? b : c 입니다 #1", "값이 a ? b : c 입니다 #1"],
    ]) expect(withoutQueries(text)).toBe(expected);
  });
});
