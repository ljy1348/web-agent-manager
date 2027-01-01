import { expect, test, type Page } from "@playwright/test";

// 채팅 상세 정보에서 PR 리뷰 받기를 켜고, 상태에 맞는 안내와 버튼이 나오는지 확인한다(#163).
async function mockApi(page: Page) {
  const state = {
    watch: { enabled: false, prNumber: null, manual: false, url: "", title: "", maxRounds: 5, rounds: 0, state: "waiting", detail: "", bots: ["chatgpt-codex-connector", "coderabbitai"], checkedAt: null } as Record<string, unknown>,
    next: {} as Record<string, unknown>, saved: [] as Record<string, unknown>[], missing: false,
  };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats/1/pr-watch") {
      if (state.missing) return route.fulfill({ status: 404, json: { error: "없음" } });
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON();
        state.saved.push(body);
        Object.assign(state.watch, { enabled: body.enabled, maxRounds: body.maxRounds, manual: body.prNumber !== null, ...(body.bots ? { bots: body.bots } : {}) }, state.next);
      }
      return route.fulfill({ json: { watch: state.watch } });
    }
    if (url.pathname === "/api/chats/1/messages") return route.fulfill({ json: { messages: [{ id: "m1", role: "user", kind: "text", content: "주문 중복을 막아줘", createdAt: "2026-12-24T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "주문 중복 막기" }] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`PR 리뷰 받기를 켜고 멈춘 뒤 이어서 받는다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    await expect(page.getByText("주문 중복을 막아줘")).toBeVisible();
    if (viewport.name === "mobile") await page.getByRole("button", { name: /상세 정보 열기/ }).click();
    await page.getByRole("tab", { name: "설정" }).click();
    const panel = page.getByLabel("상세 정보", { exact: true }).locator("section").filter({ hasText: "PR 리뷰 받기" });
    const toggle = panel.getByRole("switch");
    await toggle.click();
    await expect(panel.getByRole("status")).toContainText("열린 PR이 없습니다");
    expect(state.saved[0]).toEqual({ enabled: true, maxRounds: 5, prNumber: null });
    // 채팅의 브랜치와 다른 PR은 번호로 고른다.
    state.next = { prNumber: 128, state: "watching", url: "https://github.com/o/r/pull/128", title: "주문 버튼을 연달아 눌러도 결제가 한 번만 되도록 서버에서 주문 번호를 확인합니다" };
    await panel.getByLabel("PR 번호").fill("128");
    await panel.getByRole("button", { name: "찾기" }).click();
    await expect(panel.getByRole("status")).toHaveText("PR #128 확인 중 · 5번 중 0번 넘김");
    expect(state.saved[1]).toMatchObject({ enabled: true, prNumber: 128 });
    // 받지 않은 봇을 알려주고, 이름을 더하면 받는다.
    state.next = { detail: "받지 않은 봇: some-app" };
    await panel.getByLabel("의견을 받을 봇").fill("chatgpt-codex-connector, some-app");
    await panel.getByRole("button", { name: "저장" }).click();
    expect(state.saved.at(-1)).toMatchObject({ bots: ["chatgpt-codex-connector", "some-app"] });
    await expect(panel.getByRole("status")).toContainText("받지 않은 봇: some-app");
    await expect(panel.getByRole("button", { name: "저장" })).toHaveCount(0);
    state.next = { detail: "" };
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/345-pr-watch-${viewport.name}.png` });
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    state.next = { state: "limit", rounds: 3 };
    await panel.getByLabel("최대 횟수").selectOption("3");
    await expect(panel.getByRole("status")).toContainText("3번 고쳐서 멈췄습니다");
    state.next = { state: "watching", rounds: 0 };
    await panel.getByRole("button", { name: "3번 더 하기" }).click();
    await expect(panel.getByRole("status")).toContainText("3번 중 0번 넘김");
    expect(state.saved.at(-1)).toEqual({ enabled: true, maxRounds: 3, prNumber: 128 });
    state.next = {};
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(panel.getByLabel("최대 횟수")).toHaveCount(0);
  });
}

test("이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다", async ({ page }) => {
  const state = await mockApi(page);
  state.missing = true;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?chat=1");
  await page.getByRole("tab", { name: "설정" }).click();
  await expect(page.getByRole("heading", { name: "오케스트레이션" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "PR 리뷰 받기" })).toHaveCount(0);
});
