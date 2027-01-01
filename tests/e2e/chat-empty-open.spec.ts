import { expect, test, type Page } from "@playwright/test";

// 채팅을 열었는데 대화가 비어 보이던 문제(#343). 멈춘 채팅은 새 기록이 오지 않아 한 번 비면 계속 비어 있다.
const chats = [{ id: 1, project_id: 1, provider: "claude", status: "stopped", title: "첫 번째 대화", busy: 0 }, { id: 2, project_id: 1, provider: "codex", status: "stopped", title: "두 번째 대화", busy: 0 }];

// failures는 채팅 2의 메시지를 몇 번 실패시킬지 정한다.
async function mockApi(page: Page, failures = 0): Promise<{ requests: number[] }> {
  const state = { requests: [] as number[] }; let left = failures;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const id = Number(/^\/api\/chats\/(\d+)\/messages$/.exec(pathname)?.[1]);
    if (id) {
      state.requests.push(id);
      if (id === 2 && left > 0) { left -= 1; return route.fulfill({ status: 502, json: { error: "잠시 연결되지 않았습니다." } }); }
      return route.fulfill({ json: { messages: [{ id: `m${id}`, role: "assistant", kind: "text", content: `${id}번 채팅의 답변`, createdAt: "2026-12-29T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour" }, { id: "codex", label: "Codex", usageWindowId: "five_hour" }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats }, "/api/chats/1": { chat: chats[0] }, "/api/chats/2": { chat: chats[1] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] }, "/api/approvals": { approvals: [] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  return state;
}

test("대화를 불러오지 못하면 스스로 다시 받는다 (#343)", async ({ page }) => {
  const state = await mockApi(page, 2); await page.goto("/?tab=chat&chat=1");
  await expect(page.getByText("1번 채팅의 답변")).toBeVisible();
  await page.locator(".chat-list").getByText("두 번째 대화").first().click();
  await expect(page.getByText("대화를 불러오는 중…")).toBeVisible();
  await expect(page.getByText("1번 채팅의 답변")).toHaveCount(0);
  await expect(page.locator(".conversation").getByText("2번 채팅의 답변")).toBeVisible({ timeout: 15_000 });
  expect(state.requests.filter((id) => id === 2)).toHaveLength(3);
});

for (const viewport of [{ name: "데스크톱", width: 1440, height: 1000 }, { name: "휴대폰", width: 390, height: 844 }]) test(`계속 못 받으면 이유와 다시 불러오기를 보인다 (${viewport.name}, #343)`, async ({ page }) => {
  await mockApi(page, 4); await page.setViewportSize(viewport); await page.goto("/?tab=chat&chat=2");
  const retry = page.getByRole("button", { name: "다시 불러오기" }); await expect(retry).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: `test-results/chat-empty-${viewport.width}.png` });
  await retry.click(); await expect(page.locator(".conversation").getByText("2번 채팅의 답변")).toBeVisible();
});

test("대화가 없는 채팅은 비었다고 알린다 (#343)", async ({ page }) => {
  await mockApi(page); await page.route("**/api/chats/1/messages", (route) => route.fulfill({ json: { messages: [], hasMore: false, queuedPrompts: [] } }));
  await page.goto("/?tab=chat&chat=1"); await expect(page.getByText("아직 대화가 없습니다.")).toBeVisible();
});
