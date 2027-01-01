import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";

// git 저장소로 만든 새 프로젝트에서 처음 띄울 때 실제로 캡처한 화면(WAM과 같은 256x36, 경로만 예시로 교체).
const fixture = (name: string): string => fs.readFileSync(path.resolve("tests/fixtures/trust", name), "utf8");

// Claude 2.1.289 실측 화면. 번호 없는 2지선다이고 기본 커서가 "No, exit"라, 모르고 Enter를 보내면 Claude가 종료됐다.
const TRUST_SCREEN = [
  "────────────────────────────────────────────────────────────",
  " Accessing workspace:",
  "",
  " /home/user/Projects/sample",
  "",
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.",
  "",
  " Claude Code'll be able to read, edit, and execute files here.",
  "",
  " Security guide",
  "",
  " ❯ No, exit",
  "   Yes, I trust this folder",
  "",
  " Enter to confirm · Esc to cancel",
  "",
  "",
].join("\n");

describe("Claude 작업 폴더 신뢰 확인", () => {
  const adapter = new ClaudeAdapter("", {});

  it("최신 신뢰 2지선다를 trust_directory 승인 요청으로 감지하고 입력 준비로 보지 않는다", () => {
    expect(adapter.detectApproval(TRUST_SCREEN)?.requestType).toBe("trust_directory");
    expect(adapter.isReady(TRUST_SCREEN)).toBe(false);
  });

  it("승인은 커서를 Yes로 내린 뒤 Enter, 이미 Yes면 Enter만, 거부는 Esc로 답한다", () => {
    expect(adapter.resolveApprovalInput("accept", "trust_directory", TRUST_SCREEN)).toBe("\u001b[B\r");
    const onYes = TRUST_SCREEN.replace(" ❯ No, exit", "   No, exit").replace("   Yes, I trust this folder", " ❯ Yes, I trust this folder");
    expect(adapter.detectApproval(onYes)?.requestType).toBe("trust_directory");
    expect(adapter.resolveApprovalInput("accept", "trust_directory", onYes)).toBe("\r");
    expect(adapter.resolveApprovalInput("decline", "trust_directory", TRUST_SCREEN)).toBe("\u001b");
    // 다른 요청은 기존 고정 매핑 그대로다.
    expect(adapter.resolveApprovalInput("accept", "confirm_yn", "")).toBe("y\r");
  });

  it("대화나 도구 출력에 같은 문구가 지나간 화면은 감지하지 않는다", () => {
    const passed = `${TRUST_SCREEN}\n⏺ 폴더를 신뢰했습니다. 작업을 시작합니다.\n\n────────\n❯ \n────────\n  ⏵⏵ auto mode on (shift+tab to cycle)`;
    expect(adapter.detectApproval(passed)).toBeNull();
    const quoted = "⏺ 화면에 'Yes, I trust this folder'와 'Enter to confirm · Esc to cancel'이 보이면 신뢰를 고르세요.\n\n❯ ";
    expect(adapter.detectApproval(quoted)).toBeNull();
  });

  it.each(["claude-2.1.352-hooks.txt", "claude-2.1.352-hooks-narrow.txt"])("훅이 든 저장소를 통째로 신뢰할지 묻는 화면도 감지하고, 카드에 폴더와 저장소를 모두 보인다 (%s)", (name) => {
    const screen = fixture(name); const asked = adapter.detectApproval(screen);
    expect(asked?.requestType).toBe("trust_directory");
    expect(asked?.summary).toMatch(/^Accessing workspace:[^]*sample-task[^]*configures hooks[^]*Projects\/sample/);
    expect(adapter.isReady(screen)).toBe(false);
    expect(adapter.resolveApprovalInput("accept", "trust_directory", screen)).toBe("\u001b[B\r");
    expect(adapter.resolveApprovalInput("decline", "trust_directory", screen)).toBe("\u001b");
  });
});

describe("Codex·Grok 작업 폴더 신뢰 확인", () => {
  it("Codex 0.160.0의 새 신뢰 메뉴(Trust and continue / enter continue)를 감지하고 번호로 답한다", () => {
    const codex = new CodexAdapter([], {});
    const screen = fixture("codex-0.160.0.txt");
    expect(codex.isReady(screen)).toBe(false);
    expect(codex.detectApproval(screen)?.requestType).toBe("trust_directory");
    expect(codex.resolveApprovalInput("accept", "trust_directory", screen)).toBe("1\r");
    expect(codex.resolveApprovalInput("decline", "trust_directory", screen)).toBe("2\r");
  });

  it("Grok 1.0.46의 신뢰 화면(Yes, proceed y / No, quit n)을 감지하고 표시된 단축키로 답한다", () => {
    const grok = new GrokAdapter({});
    const screen = fixture("grok-1.0.46.txt");
    expect(grok.isReady(screen)).toBe(false);
    expect(grok.detectApproval(screen)?.requestType).toBe("trust_directory");
    expect(grok.resolveApprovalInput("accept", "trust_directory", screen)).toBe("y");
    expect(grok.resolveApprovalInput("decline", "trust_directory", screen)).toBe("n");
    // 신뢰 뒤 일반 화면으로 넘어갔으면 아무 키도 보내지 않는다.
    expect(grok.resolveApprovalInput("accept", "trust_directory", `${screen}\n⏺ 작업을 시작합니다.`)).toBeNull();
  });
});
