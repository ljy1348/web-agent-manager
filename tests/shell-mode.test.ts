import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";

const edge = "─".repeat(100);
// 2026-12-24에 실제 CLI에 `! echo wam-test`를 붙여 넣은 화면의 아랫부분이다.
const flat = (line: string, footer: string): string => ["● 이전 답변", "", `\u001b[38;5;211m${edge}`, line, `\u001b[38;5;211m${edge}`, footer].join("\n");
const boxed = (line: string): string => [`  ╭${edge}╮`, `  │ ${line.padEnd(98)}│`, `  ╰${edge}╯`, "  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts"].join("\n");

describe("셸 모드 입력창 (#195)", () => {
  const claude = new ClaudeAdapter("", {});
  const codex = new CodexAdapter();
  const grok = new GrokAdapter();

  it("Claude·Codex·Grok에서 '!'로 바뀐 입력창의 글을 읽는다", () => {
    expect(claude.readPromptDraft(flat("!  \u001b[39mecho wam-test", "  ! for shell mode\u001b[39m"))).toBe("! echo wam-test");
    expect(codex.readPromptDraft(flat("!  echo wam-test", "  GPT-6.3 Astra high · /work"))).toBe("! echo wam-test");
    expect(grok.readPromptDraft(boxed("! echo wam-test"))).toBe("! echo wam-test");
  });

  it("비어 있는 셸 모드는 빈 입력창으로 보지 않아 다음 글이 명령으로 실행되지 않게 한다", () => {
    const empty = flat("! ", "  ! for shell mode");
    const suggested = flat("! \u001b[2m\u001b[39mTry \"edit ChatView.tsx to…\"\u001b[0m", "  ! for shell mode");
    for (const screen of [empty, suggested]) {
      expect(claude.readPromptDraft(screen)).toBe("!");
      expect(claude.isReady(screen)).toBe(false);
    }
  });

  it("답변이나 실행한 명령의 '!' 줄은 입력창으로 보지 않는다", () => {
    const screen = ["!  aws login", "  ⎿  Attempting to open your default browser.", edge, "❯ ", edge, "  ? for shortcuts"].join("\n");
    expect(claude.readPromptDraft(screen)).toBe("");
    expect(claude.readPromptDraft(["! 주의", "  계속할까요?", "  승인 대기"].join("\n"))).toBeNull();
  });

  it("Claude가 기록한 셸 명령은 친 그대로, 출력은 시스템 항목으로 보여준다", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-shell-mode-"));
    try {
      const file = path.join(directory, "00000000-0000-4000-8000-000000000195.jsonl");
      fs.writeFileSync(file, ["안녕", "<bash-input> aws login</bash-input>", "<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>"].map((content, index) => JSON.stringify({
        type: "user", uuid: `u${index}`, sessionId: "00000000-0000-4000-8000-000000000195", cwd: directory, timestamp: `2026-12-24T11:32:2${index}.000Z`, message: { role: "user", content },
      })).join("\n"));
      const messages = claude.parseHistoryFile(file)!.messages;
      expect(messages[1]).toMatchObject({ role: "user", content: "! aws login" });
      expect(messages[2]).toMatchObject({ role: "system", kind: "local_command" });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
