import { expect, test } from "@playwright/test";

const windows = [{ id: "session", label: "Current session", usedPercent: 43, remainingPercent: 57, resetAt: "2026-12-25T06:10:00.000Z" }, { id: "weekly_all", label: "Current week (all models)", usedPercent: 69, remainingPercent: 31, resetAt: "2026-12-29T22:00:00.000Z" }];
const credits = { availableCount: 1, expiresAt: "2026-12-26T07:59:00.000Z" };

for (const [name, width, height] of [["desktop", 1280, 800], ["mobile", 390, 844]] as const) {
  test(`맥에서 키체인을 허용하면 Claude 초기화권이 보이고 다시 끌 수 있다(${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    let state = "off"; const changes: boolean[] = []; const dialogs: string[] = [];
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/usage/claude/keychain") {
        const { enabled } = route.request().postDataJSON(); changes.push(enabled); state = enabled ? "on" : "off";
        return route.fulfill({ json: { enabled } });
      }
      const row = (provider: string, accountId: number, details: object) => ({ provider, account_id: accountId, monitor_status: "ready", data_status: "fresh", used_percent: 43, last_checked_at: "2026-12-25T04:00:00.000Z", details_json: JSON.stringify(details) });
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "t" },
        "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "session" }, { id: "claude", label: "Claude", usageWindowId: "session" }] },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/system": { latest: null },
        "/api/usage": { usage: [row("codex", 1, { windows, rateLimitResetCredits: credits }), { ...row("claude", 2, state === "on" ? { windows, source: "oauth", rateLimitResetCredits: credits } : { windows }), claude_keychain: state }] },
      };
      await route.fulfill({ json: responses[pathname] ?? {} });
    });
    page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.accept(); });
    await page.goto("/?tab=overview");
    const card = page.locator(".usage-card").filter({ hasText: "Claude" });
    await expect(card).toContainText("키체인 읽기를 허용하면 볼 수 있습니다");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/ui-207-keychain-${name}.png` });

    await card.getByRole("button", { name: "허용", exact: true }).click();
    await expect(card.locator(".usage-reset-credits")).toContainText("1개");
    await expect(card).not.toContainText("키체인 읽기를 허용하면");
    expect(dialogs[0]).toContain("Claude 로그인 정보");

    await card.getByRole("button", { name: /사용량 메뉴/ }).click();
    await page.getByRole("button", { name: "키체인 읽기 끄기" }).or(page.getByRole("menuitem", { name: "키체인 읽기 끄기" })).click();
    await expect(card).toContainText("키체인 읽기를 허용하면 볼 수 있습니다");
    expect(changes).toEqual([true, false]);
  });
}
