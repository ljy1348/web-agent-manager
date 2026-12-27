import { expect, test, type Page } from "@playwright/test";

// Android 앱이 알림을 누르면 호출하는 window.__webAgentManagerOpenChat__가 페이지를 다시 불러오지 않고
// 채팅만 바꾸는지 확인한다(#151). 전체 새로고침이면 심어 둔 표시값이 사라진다.
test("알림으로 채팅을 열면 새로고침 없이 같은·다른 프로젝트 채팅으로 이동한다", async ({ page }) => {
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const chats1 = [
      { id: 11, project_id: 1, provider: "codex", status: "stopped", title: "첫 번째 채팅" },
      { id: 12, project_id: 1, provider: "claude", status: "stopped", title: "두 번째 채팅" },
    ];
    const chats2 = [{ id: 21, project_id: 2, provider: "codex", status: "stopped", title: "다른 프로젝트 채팅" }];
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }] },
      "/api/projects": { projects: [{ id: 1, name: "프로젝트 A", path: "/workspace/a" }, { id: 2, name: "프로젝트 B", path: "/workspace/b" }] },
      "/api/chats": { chats: url.searchParams.get("projectId") === "2" ? chats2 : chats1 },
      "/api/chats/21": { chat: chats2[0] },
      "/api/chats/11/messages": { messages: [{ id: "a", role: "assistant", kind: "text", content: "첫 번째 채팅 내용" }], hasMore: false },
      "/api/chats/12/messages": { messages: [{ id: "b", role: "assistant", kind: "text", content: "두 번째 채팅 내용" }], hasMore: false },
      "/api/chats/21/messages": { messages: [{ id: "c", role: "assistant", kind: "text", content: "다른 프로젝트 채팅 내용" }], hasMore: false },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?chat=11");
  await expect(page.getByText("첫 번째 채팅 내용")).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __noReloadMarker: boolean }).__noReloadMarker = true; });
  expect(await page.evaluate(() => typeof window.__webAgentManagerOpenChat__)).toBe("function");

  await page.evaluate(() => window.__webAgentManagerOpenChat__!(12));
  await expect(page.getByText("두 번째 채팅 내용")).toBeVisible();
  await page.evaluate(() => window.__webAgentManagerOpenChat__!(21));
  await expect(page.getByText("다른 프로젝트 채팅 내용")).toBeVisible();

  expect(await page.evaluate(() => (window as unknown as { __noReloadMarker?: boolean }).__noReloadMarker)).toBe(true);
  expect(new URL(page.url()).searchParams.get("chat")).toBe("21");
});

// 메인과 맥에 번호가 같은 채팅(11)을 두고, 알림이 가리키는 컴퓨터의 채팅이 열리는지 본다(#155).
async function mockTwoComputers(page: Page): Promise<void> {
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const raw = new URL(route.request().url()).pathname;
    const remote = raw.startsWith("/api/federation/nodes/mac/api/");
    const pathname = remote ? raw.replace("/api/federation/nodes/mac/api/", "/api/") : raw;
    const where = remote ? "맥" : "메인";
    const chat = { id: 11, project_id: 1, provider: "codex", status: "stopped", title: `${where} 채팅` };
    if (pathname === "/api/federation/chat-links/900000000009") { await route.fulfill({ status: 404, json: { error: "연결이 해제됐거나 알 수 없는 채팅입니다." } }); return; }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/federation/nodes": { nodes: [{ id: "mac", name: "맥미니", base_url: "http://100.64.0.2:4317" }] },
      "/api/federation/chat-links/900000000001": { nodeId: "mac", chatId: 11 },
      "/api/providers": { providers: [{ id: "codex", label: "Codex" }] },
      "/api/projects": { projects: [{ id: 1, name: `${where} 프로젝트`, path: "/workspace/a" }] },
      "/api/chats": { chats: [chat] }, "/api/chats/11": { chat },
      "/api/chats/11/messages": { messages: [{ id: "a", role: "assistant", kind: "text", content: `${where} 채팅 내용` }], hasMore: false },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  await page.setViewportSize({ width: 390, height: 844 });
}

test("앱이 켜져 있을 때 연결된 컴퓨터의 알림과 메인 알림이 각각 맞는 컴퓨터의 채팅을 연다", async ({ page }) => {
  await mockTwoComputers(page);
  await page.goto("/?chat=11");
  await expect(page.getByText("메인 채팅 내용")).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __noReloadMarker: boolean }).__noReloadMarker = true; });
  await page.evaluate(() => window.__webAgentManagerOpenChat__!(900000000001));
  await expect(page.getByText("맥 채팅 내용")).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get("node")).toBe("mac");
  await page.evaluate(() => window.__webAgentManagerOpenChat__!(11));
  await expect(page.getByText("메인 채팅 내용")).toBeVisible();
  await expect(page.getByText("맥 채팅 내용")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __noReloadMarker?: boolean }).__noReloadMarker)).toBe(true);
});

test("앱이 꺼져 있을 때 연결된 컴퓨터의 알림으로 열어도 그 채팅이 열리고, 없는 채팅이면 안내한다", async ({ page }) => {
  await mockTwoComputers(page);
  await page.goto("/?chat=900000000001");
  await expect(page.getByText("맥 채팅 내용")).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get("chat")).toBe("11");
  const message = new Promise<string>((resolve) => page.once("dialog", (dialog) => { resolve(dialog.message()); void dialog.accept(); }));
  await page.evaluate(() => window.__webAgentManagerOpenChat__!(900000000009));
  expect(await message).toContain("알 수 없는 채팅");
  await expect(page.getByText("맥 채팅 내용")).toBeVisible();
});
