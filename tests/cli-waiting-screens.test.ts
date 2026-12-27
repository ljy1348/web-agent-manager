import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import { TerminalScreen } from "../src/server/services/terminal-screen";

// 실제 CLI에서 받은 화면(Grok 1.0.116, Claude 2.1.358). 폴더 이름만 바꿨다.
const screen = (name: string) => fs.readFileSync(path.join(__dirname, "fixtures", `${name}.txt`), "utf8");
const labels = (hint: { options?: Array<{ index: string; label: string }> } | null) => hint?.options?.map((option) => `${option.index} ${option.label}`);

describe("Grok이 답을 기다리는 화면(#227)", () => {
  const grok = new GrokAdapter();

  it("질문과 선택지를 읽고 번호·직접 입력으로 답한다", () => {
    const hint = grok.detectApproval(screen("grok/question"));
    expect(hint?.summary).toContain("Color?");
    expect(labels(hint)).toEqual(["1 Red", "2 Blue", "z Other (직접 입력)"]);
    expect(hint?.executionPermission).toBeFalsy();
    expect(grok.answerQuestion(screen("grok/question"), ["2"], "")).toEqual([{ press: "2" }]);
    expect(grok.answerQuestion(screen("grok/question"), ["z"], "초록")).toEqual([{ press: "z" }, { paste: "초록" }, { press: "Enter" }]);
    expect(grok.answerQuestion(screen("grok/question"), ["7"], "")).toBeNull();
  });

  it("좁은 화면에서 줄이 나뉜 질문과 설명을 이어 붙인다", () => {
    const hint = grok.detectApproval(screen("grok/question-narrow"));
    expect(hint?.summary).toMatch(/primary store for this\s+service/);
    expect(labels(hint)).toEqual(["1 Postgres (Recommended)", "2 MySQL", "3 SQLite", "z Other (직접 입력)"]);
    expect(hint?.options?.[0].description).toContain("mature transactions, and rich SQL for joins");
  });

  it("새 버전의 명령 승인을 읽고 이번 한 번만 허용한다", () => {
    const hint = grok.detectApproval(screen("grok/approval"));
    expect(hint).toMatchObject({ requestType: "tool_permission_prompt", executionPermission: true });
    expect(hint?.summary).toContain("touch c.txt");
    expect(grok.resolveApprovalInput("accept", "tool_permission_prompt", screen("grok/approval"))).toMatch(/^3/);
    expect(grok.resolveApprovalInput("decline", "tool_permission_prompt", screen("grok/approval"))).toMatch(/^4/);
    // 앞으로의 허용·차단 규칙이 없는 메뉴는 명령 승인으로 보지 않는다.
    const menu = screen("grok/approval").replace(/Always allow:/, "Choose").replace(/Never allow:/, "Choose").replace(/\(always-approve mode\)/, "");
    expect(grok.detectApproval(menu)?.executionPermission).toBe(false);
  });

  it("계획 확인 화면에서 승인·수정 요청·취소를 보낸다", () => {
    const plan = screen("grok/plan");
    expect(grok.detectApproval(plan)).toMatchObject({ requestType: "plan_sidebar_review", planSidebarFocused: true });
    expect(grok.answerPlan(plan, "accept", "")).toEqual([{ press: "Escape" }, { press: "a" }]);
    expect(grok.answerPlan(plan, "cancel", "")).toEqual([{ press: "Escape" }, { press: "q" }]);
    expect(grok.answerPlan(plan, "decline", "파일 이름을 바꿔줘")).toEqual([{ press: "C-u" }, { paste: "파일 이름을 바꿔줘" }, { press: "Enter" }]);
  });

  it("작업 중 취소 키가 Ctrl+C인 화면에서만 Ctrl+C로 멈춘다", () => {
    expect(grok.interruptKey("답변 중\n  Shift+Tab:mode  │  Ctrl+c:cancel")).toBe("C-c");
    expect(grok.interruptKey("답변 중\n  Shift+Tab:mode  │  Esc:cancel")).toBe("Escape");
    expect(grok.interruptKey("쉬는 화면\n  Shift+Tab:mode  │  Ctrl+x:shortcuts")).toBe("Escape");
  });
});

describe("Claude가 답을 기다리는 화면(#227)", () => {
  const claude = new ClaudeAdapter("", {});

  it("실행할 명령까지 카드에 담고 고른 선택지로 옮겨 누른다", () => {
    const hint = claude.detectApproval(screen("claude/approval"));
    expect(hint?.summary).toContain("rm b.txt");
    const answered = claude.answerQuestion(screen("claude/approval"), ["4"]);
    expect(answered).toEqual([{ press: "Down" }, { press: "Down" }, { press: "Down" }, { press: "Enter" }]);
    expect(claude.answerQuestion(screen("claude/approval"), ["9"])).toBeNull();
  });
});

describe("Codex가 답을 기다리는 화면(#227)", () => {
  const codex = new CodexAdapter([], {});
  const QUESTION = `
  Question 1/1 (1 unanswered)
  어느 저장소를 쓸까요?

  › 1. PostgreSQL         관계형
    2. SQLite             파일 하나
    3. None of the above  Optionally, add details in notes (tab)

  tab to add notes | enter to submit answer | esc to interrupt`;

  it("질문과 선택지를 읽는다", () => {
    const hint = codex.detectApproval(QUESTION);
    expect(hint?.summary).toContain("어느 저장소를 쓸까요?");
    expect(labels(hint)).toEqual(["1 PostgreSQL", "2 SQLite", "3 Other (직접 입력)"]);
    expect(codex.answerQuestion(QUESTION, ["2"], "")).toEqual([{ press: "2" }]);
  });

  it("계획 확인을 카드로 띄우고, 이미 지나간 화면은 무시한다", () => {
    const plan = "  Implement this plan?\n\n› 1. Yes, implement this plan          Switch to Default and start coding\n  2. Yes, clear context and implement  Fresh thread with this plan\n  3. No, stay in Plan mode             Continue planning with the model\n\n  enter select · esc back";
    expect(labels(codex.detectApproval(plan))).toHaveLength(3);
    expect(codex.detectApproval(`${plan}\n\n• 구현을 시작합니다.\n\n  다음 답변입니다.\n\n› Ask Codex to do anything\n\n  gpt · 100% context left`)).toBeNull();
  });
});

describe("CLI가 제안한 다음 문장(#228)", () => {
  // 터미널에 그려진 결과에서 흐린 글자를 읽는다.
  async function terminal(text: string): Promise<TerminalScreen> {
    const value = new TerminalScreen({ cols: 80, rows: 12, scrollback: 0 });
    await new Promise<void>((resolve) => value.write(text.replace(/\n/g, "\r\n"), resolve));
    return value;
  }
  const composer = (input: string) => `● 끝났습니다.\n\n${"─".repeat(80)}\n${input}\n${"─".repeat(80)}\n  ? for shortcuts`;

  it("Claude의 흐린 제안만 읽고, 직접 쓴 글과 구분한다", async () => {
    const claude = new ClaudeAdapter("", {});
    const suggested = await terminal(composer("❯ \u001b[2m3단계도 진행해줘\u001b[0m"));
    expect(suggested.promptSuggestion()).toBe("3단계도 진행해줘");
    // 제안은 사용자가 쓴 글이 아니므로 입력창은 비어 보여야 한다.
    expect(suggested.visibleText()).not.toContain("3단계도");
    expect(claude.readPromptSuggestion(suggested.visibleText(), suggested.promptSuggestion())).toBe("3단계도 진행해줘");
    expect(claude.readPromptSuggestion(suggested.visibleText(), 'Try "fix lint errors"')).toBeNull();
    const typed = await terminal(composer("❯ 직접 쓴 글"));
    expect(typed.promptSuggestion()).toBeNull();
    expect(typed.visibleText()).toContain("직접 쓴 글");
    suggested.dispose(); typed.dispose();
  });

  it("Grok은 제안 안내가 있을 때만 제안으로 읽고, 쓰던 글로 여기지 않는다", () => {
    const grok = new GrokAdapter();
    const box = (footer: string) => `  ╭${"─".repeat(60)}╮\n  │ ❯ 테스트도 추가해줘${" ".repeat(38)}│\n  ╰${"─".repeat(60)}╯\n  ${footer}`;
    expect(grok.readPromptSuggestion(box("Shift+Tab:mode  │  Tab/→:accept suggestion"))).toBe("테스트도 추가해줘");
    expect(grok.readPromptSuggestion(box("Shift+Tab:mode  │  Enter:send"))).toBeNull();
    expect(grok.readPromptDraft(box("Shift+Tab:mode  │  Tab/→:accept suggestion"))).toBeFalsy();
    expect(grok.readPromptDraft(box("Shift+Tab:mode  │  Enter:send"))).toBe("테스트도 추가해줘");
  });
});
