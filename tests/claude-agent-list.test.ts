import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { TerminalScreen } from "../src/server/services/terminal-screen";

const screen = fs.readFileSync(path.join(__dirname, "fixtures/claude/agent-list.txt"), "utf8").replace(/\r/g, "");
const adapter = new ClaudeAdapter("", {});

describe("Claude 상태줄 아래의 서브 에이전트 목록 (#353)", () => {
  it("목록이 길어도 입력창, 작업 중 표시, 권한 모드를 읽는다", () => {
    expect(adapter.readPromptDraft(screen)).toBe(""); expect(adapter.isBusy(screen)).toBe(true); expect(adapter.isReady(screen)).toBe(false);
    expect(adapter.detectPermissionMode(screen)).toBe("auto mode on");
    expect(adapter.readPromptDraft(screen.replace("❯\u00a0", "❯ 쓰던 글"))).toBe("쓰던 글"); expect(adapter.readPromptDraft(screen.replace("❯\u00a0", "! ls"))).toBe("! ls");
    expect(adapter.isReady(screen.replace("✻ Puttering… (3m 12s · ↓ 26.7k tokens)", "").replace(" · esc to interrupt", ""))).toBe(true);
  });

  it("서버가 읽는 빈 줄 없는 화면에서도, 에이전트가 많아도 읽는다", async () => {
    const list = screen.trimEnd().split("\n"); const agent = list.at(-1)!; const main = list.findIndex((line) => /● main$/.test(line));
    for (const count of [1, 3, 6, 12]) {
      const value = new TerminalScreen({ cols: 256, rows: 60, scrollback: 0 });
      await new Promise<void>((done) => { value.write([...list.slice(0, main + 1), ...Array<string>(count).fill(agent)].join("\r\n")); setTimeout(done, 50); });
      const text = value.visibleText();
      expect(text).toContain("● main"); expect(adapter.readPromptDraft(text), String(count)).toBe(""); expect(adapter.detectPermissionMode(text), String(count)).toBe("auto mode on");
    }
  });

  it("다 보이지 않아 줄인 목록에서도 입력창을 읽는다 (#361)", () => {
    for (const more of ["  ↓ 4 more", "  ↑ 2 more\n  ↓ 4 more"]) {
      const text = `${screen.trimEnd()}\n${more}`;
      expect(adapter.readPromptDraft(text)).toBe(""); expect(adapter.isBusy(text)).toBe(true); expect(adapter.detectPermissionMode(text)).toBe("auto mode on");
    }
    const middle = screen.trimEnd().split("\n"); middle.splice(middle.findIndex((line) => /● main$/.test(line)) + 1, 0, "  ↑ 2 more");
    expect(adapter.readPromptDraft(middle.join("\n"))).toBe("");
  });

  it("비슷하게 생긴 답변은 떼지 않는다", () => {
    const said = screen.slice(screen.indexOf("  ● main")).trimEnd();
    // 목록 아래에 다른 글이 있으면 지나간 답변이다.
    expect(adapter.readPromptDraft(`${said}\n\n❯ 새 글\n${"─".repeat(40)}\n  ? for shortcuts`)).toBe("새 글");
    expect(adapter.readPromptDraft("❯ 1. Yes\n\n● main\n● 다른 줄")).toBeNull();
  });
});
