import { expect, test, type Page } from "@playwright/test";

const at = (index: number): string => new Date(Date.UTC(2026, 11, 26, 0, 0, index)).toISOString();
const row = (index: number, role = "assistant", content = `기록 ${index}번입니다. 화면을 채우도록 두 줄쯤 되는 글을 넣어 실제 대화처럼 보이게 합니다.`) => ({ id: `m${index}`, role, kind: "text", content, createdAt: at(index) });

// 채팅 하나를 열고, 서버 기록과 응답 방식을 바꿀 수 있게 한다.
async function openChat(page: Page) {
  const server = { history: Array.from({ length: 30 }, (_, index) => row(index)), delay: 0, fail: false };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats/11/messages") {
      if (server.fail) return route.abort();
      const messages = server.history.slice(-60);
      if (server.delay) await new Promise((resolve) => setTimeout(resolve, server.delay));
      return route.fulfill({ json: { messages, hasMore: false } }).catch(() => undefined);
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "claude", status: "running", busy: 0, title: "샘플", provider_session_id: "s", updated_at: at(0) }] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    return route.fulfill({ json: responses[url.pathname] ?? {} });
  });
  await page.goto("/?tab=chat");
  await expect(page.getByText("기록 29번")).toBeVisible();
  return server;
}

// 앱을 나갔다 온 것처럼 화면 상태를 바꾼다.
async function leaveAndReturn(page: Page): Promise<void> {
  await page.evaluate(() => { for (const value of ["hidden", "visible"]) { Object.defineProperty(document, "visibilityState", { configurable: true, value }); document.dispatchEvent(new Event("visibilitychange")); } });
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`돌아오면 확인 중인 것과 새 답변이 시작되는 자리를 알려준다 (${viewport.name}, #260)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const server = await openChat(page);
    server.history = [...server.history, row(30, "user", "그럼 이것도 고쳐줘"), ...Array.from({ length: 14 }, (_, index) => row(31 + index))];
    server.delay = 1_500;
    await leaveAndReturn(page);
    const checking = page.getByText("최신 내용 확인 중…");
    await expect(checking).toHaveCSS("opacity", "1");
    await expect(page.getByText("기록 29번")).toBeVisible();
    await page.screenshot({ path: `artifacts/260-checking-${viewport.name}.png` });

    // 최신 답은 그대로 맨 아래에 보이고, 위로 새 답변의 처음까지 갈 수 있다.
    await expect(page.getByText("기록 44번")).toBeInViewport();
    await expect(checking).toHaveCount(0);
    const button = page.getByRole("button", { name: "새 답변 14개" });
    await expect(button).toBeVisible();
    await page.screenshot({ path: `artifacts/260-new-${viewport.name}.png` });
    await button.click();
    const line = page.getByText("여기부터 새 답변");
    await expect(line).toBeInViewport();
    await expect(page.getByText("기록 31번")).toBeInViewport();
    await expect(button).toHaveCount(0);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `artifacts/260-line-${viewport.name}.png` });

    // 곧바로 온 두 번째 신호는 표시를 지우지 않고, 나중에 새것 없이 돌아오면 지운다.
    server.delay = 0;
    await leaveAndReturn(page);
    await page.waitForTimeout(300);
    await expect(line).toHaveCount(1);
    await page.waitForTimeout(5_000);
    await leaveAndReturn(page);
    await expect(line).toHaveCount(0);
  });
}

test("새 답변이 없거나 보낸 글만 확정됐으면 조용히 지나가고, 연결이 안 되면 이전 내용이라고 알린다 (#260)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const server = await openChat(page);
  server.history = [...server.history, row(30, "user", "보낸 글")];
  await leaveAndReturn(page);
  await expect(page.getByText("보낸 글")).toBeVisible();
  await expect(page.getByText("여기부터 새 답변")).toHaveCount(0);
  await expect(page.locator(".catch-up-button, .catch-up-loading")).toHaveCount(0);

  server.fail = true;
  await leaveAndReturn(page);
  const retry = page.getByRole("button", { name: "연결이 안 되어 이전 내용입니다 · 다시 확인" });
  await expect(retry).toBeVisible();
  await page.screenshot({ path: "artifacts/260-failed-mobile.png" });
  server.fail = false; server.history = [...server.history, row(31)];
  await retry.click();
  // 새 답변이 한 화면에 다 보이면 줄만 표시한다.
  await expect(page.getByText("여기부터 새 답변")).toBeInViewport();
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole("button", { name: /새 답변/ })).toHaveCount(0);
});
