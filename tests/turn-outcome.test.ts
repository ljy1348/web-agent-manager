import { describe, expect, it } from "vitest";
import { delegatedOutcome, turnOutcome } from "../src/server/services/verification-tasks";

const said = (content: string, kind = "message", role = "assistant") => ({ role, kind, content });

// 공급자마다 기록을 읽는 시험은 각 공급자의 기록 시험에 있다. 여기서는 읽은 메시지로 결과를 정하는 것만 본다(#339).
describe("턴의 결과", () => {
  it("이유 없이 오류로 끝난 턴도 진행 글을 답으로 주지 않고, 맡긴 일의 오류는 새 버전과 옛 버전에서 같게 읽는다 (#400)", () => {
    expect(turnOutcome([said("먼저 보겠습니다")], true, false, { turnFailed: true })?.error).toContain("이유를 남기지 않았습니다");
    expect(delegatedOutcome({ response: "먼저 보겠습니다", turnError: "invalid model" })).toEqual({ error: "invalid model" });
    expect(delegatedOutcome({ response: "먼저 보겠습니다", messages: [said("먼저 보겠습니다"), said("invalid model", "error", "system")] })).toEqual({ error: "invalid model" });
    expect(delegatedOutcome({ response: "끝냈습니다", messages: [said("끝냈습니다")] })).toEqual({ answer: "끝냈습니다" });
  });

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
