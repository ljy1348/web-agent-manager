import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { startupBlockerMessage } from "../src/server/providers/startup-screen";
import { plainText } from "../src/shared/i18n";

const adapters = { claude: new ClaudeAdapter("", {}), codex: new CodexAdapter(), grok: new GrokAdapter(), agy: new AntigravityAdapter() } satisfies Record<string, ProviderAdapter>;
type Name = keyof typeof adapters;
const fixture = (file: string): string => fs.readFileSync(path.resolve("tests/fixtures", file), "utf8");
const RULE = "─".repeat(80);

// 빈 HOME에서 켠 실제 화면(Claude 2.1.358, Codex 0.180.0, Grok 1.0.116, agy 1.6.5).
const CAPTURED: Array<[Name, string, string]> = [
  ["claude", "claude-theme", "setup"], ["claude", "claude-api-key", "setup"], ["claude", "claude-security", "setup"],
  ["claude", "claude-login", "login"], ["claude", "claude-login-browser", "login"],
  ["codex", "codex-login", "login"], ["codex", "codex-login-other", "login"],
  ["grok", "grok-login", "login"],
  ["agy", "agy-login", "login"], ["agy", "agy-login-browser", "login"],
];

// 로그인해야 나오는 agy 화면은 실제로 켜 보지 못해, 실행 파일에서 뽑은 문구와 순서로 만들었다.
const AGY_COLOR = [" Choose your color scheme:", " > terminal", "   light", "   solarized light", "   colorblind-friendly light", "   dark", "   solarized dark", "   colorblind-friendly dark", "   tokyo night", "", " Migration options:", "   [x] Import extensions from Gemini CLI (0 found)", "", "   [Next]", "", "   ↑/↓ Navigate · enter Confirm"].join("\n");
const AGY_TERMS = [" Terms of Service & Data Use", "", " AI coding agents are known to have certain security risks, including autonomous code execution.", "      Links:", "      - Terms of Service: https://antigravity.google/terms", "", "   [Previous]    [Done]", "", "   ↑/↓ Navigate · enter Confirm"].join("\n");

describe("CLI 첫 실행 화면 (#258)", () => {
  it.each(CAPTURED)("%s의 %s 화면을 알아보고 글을 넣거나 승인 카드로 만들지 않는다", (provider, file, kind) => {
    const adapter = adapters[provider];
    const screen = `${fixture(`startup/${file}.txt`)}\n\n\n`;
    expect(adapter.readStartupBlocker(screen)).toBe(kind);
    expect(adapter.isReady(screen)).toBe(false);
    expect(adapter.readPromptDraft(screen)).toBeNull();
    expect(adapter.detectApproval(screen)).toBeNull();
  });

  it("agy의 색 고르기와 약관 동의를 구분한다", () => {
    expect(adapters.agy.readStartupBlocker(AGY_COLOR)).toBe("setup");
    expect(adapters.agy.readStartupBlocker(AGY_TERMS)).toBe("terms");
    // 1.6.7은 조작 안내를 소문자로 쓴다(#412).
    expect(adapters.agy.readStartupBlocker(AGY_COLOR.replace(/↑.*/g, (line) => line.toLowerCase()))).toBe("setup");
  });

  it("대화에 같은 화면이 인용돼 있으면 첫 실행 화면으로 보지 않는다", () => {
    const composer = { claude: `${RULE}\n❯ \n${RULE}\n  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt`, codex: `${RULE}\n› Ask Codex to do anything\n${RULE}\n  gpt-6 default · ~/project`, grok: `╭${RULE}╮\n│ ❯                 │\n╰${RULE}╯\n  Enter:send`, agy: `${RULE}\n>\n${RULE}\n? for shortcuts` };
    for (const [provider, file] of CAPTURED) expect(adapters[provider].readStartupBlocker(`● 이런 화면입니다.\n${fixture(`startup/${file}.txt`)}\n${composer[provider]}`), file).toBeNull();
    for (const screen of [AGY_COLOR, AGY_TERMS]) expect(adapters.agy.readStartupBlocker(`${screen}\n${composer.agy}`)).toBeNull();
  });

  it("인용한 글 아래에 진짜 승인·신뢰 화면이 뜨면 그대로 승인으로 알아본다", () => {
    const prompts: Record<Name, string[]> = { claude: ["claude/approval.txt"], codex: ["codex/approval-collapsed.txt", "trust/codex-0.160.0.txt", "update/codex-0.157.1.txt"], grok: ["grok/approval.txt", "trust/grok-1.0.46.txt"], agy: ["antigravity/approval.txt", "antigravity/trust.txt"] };
    for (const [provider, file] of CAPTURED) for (const prompt of prompts[provider]) {
      const adapter = adapters[provider];
      const type = adapter.detectApproval(fixture(prompt))?.requestType;
      expect(type, prompt).toBeTruthy();
      expect(adapter.detectApproval(`${fixture(`startup/${file}.txt`)}\n${fixture(prompt)}`)?.requestType, `${file} + ${prompt}`).toBe(type);
    }
  });

  it("종류마다 할 일을 알려 준다", () => {
    expect(plainText(startupBlockerMessage("Grok", "login"))).toContain("로그인한 뒤 다시");
    expect(plainText(startupBlockerMessage("Antigravity", "terms"))).toContain("약관 동의");
    expect(plainText(startupBlockerMessage("Antigravity", "setup"))).toContain("터미널 탭에서 설정");
  });
});
