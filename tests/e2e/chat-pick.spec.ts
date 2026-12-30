import { expect, test, type Page, type Route } from "@playwright/test";

type Json = Record<string, any>;

// 채팅과 프로젝트를 정한 만큼만 둔 가짜 서버로 연다. down이면 채팅 요청이 모두, single이면 하나를 묻는 요청만 실패한다.
async function open(page: Page, width: number, url: string, { chats = 24, projects = 1, view = "chat" } = {}) {
  await page.setViewportSize({ width, height: 844 });
  const control = { down: false, single: false, gone: 0, asked: [] as string[] };
  const list = Array.from({ length: chats }, (_, index) => ({ id: index + 1, project_id: projects > 1 && index >= chats / 2 ? 2 : 1, provider: "claude", status: "stopped", title: `관리자 주문 화면의 긴 이름을 가진 채팅 ${index + 1}` }));
  await page.addInitScript(() => {
    const writes: string[] = []; (window as any).addressWrites = writes;
    const replace = history.replaceState.bind(history); history.replaceState = (state, title, next) => { writes.push(String(next)); replace(state, title, next); };
  });
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route: Route) => {
    const { pathname, search } = new URL(route.request().url()); control.asked.push(pathname + search);
    const one = /^\/api\/chats\/(\d+)$/.exec(pathname);
    if ((one && (control.down || control.single)) || (pathname === "/api/chats" && control.down)) return route.fulfill({ status: 503, json: { error: "연결할 수 없습니다." } });
    if (one) { const chat = list.find((item) => item.id === Number(one[1]) && item.id !== control.gone); return route.fulfill(chat ? { json: { chat } } : { status: 400, json: { error: "채팅을 찾을 수 없습니다." } }); }
    const messages = /^\/api\/chats\/(\d+)\/messages$/.exec(pathname);
    if (messages) return route.fulfill({ json: { messages: Array.from({ length: 12 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", kind: "text", content: `${messages[1]}번 채팅의 글 ${index + 1}`, createdAt: "2026-12-28T00:00:00.000Z" })), hasMore: false } });
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: view }, csrfToken: "ui-test" }, "/api/providers": { providers: [{ id: "claude", label: "Claude" }] },
      "/api/projects": { projects: Array.from({ length: projects }, (_, index) => ({ id: index + 1, name: index ? `shop-admin-${index + 1}` : "shop-admin", path: `/workspace/shop-admin-${index + 1}` })) },
      "/api/chats": { chats: list.filter((item) => item.id !== control.gone && (!search.includes("projectId=") || search.includes(`projectId=${item.project_id}&`))) },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto(url);
  return control;
}
const said = (page: Page, id: number) => page.getByText(`${id}번 채팅의 글 12`, { exact: true });

for (const [device, width] of [["desktop", 1440], ["mobile", 384]] as const) {
  test(`채팅 번호가 없는 주소로 돌아와도 보던 채팅을 그대로 보인다 (${device}, #377)`, async ({ page }) => {
    await open(page, width, "/?tab=chat&project=1&chat=7");
    await expect(said(page, 7)).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => { history.pushState({ webAgentManager: true, left: null }, "", "/?tab=chat"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await expect.poll(() => page.url()).toContain("chat=7"); await expect(said(page, 7)).toBeVisible();
    // 다른 탭의 주소를 지나와도 빈 화면이 아니라 마지막 채팅으로 돌아온다.
    await page.evaluate(() => { history.pushState({ webAgentManager: true, left: null }, "", "/?tab=git&project=1"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await expect(said(page, 7)).toHaveCount(0);
    await page.evaluate(() => { history.pushState({ webAgentManager: true, left: null }, "", "/?tab=chat"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await expect(said(page, 7)).toBeVisible();
  });

  test(`열려던 채팅이 없으면 다른 채팅을 열고, 받지 못하면 다시 불러오게 한다 (${device}, #377)`, async ({ page }) => {
    const control = await open(page, width, "/?tab=chat&project=1&chat=7");
    await expect(said(page, 7)).toBeVisible({ timeout: 20_000 });
    const go = (id: number): Promise<void> => page.evaluate((chat) => { history.pushState({ webAgentManager: true, left: null }, "", `/?tab=chat&chat=${chat}`); window.dispatchEvent(new PopStateEvent("popstate")); }, id);
    await go(999); await expect(said(page, 7)).toBeVisible();
    control.down = true; await go(998);
    const notice = page.getByRole("alert").filter({ hasText: "채팅을 불러오지 못했습니다." }); await expect(notice).toBeVisible();
    await page.screenshot({ path: `artifacts/377-failed-${device}.png` });
    // 목록은 받는데 그 채팅만 계속 받지 못하면, 다른 채팅으로 바꾸지 않고 열려던 채팅을 기억한다.
    control.down = false; control.single = true; control.asked.length = 0; await notice.getByRole("button", { name: "다시 불러오기" }).click();
    await expect.poll(() => control.asked.some((item) => item.startsWith("/api/chats?projectId"))).toBe(true); await page.waitForTimeout(300);
    await expect(notice).toBeVisible(); expect(page.url()).toContain("chat=998"); expect(control.asked).toContain("/api/chats/998");
    // 지워진 것이 확인되면 그때 다른 채팅을 연다.
    control.single = false; await notice.getByRole("button", { name: "다시 불러오기" }).click(); await expect(said(page, 7)).toBeVisible(); await expect.poll(() => page.url()).toContain("chat=7");
  });

  test(`채팅이나 프로젝트가 없으면 이유와 할 일을 보인다 (${device}, #377)`, async ({ page }) => {
    await open(page, width, "/?tab=chat&project=1", { chats: 0 });
    await expect(page.getByText("이 프로젝트에 아직 채팅이 없습니다.")).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: `artifacts/377-no-chat-${device}.png` });
    const pick = page.getByRole("button", { name: "다른 채팅 고르기" });
    if (device === "desktop") await expect(pick).toBeHidden();
    else { await pick.click(); await expect(page.locator(".mobile-chat-menu")).toBeVisible(); }
    await page.unrouteAll(); await open(page, width, "/?tab=chat", { chats: 0, projects: 0 });
    await expect(page.getByText("아직 프로젝트가 없습니다.")).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: `artifacts/377-no-project-${device}.png` });
    // 터미널로 보는 사람에게도 같은 안내를 보인다.
    await page.unrouteAll(); await open(page, width, "/?tab=chat&project=1", { chats: 0, view: "terminal" });
    await expect(page.locator(".terminal-panel-full").getByText("이 프로젝트에 아직 채팅이 없습니다.")).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: `artifacts/377-no-chat-terminal-${device}.png` });
  });
}

test("프로젝트를 바꾸면 목록을 한 번만 받아 그 프로젝트의 채팅을 연다 (#377)", async ({ page }) => {
  const control = await open(page, 1440, "/?tab=chat&project=1&chat=7", { projects: 2 });
  await expect(said(page, 7)).toBeVisible({ timeout: 20_000 }); await page.waitForTimeout(500); control.asked.length = 0;
  await page.evaluate(() => { history.pushState({ webAgentManager: true, left: null }, "", "/?tab=chat&project=2"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await expect(said(page, 13)).toBeVisible(); await page.waitForTimeout(500);
  expect(control.asked.filter((item) => item.startsWith("/api/chats?projectId"))).toHaveLength(1);
});

test("채팅 목록을 다시 받아도 같은 주소를 되풀이해 쓰지 않는다 (#379)", async ({ page }) => {
  const control = await open(page, 384, "/?tab=chat&project=1&chat=7");
  await expect(said(page, 7)).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(500); const before = await page.evaluate(() => (window as any).addressWrites.length); const asked = control.asked.filter((item) => item.startsWith("/api/chats?project")).length;
  for (let turn = 0; turn < 3; turn += 1) { await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); await page.evaluate(() => (window as any).__webAgentManagerResume__()); await page.waitForTimeout(300); }
  await page.evaluate(() => window.dispatchEvent(new Event("online"))); await expect.poll(() => control.asked.filter((item) => item.startsWith("/api/chats?project")).length).toBeGreaterThan(asked);
  expect(await page.evaluate(() => (window as any).addressWrites.length)).toBe(before);
});
