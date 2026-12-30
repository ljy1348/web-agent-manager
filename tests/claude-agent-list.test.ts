import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../src/server/providers/claude";

const screen = fs.readFileSync(path.join(__dirname, "fixtures/claude/agent-list.txt"), "utf8").replace(/\r/g, "");
const adapter = new ClaudeAdapter("", {});

describe("Claude 상태줄 아래의 서브 에이전트 목록 (#353)", () => {
  it("목록이 길어도 입력창, 작업 중 표시, 권한 모드를 읽는다", () => {
    expect(adapter.readPromptDraft(screen)).toBe(""); expect(adapter.isBusy(screen)).toBe(true); expect(adapter.isReady(screen)).toBe(false);
    expect(adapter.detectPermissionMode(screen)).toBe("auto mode on");
    expect(adapter.readPromptDraft(screen.replace("❯\u00a0", "❯ 쓰던 글"))).toBe("쓰던 글"); expect(adapter.readPromptDraft(screen.replace("❯\u00a0", "! ls"))).toBe("! ls");
    expect(adapter.isReady(screen.replace("✻ Puttering… (3m 12s · ↓ 26.7k tokens)", "").replace(" · esc to interrupt", ""))).toBe(true);
  });

  it("비슷하게 생긴 답변은 떼지 않는다", () => {
    const said = screen.slice(screen.indexOf("  ● main")).trimEnd();
    // 목록 아래에 다른 글이 있으면 지나간 답변이다.
    expect(adapter.readPromptDraft(`${said}\n\n❯ 새 글\n${"─".repeat(40)}\n  ? for shortcuts`)).toBe("새 글");
    expect(adapter.readPromptDraft("❯ 1. Yes\n\n● main\n● 다른 줄")).toBeNull();
  });
});
