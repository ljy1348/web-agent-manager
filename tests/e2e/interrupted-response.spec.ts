import { expect, test } from "@playwright/test";

// 앱을 나갔다 돌아올 때 받던 대화가 중간에 끊겨도 흰 화면이 되지 않아야 한다(#242).
test("끊긴 응답을 받아도 대화가 그대로 보이고 다음에 이어서 받는다", async ({ page }) => {
  const row = (index: number) => ({ id: `m${index}`, role: "assistant", kind: "text", content: `기록 ${index}번`, createdAt: new Date(Date.UTC(2026, 11, 25, 0, 0, index)).toISOString() });
  let count = 5; let broken = false; let brokenCount = 0;
  await page.setViewportSize({ width: 360, height: 700 });
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (broken && pathname.startsWith("/api/chats")) { brokenCount += 1; return route.fulfill({ status: 200, contentType: "application/json", body: '{"messages":[{"id":"m1"' }); }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "claude", status: "running", busy: 0, title: "샘플", provider_session_id: "s", updated_at: row(0).createdAt }] },
      "/api/chats/11/messages": { messages: Array.from({ length: count }, (_, index) => row(index)), hasMore: false },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/approvals": { approvals: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  const resume = () => page.evaluate(() => {
    for (const value of ["hidden", "visible"]) { Object.defineProperty(document, "visibilityState", { configurable: true, value }); document.dispatchEvent(new Event("visibilitychange")); }
  });
  await page.goto("/?tab=chat");
  await expect(page.getByText("기록 4번")).toBeVisible();
  broken = true;
  await resume();
  await expect.poll(() => brokenCount).toBeGreaterThan(1);
  await page.waitForTimeout(500);
  await expect(page.getByText("기록 4번")).toBeVisible();
  broken = false; count = 7;
  await resume();
  await expect(page.getByText("기록 6번")).toBeVisible();
});
