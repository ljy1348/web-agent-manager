import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keys: string[] = [];
vi.mock("../src/server/services/tmux-input", async (original) => ({
  ...await original<typeof import("../src/server/services/tmux-input")>(),
  sendTmuxEnter: () => { keys.push("Enter"); },
  pastePromptToTmux: (_name: string, text: string) => { keys.push(`붙여넣기:${text}`); },
}));

import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { SessionManager } from "../src/server/services/session-manager";
import { interactiveQuestionPayload } from "../src/client/lib/approvals";

const adapter = new AntigravityAdapter();
const status = `esc to cancel${" ".repeat(60)}Gemini Neon · high`;

// agy 1.6.4의 질문 화면을 만든다. 안내줄은 질문 종류와 순서에 따라 다르다(실측).
function question(title: string, options: string[], footer: string): string {
  return ["? Color?", "Question", "─".repeat(60), title, ...options, "", `  ${footer}`, status].join("\n");
}

const multi = (first = "[ ]", third = "[ ]"): string => question("Question 2/3: Fruits?", [
  `> 1. ${first} Apple`, "  2. [ ] Pear", `  3. ${third} Plum`, "  4. Write-in...",
], "↑/↓ Navigate · ← Back · → Next · space Toggle · enter Submit · esc Skip");

describe("agy가 답을 기다리는 화면 (#225)", () => {
  it("질문 순서와 종류마다 다른 안내줄을 모두 질문으로 본다", () => {
    const single = ["> 1. Red", "  2. Blue", "  3. Write-in..."];
    for (const [title, footer] of [
      ["Question 1/3: Color?", "↑/↓ Navigate · → Next · enter Select · esc Skip"],
      ["Question 3/3: Color?", "↑/↓ Navigate · ← Back · enter Submit All · esc Skip"],
      ["Question 1/1: Color?", "↑/↓ Navigate · 앞으로 바뀔 안내"],
    ]) {
      const hint = adapter.detectApproval(question(title, single, footer));
      expect(hint).toMatchObject({ executionPermission: false, question: title });
      expect(hint?.multiSelect).toBeUndefined();
      expect(adapter.isBusy(question(title, single, footer))).toBe(false);
    }
  });

  it("실행 파일에 있는 일회성 승인 제목과 선택지를 모두 자동 승인 대상으로 본다", () => {
    for (const [title, choice] of [
      ["Run this command?", "Yes, run command"], ["Accept this file edit?", "Yes, accept this change"],
      ["Allow access to this file?", "Yes, allow access"], ["Allow creation of this file?", "Yes, allow creation"],
      ["Allow access to this URL?", "Yes, allow access"], ["Allow calling this tool?", "Yes, allow once"],
      ["Allow calling this tool?", "Yes, allow tool call"],
    ]) {
      const screen = [title, `> 1. ${choice}`, "  2. Yes, and always allow non-workspace access", "  3. No, deny", "  ↑/↓ Navigate · 처음 보는 안내", status].join("\n");
      expect(adapter.detectApproval(screen)?.executionPermission, title).toBe(true);
      expect(adapter.resolveApprovalInput("accept", "tool_permission_prompt", screen)).toBe("1");
    }
  });

  it("권한 부여처럼 범위가 넓은 승인은 자동으로 누르지 않고 카드로 보여준다", () => {
    for (const [title, choice] of [["Grant requested permission?", "Yes, grant permission"], ["Do you want to proceed?", "Yes, proceed"]]) {
      const screen = [title, `> 1. ${choice}`, "  2. No, cancel", "  ↑/↓ Navigate", status].join("\n");
      expect(adapter.detectApproval(screen)).toMatchObject({ executionPermission: false, options: [{ index: "1" }, { index: "2" }] });
    }
  });

  it("번호가 있는 다른 메뉴는 질문으로 보지 않는다", () => {
    expect(adapter.detectApproval(["Choose a theme", "> 1. Dark", "  2. Light", "  ↑/↓ Navigate · esc Close", status].join("\n"))).toBeNull();
  });

  it("복수 선택은 체크 표시를 뺀 선택지를 주고, 터미널에서 체크해도 같은 질문으로 본다", () => {
    const hint = adapter.detectApproval(multi());
    expect(hint).toMatchObject({ multiSelect: true, options: [{ label: "Apple", checked: false }, { label: "Pear" }, { label: "Plum" }, { label: "Write-in..." }] });
    expect(adapter.detectApproval(multi("[x]", "[x]"))?.summary).toBe(hint?.summary);
    const spec = interactiveQuestionPayload({ request_type: "tool_permission_prompt", request_payload: JSON.stringify({ interactiveQuestion: true, question: hint?.question, options: hint?.options, multiSelect: true }) });
    expect(spec?.questions[0]).toMatchObject({ multiSelect: true, isOther: true });
  });
});

describe("agy 번호 질문의 직접 입력", () => {
  beforeEach(() => { keys.length = 0; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const idle = ["─".repeat(60), "> ", "─".repeat(60), "? for shortcuts"].join("\n");
  // 고른 번호와 글, 답한 뒤의 화면을 주고 실제로 눌리는 키를 돌려준다.
  const answer = (selectedIndex: string, after: string): string[] => {
    const terminal = { tmuxName: "시험", approvalFingerprint: null };
    const screens = [question("Question 1/1: Color?", ["> 1. Red", "  2. Blue", "  3. Write-in..."], "↑/↓ Navigate · enter Select · esc Skip"), after];
    const target = {
      adapters: new Map([["antigravity", adapter]]), terminals: new Map([[1, terminal]]),
      getChat: () => ({ provider: "antigravity" }), captureSnapshot: () => screens.length > 1 ? screens.shift()! : screens[0],
      sendApprovalInput: (_terminal: unknown, input: string) => { keys.push(input); },
    };
    const method = (SessionManager.prototype as unknown as { applyTerminalApproval: (...args: unknown[]) => void }).applyTerminalApproval;
    method.call(target, 1, "accept", "tool_permission_prompt", JSON.stringify({ selectedIndex, customText: "!id" }));
    vi.runAllTimers();
    return [...keys];
  };

  it("직접 입력 칸을 골랐을 때만 글을 적고, 이미 대화 입력창이 열렸으면 적지 않는다", () => {
    expect(adapter.isReady(idle)).toBe(true);
    const writing = question("Question 1/1: Color?", ["  1. Red", "  2. Blue", "> 3. Write-in..."], "enter Submit · esc Back");
    expect(answer("3", writing)).toEqual(["3", "붙여넣기:!id", "Enter"]); keys.length = 0;
    expect(answer("1", writing)).toEqual(["1"]); keys.length = 0;
    expect(answer("3", idle)).toEqual(["3"]);
  });
});

describe("agy 복수 선택 답변 전송 (#225)", () => {
  beforeEach(() => { keys.length = 0; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // 화면과 고른 번호를 주고 실제로 눌리는 키를 돌려준다.
  const answer = (screen: string, selected: string[], text = "", fingerprint: string | null = null): string[] => {
    const terminal = { tmuxName: "시험", approvalFingerprint: fingerprint };
    const target = {
      adapters: new Map([["antigravity", adapter]]), terminals: new Map([[1, terminal]]),
      getChat: () => ({ provider: "antigravity" }), captureSnapshot: () => screen,
      sendApprovalInput: (_terminal: unknown, input: string) => { keys.push(input); },
    };
    const method = (SessionManager.prototype as unknown as { answerMultiSelect: (...args: unknown[]) => void }).answerMultiSelect;
    method.call(target, 1, terminal, "tool_permission_prompt", selected, text);
    vi.runAllTimers();
    return [...keys];
  };

  it("고른 항목만 체크하고 Enter로 제출한다", () => { expect(answer(multi(), ["1", "3"])).toEqual(["1", "3", "Enter"]); });
  it("터미널에서 이미 체크한 항목은 다시 눌러 풀지 않고, 뺀 항목만 푼다", () => { expect(answer(multi("[x]", "[x]"), ["1", "2"])).toEqual(["2", "3", "Enter"]); });
  it("직접 입력은 마지막에 적고 제출한다", () => { expect(answer(multi(), ["2"], "토끼")).toEqual(["2", "4", "붙여넣기:토끼", "Enter"]); });
  it("다른 질문으로 넘어갔으면 아무 키도 보내지 않는다", () => { expect(answer(multi(), ["1"], "", "tool_permission_prompt:다른 질문")).toEqual([]); });
});
