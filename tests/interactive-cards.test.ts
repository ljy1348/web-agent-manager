import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { ApprovalService } from "../src/server/services/approval";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter, readClaudePlanSidebarDraft } from "../src/server/providers/claude";
import { CodexStructuredSessionAdapter, type CodexStructuredClient } from "../src/server/providers/codex-structured-session";
import { interactiveQuestionPayload, planReviewPayload } from "../src/client/lib/approvals";
import { ApprovalCard } from "../src/client/components/ApprovalCard";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("인터랙티브 질문 카드 및 Plan 검토 카드", () => {
  it("Claude ExitPlanMode는 planReviewPayload로 파싱되고 일반 Bash 권한은 제외한다", () => {
    const planItem = {
      request_type: "permission",
      provider: "claude",
      request_payload: JSON.stringify({
        tool_name: "ExitPlanMode",
        tool_input: { plan: "## 구현 계획\n1. API 추가\n2. UI 연결" },
      }),
    };
    expect(planReviewPayload(planItem)).toEqual({
      title: "계획 검토 · 실행 승인",
      plan: "## 구현 계획\n1. API 추가\n2. UI 연결",
      toolName: "ExitPlanMode",
    });

    const bashItem = {
      request_type: "permission",
      provider: "claude",
      request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }),
    };
    expect(planReviewPayload(bashItem)).toBeNull();
  });

  it("Claude AskUserQuestion(multiSelect 포함), Codex app_server_user_input, Antigravity 번호 질문을 단일 규격으로 파싱한다", () => {
    const claudeSpec = interactiveQuestionPayload({
      request_type: "permission",
      provider: "claude",
      request_payload: JSON.stringify({
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [{
            header: "기능 선택",
            question: "어떤 기능을 포함할까요?",
            multiSelect: true,
            options: [
              { label: "Fork", description: "새 채팅으로 분기" },
              { label: "Rewind", description: "이전 턴으로 되감기" },
            ],
          }],
        },
      }),
    });
    expect(claudeSpec?.mode).toBe("claude_hook");
    expect(claudeSpec?.questions[0]?.multiSelect).toBe(true);
    expect(claudeSpec?.questions[0]?.options[0]?.description).toBe("새 채팅으로 분기");

    const codexSpec = interactiveQuestionPayload({
      request_type: "app_server_user_input",
      provider: "codex",
      request_payload: JSON.stringify({
        questions: [{
          id: "db_choice",
          header: "DB",
          question: "어떤 DB를 쓸까요?",
          isOther: true,
          options: [
            { label: "SQLite", description: "로컬 단일 파일" },
            { label: "Postgres", description: "원격 RDB" },
          ],
        }],
      }),
    });
    expect(codexSpec?.mode).toBe("codex_user_input");
    expect(codexSpec?.questions[0]).toMatchObject({ id: "db_choice", isOther: true });

    const agyAdapter = new AntigravityAdapter();
    const agyScreen = [
      "어떤 배포 전략을 사용할까요?",
      "> 1. Blue-Green 배포",
      "  2. Rolling 배포",
      "  3. Other",
      "↑/↓ Navigate · enter Select · esc Go Back",
    ].join("\n");
    const hint = agyAdapter.detectApproval(agyScreen);
    expect(hint?.requestType).toBe("tool_permission_prompt");
    expect(hint?.executionPermission).toBe(false);
    expect(hint?.options?.map((o) => o.label)).toEqual(["Blue-Green 배포", "Rolling 배포", "Other"]);
    expect(hint?.question).toContain("어떤 배포 전략을 사용할까요?");

    const agySpec = interactiveQuestionPayload({
      request_type: "tool_permission_prompt",
      provider: "antigravity",
      request_payload: JSON.stringify({
        summary: hint?.summary,
        interactiveQuestion: true,
        question: hint?.question,
        options: hint?.options,
      }),
    });
    expect(agySpec?.mode).toBe("terminal_menu");
    expect(agySpec?.questions[0]?.isOther).toBe(true);
    expect(agySpec?.questions[0]?.options).toHaveLength(3);

    // 실측 Antigravity 1.6.1 ask_question 화면: 이전 번호 목록·사고 요약·가로선 위 텍스트는 제외하고
    // 구분선 아래 질문만 추출하며, Write-in... 선택지를 직접 입력(isOther)으로 인식한다.
    const agyLiveScreen = [
      "이전 답변:",
      "1. 과거 항목",
      "▸ Thought for 5s, 188 tokens",
      "  internal thought...",
      "Question",
      "────────────────────────────────────────",
      "Question 1/1: 선호하는 색상은?",
      "> 1. 빨강",
      "  2. 파랑",
      "  3. Write-in...",
      "↑/↓ Navigate · enter Select · esc Cancel",
    ].join("\n");
    const liveHint = agyAdapter.detectApproval(agyLiveScreen);
    expect(liveHint?.question).toBe("Question 1/1: 선호하는 색상은?");
    expect(liveHint?.options?.map((o) => o.label)).toEqual(["빨강", "파랑", "Write-in..."]);
    const liveSpec = interactiveQuestionPayload({
      request_type: "tool_permission_prompt",
      provider: "antigravity",
      request_payload: JSON.stringify({
        summary: liveHint?.summary,
        interactiveQuestion: true,
        question: liveHint?.question,
        options: liveHint?.options,
      }),
    });
    expect(liveSpec?.mode).toBe("terminal_menu");
    expect(liveSpec?.questions[0]?.question).toBe("Question 1/1: 선호하는 색상은?");
    expect(liveSpec?.questions[0]?.isOther).toBe(true);
  });

  it("agy가 여러 질문을 할 때 마지막 질문도 답변 카드로 만든다 (#225)", () => {
    // 실측 agy 1.6.4: 마지막 질문만 안내줄이 "enter Submit All"이고 맨 아래에 "esc to cancel"이 남는다.
    const adapter = new AntigravityAdapter();
    const screen = [
      "? 어디까지 반영할까요?",
      "Question",
      "─".repeat(60),
      "Question 2/2: 어디까지 반영할까요?",
      "> 1. (Recommended) 문서 전체에 반영",
      "  2. 두 파일에만 반영",
      "  3. Write-in...",
      "",
      "  ↑/↓ Navigate · ← Back · enter Submit All · esc Skip",
      `esc to cancel${" ".repeat(60)}Gemini Neon · high`,
    ].join("\n");
    const hint = adapter.detectApproval(screen);
    expect(hint).toMatchObject({ requestType: "tool_permission_prompt", executionPermission: false, question: "Question 2/2: 어디까지 반영할까요?" });
    expect(hint?.options?.map(({ index }) => index)).toEqual(["1", "2", "3"]);
    // 질문은 자동 승인하지 않으며, 답을 기다리는 동안 작업 중으로 보지 않는다.
    expect(adapter.resolveApprovalInput("accept", "tool_permission_prompt", screen)).toBeNull();
    expect(adapter.isBusy(screen)).toBe(false);
  });

  it("Codex app-server item/tool/requestUserInput 요청이 ApprovalService를 거쳐 공식 answers 스키마로 응답된다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-codex-rui-"));
    tempDirs.push(dir);
    const config = { dataDir: dir, publicUrl: "http://localhost:14003" } as unknown as AppConfig;
    const database = openDatabase(config);
    const projectId = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('p', ?, 'manual')").run(dir).lastInsertRowid);
    const userId = Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('admin', 'x', 'admin')").run().lastInsertRowid);
    const chatId = Number(database.prepare(`
      INSERT INTO chats(project_id, provider, provider_session_id, tmux_name, status, title, busy)
      VALUES (?, 'codex', 'thread-rui-1', 'tmux-rui', 'running', '질문 테스트', 1)
    `).run(projectId).lastInsertRowid);
    const broadcasts: Array<{ type: string; payload: unknown }> = [];
    const realtime = { broadcast: (type: string, payload: unknown) => broadcasts.push({ type, payload }) } as never;
    const approvals = new ApprovalService(config, database, realtime, { notify: async () => undefined } as never);

    let capturedServerRequest: ((req: { id: number; method: string; params: unknown }) => Promise<unknown>) | undefined;
    const adapter = new CodexStructuredSessionAdapter(
      async ({ onServerRequest }) => {
        capturedServerRequest = onServerRequest as typeof capturedServerRequest;
        const client: CodexStructuredClient = {
          request: vi.fn(async (method: string) => method === "thread/resume" ? { thread: { id: "thread-rui-1" } } : {}),
          close: vi.fn(),
        };
        return client;
      },
      undefined,
      undefined,
      (req) => approvals.awaitCodexAppServerDecision(req),
      undefined,
      (req) => approvals.awaitCodexUserInput(req),
    );

    await adapter.resume({ chatId, cwd: dir, threadId: "thread-rui-1" });
    const responsePromise = capturedServerRequest!({
      id: 42,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-rui-1",
        turnId: "turn-1",
        itemId: "item-1",
        isBlocking: true,
        questions: [
          {
            id: "mode_q",
            header: "방식",
            question: "어떤 모드로 진행할까요?",
            options: [
              { label: "빠르게", description: "핵심만 수정" },
              { label: "꼼꼼하게", description: "테스트 포함 전체 수정" },
            ],
          },
        ],
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    const pending = database.prepare("SELECT id, request_type FROM approvals WHERE chat_id = ? AND status = 'pending'").get(chatId) as { id: string; request_type: string };
    expect(pending.request_type).toBe("app_server_user_input");

    approvals.decide(
      pending.id,
      "accept",
      { id: userId, username: "admin", role: "admin" },
      JSON.stringify({ answers: { mode_q: ["꼼꼼하게"] } }),
    );

    const rpcResponse = await responsePromise;
    expect(rpcResponse).toEqual({
      answers: {
        mode_q: { answers: ["꼼꼼하게"] },
      },
    });
    database.close();
  });

  it("ApprovalCard가 Plan 검토 마크다운 카드와 3종 인터랙티브 질문 카드를 실제 React HTML로 렌더링한다", () => {
    const noop = async () => undefined;
    const planHtml = renderToStaticMarkup(React.createElement(ApprovalCard, {
      item: {
        id: "plan-1",
        provider: "claude",
        request_type: "permission",
        request_payload: JSON.stringify({
          tool_name: "ExitPlanMode",
          tool_input: { plan: "## 작업 계획\n- API 구현\n- UI 검증" },
        }),
      },
      decide: noop,
    }));
    expect(planHtml).toContain("approval-plan");
    expect(planHtml).toContain("계획 승인 · 실행");
    expect(planHtml).toContain("수정 요청");
    expect(planHtml).toContain("<h2>작업 계획</h2>");

    const multiSelectHtml = renderToStaticMarkup(React.createElement(ApprovalCard, {
      item: {
        id: "q-claude",
        provider: "claude",
        request_type: "permission",
        request_payload: JSON.stringify({
          tool_name: "AskUserQuestion",
          tool_input: {
            questions: [{
              header: "옵션",
              question: "포함할 기능을 고르세요",
              multiSelect: true,
              options: [{ label: "Fork", description: "대화 분기 설명" }],
            }],
          },
        }),
      },
      decide: noop,
    }));
    expect(multiSelectHtml).toContain("복수 선택 가능");
    expect(multiSelectHtml).toContain("대화 분기 설명");

    const codexHtml = renderToStaticMarkup(React.createElement(ApprovalCard, {
      item: {
        id: "q-codex",
        provider: "codex",
        request_type: "app_server_user_input",
        request_payload: JSON.stringify({
          questions: [{ id: "k1", header: "인증", question: "API 키 입력", isSecret: true, isOther: true, options: [] }],
        }),
      },
      decide: noop,
    }));
    expect(codexHtml).toContain('type="password"');
    expect(codexHtml).toContain("API 키 입력");

    const agyHtml = renderToStaticMarkup(React.createElement(ApprovalCard, {
      item: {
        id: "q-agy",
        provider: "antigravity",
        request_type: "tool_permission_prompt",
        request_payload: JSON.stringify({
          summary: "1. A\n2. B",
          interactiveQuestion: true,
          question: "배포 방식을 고르세요",
          options: [{ index: "1", label: "Canary" }, { index: "2", label: "Other" }],
        }),
      },
      decide: noop,
    }));
    expect(agyHtml).toContain("1. Canary");
    expect(agyHtml).toContain("2. Other");
  });

  it("Claude 2.1.353 auto mode 우측 플랜 사이드바를 창 구조로 감지·Plan 카드화하고 본문 인용·실행 중·닫힘 화면은 오탐하지 않는다", () => {
    const adapter = new ClaudeAdapter("/tmp/settings.json", {});
    // 한글 전각 문자가 섞여 JS 문자열 길이는 달라도 터미널 열 폭이 일치하는 실측 레이아웃
    const sidebarScreen = [
      `${" ".repeat(60)}│                                   ✕`,
      `● README.md에 주석 1줄 추가 계획을 작성했습니다.${" ".repeat(12)}│   # 계획: README.md 주석 추가`,
      `  Made 1 scratchpad edit +4${" ".repeat(33)}│`,
      `● 검토 후 알려 주세요.${" ".repeat(38)}│   1. README.md 끝에 주석 1줄 추가`,
      `${" ".repeat(60)}│   2. git diff로 확인`,
      `✻ Sautéed for 10s · done 7:00 PM${" ".repeat(28)}│   [ Start ]  enter to start · → to comment · esc to close`,
      `${" ".repeat(60)}│`,
      "─".repeat(90),
      "❯ ",
      "─".repeat(90),
      "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent",
    ].join("\n");

    const hint = adapter.detectApproval(sidebarScreen);
    expect(hint?.requestType).toBe("plan_sidebar_review");
    expect(hint?.executionPermission).toBe(false);
    expect(hint?.planSidebarFocused).toBe(false);
    expect(hint?.plan).toContain("# 계획: README.md 주석 추가");
    expect(hint?.plan).toContain("1. README.md 끝에 주석 1줄 추가");
    expect(hint?.plan).not.toContain("✕");

    // 코멘트 포커스 상태(→ 진입 후 type to comment / type to reply · esc to go back)도 감지한다.
    const focusedScreen = sidebarScreen.replace(
      "[ Start ]  enter to start · → to comment · esc to close",
      "[ Start ]  type to reply · ↑/↓ to move · esc to go back",
    );
    const focusedHint = adapter.detectApproval(focusedScreen);
    expect(focusedHint?.requestType).toBe("plan_sidebar_review");
    expect(focusedHint?.planSidebarFocused).toBe(true);
    expect(adapter.resolveApprovalInput("accept", "plan_sidebar_review", sidebarScreen)).toBe("\r");
    expect(adapter.resolveApprovalInput("decline", "plan_sidebar_review", sidebarScreen)).toBe("\u001b");
    expect(adapter.resolveApprovalInput("cancel", "plan_sidebar_review", sidebarScreen)).toBe("\u001b");

    // 클라이언트 planReviewPayload + ApprovalCard가 Plan 카드로 렌더링한다.
    const spec = planReviewPayload({
      request_type: "plan_sidebar_review",
      provider: "claude",
      request_payload: JSON.stringify({ summary: hint?.summary, plan: hint?.plan, title: "계획 검토 · 실행 승인" }),
    });
    expect(spec).toEqual({
      title: "계획 검토 · 실행 승인",
      plan: hint?.plan,
      toolName: "PlanSidebar",
    });
    const html = renderToStaticMarkup(React.createElement(ApprovalCard, {
      item: {
        id: "plan-sidebar-1",
        provider: "claude",
        request_type: "plan_sidebar_review",
        request_payload: JSON.stringify({ summary: hint?.summary, plan: hint?.plan, title: "계획 검토 · 실행 승인" }),
      },
      decide: async () => undefined,
    }));
    expect(html).toContain("approval-plan");
    expect(html).toContain("계획 승인 · 실행");
    expect(html).toContain("수정 요청");

    // 오탐 방지 1: [ Start ] 승인 후 실행 중(→ to comment + esc to interrupt)
    const startedScreen = sidebarScreen
      .replace("[ Start ]  enter to start · → to comment · esc to close", "→ to comment")
      .replace("auto mode on (shift+tab to cycle)", "auto mode on (shift+tab to cycle) · esc to interrupt");
    expect(adapter.detectApproval(startedScreen)).toBeNull();
    expect(adapter.resolveApprovalInput("accept", "plan_sidebar_review", startedScreen)).toBeNull();

    // 오탐 방지 2: Esc로 사이드바를 닫은 화면
    const closedScreen = [
      "● 계획을 올렸습니다.",
      "─".repeat(90),
      "❯ ",
      "─".repeat(90),
      "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent · → for plan",
    ].join("\n");
    expect(adapter.detectApproval(closedScreen)).toBeNull();

    // 오탐 방지 3: 답변 본문에 푸터 문구를 인용한 화면(우측 분할 세로선 구조 없음)
    const quotedScreen = [
      "● 사이드바 하단에는 `│   [ Start ]  enter to start · → to comment · esc to close`가 표시됩니다.",
      "─".repeat(90),
      "❯ ",
      "─".repeat(90),
      "  ⏵⏵ auto mode on (shift+tab to cycle)",
    ].join("\n");
    expect(adapter.detectApproval(quotedScreen)).toBeNull();

    // 초안 파일(<configDir>/plans/<sessionId>-drafts/plan-for-review.md) 전체 마크다운 읽기 + 경로 검증
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-claude-plan-"));
    tempDirs.push(configDir);
    const historyFile = path.join(configDir, "projects", "-tmp-demo", "33333333-4444-4555-8666-777777777777.jsonl");
    const draftsDir = path.join(configDir, "plans", "33333333-4444-4555-8666-777777777777-drafts");
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    fs.mkdirSync(draftsDir, { recursive: true });
    fs.writeFileSync(path.join(draftsDir, "plan-for-review.md"), "# 전체 마크다운 계획\n\n- 1단계\n- 2단계\n");
    expect(readClaudePlanSidebarDraft(historyFile, "33333333-4444-4555-8666-777777777777")).toBe("# 전체 마크다운 계획\n\n- 1단계\n- 2단계");
    expect(readClaudePlanSidebarDraft(historyFile, "../escape")).toBeNull();
  });
});
