import { expect, test } from "@playwright/test";

const windows = (session: number, weekly: number) => JSON.stringify({ windows: [
  { id: "session", label: "Current session", usedPercent: session, remainingPercent: 100 - session, resetAt: "2026-12-23T04:10:00.000Z" },
  { id: "weekly_all", label: "Current week (all models)", usedPercent: weekly, remainingPercent: 100 - weekly, resetAt: "2026-12-26T16:00:00.000Z" },
] });
const usage = (provider: string, accountKey: string | null, session: number, weekly: number, extra: object = {}) => ({
  provider, account_id: 1, account_key: accountKey, monitor_status: "ready", data_status: "fresh", error_code: null, details_json: windows(session, weekly),
  last_checked_at: "2026-12-23T00:30:00.000Z", last_success_at: "2026-12-23T00:30:00.000Z", ...extra,
});

// 연결된 컴퓨터의 사용량은 메인에 없는 계정만 카드로 보이고, 응답 없는 컴퓨터가 있어도 나머지가 먼저 보여야 한다(#121).
for (const viewport of [{ name: "mobile", width: 360, height: 780 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`연결된 컴퓨터 사용량 카드 (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    let releaseSlow = (): void => undefined;
    const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/federation/nodes/n3/api/usage") { await slow; return route.fulfill({ status: 502, json: { error: "연결 실패" } }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [
          { id: "claude", label: "Claude", usageWindowId: "session", usageWindowLabels: { session: "5시간", weekly_all: "주간" } },
          { id: "codex", label: "Codex", usageWindowId: "session", usageWindowLabels: { session: "5시간", weekly_all: "주간" } },
          { id: "antigravity", label: "Antigravity", usageWindowId: "session" },
        ] },
        "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] }, "/api/chats": { chats: [] },
        "/api/usage": { usage: [usage("claude", "a", 41, 62), usage("codex", "b", 12, 30)] },
        "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
        "/api/token-usage": { summary: {}, rows: [] },
        "/api/federation/nodes": { nodes: [
          { id: "n1", name: "사무실 데스크톱(RTX 워크스테이션)", base_url: "http://192.0.2.1:8080" },
          { id: "n2", name: "노트북", base_url: "http://192.0.2.2:8080" },
          { id: "n3", name: "꺼진 컴퓨터", base_url: "http://192.0.2.3:8080" },
        ] },
        "/api/federation/nodes/n1/api/usage": { usage: [usage("claude", "a", 41, 62), usage("codex", "c", 77, 88), usage("antigravity", null, 5, 9), { provider: "grok", account_id: 4, account_key: null, data_status: "unavailable", error_code: "auth_required" }] },
        "/api/federation/nodes/n2/api/usage": { usage: [usage("codex", "c", 78, 88, { last_success_at: "2026-12-23T00:40:00.000Z" })] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?tab=overview");
    const connected = page.locator(".usage-card", { hasText: "연결된 컴퓨터" });
    await expect(connected).toHaveCount(2);
    await expect(page.locator(".usage-card")).toHaveCount(4);
    const shared = connected.filter({ hasText: "Codex" });
    await expect(shared).toContainText("연결된 컴퓨터 사무실 데스크톱(RTX 워크스테이션), 노트북 ·");
    await expect(shared).toContainText("78%");
    await expect(connected.filter({ hasText: "Claude" })).toHaveCount(0);
    await expect(page.getByText("사용량을 불러오지 못한 컴퓨터")).toHaveCount(0);
    releaseSlow();
    await expect(page.getByText("사용량을 불러오지 못한 컴퓨터: 꺼진 컴퓨터")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/293-connected-usage-${viewport.name}.png`, fullPage: true });
  });
}
