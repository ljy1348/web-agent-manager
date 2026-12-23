import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectedUsageCards } from "../src/client/lib/connected-usage";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { accountFingerprint } from "../src/server/services/account-fingerprint";
import { UsageMonitor } from "../src/server/services/usage-monitor";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

// 테스트가 끝나면 지워지는 임시 폴더를 만든다.
function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-connected-usage-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Claude 설정 파일이 있는 계정 폴더를 만든다.
function claudeDirectory(accountUuid: string, organizationUuid?: string): string {
  const directory = temporaryDirectory();
  fs.writeFileSync(path.join(directory, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid, organizationUuid, emailAddress: "someone@example.com" } }));
  return directory;
}

// 서명 없는 가짜 ID 토큰으로 Codex 로그인 파일을 만든다.
function codexDirectory(userId: string, workspaceId: string): string {
  const directory = temporaryDirectory();
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_user_id: userId } })).toString("base64url");
  fs.writeFileSync(path.join(directory, "auth.json"), JSON.stringify({ tokens: { id_token: `x.${payload}.x`, account_id: workspaceId } }));
  return directory;
}

describe("계정 비교 해시 (#121)", () => {
  it("Claude는 계정과 조직이 모두 같을 때만 같고, 원래 값을 드러내지 않는다", () => {
    const key = (account: string, organization?: string) => accountFingerprint("claude", { CLAUDE_CONFIG_DIR: claudeDirectory(account, organization) });
    expect(key("user-a", "org-1")).toMatch(/^[0-9a-f]{64}$/);
    expect(key("user-a", "org-1")).toBe(key("user-a", "org-1"));
    expect(key("user-a", "org-1")).not.toBe(key("user-a", "org-2"));
    expect(key("user-a")).toBeNull();
  });

  it("같은 Codex 워크스페이스라도 사용자가 다르면 다르다", () => {
    const key = (user: string, workspace: string) => accountFingerprint("codex", { CODEX_HOME: codexDirectory(user, workspace) });
    expect(key("user-a", "team")).toBe(key("user-a", "team"));
    expect(key("user-a", "team")).not.toBe(key("user-b", "team"));
  });

  it("로그인 파일이 없거나 agy면 알 수 없음으로 둔다", () => {
    expect(accountFingerprint("codex", { CODEX_HOME: temporaryDirectory() })).toBeNull();
    expect(accountFingerprint("grok", { GROK_HOME: temporaryDirectory() })).toBeNull();
    expect(accountFingerprint("antigravity", {})).toBeNull();
  });

  it("조회에 성공할 때만 계정을 새로 저장해 숫자와 어긋나지 않는다", () => {
    const database = openDatabase({ dataDir: temporaryDirectory() } as unknown as AppConfig);
    cleanup.push(() => database.close());
    const account = database.prepare("SELECT * FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number };
    let directory = claudeDirectory("user-a", "org-1");
    const monitor = new UsageMonitor(database, [], { broadcast: vi.fn() } as never, { environment: () => ({ CLAUDE_CONFIG_DIR: directory }) } as never);
    const update = (patch: object) => (monitor as unknown as { update(state: object, patch: object): void }).update({ adapter: { id: "claude" } as ProviderAdapter, account }, patch);
    update({ monitor_status: "ready", last_success_at: "2026-12-23T00:00:00.000Z" });
    const first = monitor.list()[0].account_key;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    directory = claudeDirectory("user-b", "org-1");
    update({ data_status: "stale" });
    expect(monitor.list()[0].account_key).toBe(first);
    update({ last_success_at: "2026-12-23T00:05:00.000Z" });
    expect(monitor.list()[0].account_key).not.toBe(first);
  });
});

describe("연결된 컴퓨터 사용량 카드 고르기 (#121)", () => {
  const item = (provider: string, key: string | null, percent = 10, at = "2026-12-23T00:00:00.000Z") => ({
    provider, account_id: 1, account_key: key, data_status: "fresh", last_success_at: at,
    details_json: JSON.stringify({ windows: [{ id: "weekly", label: "Weekly", usedPercent: percent, remainingPercent: 100 - percent, resetAt: null }] }),
  });

  it("메인과 같은 계정은 숨기고, 여러 컴퓨터가 함께 쓰는 계정은 최근 값 하나로 묶는다", () => {
    const cards = connectedUsageCards([item("claude", "a")], [
      { name: "사무실", usage: [item("claude", "a"), item("codex", "b", 20)] },
      { name: "노트북", usage: [item("codex", "b", 35, "2026-12-23T00:10:00.000Z")] },
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0].computers).toEqual(["사무실", "노트북"]);
    expect(cards[0].item.last_success_at).toBe("2026-12-23T00:10:00.000Z");
  });

  it("계정을 모르면 컴퓨터별로 두고, 공급자가 다르거나 숫자가 없는 항목은 구분한다", () => {
    const cards = connectedUsageCards([item("claude", null), item("grok", "a")], [
      { name: "사무실", usage: [item("claude", null), item("codex", "a"), { provider: "grok", account_id: 1, account_key: null, error_code: "auth_required" }] },
      { name: "노트북", usage: [item("claude", null)] },
    ]);
    expect(cards.map((card) => [card.item.provider, card.computers])).toEqual([["claude", ["사무실"]], ["codex", ["사무실"]], ["claude", ["노트북"]]]);
  });
});
