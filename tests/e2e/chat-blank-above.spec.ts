import { expect, test, type Page } from "@playwright/test";

// 작업 중에는 최근 기록이 거의 도구라 보이는 글이 적다. 세로로 긴 화면이면 이전 글을 이어 받아도 스크롤할 곳이 없는데,
// 이때 위쪽 줄이 그려지지 않고 비지 않는지 확인한다(#327).
const PAGE = 60;
// 최근 구간에는 글이 하나뿐이고 그 앞 구간에 열 개가 있다. 나머지는 숨은 도구 기록이다.
const TEXTS = new Set([3, 8, 14, 20, 25, 31, 36, 42, 47, 53, 115]);
const MESSAGES = Array.from({ length: 120 }, (_, index) => ({
  id: `m${index}`, createdAt: new Date(Date.UTC(2026, 11, 1) + index * 1_000).toISOString(), role: "assistant", kind: TEXTS.has(index) ? "text" : "tool",
  content: TEXTS.has(index) ? `[${index}] 기록 위치를 살펴보겠습니다.` : `[도구: Bash]\n{"command":"run ${index}"}`,
}));

async function mockApi(page: Page): Promise<void> {
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats/1/messages") {
      const before = url.searchParams.get("before");
      const end = before ? MESSAGES.findIndex((message) => message.id === before) : MESSAGES.length;
      const start = Math.max(0, end - PAGE);
      return route.fulfill({ json: { messages: MESSAGES.slice(start, end), hasMore: start > 0, queuedPrompts: [] } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "작업 중인 대화", busy: 1 }] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/approvals": { approvals: [] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
}

for (const viewport of [{ name: "mobile", width: 390, height: 1300 }, { name: "desktop", width: 2200, height: 1400 }]) {
  test(`보이는 글이 적은 채팅에 이전 글을 이어 붙여도 모두 보인다 (${viewport.name}, #327)`, async ({ page }) => {
    await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    await expect(page.getByText("[115]")).toBeVisible();
    for (const index of TEXTS) await expect(page.getByText(`[${index}]`)).toBeInViewport();
    // 첫 글이 목록 맨 위에 있어야 한다. 비어 있으면 그 높이만큼 내려가 있다.
    const [list, first] = [(await page.locator(".conversation .messages").boundingBox())!, (await page.getByText("[3]").boundingBox())!];
    expect(first.y - list.y).toBeLessThan(80);
  });
}
