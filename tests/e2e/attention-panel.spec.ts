import { expect, test, type Page } from "@playwright/test";

// 모든 컴퓨터의 권한 요청과 채팅을 한곳에서 다루는 화면(#297)을 확인한다.
const request = (id: string, chatId: number, title: string, command: string, project: number) => ({ id, chat_id: chatId, chat_title: title, chat_project_id: project, provider: "claude", status: "pending", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), created_at: "2026-12-28 00:00:00" });
const chat = (id: number, project: number, projectName: string, title: string, updated: string, extra = {}) => ({ id, project_id: project, project_name: projectName, provider: "claude", status: "running", title, busy: 1, updated_at: updated, ...extra });

const MAIN_CHATS = [chat(1, 1, "shop-web", "메인에서 보는 채팅", "2026-12-28 03:00:00"), chat(2, 1, "shop-web", "메인의 다른 채팅", "2026-12-28 01:00:00")];
const MAC_CHATS = [chat(1, 5, "shop-web", "맥에서 결제 화면 고치기", "2026-12-28 02:00:00"), chat(7, 6, "ios-app", "맥에서 앱 빌드", "2026-12-28 02:30:00")];

// 메인과 맥 한 대가 연결된 화면을 열고, 컴퓨터마다 받은 답을 모은다.
async function open(page: Page, width: number, height: number, url = "/?chat=1", options: { refuse?: boolean } = {}) {
  const decisions: string[] = [];
  const waiting = { main: [request("m1", 2, "메인의 다른 채팅", "npm run deploy", 1)], mac: [request("r1", 1, "맥에서 결제 화면 고치기", "xcodebuild clean", 5), request("r2", 7, "맥에서 앱 빌드", "pod install", 6)] };
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const mac = pathname.startsWith("/api/federation/nodes/mac/api/");
    const side = mac ? "mac" : "main";
    const path = mac ? pathname.replace("/api/federation/nodes/mac", "") : pathname;
    const decided = path.match(/^\/api\/approvals\/(\w+)\/decision$/);
    if (decided) {
      if (options.refuse) return route.fulfill({ status: 400, json: { error: "연결된 컴퓨터가 답하지 않습니다." } });
      decisions.push(`${side}:${decided[1]}:${route.request().postDataJSON().decision}`);
      waiting[side] = waiting[side].filter((item) => item.id !== decided[1]);
      return route.fulfill({ status: 204 });
    }
    const chats = (mac ? MAC_CHATS : MAIN_CHATS).filter((item) => !searchParams.get("projectId") || item.project_id === Number(searchParams.get("projectId")));
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/federation/nodes": { nodes: [{ id: "mac", name: "작업용 맥", base_url: "http://tunnel.invalid", tunnel: true }] },
      "/api/projects": { projects: mac ? [{ id: 5, name: "shop-web", path: "/Users/dev/shop" }, { id: 6, name: "ios-app", path: "/Users/dev/ios" }] : [{ id: 1, name: "shop-web", path: "/work/shop" }] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude" }] },
      "/api/chats": { chats }, "/api/chats/1": { chat: (mac ? MAC_CHATS : MAIN_CHATS)[0] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: mac ? "맥에서 온 답변" : "메인에서 온 답변" }], hasMore: false },
      "/api/approvals": { approvals: waiting[side] }, "/api/usage": { usage: [] }, "/api/security/deployment": { issues: [] },
    };
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto(url);
  return decisions;
}

const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test("메인에서 컴퓨터를 바꾸지 않고 모든 컴퓨터의 요청에 답한다", async ({ page }) => {
  const decisions = await open(page, 1440, 900);
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  await expect(page.locator(".approval-list")).toHaveCount(0);
  await expect(page.locator(".chat-list .approval")).toHaveCount(0);
  await page.locator(".header-attention").click();
  const panel = page.getByRole("dialog", { name: "답변 필요" });
  const row = (text: string) => panel.locator(".dash-waiting-item", { hasText: text });
  await expect(row("npm run deploy")).toContainText("Claude · 메인 · shop-web");
  await expect(row("xcodebuild clean")).toContainText("Claude · 작업용 맥 · shop-web");
  await expect(row("pod install")).toContainText("Claude · 작업용 맥 · ios-app");
  await page.screenshot({ path: "artifacts/297-attention-desktop.png" });
  await row("xcodebuild clean").getByRole("button", { name: "1회 허용" }).click();
  await expect(row("xcodebuild clean")).toHaveCount(0);
  await row("npm run deploy").getByRole("button", { name: "거부" }).click();
  await expect(row("npm run deploy")).toHaveCount(0);
  await row("pod install").getByRole("button", { name: "1회 허용" }).click();
  // 마지막 요청까지 답하면 창이 닫히고, 보던 채팅은 그대로다.
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".header-attention")).toHaveCount(0);
  expect(decisions).toEqual(["mac:r1:accept", "main:m1:decline", "mac:r2:accept"]);
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("node")).toBeNull();
});

test("다른 컴퓨터를 보는 중에도 메인의 요청에 답하고, 요청에서 그 채팅을 연다", async ({ page }) => {
  const decisions = await open(page, 1440, 900, "/?node=mac&chat=1");
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  await page.locator(".header-attention").click();
  const panel = page.getByRole("dialog", { name: "답변 필요" });
  await panel.locator(".dash-waiting-item", { hasText: "npm run deploy" }).getByRole("button", { name: "1회 허용" }).click();
  await expect.poll(() => decisions).toEqual(["main:m1:accept"]);
  expect(new URL(page.url()).searchParams.get("node")).toBe("mac");
  await panel.getByRole("button", { name: /맥에서 결제 화면 고치기/ }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
});

test("답을 보내지 못하면 요청을 남기고 이유를 보여준다", async ({ page }) => {
  await open(page, 1440, 900, "/?chat=1", { refuse: true });
  await page.locator(".header-attention").click();
  const row = page.locator(".attention-panel .dash-waiting-item", { hasText: "pod install" });
  await row.getByRole("button", { name: "1회 허용" }).click();
  await expect(row).toContainText("연결된 컴퓨터가 답하지 않습니다.");
  await expect(row.getByRole("button", { name: "1회 허용" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".attention-panel")).toHaveCount(0);
});

test("같은 프로젝트의 채팅은 컴퓨터가 달라도 한 목록에 최근 순서로 보인다", async ({ page }) => {
  await open(page, 1440, 900);
  const list = page.locator(".chat-list .chat-group").first();
  await expect(list.locator(".chat-item strong")).toHaveText(["메인에서 보는 채팅", "맥에서 결제 화면 고치기", "메인의 다른 채팅"]);
  await expect(list.locator(".chat-item", { hasText: "맥에서 결제" })).toContainText("작업용 맥");
  await expect(list.locator(".chat-item", { hasText: "메인의 다른 채팅" }).locator(".chat-branch")).toHaveText("메인");
  // 번호가 같은 맥 채팅은 선택된 것으로 보이지 않는다.
  await expect(list.locator(".chat-item.active")).toHaveCount(1);
  await expect(page.getByLabel("작업 컴퓨터")).toHaveCount(0);
  await page.getByRole("button", { name: "다중 선택" }).click();
  await expect(list.locator(".chat-item")).toHaveCount(2);
  await page.getByRole("button", { name: "취소", exact: true }).click();
  await list.locator(".chat-item", { hasText: "맥에서 결제" }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  // 옮겨 가도 목록의 차례는 그대로다.
  await expect(list.locator(".chat-item strong")).toHaveText(["메인에서 보는 채팅", "맥에서 결제 화면 고치기", "메인의 다른 채팅"]);
  await expect(list.locator(".chat-item.active")).toContainText("맥에서 결제 화면 고치기");
  await page.screenshot({ path: "artifacts/297-one-list-desktop.png" });
});

test("휴대폰의 채팅 화면에서 바로 답하고 뒤로가기로 닫는다", async ({ page }) => {
  const decisions = await open(page, 390, 844);
  const badge = page.getByRole("button", { name: "다른 채팅의 답변 필요 3개" });
  // 숫자가 채팅 제목을 가리지 않는다.
  const [badgeBox, titleBox] = [await badge.boundingBox(), await page.locator(".workspace-head h2").boundingBox()];
  expect(badgeBox!.x + badgeBox!.width).toBeLessThanOrEqual(titleBox!.x);
  await badge.click();
  const panel = page.getByRole("dialog", { name: "답변 필요" });
  await expect(panel.locator(".dash-waiting-item")).toHaveCount(3);
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: "artifacts/297-attention-mobile.png" });
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  await expect(page.locator(".mobile-chat-menu .approval")).toHaveCount(0);
  await page.screenshot({ path: "artifacts/297-list-mobile.png" });
  await page.getByRole("button", { name: "답변 필요 3", exact: true }).click();
  await panel.locator(".dash-waiting-item", { hasText: "xcodebuild clean" }).getByRole("button", { name: "1회 허용" }).click();
  await expect.poll(() => decisions).toEqual(["mac:r1:accept"]);
  await expect(panel.locator(".dash-waiting-item")).toHaveCount(2);
});

test("대시보드에서도 모든 컴퓨터의 요청에 답한다", async ({ page }) => {
  const decisions = await open(page, 1440, 900, "/?tab=overview");
  const waiting = page.getByLabel("답을 기다리는 요청");
  await expect(waiting.locator(".dash-waiting-item")).toHaveCount(3);
  await waiting.locator(".dash-waiting-item", { hasText: "pod install" }).getByRole("button", { name: "거부" }).click();
  await expect.poll(() => decisions).toEqual(["mac:r2:decline"]);
  await expect(waiting.locator(".dash-waiting-item")).toHaveCount(2);
});
