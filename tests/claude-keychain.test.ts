import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { needsClaudeKeychain } from "../src/client/lib/format";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { collectClaudeUsage } from "../src/server/providers/claude-usage-collector";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { ClaudeKeychain, claudeKeychainService } from "../src/server/services/claude-keychain";
import { UsageMonitor } from "../src/server/services/usage-monitor";

const cleanup: Array<() => void> = [];
const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "keychain-token" } });

// 테스트가 끝나면 지워지는 임시 폴더를 만든다.
function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-keychain-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// 가짜 security 명령을 쓰는 키체인과 DB를 만든다.
function setup(platform: NodeJS.Platform = "darwin", result = { code: 0, stdout: `${LOGIN}\n` }) {
  const database = openDatabase({ dataDir: temporaryDirectory() } as unknown as AppConfig);
  cleanup.push(() => database.close());
  const run = vi.fn(async (_args: string[]) => result);
  return { database, run, keychain: new ClaudeKeychain(database, platform, run) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (cleanup.length) cleanup.pop()!();
});

describe("macOS 키체인의 Claude 로그인 정보(#207)", () => {
  it("켜기 전에는 키체인을 건드리지 않고, 켜면 그 항목만 읽는다", async () => {
    const { keychain, run } = setup();
    expect(keychain.state()).toBe("off");
    expect(await keychain.read(null)).toBeNull();
    expect(run).not.toHaveBeenCalled();

    keychain.setEnabled(true);
    expect(await keychain.read(null)).toBe(LOGIN);
    expect(run).toHaveBeenCalledWith(["find-generic-password", "-s", "Claude Code-credentials", "-w"]);

    keychain.setEnabled(false);
    expect(await keychain.read(null)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("설정 폴더가 따로 있는 계정은 CLI와 같은 이름의 항목을 읽는다", () => {
    const hash = createHash("sha256").update("/Users/me/claude-work").digest("hex").slice(0, 8);
    expect(claudeKeychainService("/Users/me/claude-work")).toBe(`Claude Code-credentials-${hash}`);
  });

  it("거절되면 다시 켤 때까지 묻지 않고, 항목이 없을 때는 막힌 것으로 보지 않는다", async () => {
    const denied = setup("darwin", { code: 128, stdout: "" });
    denied.keychain.setEnabled(true);
    await denied.keychain.read(null);
    await denied.keychain.read(null);
    expect(denied.run).toHaveBeenCalledTimes(1);
    expect(denied.keychain.state()).toBe("blocked");
    denied.keychain.setEnabled(true);
    expect(denied.keychain.state()).toBe("on");

    const missing = setup("darwin", { code: 44, stdout: "" });
    missing.keychain.setEnabled(true);
    expect(await missing.keychain.read(null)).toBeNull();
    expect(missing.keychain.state()).toBe("on");
  });

  it("macOS가 아니면 켤 수 없고 상태도 보이지 않는다", () => {
    const { keychain } = setup("linux");
    expect(keychain.state()).toBeNull();
    expect(() => keychain.setEnabled(true)).toThrow("macOS");
  });
});

describe("Claude 사용량 조회의 키체인 연결(#207)", () => {
  it("파일이 없을 때만 키체인 로그인으로 조회하고 초기화권을 가져온다", async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      five_hour: { utilization: 40, resets_at: "2026-12-25T08:00:00Z" },
      cedar_ember: { grants: [{ id: "grant", resets_left: 1, ends_at: "2026-12-26T08:00:00Z" }] },
    }));
    vi.stubGlobal("fetch", fetcher);
    const directory = temporaryDirectory();
    const readCredentials = vi.fn(async () => LOGIN);
    const { record } = await collectClaudeUsage({ environment: { CLAUDE_CONFIG_DIR: directory }, includeResetCredits: true, readCredentials });
    expect(readCredentials).toHaveBeenCalledWith(directory);
    expect((fetcher.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe("Bearer keychain-token");
    expect(JSON.parse(record.details_json!).rateLimitResetCredits).toMatchObject({ availableCount: 1, expiresAt: "2026-12-26T08:00:00.000Z" });

    fs.writeFileSync(path.join(directory, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "file-token" } }));
    await collectClaudeUsage({ environment: { CLAUDE_CONFIG_DIR: directory }, readCredentials });
    expect(readCredentials).toHaveBeenCalledTimes(1);
  });

  it("깨진 로그인 정보의 내용을 오류 문구에 넣지 않는다", async () => {
    const attempt = collectClaudeUsage({ environment: { CLAUDE_CONFIG_DIR: temporaryDirectory() }, readCredentials: async () => "secret-token-value" });
    await expect(attempt).rejects.toThrow("not valid JSON");
    await expect(attempt).rejects.not.toThrow("secret");
  });

  it("목록에 키체인 상태를 싣고, 켜면 초기화권까지 바로 다시 확인한다", () => {
    const { database, keychain } = setup();
    const accountId = (database.prepare("SELECT id FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number }).id;
    database.prepare("INSERT INTO usage_status(provider, account_id, monitor_status, data_status) VALUES ('claude', ?, 'ready', 'fresh')").run(accountId);
    const adapter = { id: "claude" } as unknown as ProviderAdapter;
    const monitor = new UsageMonitor(database, [adapter], { broadcast: vi.fn() } as never, { environment: () => ({}) } as never);
    expect(monitor.list()[0].claude_keychain).toBeUndefined();
    monitor.setClaudeKeychain(keychain);
    expect(monitor.list()[0].claude_keychain).toBe("off");

    const state = { adapter, account: { id: accountId }, resetCreditsCheckedAt: Date.now() };
    (monitor as any).monitors.set(`claude:${accountId}`, state);
    const refresh = vi.spyOn(monitor, "refresh").mockImplementation(() => undefined);
    monitor.setClaudeKeychainEnabled(true);
    expect(state.resetCreditsCheckedAt).toBeUndefined();
    expect(refresh).toHaveBeenCalledWith("claude");
    expect(monitor.list()[0].claude_keychain).toBe("on");
  });

  it("직접 조회가 되거나 초기화권을 아는 계정에는 허용 안내를 띄우지 않는다", () => {
    const details = (value: object) => JSON.stringify(value);
    expect(needsClaudeKeychain({ claude_keychain: "off", details_json: details({ windows: [] }) })).toBe(true);
    expect(needsClaudeKeychain({ claude_keychain: "blocked", details_json: null })).toBe(true);
    expect(needsClaudeKeychain({ claude_keychain: "off", details_json: details({ source: "oauth" }) })).toBe(false);
    expect(needsClaudeKeychain({ claude_keychain: "on", details_json: details({ windows: [] }) })).toBe(false);
    expect(needsClaudeKeychain({ details_json: details({ windows: [] }) })).toBe(false);
  });
});
