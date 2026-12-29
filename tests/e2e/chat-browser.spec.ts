import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 채팅 옆 브라우저(#288, #289): 배치, 입력 전달, 승인 안내, 휴대폰의 뒤로가기를 가짜 장면으로 확인한다.
type Json = Record<string, any>;
const SHOT = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const LONG = "https://admin.shop.example/orders/2026/12/28?status=waiting&sort=created_at&page=12";
const IDLE = { projectId: 1, running: false, url: "", site: "", signedIn: false, tabs: [], paused: false, agentChatId: null, approval: null, dialog: null, notice: null };
const RUNNING = { ...IDLE, running: true, url: LONG, site: "shop.example", tabs: [{ index: 0, label: "주문 관리 - 아주 긴 이름의 쇼핑몰 관리자", active: true }, { index: 1, label: "결제 내역", active: false }] };

async function open(page: Page, width: number, height: number, state: Json = IDLE) {
  const log = { sent: [] as Json[], posts: [] as Array<{ path: string; body: Json }>, socket: null as WebSocketRoute | null, state };
  const push = (next: Json): void => { log.state = next; log.socket?.send(JSON.stringify({ type: "browser_state", payload: next })); };
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws**", (socket) => {
    log.socket = socket;
    socket.onMessage((text) => {
      const message = JSON.parse(String(text)) as Json;
      if (!String(message.type).startsWith("browser_")) return;
      log.sent.push(message);
      if (message.type === "browser_view") socket.send(JSON.stringify({ type: "browser_frame", payload: { chatId: message.chatId, data: SHOT, width: message.width, height: message.height } }));
    });
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/chats/1/browser")) {
      const name = pathname.split("/").pop()!;
      if (request.method() !== "GET") log.posts.push({ path: name, body: request.postDataJSON() ?? {} });
      if (name === "open") log.state = RUNNING;
      if (name === "command") log.state = { ...log.state, signedIn: request.postDataJSON().command === "markSignedIn" };
      if (name === "approval") log.state = { ...log.state, approval: null };
      return route.fulfill({ json: { browser: log.state } });
    }
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-admin", path: "/workspace/shop-admin" }] },
      "/api/chats": { chats: Array.from({ length: 24 }, (_, index) => ({ id: index + 1, project_id: 1, provider: "claude", status: "running", title: `관리자 주문 화면 고치기 ${index + 1}` })) },
      "/api/chats/1/messages": { messages: Array.from({ length: 30 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", kind: "text", content: `주문 화면 확인 ${index + 1}`, createdAt: "2026-12-28T00:00:00.000Z" })), hasMore: false, queuedPrompts: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?tab=chat&project=1&chat=1");
  await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible();
  return { log, push };
}
const toggle = (page: Page) => page.getByRole("button", { name: "브라우저", exact: true });
const inputs = (log: { sent: Json[] }, kind: string): Json[] => log.sent.filter((item) => item.type === "browser_input" && item.input.kind === kind).map((item) => item.input);
const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test("넓은 화면에서는 채팅 옆에 열리고 누르기와 글자를 그대로 보낸다", async ({ page }) => {
  const { log } = await open(page, 1440, 900);
  await toggle(page).click();
  const panel = page.getByRole("complementary", { name: "브라우저" });
  await panel.getByLabel("주소").fill("localhost:3000"); await panel.getByLabel("주소").press("Enter");
  const screen = panel.getByAltText("브라우저 화면"); await expect(screen).toBeVisible();
  expect(log.posts[0]).toEqual({ path: "open", body: { url: "localhost:3000" } });
  await expect.poll(() => log.sent.some((item) => item.type === "browser_ack")).toBe(true);
  await expect(page.getByPlaceholder("질문을 입력하세요")).toBeVisible();

  const box = (await panel.locator(".browser-screen").boundingBox())!;
  await page.mouse.click(box.x + 100, box.y + 60);
  await page.keyboard.insertText("한글"); await page.keyboard.press("Enter");
  await expect.poll(() => inputs(log, "key").map((item) => item.key)).toEqual(["Enter"]);
  const [down, up] = inputs(log, "mouse").filter((item) => item.type !== "move");
  expect([down.type, up.type]).toEqual(["down", "up"]);
  expect(Math.abs(down.x - 100)).toBeLessThan(2); expect(Math.abs(down.y - 60)).toBeLessThan(2);
  expect(inputs(log, "text").map((item) => item.text)).toEqual(["한글"]);
  expect(await sideways(page)).toBe(0);

  // 상세 정보 단추를 누르면 같은 자리에 상세 정보가 돌아온다.
  await page.getByRole("button", { name: "상세 정보", exact: true }).click();
  await expect(panel).toBeHidden(); await expect(page.locator(".chat-detail")).toBeVisible();
  expect(log.sent.at(-1)!.type).toBe("browser_leave");
});

test("패널을 닫아 두어도 채팅 위에서 승인하고, 다른 프로젝트의 상태는 섞이지 않는다", async ({ page }) => {
  const { log, push } = await open(page, 1280, 800, RUNNING);
  await expect.poll(() => log.socket !== null).toBe(true);
  push({ ...RUNNING, approval: { id: "a1", chatId: 1, kind: "action", site: "admin.shop.example", summary: "누르기: 주문 1000 삭제" } });
  const request = page.locator(".workspace .browser-request");
  await expect(request).toContainText("누르기: 주문 1000 삭제");
  log.socket!.send(JSON.stringify({ type: "browser_state", payload: { ...IDLE, projectId: 2 } }));
  await expect(request).toBeVisible();
  await request.getByRole("button", { name: "거절" }).click();
  await expect(request).toBeHidden();
  expect(log.posts).toEqual([{ path: "approval", body: { id: "a1", allow: false } }]);
});

test("같은 프로젝트의 다른 채팅이 요청했으면 어느 채팅인지 보여준다 #308", async ({ page }) => {
  const { log, push } = await open(page, 390, 844, RUNNING);
  await expect.poll(() => log.socket !== null).toBe(true);
  push({ ...RUNNING, approval: { id: "a3", chatId: 7, chatTitle: "관리자 화면에서 지난달 주문을 정리하는 긴 제목의 채팅", kind: "site", site: "admin.shop.example", summary: "admin.shop.example에서 누르고 입력하기" } });
  const request = page.locator(".browser-request");
  await expect(request).toContainText("다른 채팅의 요청: #7 관리자 화면에서");
  expect(await sideways(page)).toBe(0);
  await page.screenshot({ path: "artifacts/308-other-chat-approval-mobile.png" });
  const sent = page.waitForRequest((item) => item.url().endsWith("/chats/7/browser/approval"));
  await request.getByRole("button", { name: "허용" }).click();
  expect((await sent).postDataJSON()).toEqual({ id: "a3", allow: true });
});

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`QR·패스키로 로그인한 사이트를 메뉴에서 표시하고 되돌린다 (${device}) #304`, async ({ page }) => {
  const { log, push } = await open(page, width, height, RUNNING);
  await toggle(page).click();
  const panel = page.locator(".browser-panel");
  const menu = panel.getByRole("button", { name: "브라우저 메뉴" });
  await menu.click();
  const item = panel.getByRole("button", { name: "로그인한 사이트로 표시" });
  await expect(item).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: `artifacts/304-menu-${device}.png` });
  await item.click();
  await expect(panel.getByRole("status")).toHaveText("이제 AI가 shop.example을(를) 읽기 전에 묻습니다.");
  await page.screenshot({ path: `artifacts/304-marked-${device}.png` });
  await menu.click(); await panel.getByRole("button", { name: "로그인한 사이트 표시 지우기" }).click();
  await expect(panel.getByRole("status")).toHaveText("shop.example의 로그인 표시를 지웠습니다.");
  expect(log.posts.map((item) => item.body.command)).toEqual(["markSignedIn", "unmarkSignedIn"]);
  expect(await sideways(page)).toBe(0);
  // 개발 화면에는 표시할 것이 없다.
  push({ ...RUNNING, url: "http://localhost:3000/", site: "" });
  await expect(panel.getByRole("status")).toHaveCount(0);
  await menu.click();
  await expect(item).toHaveCount(0);
});

test("휴대폰에서는 전체 화면으로 열리고 글자를 보내며 뒤로가기로 채팅에 돌아온다", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const { log } = await open(page, 390, 844, { ...RUNNING, approval: { id: "a2", chatId: 1, kind: "site", site: "admin.shop.example", summary: LONG } });
  await toggle(page).tap();
  const panel = page.getByRole("dialog", { name: "브라우저" });
  await expect(panel.getByAltText("브라우저 화면")).toBeVisible();
  await expect(panel.locator(".browser-request")).toContainText("admin.shop.example");
  await panel.getByLabel("브라우저에 입력").fill("한글 이름"); await panel.getByRole("button", { name: "입력", exact: true }).tap();
  await expect.poll(() => inputs(log, "text").map((item) => item.text)).toEqual(["한글 이름"]);
  expect(await sideways(page)).toBe(0);
  const small = await panel.locator(".browser-touch-keys button").evaluateAll((items) => items.filter((item) => item.getBoundingClientRect().height < 44).length);
  expect(small).toBe(0);
  await page.goBack();
  await expect(panel).toBeHidden(); await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible();
  await context.close();
});
