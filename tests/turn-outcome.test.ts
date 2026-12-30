import { describe, expect, it } from "vitest";
import { turnOutcome } from "../src/server/services/verification-tasks";

const said = (content: string, kind = "message", role = "assistant") => ({ role, kind, content });

// 네 공급자가 턴의 끝을 남기는 방법이 달라도 같은 결과를 준다(#339).
describe("턴의 결과", () => {
  it("끝난 턴의 마지막 답을 주고, 아직이거나 한도를 기다리면 주지 않는다", () => {
    expect(turnOutcome([said("먼저 보겠습니다"), said("끝냈습니다")], true, false)).toEqual({ answer: "끝냈습니다" });
    expect(turnOutcome([said("끝냈습니다"), said("", "turn_end")], false, false)).toEqual({ answer: "끝냈습니다" });
    expect(turnOutcome([said("먼저 보겠습니다")], false, false)).toBeNull();
    expect(turnOutcome([said("먼저 보겠습니다"), said("한도를 넘었습니다", "error", "system")], true, true)).toBeNull();
    expect(turnOutcome([], true, false)).toBeNull();
  });

  it("오류로 끝나면 앞서 쓴 진행 글을 답으로 주지 않고, 오류 뒤에 답했으면 그 답을 준다", () => {
    expect(turnOutcome([said("먼저 보겠습니다"), said("invalid model", "error", "system")], true, false)).toEqual({ error: "invalid model" });
    expect(turnOutcome([said("먼저 보겠습니다"), said("API Error: 500", "turn_error")], false, false)).toEqual({ error: "API Error: 500" });
    expect(turnOutcome([said("API Error: 500", "turn_error"), said("계속", "text", "user"), said("끝냈습니다"), said("", "turn_end")], false, false)).toEqual({ answer: "끝냈습니다" });
  });
});
