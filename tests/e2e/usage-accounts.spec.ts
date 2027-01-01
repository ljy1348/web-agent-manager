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
    // Electron 앱처럼 prompt 창을 쓰면 오류가 나게 한다(#459).
    await page.addInitScript(() => { window.prompt = () => { throw new Error("prompt() is not supported"); }; });
    await page.goto("/?tab=settings");
    await page.getByText("CLI 계정·인증", { exact: true }).first().click();
    page.on("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: /계정 추가/ }).first().click({ timeout: 8_000 });
    const nameDialog = page.getByRole("dialog", { name: "Claude 계정 추가" });
    await nameDialog.getByRole("textbox").fill("회사");
    await nameDialog.getByRole("textbox").press("Enter");
    await expect(nameDialog).toHaveCount(0);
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

for (const [provider, label] of [["codex", "Codex"], ["claude", "Claude"], ["grok", "Grok"]] as const) {
  test(`계정 이름 창은 빈 이름·Esc·실패·중복 전송을 막고 추가한 계정을 고른다(${label}, #459)`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const posts: unknown[] = []; let added = false; let release = (): void => undefined;
    await page.addInitScript(() => { window.prompt = () => { throw new Error("prompt() is not supported"); }; });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/agent-accounts" && route.request().method() === "POST") {
        posts.push(route.request().postDataJSON());
        // 첫 요청은 붙잡아 두었다가 실패시킨다.
        if (posts.length === 1) { await new Promise<void>((resolve) => { release = resolve; }); return route.fulfill({ status: 400, json: { error: "같은 이름의 계정이 있습니다" } }); }
        added = true;
        return route.fulfill({ status: 201, json: { account: { id: 5 } } });
      }
      const entry = (id: number, name: string) => ({ key: `${provider}:${id}`, provider, accountId: id, accountLabel: name, installed: true, authenticated: false, running: false });
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "t" },
        "/api/providers": { providers: [{ id: provider, label }] },
        "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/system": { latest: null }, "/api/usage": { usage: [] },
        "/api/agent-accounts": { accounts: [], usageScope: "all" },
        "/api/cli-auth": { providers: [entry(2, "기본"), ...(added ? [entry(5, "회사")] : [])] },
      };
      await route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?tab=settings");
    const panel = page.getByRole("dialog", { name: "CLI 인증 관리" });
    await page.getByText("CLI 계정·인증", { exact: true }).first().click();
    await expect(panel).toBeVisible();
    const add = panel.getByRole("button", { name: `${label} 계정 추가` });
    const nameDialog = page.getByRole("dialog", { name: `${label} 계정 추가` });
    const input = nameDialog.getByRole("textbox");
    const submit = nameDialog.getByRole("button", { name: "추가", exact: true });

    await add.click();
    await expect(input).toBeFocused();
    await input.fill("   ");
    await expect(submit).toBeDisabled();
    await input.press("Enter");
    await input.press("Escape");
    await expect(nameDialog).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(add).toBeFocused();
    expect(posts).toEqual([]);

    await add.click();
    await input.fill("회사");
    // 한글을 조합하는 중의 Enter는 보내지 않는다.
    expect(await input.evaluate((node) => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })))).toBe(false);
    await input.press("Enter");
    await expect.poll(() => posts.length).toBe(1);
    await input.press("Enter");
    await expect(nameDialog.getByRole("button", { name: "처리 중…" })).toBeDisabled();
    await page.screenshot({ path: `artifacts/ui-644-account-name-${provider}.png` });
    release();
    await expect(nameDialog.getByRole("alert")).toContainText("같은 이름의 계정이 있습니다");
    await expect(input).toHaveValue("회사");
    expect(posts).toHaveLength(1);

    await submit.click();
    await expect(nameDialog).toHaveCount(0);
    await expect(panel.locator(".cli-auth-providers button.active")).toContainText("회사");
    await expect(panel.getByRole("button", { name: "인증 시작" })).toBeEnabled();
    expect(posts[1]).toEqual({ provider, label: "회사" });
  });
}
