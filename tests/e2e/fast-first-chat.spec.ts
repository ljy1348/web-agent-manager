import { expect, test } from "@playwright/test";

// 앱을 켤 때 채팅에 필요 없는 정보와 채팅 목록을 기다리지 않고 마지막 채팅을 바로 연다(#190).
test("느린 정보와 채팅 목록을 기다리지 않고 마지막 채팅 내용을 보여준다", async ({ page }) => {
  let release = (): void => undefined;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const chat = { id: 7, project_id: 2, provider: "claude", status: "running", title: "마지막 채팅", busy: 0 };
  const messageRequests: string[] = [];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (["/api/usage", "/api/system", "/api/runtime", "/api/slack", "/api/ntfy", "/api/approvals", "/api/security/deployment"].includes(pathname) || searchParams.get("projectId") === "2") await slow;
    if (/^\/api\/chats\/\d+\/messages$/.test(pathname)) messageRequests.push(pathname);
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", last_chat_id: 7, last_project_id: 2 }, csrfToken: "ui-test" },
      "/api/projects": { projects: [{ id: 1, name: "다른 프로젝트", path: "/work/other" }, { id: 2, name: "shop-web", path: "/work/shop-web" }] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour" }] },
      "/api/chats/7": { chat }, "/api/chats": { chats: searchParams.has("projectId") ? [{ ...chat, id: 9, status: "stopped", title: "더 최근 채팅" }, chat] : [chat] },
      "/api/chats/7/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "마지막 답변입니다." }], hasMore: false },
      "/api/usage": { usage: [] }, "/api/approvals": { approvals: [] }, "/api/security/deployment": { issues: [] },
      "/api/projects/2/session-backups": { backups: [] }, "/api/projects/2/agent-delegations": { delegations: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?tab=chat");
  await expect(page.getByText("마지막 답변입니다.")).toBeVisible();
  await expect(page.getByText("더 최근 채팅")).toHaveCount(0);
  release();
  // 목록이 늦게 와도 보던 채팅이 바뀌거나 내용을 다시 받지 않는다.
  await expect(page.getByText("더 최근 채팅").first()).toBeVisible();
  await expect(page.getByText("마지막 답변입니다.")).toBeVisible();
  expect(messageRequests.every((path) => path === "/api/chats/7/messages")).toBe(true);
  expect(new URL(page.url()).searchParams.get("chat")).toBe("7");
});
