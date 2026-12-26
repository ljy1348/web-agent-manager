import { expect, test, type WebSocketRoute } from "@playwright/test";

// 화면을 켜 둔 동안 되풀이하는 요청과 다시 그리기를 줄이면서, 보고 있는 채팅은 늦지 않게 보여야 한다(#248).
test("다른 채팅의 갱신과 잦은 복귀에도 요청이 늘지 않고, 보는 채팅은 바로 갱신된다", async ({ page }) => {
  const requests: string[] = []; const sockets: WebSocketRoute[] = []; let answer = "첫 답";
  await page.routeWebSocket(/\/ws/, (socket) => { sockets.push(socket); });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url()); requests.push(url.pathname);
    const chat = { id: 11, project_id: 1, provider: "claude", status: "running", busy: 1, title: "보는 채팅", provider_session_id: "s", updated_at: "2026-12-26T00:00:00.000Z" };
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
      "/api/chats": { chats: [chat, { ...chat, id: 12, title: "다른 채팅" }] },
      "/api/chats/11/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: answer, createdAt: "2026-12-26T00:00:00.000Z" }], hasMore: false },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    return route.fulfill({ json: responses[url.pathname] ?? {} });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?tab=chat");
  await expect(page.getByText("첫 답")).toBeVisible();
  await page.waitForTimeout(1_500);
  const count = (path: string) => requests.filter((item) => item === path).length;
  const send = (type: string, payload: object) => sockets.at(-1)!.send(JSON.stringify({ type, payload }));

  requests.length = 0;
  for (let index = 0; index < 16; index += 1) {
    send("history_updated", { chatId: 12 }); send("usage_updated", { provider: "claude" });
    await page.waitForTimeout(500);
  }
  console.log(`8초 동안 신호 32번: 요청 ${requests.length}번 (목록 ${count("/api/chats")}, 사용량 ${count("/api/usage")})`);
  expect(count("/api/chats")).toBeLessThanOrEqual(4);
  expect(count("/api/usage")).toBeLessThanOrEqual(1);

  requests.length = 0;
  for (let index = 0; index < 3; index += 1) {
    await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); (window as unknown as { __webAgentManagerResume__: () => void }).__webAgentManagerResume__(); });
    await page.waitForTimeout(1_500);
  }
  console.log(`복귀 3번: 요청 ${requests.length}번`);
  expect(count("/api/providers")).toBe(0);
  expect(count("/api/approvals")).toBeGreaterThanOrEqual(3);
  expect(count("/api/chats/11/messages")).toBeGreaterThanOrEqual(3);

  answer = "새로 온 답"; send("history_updated", { chatId: 11 });
  await expect(page.getByText("새로 온 답")).toBeVisible({ timeout: 1_500 });

  // 깜빡임은 이어지되 끝없이 도는 애니메이션은 없어야 한다.
  await expect(page.locator(".busy-dots").first()).toBeVisible();
  const before = await page.evaluate(() => document.documentElement.dataset.blink);
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.blink)).not.toBe(before);
  expect(await page.evaluate(() => document.getAnimations().filter((item) => item.effect?.getComputedTiming().iterations === Infinity).length)).toBe(0);
});
