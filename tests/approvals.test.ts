import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalCard } from "../src/client/components/ApprovalCard";
import { approvalActions, approvalSummary, chatActivity, needsAnswer } from "../src/client/lib/approvals";

describe("승인 요약·버튼 라벨", () => {
  it("Claude PermissionRequest 훅(permission)은 tool_name/tool_input에서 실제 명령을 요약한다", () => {
    const item = {
      request_type: "permission",
      request_payload: JSON.stringify({
        session_id: "s1",
        cwd: "/home/testuser/project",
        tool_name: "Bash",
        tool_input: { command: "curl -s https://example.com", description: "외부 네트워크 요청" },
      }),
    };
    expect(approvalSummary(item)).toBe("Bash: curl -s https://example.com\ndescription: 외부 네트워크 요청");
  });

  it("permission의 tool_input이 file_path만 있으면 그걸 요약으로 쓴다", () => {
    const item = {
      request_type: "permission",
      request_payload: JSON.stringify({ tool_name: "Write", tool_input: { file_path: "/tmp/out.txt", content: "hello" } }),
    };
    expect(approvalSummary(item)).toBe("Write: /tmp/out.txt\ncontent: hello");
  });

  it("ExitPlanMode는 plan 전문을 자르지 않고 그대로 요약으로 쓴다", () => {
    // 실제 사용자가 보고한 문제(2026-07-08): plan 필드가 command/file_path/path 중 어디에도
    // 안 걸려 JSON.stringify 후 300자로 잘리면서 계획 앞부분만(그것도 줄바꿈이 이스케이프된 채로)
    // 보였다.
    const longPlan = "# 제목\n\n".padEnd(500, "긴 계획 내용 ");
    const item = {
      request_type: "permission",
      request_payload: JSON.stringify({ tool_name: "ExitPlanMode", tool_input: { plan: longPlan, planFilePath: "/root/.claude/plans/x.md" } }),
    };
    expect(approvalSummary(item)).toBe(`ExitPlanMode: ${longPlan}\nplanFilePath: /root/.claude/plans/x.md`);
  });

  it("permission인데 tool_name이 없으면 기존처럼 request_type을 보여준다", () => {
    const item = { request_type: "permission", request_payload: "{}" };
    expect(approvalSummary(item)).toBe("permission");
  });

  it("terminal_approval 등 summary가 담긴 유형은 그대로 사용한다", () => {
    const item = { request_type: "terminal_approval", request_payload: JSON.stringify({ summary: "1. Yes\n2. No" }) };
    expect(approvalSummary(item)).toBe("1. Yes\n2. No");
  });

  it("confirm_yn·trust_directory는 각각 2개의 액션만 반환한다", () => {
    expect(approvalActions({ request_type: "confirm_yn" })).toHaveLength(2);
    expect(approvalActions({ request_type: "trust_directory" })).toHaveLength(2);
  });

  it("resume_session_prompt는 요약 재개를 사용자가 직접 고르는 3개 액션을 반환한다", () => {
    expect(approvalActions({ request_type: "resume_session_prompt" }).map((action) => action.label)).toEqual([
      "요약해서 재개 (권장)",
      "전체 세션 그대로 재개",
      "다시 묻지 않음",
    ]);
  });

  it("browser_permission_prompt는 브라우저 확장 선택지 의미 그대로 3개 액션을 반환한다", () => {
    expect(approvalActions({ request_type: "browser_permission_prompt" }).map((action) => action.label)).toEqual([
      "확장 설치",
      "이번엔 안 함",
      "다시 묻지 않음",
    ]);
  });

  it("리밋 재개 대기 중인 채팅은 별도 상태로 표시한다", () => {
    expect(chatActivity({ id: 1, status: "running", busy: 0, rate_limit_waiting: 1 }, [])).toEqual({
      label: "리밋 대기",
      className: "rate-limited",
    });
  });

  it("이미 답한 승인은 권한 요청으로 보지 않는다", () => {
    const chat = { id: 1, status: "running", busy: 1 };
    expect(chatActivity(chat, [{ chat_id: 1, status: "accepted" }, { chat_id: 2, status: "pending" }]).label).toBe("작업중");
    expect(chatActivity(chat, [{ chat_id: 1, status: "accepted" }, { chat_id: 1, status: "pending" }]).label).toBe("권한 요청");
  });

  it("다른 앱에서 작업 중인 대화는 WAM에서 켜면 WAM의 상태를 따른다 (#151)", () => {
    expect(chatActivity({ id: 1, status: "stopped", external_busy: 1 }, [])).toEqual({ label: "앱 작업중", className: "working" });
    expect(chatActivity({ id: 1, status: "running", busy: 0, external_busy: 1 }, [])).toEqual({ label: "대기중", className: "idle" });
  });

  it("앱에서 답변이 끝난 대화는 24시간 동안 앱 완료로 보이고 WAM에서 켜면 WAM의 상태를 따른다 (#197)", () => {
    const ago = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();
    expect(chatActivity({ id: 1, status: "stopped", external_done_at: ago(1) }, [])).toEqual({ label: "앱 완료", className: "completed" });
    expect(chatActivity({ id: 1, status: "stopped", external_busy: 1, external_done_at: ago(1) }, []).label).toBe("앱 작업중");
    expect(chatActivity({ id: 1, status: "stopped", external_done_at: ago(25) }, []).label).toBe("종료");
    expect(chatActivity({ id: 1, status: "running", external_done_at: ago(1) }, []).label).toBe("대기중");
  });

  it("종료된 채팅은 옛 busy 값이 남아 있어도 종료로 표시한다", () => {
    expect(chatActivity({ id: 159, status: "stopped", busy: 1, rate_limit_waiting: 0 }, [])).toEqual({
      label: "종료",
      className: "stopped",
    });
  });
});

describe("Codex 훅 승인 카드(#95)", () => {
  it("Codex PermissionRequest는 세션 허용 없이 1회 허용·거부만 보여주고 명령을 요약한다", () => {
    const item = { provider: "codex", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "touch /tmp/x", description: null } }) };
    expect(approvalActions(item).map((action) => action.decision)).toEqual(["accept", "decline"]);
    expect(approvalSummary(item)).toBe("Bash: touch /tmp/x");
    // Claude 권한 요청은 기존처럼 세션 허용을 유지한다.
    expect(approvalActions({ provider: "claude", request_type: "permission" }).map((action) => action.decision)).toEqual(["accept", "acceptForSession", "decline"]);
  });
});

describe("제때 답하지 못한 요청(#432)", () => {
  it("시간이 지난 카드는 무엇을 물었는지 보여주고, 허용 대신 다시 묻기를 준다", () => {
    const item = { id: "a", provider: "claude", chat_id: 1, status: "expired", late_state: "open", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm publish" } }) };
    const html = (patch = {}) => renderToStaticMarkup(createElement(ApprovalCard, { item: { ...item, ...patch }, decide: async () => undefined }));
    expect(html()).toContain("npm publish"); expect(html()).toContain("거부한 것은 아닙니다"); expect(html()).toContain("다시 묻기"); expect(html()).not.toContain("허용");
    expect(html({ late_state: "waiting" })).not.toContain("다시 묻기</button>");
    expect(html({ request_payload: JSON.stringify({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "어느 쪽으로 할까요?", options: [{ label: "왼쪽" }] }] } }) })).toContain("어느 쪽으로 할까요?");
    expect(["open", "waiting", "failed", "sent", "closed"].filter((late_state) => needsAnswer({ ...item, late_state }))).toEqual(["open", "waiting", "failed"]);
    // 옛 버전의 컴퓨터가 준 카드는 그대로 답할 수 있다.
    expect(html({ status: "pending", late_state: undefined })).toContain("허용");
    expect(html({ status: "pending", expires_at: new Date().toISOString() })).toContain("답이 없으면 실행하지 않습니다");
  });
});
