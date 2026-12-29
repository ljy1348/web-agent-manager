import { expect, test } from "@playwright/test";

// AI가 같은 경로에 이미지를 다시 만들면 새 답변에는 새 이미지가 나온다(#317).
test("같은 경로에 다시 만든 이미지를 새 답변에서 새로 받는다", async ({ page }) => {
  let width = 120; const asked: string[] = [];
  const answer = (id: string) => ({ id, role: "assistant", kind: "text", content: `${id}\n\n![수정된 대시보드](/work/shop/shot.png)` });
  // Grok처럼 시각이 기록에 없으면 읽을 때마다 시각이 달라진다.
  const messages = [answer("first")];
  await page.route("**/api/**", async (route) => {
    const { pathname, href } = new URL(route.request().url());
    if (pathname.startsWith("/api/projects/1/files/content/")) {
      asked.push(href);
      return route.fulfill({ contentType: "image/svg+xml", headers: { "Cache-Control": "private, no-store" }, body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="80"><rect width="100%" height="100%" fill="teal"/></svg>` });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin" }, csrfToken: "x" },
      "/api/providers": { providers: [{ id: "grok", label: "Grok", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/work/shop" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "grok", status: "running", title: "대시보드 고치기" }] },
      "/api/chats/1/messages": { messages: messages.map((message) => ({ ...message, createdAt: new Date().toISOString() })), hasMore: false, queuedPrompts: [] },
      "/api/projects/1/files/resolve": { results: [{ ref: "shot.png", matches: ["shot.png"] }] },
      "/api/usage": { usage: [] }, "/api/approvals": { approvals: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  let push: (() => void) | undefined;
  await page.routeWebSocket("**/ws**", (socket) => { push = () => socket.send(JSON.stringify({ type: "history_updated", payload: { chatId: 1 } })); });
  await page.goto("/?tab=chat&project=1&chat=1");
  const images = page.locator(".message img");
  const widths = () => images.evaluateAll((items) => items.map((item) => (item as HTMLImageElement).naturalWidth));
  await expect.poll(widths).toEqual([120]);
  width = 240; messages.push(answer("second"));
  push?.();
  await expect(page.getByText("second")).toBeVisible({ timeout: 20_000 });
  await expect.poll(widths).toEqual([120, 240]);
  // 기록을 다시 읽어 시각이 바뀌어도 이미 받은 이미지는 다시 받지 않는다.
  expect(asked).toHaveLength(2);
  await images.last().click();
  await expect.poll(() => page.locator("[role=dialog] img, .image-lightbox img").first().evaluate((item) => (item as HTMLImageElement).naturalWidth)).toBe(240);
});
