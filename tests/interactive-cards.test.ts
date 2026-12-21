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
});
