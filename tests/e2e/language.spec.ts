import { expect, test, type Page } from "@playwright/test";

// 여러 언어 바탕(#280): 실제 빌드에서 고른 언어의 문구만 받아 화면이 열리는지 본다.
async function open(page: Page, language: string | null): Promise<string[]> {
  const catalogs: string[] = [];
  page.on("request", (request) => { const found = new URL(request.url()).pathname.match(/\/(en|ja|zh-CN)(?:-[\w-]+)?\.(?:js|ts)$/); if (found) catalogs.push(found[1]); });
  if (language) await page.addInitScript((value) => window.localStorage.setItem("web-agent-manager-language", value), language);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsCliUpdate: true }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] },
      "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/federation/nodes": { nodes: [] }, "/api/system": {}, "/api/runtime": {},
      "/api/usage": { usage: [{ provider: "claude", account_id: 1, account_label: "기본", account_key: "claude1", monitor_status: "ready", data_status: "stale", error_code: "timeout", last_checked_at: new Date().toISOString(), last_success_at: new Date().toISOString(),
        details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "5시간", usedPercent: 21, resetAt: "2027-01-05T04:30:00.000Z" }] }) }] },
    };
    return route.fulfill({ json: responses[new URL(route.request().url()).pathname] ?? {} });
  });
  await page.goto("/?tab=overview");
  return catalogs;
}

test.describe("영어 브라우저", () => {
  test.use({ locale: "en-US" });
  test("번역이 끝나기 전에는 고르지 않으면 한국어로 열리고 다른 언어를 받지 않는다", async ({ page }) => {
    const catalogs = await open(page, null);
    await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
    await expect(page.locator(".usage-card")).toContainText("조회 시간이 초과되었습니다");
    await expect(page.locator("html")).toHaveAttribute("lang", "ko");
    expect(catalogs).toEqual([]);
  });
});

for (const [language, text] of [["en", "The lookup timed out"], ["ja", "取得がタイムアウトしました"], ["zh-CN", "查询超时"]] as const) {
  test(`${language}: 고른 언어의 문구만 받아 보여준다`, async ({ page }) => {
    const catalogs = await open(page, language);
    await expect(page.locator(".usage-card")).toContainText(text);
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    expect(catalogs).toEqual([language]);
  });
}

test("언어 문구를 받지 못해도 화면은 한국어로 열린다", async ({ page }) => {
  await page.route(/\/en(?:-[\w-]+)?\.(?:js|ts)$/, (route) => route.abort());
  await open(page, "en");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect(page.locator(".usage-card")).toContainText("조회 시간이 초과되었습니다");
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
});
