import { expect, test, type Page } from "@playwright/test";

// 코드 리뷰 모델의 1순위와 2순위를 설정과 채팅에서 고른다(#316).
type Json = Record<string, any>;
const PROVIDERS = [
  { provider: "codex", label: "Codex", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }, { id: "gpt-6-luna", label: "GPT-6-Luna" }], efforts: ["low", "medium", "high"] },
  { provider: "claude", label: "Claude", models: [{ id: "alias:opus", label: "Opus" }], efforts: ["low", "high"] },
  { provider: "antigravity", label: "Antigravity", models: [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)" }], efforts: [] },
];

async function mock(page: Page) {
  const state = { settings: { defaults: [], chat: null, providers: PROVIDERS } as Json, saved: [] as Array<[string, unknown]> };
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/review-models")) {
      if (route.request().method() === "PUT") {
        const { models } = route.request().postDataJSON(); state.saved.push([pathname, models]);
        state.settings = { ...state.settings, [pathname.includes("/chats/") ? "chat" : "defaults"]: models };
      }
      return route.fulfill({ json: state.settings });
    }
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "order-api", path: "/workspace/order-api" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "결제 취소 뒤 재고 되돌리기" }] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "주문 조회를 고쳐줘", createdAt: "2026-12-25T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/federation/nodes": { nodes: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  return state;
}

for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`설정에서 1순위와 2순위 리뷰 모델을 정한다 (${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const state = await mock(page);
    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    await page.getByRole("button", { name: /코드 리뷰 모델/ }).first().click();
    const card = page.locator(".review-models-card");
    const [first, second] = [card.getByLabel("1순위 리뷰 모델", { exact: true }), card.getByLabel("2순위 리뷰 모델", { exact: true })];
    await expect(second).toBeDisabled();
    await first.selectOption({ label: "GPT-6.2-Sol" });
    await expect(second).toBeEnabled();
    // 1순위와 같은 모델은 고를 수 없고, 강도가 이름에 붙은 모델은 강도를 따로 묻지 않는다.
    await expect(second.locator("option", { hasText: "GPT-6.2-Sol" })).toHaveAttribute("disabled", "");
    await second.selectOption({ label: "Gemini Neon (High)" });
    await expect(card.getByLabel("2순위 리뷰 모델 추론 강도")).toHaveCount(0);
    await card.getByLabel("1순위 리뷰 모델 추론 강도").selectOption({ label: "높음" });
    await expect(card.getByText("저장했습니다.")).toBeVisible();
    expect(state.saved.at(-1)).toEqual(["/api/admin/review-models", [{ provider: "codex", model: "gpt-6.2-sol", effort: "high" }, { provider: "antigravity", model: "gemini-4-neon-high", effort: null }]]);
    await page.screenshot({ path: `artifacts/316-review-models-${name}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    // 1순위를 비우면 2순위가 올라온다.
    await first.selectOption({ label: "자동" });
    await expect(first).toHaveValue("antigravity|gemini-4-neon-high");
  });

  test(`채팅에서 그 채팅만 따로 정하고 설정으로 되돌린다 (${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const state = await mock(page);
    state.settings.defaults = [{ provider: "codex", model: "gpt-6.2-sol", effort: null }, { provider: "claude", model: "alias:opus", effort: null }];
    await page.goto("/?tab=chat&project=1&chat=1");
    await expect(page.getByText("주문 조회를 고쳐줘")).toBeVisible();
    if (name === "mobile") await page.getByRole("button", { name: /상세 정보 열기/ }).click();
    await page.getByRole("tab", { name: "설정" }).click();
    const section = page.locator("aside.chat-detail section", { has: page.getByRole("heading", { name: "코드 리뷰", exact: true }) });
    await expect(section.getByText("설정의 모델: GPT-6.2-Sol → Opus")).toBeVisible();
    await section.getByRole("switch").click();
    await section.getByLabel("1순위 리뷰 모델", { exact: true }).selectOption({ label: "GPT-6-Luna" });
    await expect.poll(() => state.saved.at(-1)).toEqual(["/api/chats/1/review-models", [{ provider: "codex", model: "gpt-6-luna", effort: null }, { provider: "claude", model: "alias:opus", effort: null }]]);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/316-review-models-chat-${name}.png` });
    expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await section.getByRole("switch").click();
    await expect.poll(() => state.saved.at(-1)).toEqual(["/api/chats/1/review-models", null]);
  });
}

test("리뷰 모델 응답이 불완전해도 채팅 화면은 그대로 보인다 (#320)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await mock(page); state.settings = { providers: [] };
  await page.goto("/?tab=chat&project=1&chat=1");
  await page.getByRole("tab", { name: "설정" }).click();
  await expect(page.getByText("이 컴퓨터의 WAM을 업데이트하면 고를 수 있습니다.")).toBeVisible();
  await expect(page.getByText("주문 조회를 고쳐줘")).toBeVisible();
});
