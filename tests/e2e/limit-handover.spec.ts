import { expect, test, type Page } from "@playwright/test";

// Claude 계정 둘과 Codex가 있는 화면에서 채팅 1의 넘기기 설정을 흉내 낸다(#234).
async function mockApi(page: Page) {
  const state = {
    handover: { enabled: false, provider: null, accountId: null, waiting: false, detail: "", next: null } as Record<string, unknown>,
    chat: { id: 1, project_id: 1, provider: "claude", account_id: 1, status: "running", title: "주문 중복 막기", origin: "user", rate_limit_waiting: 0 } as Record<string, unknown>,
    saved: [] as Record<string, unknown>[], missing: false,
  };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/chats/1/limit-handover") {
      if (state.missing) return route.fulfill({ status: 404, json: { error: "없음" } });
      if (route.request().method() === "PUT") { const body = route.request().postDataJSON(); state.saved.push(body); Object.assign(state.handover, body); }
      return route.fulfill({ json: { handover: state.handover } });
    }
    const message = (content: string) => ({ messages: [{ id: "m1", role: "user", kind: "text", content, createdAt: "2026-12-25T00:00:00.000Z" }], hasMore: false });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }, { id: "codex", label: "Codex", usageWindowId: "five_hour" }, { id: "antigravity", label: "Antigravity (agy)", usageWindowId: "gemini-5h" }] },
      "/api/agent-accounts": { accounts: [{ id: 1, provider: "claude", label: "기본", is_default: 1 }, { id: 2, provider: "claude", label: "회사", is_default: 0 }, { id: 3, provider: "codex", label: "기본", is_default: 1 }, { id: 4, provider: "antigravity", label: "기본", is_default: 1 }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [state.chat, { ...state.chat, id: 2, provider: "codex", account_id: 3, status: "running", rate_limit_waiting: 0, title: "주문 중복 막기 (이어서)" }] },
      "/api/chats/1/messages": message("주문 중복을 막아줘"), "/api/chats/2/messages": message("이어받은 채팅입니다"),
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  return state;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`채팅마다 이어갈 곳을 정해 켜고, 넘어간 채팅으로 이동한다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    await expect(page.getByText("주문 중복을 막아줘")).toBeVisible();
    if (viewport.name === "mobile") await page.getByRole("button", { name: /상세 정보 열기/ }).click();
    await page.getByRole("tab", { name: "설정" }).click();
    const panel = page.getByLabel("상세 정보", { exact: true }).locator("section").filter({ hasText: "한도에 걸리면" });
    const select = panel.getByRole("combobox", { name: "이어갈 곳" });
    // 지금 쓰는 계정은 고를 수 없다.
    await expect(select.locator("option")).toHaveText(["알아서 고르기", "Claude · 회사", "Codex", "Antigravity (agy)"]);
    await select.selectOption({ label: "Claude · 회사" });
    await expect.poll(() => state.saved.at(-1)).toEqual({ enabled: false, provider: "claude", accountId: 2 });
    await panel.getByRole("switch").click();
    await expect.poll(() => state.saved.at(-1)).toEqual({ enabled: true, provider: "claude", accountId: 2 });
    await expect(panel.getByRole("switch")).toBeChecked();
    await expect(panel).toContainText("이 채팅은 멈춥니다");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/ui-limit-handover-${viewport.name}.png` });

    // 넘길 수 없으면 이유가, 넘어갔으면 이어받은 채팅으로 가는 버튼이 대화 아래에 보인다.
    Object.assign(state.chat, { rate_limit_waiting: 1 }); Object.assign(state.handover, { waiting: true, detail: "Claude · 회사: 이곳도 한도가 부족해 그대로 기다립니다." });
    await page.reload();
    await expect(page.locator(".limit-handover-notice")).toContainText("이곳도 한도가 부족해");
    Object.assign(state.chat, { rate_limit_waiting: 0, status: "stopped" }); Object.assign(state.handover, { enabled: false, waiting: false, detail: "", next: { chatId: 2, title: "이어서", label: "Codex" } });
    await page.reload();
    const notice = page.locator(".limit-handover-notice");
    await expect(notice).toContainText("한도에 걸려 Codex 채팅 #2에서 이어갑니다.");
    await page.screenshot({ path: `artifacts/ui-limit-handover-moved-${viewport.name}.png` });
    // 안내 줄은 입력창과 같은 폭으로 놓인다.
    const [box, composer] = [(await notice.boundingBox())!, (await page.locator(".composer-row").boundingBox())!];
    expect(Math.abs(box.x - composer.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(box.width - composer.width)).toBeLessThanOrEqual(4);
    await notice.getByRole("button", { name: "열기" }).click();
    await expect(page.getByText("이어받은 채팅입니다")).toBeVisible();
  });
}

test("이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다", async ({ page }) => {
  const state = await mockApi(page); state.missing = true;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?chat=1");
  await expect(page.getByRole("complementary", { name: "상세 정보" })).toContainText("공급자");
  await expect(page.getByText("한도에 걸리면")).toHaveCount(0);
});
