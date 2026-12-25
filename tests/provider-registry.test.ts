import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/server/providers/antigravity";
import { ClaudeAdapter } from "../src/server/providers/claude";
import { CodexAdapter } from "../src/server/providers/codex";
import { GrokAdapter } from "../src/server/providers/grok";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { isProvider, PROVIDER_EXCEPTIONS, PROVIDER_IDS, PROVIDER_INFO, providersWith } from "../src/shared/providers";

const root = path.join(__dirname, "..");
const REGISTRY = path.join("src", "shared", "providers.ts");
const ID = '"(?:claude|codex|grok|antigravity)"';
// 공급자를 둘 넘게 늘어놓은 배열·타입·선택지. 이런 목록은 공통 파일에서만 만든다.
const LISTS = [
  new RegExp(`${ID}(?:\\s*,\\s*${ID}){1,}`),
  new RegExp(`${ID}(?:\\s*\\|\\s*${ID}){2,}`),
  /<option value="(?:claude|codex|grok|antigravity)">/,
  /\bclaude: "Claude"/,
];

function sources(directory: string): string[] {
  return fs.readdirSync(path.join(root, directory), { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file)).map((file) => path.join(directory, file));
}

describe("공급자 공통 정의(#229)", () => {
  it("공급자 목록과 이름을 다른 파일에 다시 적지 않는다", () => {
    const repeated = [...sources("src"), path.join("scripts", "web-agent-manager-agent.ts")].filter((file) => file !== REGISTRY).flatMap((file) =>
      fs.readFileSync(path.join(root, file), "utf8").split("\n").flatMap((line, index) => LISTS.some((pattern) => pattern.test(line)) ? [`${file}:${index + 1} ${line.trim().slice(0, 140)}`] : []));
    expect(repeated).toEqual([]);
  });

  it("공급자마다 이름과 명령이 있고, 기능에서 빠진 공급자에는 사유가 있다", () => {
    expect(PROVIDER_IDS).toEqual(["codex", "claude", "grok", "antigravity"]);
    for (const id of PROVIDER_IDS) {
      expect(PROVIDER_INFO[id].label).toBeTruthy();
      expect(PROVIDER_INFO[id].command).toBeTruthy();
    }
    for (const [feature, exceptions] of Object.entries(PROVIDER_EXCEPTIONS)) for (const [provider, reason] of Object.entries(exceptions)) {
      expect(isProvider(provider), feature).toBe(true);
      expect(reason.length, `${feature}.${provider}`).toBeGreaterThan(10);
    }
    expect(providersWith("extraAccounts")).toEqual(["codex", "claude", "grok"]);
    expect(isProvider("github")).toBe(false);
  });

  it("어댑터가 기능을 빠뜨리면 공통 파일에 사유가 있어야 한다", () => {
    const adapters: ProviderAdapter[] = [new CodexAdapter([], {}), new ClaudeAdapter("", {}), new GrokAdapter(), new AntigravityAdapter()];
    expect(adapters.map((adapter) => adapter.id)).toEqual([...PROVIDER_IDS]);
    const having = (check: (adapter: ProviderAdapter) => unknown) => adapters.filter(check).map((adapter) => adapter.id);
    expect(having((adapter) => adapter.supportsFork)).toEqual(providersWith("fork"));
    expect(having((adapter) => adapter.readPromptSuggestion)).toEqual(providersWith("promptSuggestion"));
    // 모든 공급자가 갖춰야 하는 기능
    for (const [name, check] of Object.entries<(adapter: ProviderAdapter) => unknown>({
      "이름 바꾸기": (adapter) => adapter.supportsSessionRename,
      "CLI 대기열": (adapter) => adapter.readCliQueue,
      "바로 보내기": (adapter) => adapter.cliSendNowKey,
      "승인과 질문 답변": (adapter) => adapter.resolveApprovalInput,
      "한도 안내 답변": (adapter) => adapter.resolveRateLimitInput,
      "모델 변경": (adapter) => adapter.applyModelSelection,
      "쓰던 글 보호": (adapter) => adapter.readPromptDraft,
    })) expect(having(check), name).toEqual([...PROVIDER_IDS]);
  });
});
