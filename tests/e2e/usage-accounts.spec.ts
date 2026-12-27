import { expect, test } from "@playwright/test";

// 계정별 사용량 응답을 만든다.
const usage = (provider: string, accountId: number, label: string, percent: number) => ({ provider, account_id: accountId, account_label: label, monitor_status: "ready", data_status: "fresh", used_percent: percent, last_checked_at: "2026-12-23T00:00:00.000Z", details_json: JSON.stringify({ windows: [{ id: "session", label: "Current session", usedPercent: percent, remainingPercent: 100 - percent, resetAt: null }] }) });

for (const [name, width, height] of [["desktop", 1280, 900], ["mobile", 390, 844]] as const) {
  test(`계정을 추가하면 사용량 표시를 묻고, 카드에서 계정을 구분한다(${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const accounts = [{ id: 2, provider: "claude", label: "기본 Claude 계정", is_default: 1, chatCount: 0, authenticated: true }];
    let scope = "default"; const scopes: string[] = [];
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url()); const method = route.request().method();
      if (pathname === "/api/agent-accounts" && method === "POST") {
        accounts.push({ id: 5, provider: "claude", label: "회사", is_default: 0, chatCount: 0, authenticated: false });
        return route.fulfill({ status: 201, json: { account: accounts[1] } });
      }
      if (pathname === "/api/agent-accounts/usage-scope") { scope = route.request().postDataJSON().scope; scopes.push(scope); return route.fulfill({ json: { scope } }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "t" },
        "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "session" }, { id: "claude", label: "Claude", usageWindowId: "session" }] },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/system": { latest: null },
        "/api/agent-accounts": { accounts, usageScope: scope },
        "/api/cli-auth": { providers: accounts.map((account) => ({ key: `claude:${account.id}`, provider: "claude", accountId: account.id, label: account.label, installed: true, authenticated: account.authenticated, running: false })) },
        "/api/usage": { usage: [usage("codex", 1, "기본 Codex 계정", 2), usage("claude", 2, "기본 Claude 계정", 93), ...(scope === "all" ? [usage("claude", 5, "회사", 12)] : [])] },
      };
      await route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?tab=settings");
    await page.getByText("CLI 계정·인증", { exact: true }).first().click();
    page.on("dialog", (dialog) => void dialog.accept(dialog.type() === "prompt" ? "회사" : undefined));
    await page.getByRole("button", { name: /계정 추가/ }).first().click({ timeout: 8_000 });
    await expect.poll(() => scopes).toEqual(["all"]);
    await expect(page.locator("#usage-scope")).toHaveValue("all");

    await page.goto("/?tab=overview");
    const cards = page.locator(".usage-card");
    await expect(cards).toHaveCount(3);
    await expect(cards.filter({ hasText: "회사" })).toContainText("12%");
    await expect(cards.filter({ hasText: "기본 Claude 계정" })).toContainText("93%");
    await expect(cards.filter({ hasText: "Codex" }).locator(".usage-account-label")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/ui-291-usage-${name}.png` });
  });
}
