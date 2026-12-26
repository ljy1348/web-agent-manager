import { expect, test, type Page } from "@playwright/test";

// Claude는 캐시가 따로, Codex는 입력 안에 들어 있는 실제 형식으로 만든다.
const claude = (key: string, label: string, fresh: number, extra: Record<string, unknown> = {}) => ({ key, label, detail: "", inputTokens: fresh * 0.1, cacheCreationInputTokens: fresh * 0.75, cacheReadInputTokens: fresh * 32, cachedInputTokens: 0, outputTokens: fresh * 0.15, totalTokens: fresh * 33, messageCount: Math.round(fresh / 7_000), cost: fresh * 1.2e-5, ...extra });
const codex = (key: string, label: string, fresh: number, extra: Record<string, unknown> = {}) => ({ key, label, detail: "", inputTokens: fresh * 16.8, cachedInputTokens: fresh * 16, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: fresh * 0.2, totalTokens: fresh * 17, messageCount: Math.round(fresh / 5_000), cost: fresh * 1.6e-5, ...extra });
const accounts = [
  codex("id:1", "Codex · 기본", 2_500_000, { children: [codex("m1", "gpt-6.3-astra", 2_500_000)] }),
  claude("id:2", "Claude · 기본", 46_500_000, { children: [claude("m2", "Opus 5.6", 40_000_000), claude("m3", "Sonnet 5.6", 6_400_000), claude("m4", "Haiku 5.5", 100_000)] }),
];
const models = [claude("claude:Opus 5.6", "Opus 5.6", 40_000_000, { detail: "Claude", children: [claude("id:2", "Claude · 기본", 30_000_000), claude("id:5", "Claude · 회사", 10_000_000)] }), codex("codex:gpt-6.3-astra", "gpt-6.3-astra", 2_500_000, { detail: "Codex", children: [codex("id:1", "Codex · 기본", 2_500_000)] })];
const chats = Array.from({ length: 14 }, (_, index) => claude(`id:${index}`, `결제가 두 번 되는 문제를 막고 회귀 테스트까지 추가하기 ${index + 1}`, 5_000_000 - index * 300_000, { detail: "Claude · shop-web", deleted: index === 1, children: [claude("m2", "Opus 5.6", 5_000_000 - index * 300_000)] }));
const summary = { totalTokens: 1_577_000_000, inputTokens: 46_650_000, cacheCreationInputTokens: 34_875_000, cacheReadInputTokens: 1_488_000_000, cachedInputTokens: 40_000_000, outputTokens: 7_475_000, messageCount: 7_143, chatCount: 82, cost: 1_598.4, unpricedTokens: 12_000 };
const projects = [{ key: "path:/w/shop-web", label: "shop-web", cost: 1_100 }, { key: "path:/w/design-system", label: "design-system", cost: 498.4 }];

async function open(page: Page, old = false): Promise<string[]> {
  const requested: string[] = [];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/token-usage") {
      const groupBy = url.searchParams.get("groupBy")!; requested.push(`${groupBy}:${url.searchParams.get("period")}${url.searchParams.get("project") ? `:${url.searchParams.get("project")}` : ""}`);
      const rows: Array<Record<string, unknown>> = groupBy === "account" ? accounts : groupBy === "model" ? models : groupBy === "chat" ? chats : [];
      return route.fulfill({ json: old ? { summary: { ...summary, cost: undefined }, rows: rows.map(({ children: _children, cost: _cost, ...row }) => row) } : { summary, rows, projects, pricesCheckedOn: "2026-12-25" } });
    }
    const responses: Record<string, unknown> = { "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" }, "/api/providers": { providers: [] }, "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null } };
    return route.fulfill({ json: responses[url.pathname] ?? {} });
  });
  await page.goto("/?tab=overview");
  return requested;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`계정 안에 모델, 모델 안에 계정을 보여주고 보이는 내용을 복사한다 (${viewport.name})`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize(viewport);
    const requested = await open(page);
    const section = page.locator(".token-usage");
    const rows = section.locator(".token-usage-rows > li");
    // 캐시로 다시 읽은 양을 뺀 값이 크게 보이고, 많이 쓴 계정이 먼저 나온다.
    await expect(section.locator(".is-total dd")).toHaveText("49M");
    await expect(rows.nth(0)).toContainText("Claude · 기본");
    await expect(rows.nth(0).locator(".token-usage-line b")).toHaveText("46.5M");
    await expect(rows.nth(0).locator("ul li")).toHaveCount(3);
    // 단가로 어림한 금액을 합계와 줄마다 보여주고, 단가를 모르는 모델이 빠졌다고 알린다.
    await expect(section.locator(".is-cost dd")).toHaveText("$1,598");
    await expect(rows.nth(0).locator(".token-usage-line > span")).toHaveText("$558");
    await expect(rows.nth(0).locator("ul li").nth(2)).toContainText("$1.20");
    await expect(section.locator(".token-usage-note")).toContainText("단가를 모르는 모델의 12K 토큰");
    // 단가가 다른 캐시 쓰기와 읽기를 줄마다 나눈다.
    await expect(rows.nth(0).locator("small").first()).toHaveText("입력 4.7M · 캐시 쓰기 34.9M · 출력 7M · 캐시 읽기 1.5B · 응답 6,643개");
    // Codex는 입력에 든 캐시를 두 번 세지 않는다. 모델이 하나뿐이면 한 줄로 합친다.
    await expect(rows.nth(1).locator(".token-usage-line b")).toHaveText("2.5M");
    await expect(rows.nth(1)).toContainText("gpt-6.3-astra · 입력 2M · 출력 500K · 캐시 읽기 40M");
    // 요약 칸이 다른 화면의 여백을 물려받아 벌어지지 않는다.
    expect((await section.locator(".is-total").boundingBox())!.height).toBeLessThan(110);
    await section.scrollIntoViewIfNeeded();
    await section.screenshot({ path: `artifacts/ui-token-usage-${viewport.name}.png` });

    await section.getByRole("button", { name: "복사하기" }).click();
    await expect(section.getByRole("button", { name: "복사됨" })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied.split(/\r?\n/).slice(0, 4)).toEqual(["토큰 사용량 · 최근 30일 · 계정별", expect.stringContaining("새로 쓴 토큰 49M"), expect.stringMatching(/^- Claude · 기본: 46.5M \(95%\) = 입력 4.7M · 캐시 쓰기 34.9M · 출력 7M \/ 캐시 읽기 1.5B .*API 단가로 약 \$558$/), expect.stringMatching(/^ {2}- Opus 5.6: 40M/)]);

    await section.getByRole("button", { name: "모델", exact: true }).click();
    await expect(rows.nth(0)).toContainText("Opus 5.6");
    await expect(rows.nth(0).locator("ul li")).toHaveText([/Claude · 기본/, /Claude · 회사/]);
    await expect(rows.nth(1).locator("small")).toHaveText(/^Codex · 기본 · 입력/);
    await section.getByRole("button", { name: "채팅", exact: true }).click();
    await expect(rows).toHaveCount(10);
    await expect(rows.nth(1)).toContainText("삭제됨");
    await section.getByRole("button", { name: "4개 더 보기" }).click();
    await expect(rows).toHaveCount(14);
    await section.getByRole("combobox", { name: "기간" }).selectOption("all");
    await expect.poll(() => requested.at(-1)).toBe("chat:all");
    // 프로젝트는 분류와 따로 고른다.
    await section.getByRole("combobox", { name: "프로젝트" }).selectOption("path:/w/shop-web");
    await section.getByRole("button", { name: "공급자", exact: true }).click();
    await expect.poll(() => requested.at(-1)).toBe("provider:all:path:/w/shop-web");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("묶음을 주지 않는 이전 버전 컴퓨터에서도 계정별 합계가 나온다", async ({ page }) => {
  await open(page, true);
  await expect(page.locator(".token-usage-rows > li").nth(0).locator(".token-usage-line b")).toHaveText("46.5M");
  await expect(page.locator(".is-cost")).toHaveCount(0);
  await expect(page.locator(".token-usage").getByRole("combobox", { name: "프로젝트" })).toHaveCount(0);
});
