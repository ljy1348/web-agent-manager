import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { WebSocket as NodeWebSocket } from "ws";
import { createWebSession } from "../../src/server/core/auth";
import type { AppConfig } from "../../src/server/core/config";
import { openDatabase } from "../../src/server/core/database";
import { DirectTransport } from "../../src/server/services/direct-transport";
import { RealtimeHub } from "../../src/server/services/realtime";

// 채팅 옆 브라우저(#288, #289): 배치, 입력 전달, 승인 안내, 휴대폰의 뒤로가기를 가짜 장면으로 확인한다.
type Json = Record<string, any>;
const SHOT = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const LONG = "https://admin.shop.example/orders/2026/12/28?status=waiting&sort=created_at&page=12";
const IDLE = { projectId: 1, running: false, url: "", site: "", signedIn: false, tabs: [], paused: false, agentChatId: null, approval: null, dialog: null, notice: null };
const RUNNING = { ...IDLE, running: true, url: LONG, site: "shop.example", tabs: [{ index: 0, label: "주문 관리 - 아주 긴 이름의 쇼핑몰 관리자", active: true }, { index: 1, label: "결제 내역", active: false }] };

const PROBLEMS = [
  { kind: "error", text: "TypeError: Cannot read properties of undefined (reading 'total')\n    at OrderSummary (http://localhost:3000/src/features/orders/OrderSummary.tsx:128:33)", url: "", count: 1 },
  ...Array.from({ length: 14 }, (_, index) => ({ kind: "request", text: "GET 404", url: `http://localhost:3000/api/orders/2026/12/very-long-resource-name-${index}/items.json`, count: index + 1 })),
];
const PICK = { url: "http://localhost:3000/orders", selector: "main.orders > section.summary > button.primary.large:nth-of-type(2)", html: '<button class="primary large"></button>', text: "주문 확정하기", rect: { x: 40, y: 90, width: 160, height: 44 }, image: SHOT };

// relay를 주면 가짜 장면 대신 그쪽이 실시간 연결을 맡는다.
async function open(page: Page, width: number, height: number, state: Json = IDLE, relay?: (socket: WebSocketRoute) => void) {
  const log = { sent: [] as Json[], posts: [] as Array<{ path: string; body: Json }>, socket: null as WebSocketRoute | null, state, imported: { sites: [], bookmarks: [] } as Json, app: undefined as Json | undefined, appDelay: 0 };
  const push = (next: Json): void => { log.state = next; log.socket?.send(JSON.stringify({ type: "browser_state", payload: next })); };
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws**", (socket) => {
    if (relay) { relay(socket); return; }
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
      if (name === "app") {
        if (request.method() === "POST") log.app = { ...log.app, ...(request.postDataJSON().download ? { job: { received: 45_000_000, checking: false }, error: null } : { useInstalled: request.postDataJSON().useInstalled }) };
        else if (log.appDelay) await new Promise((resolve) => setTimeout(resolve, log.appDelay));
        return log.app ? route.fulfill({ json: { app: log.app } }) : route.fulfill({ status: 404, json: { error: "요청한 API가 없습니다." } });
      }
      if (name === "problems") return route.fulfill({ json: { problems: PROBLEMS } });
      if (name === "pick") return route.fulfill({ json: { pick: PICK } });
      if (pathname.endsWith("/command") && request.postDataJSON().device) { log.state = { ...log.state, device: request.postDataJSON().device }; return route.fulfill({ json: { browser: log.state } }); }
      if (name === "attach") { await new Promise((resolve) => setTimeout(resolve, 600)); log.state = { ...RUNNING, attached: "chrome" }; }
      if (name === "open") log.state = RUNNING;
      if (name === "command") log.state = { ...log.state, signedIn: request.postDataJSON().command === "markSignedIn" };
      if (name === "approval") log.state = { ...log.state, approval: null };
      return route.fulfill({ json: { browser: log.state } });
    }
    if (pathname === "/api/chats/1/attachments") return route.fulfill({ status: 201, json: { uploads: [{ path: ".web-agent-manager-uploads/1/browser-element.jpg" }] } });
    if (pathname === "/api/projects/1/browser-import") {
      if (request.method() === "POST") { log.posts.push({ path: "import", body: request.postDataJSON() }); log.imported = { sites: [], bookmarks: [] }; }
      return route.fulfill({ json: log.imported });
    }
    if (pathname === "/api/browser-links") return route.fulfill(request.method() === "POST" ? { status: 201, json: { token: "t".repeat(43), link: { id: "a" } } } : { json: { links: [{ id: "a", created_at: "2026-12-29 01:00:00", last_used_at: "2026-12-29 02:00:00" }, { id: "b", created_at: "2026-12-28 01:00:00", last_used_at: null }] } });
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
  const screen = panel.getByRole("img", { name: "브라우저 화면" }); await expect(screen).toBeVisible();
  expect(log.posts[0]).toEqual({ path: "open", body: { url: "localhost:3000", language: "ko" } });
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

test("누른 채 그림 밖으로 나가 떼어도 뗀 것을 보내고, 움직일 때마다 누르고 있는지 알린다 #342", async ({ page }) => {
  const { log } = await open(page, 1440, 900, RUNNING);
  await toggle(page).click();
  const panel = page.getByRole("complementary", { name: "브라우저" }); await expect(panel.getByRole("img", { name: "브라우저 화면" })).toBeVisible();
  const box = (await panel.locator(".browser-screen").boundingBox())!; const moves = () => inputs(log, "mouse").filter((item) => item.type === "move").map((item) => item.held ?? null);
  await page.mouse.move(box.x + 100, box.y + 60); await page.mouse.down(); await page.waitForTimeout(60);
  await page.mouse.move(box.x + 140, box.y + 60); await page.waitForTimeout(60); await page.mouse.move(20, 20); await page.mouse.up();
  await expect.poll(() => inputs(log, "mouse").filter((item) => item.type === "up")).toEqual([expect.objectContaining({ x: 0, y: 0 })]);
  await page.waitForTimeout(60); await page.mouse.move(box.x + 120, box.y + 70);
  await expect.poll(() => moves().at(-1)).toBe(null); expect(moves()).toContain("left");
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

test("휴대폰에서 새로 열어도 휴대폰인 척하지 않고 칸의 크기만 알린다 (#370)", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage(); const { log } = await open(page, 390, 844); await toggle(page).click();
    const address = page.getByLabel("주소"); await address.fill("coupang.com"); await address.press("Enter");
    await expect.poll(() => log.posts.at(-1)).toEqual({ path: "open", body: { url: "coupang.com", language: "ko" } });
  } finally { await context.close(); }
});

test("휴대폰에서는 전체 화면으로 열리고 글자를 보내며 뒤로가기로 채팅에 돌아온다", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const { log } = await open(page, 390, 844, { ...RUNNING, approval: { id: "a2", chatId: 1, kind: "site", site: "admin.shop.example", summary: LONG } });
  await toggle(page).tap();
  const panel = page.getByRole("dialog", { name: "브라우저" });
  await expect(panel.getByRole("img", { name: "브라우저 화면" })).toBeVisible();
  await expect(panel.locator(".browser-request")).toContainText("admin.shop.example");
  // 글자 입력칸은 단추를 눌러야 나오고, 바로 쓸 수 있게 고른 상태다(#364).
  await expect(panel.getByLabel("브라우저에 입력")).toHaveCount(0);
  await panel.getByRole("button", { name: "글자 입력" }).tap(); await expect(panel.getByLabel("브라우저에 입력")).toBeFocused();
  await panel.getByLabel("브라우저에 입력").fill("한글 이름"); await panel.getByRole("button", { name: "입력", exact: true }).tap();
  await expect.poll(() => inputs(log, "text").map((item) => item.text)).toEqual(["한글 이름"]);
  expect(await sideways(page)).toBe(0);
  const small = await panel.locator(".browser-touch-keys button").evaluateAll((items) => items.filter((item) => item.getBoundingClientRect().height < 44).length);
  expect(small).toBe(0);
  await panel.getByRole("button", { name: "글자 입력" }).tap(); await expect(panel.getByLabel("브라우저에 입력")).toHaveCount(0);
  await page.goBack();
  await expect(panel).toBeHidden(); await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible();
  await context.close();
});

test("AI가 바꾼 크기는 고른 것으로 보이지 않아, 같은 크기를 골라도 내 크기로 돌아온다 (#370)", async ({ page }) => {
  const { log } = await open(page, 390, 844, { ...RUNNING, device: "phone", deviceByAgent: true }); await toggle(page).click(); const size = page.getByLabel("화면 크기");
  await page.getByRole("button", { name: "브라우저 메뉴" }).click(); await expect(size.locator("option:checked")).toHaveText("AI가 보는 크기");
  await size.selectOption("phone"); await expect.poll(() => log.posts.filter((item) => item.path === "command").at(-1)?.body).toEqual({ command: "device", device: "phone" });
});

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`화면 크기를 바꾸고, 고른 요소와 오류를 확인한 뒤 채팅에 넣는다 (${device}, #292)`, async ({ page }) => {
  const { log } = await open(page, width, height, { ...RUNNING, device: "fit", problems: 15 });
  await toggle(page).click();
  const panel = page.locator(".browser-panel"); const composer = page.getByPlaceholder("질문을 입력하세요");
  await panel.getByRole("button", { name: "브라우저 메뉴" }).click(); await panel.getByLabel("화면 크기").selectOption("phone");
  await expect.poll(() => log.posts.at(-1)).toEqual({ path: "command", body: { command: "device", device: "phone" } });

  await page.keyboard.press("Escape"); await expect(panel.getByLabel("화면 크기")).toHaveCount(0);

  // 고르는 동안에는 페이지를 누르지 않는다.
  await panel.getByRole("button", { name: "요소 고르기" }).click();
  const box = (await panel.getByRole("img", { name: "브라우저 화면" }).boundingBox())!;
  const before = inputs(log, "mouse").filter((item) => item.type !== "move").length;
  await page.mouse.click(box.x + 60, box.y + 100);
  await expect(panel.locator(".browser-mark")).toBeVisible();
  expect(log.posts.at(-1)!.path).toBe("pick");
  expect(inputs(log, "mouse").filter((item) => item.type !== "move")).toHaveLength(before);
  const form = panel.getByRole("form", { name: "고른 요소 수정 요청" });
  await expect(form.getByRole("button", { name: "채팅에 넣기" })).toBeDisabled();
  await form.getByLabel("바꾸고 싶은 내용").fill("단추를 더 크게 하고 색을 초록으로 바꿔 줘");
  await page.screenshot({ path: `artifacts/292-browser-pick-${device}.png` });
  expect(await sideways(page)).toBe(0);
  await form.getByRole("button", { name: "채팅에 넣기" }).click();
  await expect(composer).toHaveValue(/단추를 더 크게[\s\S]*위치: `main\.orders[\s\S]*글: 주문 확정하기/);
  await expect(page.getByText("browser-element.jpg").first()).toBeVisible();

  if (device === "mobile") { await expect(panel).toBeHidden(); await toggle(page).click(); }
  await panel.getByRole("button", { name: "오류 15" }).click();
  const problems = panel.getByRole("region", { name: "화면 오류" });
  await expect(problems.getByText("OrderSummary.tsx:128:33")).toBeVisible();
  await page.screenshot({ path: `artifacts/292-browser-problems-${device}.png` });
  expect(await sideways(page)).toBe(0);
  await problems.getByRole("button", { name: "채팅에 넣기" }).click();
  await expect(composer).toHaveValue(/단추를 더 크게[\s\S]*오류를 확인하고 고쳐 줘[\s\S]*Cannot read properties/);
});

test("옛 버전 컴퓨터의 브라우저에서는 새 도구 줄을 숨긴다 (#292)", async ({ page }) => {
  await open(page, 1440, 900, RUNNING);
  await toggle(page).click();
  await expect(page.getByRole("img", { name: "브라우저 화면" })).toBeVisible();
  await expect(page.getByRole("button", { name: "요소 고르기" })).toHaveCount(0);
});

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`쓰던 브라우저와 연결하는 코드를 만들고, 가져온 로그인을 지운다 (${device}, #290)`, async ({ page }) => {
  const { log } = await open(page, width, height, RUNNING);
  log.imported = { sites: Array.from({ length: 8 }, (_, index) => ({ site: `very-long-company-workspace-name-${index}.example.com`, at: "2026-12-29T02:00:00.000Z" })), bookmarks: [{ title: "관리자", url: "https://admin.example.com" }] };
  await toggle(page).click();
  const panel = page.locator(".browser-panel");
  await expect(panel.locator('datalist option[value="https://admin.example.com"]')).toHaveCount(1);
  await panel.getByRole("button", { name: "브라우저 메뉴" }).click();
  await panel.getByRole("button", { name: "쓰던 브라우저에서 가져오기" }).click();
  const dialog = page.getByRole("dialog", { name: "쓰던 브라우저에서 가져오기" });
  await dialog.getByRole("button", { name: "연결 코드 만들기" }).click();
  const code = await dialog.getByLabel("연결 코드").inputValue();
  expect(JSON.parse(Buffer.from(code.slice(6), "base64url").toString())).toEqual({ u: new URL(page.url()).origin, t: "t".repeat(43) });
  await expect(dialog.getByText("아직 받은 것이 없습니다.")).toBeVisible();
  await page.screenshot({ path: `artifacts/290-browser-import-${device}.png` });
  expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  page.once("dialog", (confirm) => void confirm.accept());
  await dialog.getByRole("button", { name: "가져온 것 모두 지우기" }).click();
  await expect(dialog.getByText("very-long-company-workspace-name-0.example.com")).toHaveCount(0);
  expect(log.posts.at(-1)).toEqual({ path: "import", body: { kind: "clear" } });
});

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`쓰던 크롬에 연결하고 끊는다 (${device}, #291)`, async ({ page }) => {
  const { log } = await open(page, width, height);
  await toggle(page).click();
  const panel = page.locator(".browser-panel"); const menu = panel.getByRole("button", { name: "브라우저 메뉴" });
  await menu.click();
  await panel.getByRole("button", { name: "쓰던 Chrome에 연결" }).click();
  await expect(panel.getByText("허용을 묻는 창이 떴으면")).toBeVisible();
  await expect(panel.getByText("쓰던 Chrome에 연결했습니다.")).toBeVisible();
  await expect(panel.getByText("허용을 묻는 창이 떴으면")).toHaveCount(0);
  expect(log.posts[0]).toEqual({ path: "attach", body: { channel: "chrome" } });
  await menu.click();
  await page.screenshot({ path: `artifacts/291-attached-${device}.png` });
  expect(await sideways(page)).toBe(0);
  await expect(panel.getByRole("button", { name: "쓰던 Edge에 연결" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "로그인과 기록 지우기" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Chrome 연결 끊기" }).click();
  await expect.poll(() => log.posts.at(-1)!.path).toBe("close");
});

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`새 탭을 열고 주소칸에 바로 검색어를 넣는다 (${device}, #333)`, async ({ page }) => {
  const { log } = await open(page, width, height);
  await toggle(page).click();
  const panel = page.locator(".browser-panel");
  const address = panel.getByLabel("주소", { exact: true });
  await address.fill("localhost:3000"); await address.press("Enter");
  await panel.getByRole("button", { name: "새 탭", exact: true }).click();
  await expect.poll(() => log.posts.at(-1)).toEqual({ path: "command", body: { command: "newTab" } });
  await expect(address).toBeFocused();
  await page.screenshot({ path: `artifacts/333-new-tab-${device}.png` });
  await address.fill("서울 날씨"); await address.press("Enter");
  await expect.poll(() => log.posts.at(-1)).toEqual({ path: "open", body: { url: "서울 날씨", language: "ko" } });
  expect(await sideways(page)).toBe(0);
});

const NO_APP = { supported: true, version: null, available: { version: "159.0.1.2", bytes: 201_509_367 }, job: null, error: null, useInstalled: false, hasInstalled: true };
for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`처음 켤 때 전용 브라우저의 크기를 보여 주고, 다 받으면 입력한 주소를 연다 (${device}, #355)`, async ({ page }) => {
  // 상태를 알기 전에 주소를 넣어도 묻지 않고 열지 않는다.
  const { log } = await open(page, width, height); log.app = NO_APP; log.appDelay = 1_500;
  await toggle(page).click();
  const panel = page.locator(".browser-panel"); const shot = (name: string) => process.env.BROWSER_APP_SHOTS ? panel.screenshot({ path: `${process.env.BROWSER_APP_SHOTS}/${name}-${device}.png` }) : undefined;
  await panel.getByLabel("주소", { exact: true }).fill("example.com"); await panel.getByLabel("주소", { exact: true }).press("Enter");
  const get = panel.getByRole("button", { name: "받기 (202MB)" }); await expect(get).toBeVisible(); expect(log.posts).toEqual([]); log.appDelay = 0;
  await expect(panel.getByLabel("주소", { exact: true })).toHaveValue("example.com"); await shot("1-ask"); await get.click();
  await expect(panel.getByText("전용 브라우저를 받는 중… 45/202MB")).toBeVisible(); await shot("2-download");
  await expect(panel.getByRole("button", { name: "이번에는 설치된 크롬으로 열기" })).toBeVisible();
  log.app = { ...NO_APP, job: { received: 201_509_367, checking: true } }; await expect(panel.getByText("받은 전용 브라우저를 풀고 확인하는 중…")).toBeVisible();
  log.app = { ...NO_APP, version: "159.0.1.2", available: null };
  await expect(panel.getByRole("img", { name: "브라우저 화면" })).toBeVisible();
  expect(log.posts).toEqual([{ path: "app", body: { download: true } }, { path: "open", body: { url: "example.com", language: "ko" } }]);
  expect(await sideways(page)).toBe(0);
});

test("다른 브라우저가 없으면 새 버전을 확인하지 못했어도 받기 단추를 보인다 (#355)", async ({ page }) => {
  const { log } = await open(page, 390, 844); log.app = { ...NO_APP, available: null, hasInstalled: false };
  await toggle(page).click(); const panel = page.locator(".browser-panel"); await panel.getByRole("button", { name: "받기", exact: true }).click();
  await expect(panel.getByText("전용 브라우저를 받는 중… 45/?MB")).toBeVisible(); expect(log.posts).toEqual([{ path: "app", body: { download: true } }]);
});

for (const [device, width, height] of [["wide", 1920, 1000], ["desktop", 1280, 800], ["mobile", 390, 844], ["small", 344, 720]] as const) test(`위쪽은 두 줄만 쓰고, 주소는 사이트 이름부터 보이다가 누르면 전체가 보인다 (${device}, #364)`, async ({ browser, baseURL }) => {
  const touch = width < 760; const context = await browser.newContext({ baseURL, hasTouch: touch, isMobile: touch, viewport: { width, height } }); const page = await context.newPage();
  const tabs = Array.from({ length: 9 }, (_, index) => ({ index, label: `${index + 1}번째 주문 관리 - 아주 긴 이름의 쇼핑몰 관리자 화면`, active: index === 0 }));
  const { push } = await open(page, width, height, { ...RUNNING, tabs, device: "fit", problems: 128 }); await toggle(page).click();
  const panel = page.locator(".browser-panel"); const address = panel.getByLabel("주소", { exact: true }); await expect(panel.getByRole("img", { name: "브라우저 화면" })).toBeVisible();
  const top = (await panel.boundingBox())!.y; expect((await panel.locator(".browser-screen").boundingBox())!.y - top).toBeLessThan(105); expect(await sideways(page)).toBe(0);
  for (const name of ["뒤로", "새로고침", "직접 조작", "브라우저 메뉴", "브라우저 닫기", "새 탭", "오류 128", "요소 고르기", ...(touch ? ["글자 입력"] : [])]) {
    const box = (await panel.getByRole("button", { name, exact: true }).boundingBox())!; if (name !== "새 탭") expect(box.x + box.width, name).toBeLessThanOrEqual(width);
    expect(Math.min(box.width, box.height), name).toBeGreaterThanOrEqual(touch ? 36 : 32);
  }
  expect((await address.boundingBox())!.width).toBeGreaterThan(80);
  await expect(address).toHaveValue(LONG.slice("https://".length)); if (process.env.BROWSER_SHOTS) await page.screenshot({ path: `${process.env.BROWSER_SHOTS}/548-${device}.png` });
  await address.click(); await expect(address).toHaveValue(LONG); expect(await address.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, LONG.length]);
  await address.blur(); push({ ...RUNNING, url: "http://192.168.0.10:3000/" }); await expect(address).toHaveValue("http://192.168.0.10:3000/");
  if (touch) { await panel.getByRole("button", { name: "글자 입력" }).tap(); await expect(panel.getByLabel("브라우저에 입력")).toBeFocused(); }
  await panel.getByRole("button", { name: "브라우저 메뉴" }).click(); expect(await sideways(page)).toBe(0); if (process.env.BROWSER_SHOTS) await page.screenshot({ path: `${process.env.BROWSER_SHOTS}/548-menu-${device}.png` });
  await context.close();
});

test("받을지 묻는 동안 다른 방법으로 켜지면 주소창이 실제 페이지를 따라간다 (#355)", async ({ page }) => {
  const { log, push } = await open(page, 1440, 900); log.app = NO_APP;
  await toggle(page).click(); const panel = page.locator(".browser-panel"); const address = panel.getByLabel("주소", { exact: true });
  await address.fill("example.com"); await address.press("Enter"); await expect(panel.getByRole("button", { name: "받기 (202MB)" })).toBeVisible();
  push(RUNNING); await expect(address).toHaveValue(LONG.slice("https://".length));
  push({ ...RUNNING, url: "https://other.example/" }); await expect(address).toHaveValue("other.example"); expect(log.posts).toEqual([]);
});

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`받지 못하면 이유를 알리고, 설치된 크롬으로 열거나 새 버전으로 바꾼다 (${device}, #355)`, async ({ page }) => {
  const { log } = await open(page, width, height);
  log.app = { ...NO_APP, error: { text: "이 컴퓨터에 전용 브라우저가 쓰는 시스템 라이브러리가 없습니다: {names}", values: { names: "libnss3.so, libatk-bridge-2.0.so.0, libgbm.so.1, libxkbcommon.so.0, libasound.so.2" } } };
  await toggle(page).click();
  const panel = page.locator(".browser-panel"); const shot = (name: string) => process.env.BROWSER_APP_SHOTS ? panel.screenshot({ path: `${process.env.BROWSER_APP_SHOTS}/${name}-${device}.png` }) : undefined;
  await expect(panel.getByText(/시스템 라이브러리가 없습니다: libnss3.so/)).toBeVisible(); await shot("3-error");
  await panel.getByLabel("주소", { exact: true }).fill("example.com"); await panel.getByLabel("주소", { exact: true }).press("Enter");
  await panel.getByRole("button", { name: "이번에는 설치된 크롬으로 열기" }).click();
  await expect(panel.getByRole("img", { name: "브라우저 화면" })).toBeVisible(); expect(log.posts).toEqual([{ path: "open", body: { url: "example.com", language: "ko" } }]);
  await panel.getByRole("button", { name: "브라우저 메뉴" }).click(); await panel.getByRole("button", { name: "설치된 크롬으로 열기" }).click();
  await expect(panel.getByText(/Dock에서 겹칠 수 있습니다/)).toBeVisible(); await expect(panel.getByText(/시스템 라이브러리가/)).toHaveCount(0); await shot("4-installed"); expect(log.posts.at(-1)).toEqual({ path: "app", body: { useInstalled: true } });
  expect(await sideways(page)).toBe(0);
  log.app = { ...NO_APP, version: "158.0.0.1" }; await page.reload(); await toggle(page).click();
  await panel.getByRole("button", { name: "업데이트 (202MB)" }).waitFor(); await shot("5-update"); await panel.getByRole("button", { name: "업데이트 (202MB)" }).click();
  await expect(panel.getByText("전용 브라우저를 받는 중… 45/202MB")).toBeVisible();
});

// 실제 서버와 실제 크롬의 WebRTC로 잇는다. 원래 연결에는 이동통신과 중계 서비스를 거친 만큼의 왕복(0.3초)을 넣는다(#367).
test("휴대폰 화면이 서버와 직접 이어지면 장면과 입력이 먼 길을 돌지 않는다", async ({ page }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-peer-e2e-")); const database = openDatabase({ dataDir: root } as AppConfig);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
  const server = http.createServer(); const hub = new RealtimeHub(server, database); const transport = new DirectTransport(process.cwd());
  hub.enablePeers(transport, { enabled: true } as never, []);
  let views = 0; const show = (): void => { hub.browserFrame(new Set([1]), { data: SHOT, width: 384, height: 700 }); };
  hub.setBrowserHandlers({ view: () => { views += 1; show(); }, unview: () => undefined, frameSeen: () => undefined, input: () => show(), mirror: () => undefined, mirrorSeen: () => undefined, shot: () => undefined, reframe: () => undefined });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { token } = createWebSession(database, { sessionTtlHours: 1 } as unknown as AppConfig, 1)!;
  const main: string[] = []; const later = (run: () => void): void => { setTimeout(run, 150); };
  try {
    await open(page, 384, 800, RUNNING, (route) => {
      const upstream = new NodeWebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { headers: { Cookie: `web_agent_manager_session=${token}`, "x-forwarded-for": "203.0.113.5" } });
      const ready = new Promise<void>((resolve) => upstream.once("open", () => resolve()));
      const note = (way: string, text: string): void => { main.push(`${way} ${(JSON.parse(text) as Json).type}`); };
      upstream.on("message", (raw) => { note("받음", raw.toString()); later(() => route.send(raw.toString())); });
      route.onMessage((text) => { note("보냄", String(text)); later(() => { void ready.then(() => upstream.send(String(text))); }); });
      route.onClose(() => upstream.terminate());
    });
    await page.getByRole("button", { name: "브라우저", exact: true }).click();
    const screen = page.getByRole("img", { name: "브라우저 화면" });
    await expect(screen).toBeVisible();
    const client = (): any => [...(hub as any).clients][0];
    // 서버가 옮겼고, 화면이 새 길에서 다시 보기를 요청했다.
    await expect.poll(() => Boolean(client()?.direct) && views >= 2, { timeout: 15_000 }).toBe(true);
    // 누른 뒤 새 장면을 봤다는 답까지 걸린 시간. 원래 길이면 왕복 두 번이라 0.6초가 넘는다.
    main.length = 0; const frames = (): any => client().frames;
    const box = (await screen.boundingBox())!; const waits: number[] = [];
    for (let turn = 0; turn < 5; turn += 1) {
      const next = frames()?.next ?? 1; const from = Date.now();
      await page.mouse.click(box.x + 40, box.y + 60 + turn * 10);
      await expect.poll(() => (frames()?.next ?? 1) > next && !frames().sent.length, { intervals: [5] }).toBe(true);
      waits.push(Date.now() - from);
    }
    console.log(`직접 연결로 누른 뒤 장면을 볼 때까지 ${waits.join(", ")}ms`);
    expect(Math.min(...waits)).toBeLessThan(250);
    expect(main.filter((item) => item.includes("browser_"))).toEqual([]);
    // 직접 연결이 끊겨도 화면은 원래 길로 계속 움직인다.
    client().direct.terminate();
    await expect.poll(() => main.filter((item) => item === "보냄 browser_view").length, { timeout: 10_000 }).toBeGreaterThan(0);
    await page.mouse.click(box.x + 40, box.y + 60);
    await expect.poll(() => main.includes("보냄 browser_input"), { timeout: 10_000 }).toBe(true);
  } finally { hub.close(); transport.close(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

// 서버의 장면은 0.3초 늦게 온다. 그 전에도 그림이 손가락을 따라가고, 떼면 미끄러지며, 고정된 머리글은 그대로여야 한다(#369).
test("휴대폰에서 굴리면 새 장면을 기다리지 않고 손가락을 따라오고 미끄러진다", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 384, height: 800 } }); const page = await context.newPage();
  // 머리글 60px은 고정이고, 아래로 색이 다른 띠가 100px마다 이어지는 페이지를 그린다.
  const painter = await context.newPage(); await painter.setContent("<canvas></canvas>");
  const MAX = 3_000; const size = { width: 384, height: 700 };
  const shots = await painter.evaluate(({ width, height, max }) => Array.from({ length: max / 10 + 1 }, (_, index) => {
    const canvas = document.querySelector("canvas")!; canvas.width = width; canvas.height = height; const draw = canvas.getContext("2d")!;
    for (let row = Math.floor(index / 10); row * 100 < index * 10 + height; row += 1) { draw.fillStyle = `hsl(${row * 47 % 360} 70% 60%)`; draw.fillRect(0, row * 100 - index * 10, width, 100); draw.fillStyle = "#000"; draw.font = "28px sans-serif"; draw.fillText(String(row), 30, row * 100 - index * 10 + 60); }
    draw.fillStyle = "#123456"; draw.fillRect(0, 0, width, 60);
    return canvas.toDataURL("image/jpeg", 0.8).split(",")[1];
  }), { ...size, max: MAX });
  await painter.close();
  let y = 1_000; let viewed: Json = {}; let wheels = 0; let drawn = 0; const clicks: string[] = [];
  try {
    await open(page, 384, 800, { ...RUNNING, device: "fit" }, (socket) => {
      const show = (): void => { const at = Math.round(y / 10); setTimeout(() => { drawn += 1; socket.send(JSON.stringify({ type: "browser_frame", payload: { chatId: 1, id: 1, data: shots[at], ...size, scrollY: at * 10, page: "a" } })); }, 150); };
      socket.onMessage((text) => {
        const message = JSON.parse(String(text)) as Json;
        if (message.type === "browser_view") { viewed = message; show(); }
        if (message.type === "browser_input" && message.input.kind === "mouse") clicks.push(message.input.type);
        if (message.type === "browser_input" && message.input.kind === "wheel") { wheels += 1; setTimeout(() => { const from = y; y = Math.max(0, Math.min(MAX, y + message.input.dy)); show(); const now = y; setTimeout(() => socket.send(JSON.stringify({ type: "browser_scroll", payload: { chatId: 1, ids: [message.input.id], page: "a", moved: now !== from, at: { from, y: now, max: MAX } } })), 130); }, 150); }
      });
    });
    await page.getByRole("button", { name: "브라우저", exact: true }).click();
    const screen = page.getByRole("img", { name: "브라우저 화면" }); await expect(screen).toBeVisible(); await page.waitForTimeout(400);
    const box = (await screen.boundingBox())!; const cdp = await context.newCDPSession(page);
    const finger = (type: string, at?: number) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: at === undefined ? [] : [{ x: 200, y: box.y + at }] });
    // 그림의 왼쪽 끝 한 줄에서 지금 보이는 띠가 시작하는 자리와 머리글의 높이를 읽는다.
    const read = () => screen.evaluate((canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext("2d")!.getImageData(5, 0, 1, canvas.height); const color = (row: number) => [data[row * 4], data[row * 4 + 1], data[row * 4 + 2]];
      const apart = (a: number[], b: number[]) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
      let head = 0; while (head < canvas.height && apart(color(head), [0x12, 0x34, 0x56]) < 40) head += 1;
      // 고정된 머리글은 3px쯤 넓게 잡힐 수 있어 그 아래부터 본다.
      let edge = head + 9; while (edge < canvas.height && apart(color(edge), color(head + 8)) < 40) edge += 1;
      // 맨 아래 30px은 한 색이어야 한다. 고정된 줄로 잘못 보면 두 색이 된다.
      let foot = canvas.height - 1; while (foot > canvas.height - 30 && apart(color(foot), color(canvas.height - 1)) < 40) foot -= 1;
      return { head, edge, foot: canvas.height - foot };
    });
    // 미끄러짐과 늦게 오는 장면이 모두 끝나 그림이 1초 넘게 그대로일 때까지 기다린다.
    const calm = async (): Promise<Awaited<ReturnType<typeof read>>> => { let same = 0; let last = ""; while (same < 6) { await page.waitForTimeout(200); const now = `${y} ${(await read()).edge}`; same = now === last ? same + 1 : 0; last = now; } return read(); };
    // 진짜 손가락처럼 화면이 받았는지 기다리지 않고 움직인다. 기다리면 바쁠 때 손가락이 멈춘 것이 된다.
    const drag = async (from: number, to: number, steps: number): Promise<void> => { void finger("touchStart", from); for (let step = 1; step <= steps; step += 1) { void finger("touchMove", from + (to - from) * step / steps); await new Promise((resolve) => setTimeout(resolve, 12)); } };
    // 처음 한 번은 페이지가 굴러가는지 본다.
    await drag(500, 400, 10); await page.waitForTimeout(150); await finger("touchEnd"); await page.waitForTimeout(700);
    expect(y).toBe(1_100); const before = await read(); expect(before.head).toBeGreaterThan(56); expect(before.head).toBeLessThan(64);
    // 40px 끌고, 새 장면이 오기 전에 그림이 그만큼 올라가는지 본다. 화면을 그리는 때는 컴퓨터마다 달라 시간으로 재지 않는다.
    const pull = async (rest: Awaited<ReturnType<typeof read>>): Promise<Awaited<ReturnType<typeof read>>> => {
      const had = drawn; await finger("touchStart", 500); await finger("touchMove", 485); await finger("touchMove", 460);
      let now = await read(); const up = (): number => (rest.edge - now.edge + 100) % 100; while (drawn === had && (up() < 35 || up() > 45)) now = await read();
      expect(drawn, `새 장면이 오기 전 ${up()}px`).toBe(had); return now;
    };
    const during = await pull(before); expect(Math.abs(during.head - before.head)).toBeLessThanOrEqual(2); expect(during.foot).toBe(30);
    await page.screenshot({ path: "artifacts/369-browser-follow.png" });
    await page.waitForTimeout(500); await finger("touchEnd"); await page.waitForTimeout(500);
    // 미끄러진 뒤 쉬었다가 다시 끌어도 바로 따라온다. 소수로 굴러간 나머지 때문에 멈추면 안 된다.
    await drag(500, 463.3, 5); await finger("touchEnd"); await pull(await calm()); await page.waitForTimeout(500); await finger("touchEnd"); await page.waitForTimeout(500);
    // 튕기면 손을 뗀 뒤에도 더 굴러가고, 다시 누르면 서고 페이지를 누르지 않는다.
    await calm(); const start = y; const from = performance.now(); await drag(600, 420, 8); const speed = 180 / (performance.now() - from); await finger("touchEnd"); await page.waitForTimeout(350);
    clicks.length = 0; await finger("touchStart", 400); await finger("touchEnd"); await page.waitForTimeout(500);
    // 손가락이 움직인 180px 뒤로 튕긴 속도만큼 더 간다. 느린 컴퓨터에서는 천천히 튕긴 것이 되므로 실제로 잰 속도로 견준다. 350ms 동안 속도×325ms의 3분의 2를 간다.
    expect(y - start - 180).toBeGreaterThan(speed * 325 * 0.66 * 0.6); expect(clicks).toEqual([]);
    const stopped = y; await page.waitForTimeout(500); expect(y).toBe(stopped);
    // 두 손가락으로 벌리거나 오므리면 굴러가지도, 미끄러지지도, 눌리지도 않는다.
    const pinch = (type: string, gap: number) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: [{ x: 200, y: box.y + 350 - gap, id: 0 }, { x: 200, y: box.y + 350 + gap, id: 1 }] });
    await calm(); clicks.length = 0; const still = y; await finger("touchStart", 300); await pinch("touchStart", 50); for (let gap = 60; gap <= 200; gap += 20) { await pinch("touchMove", gap); await page.waitForTimeout(12); } await finger("touchEnd"); await page.waitForTimeout(600); expect([y, clicks]).toEqual([still, []]);
    // 끝까지 튕겨도 끝을 넘지 않고 그림이 끝의 장면에 맞는다.
    for (let turn = 0; turn < 5; turn += 1) { await drag(650, 150, 6); await finger("touchEnd"); await page.waitForTimeout(500); }
    await page.waitForTimeout(600); expect(y).toBe(MAX); expect((await read()).edge).toBe(100);
    // 휴대폰에서 보면 그 화면의 크기와 터치 기기임을 알려, 390이 아니라 그 휴대폰에 맞춘다(#370).
    expect(viewed).toMatchObject({ width: 384, touch: "phone" }); await page.getByRole("button", { name: "브라우저 메뉴" }).click(); await expect(page.getByLabel("화면 크기").locator("option")).toHaveText(["칸에 맞춤", "휴대폰 (내 화면)", "태블릿 820", "PC 1440"]); await page.keyboard.press("Escape");
  } finally { await context.close(); }
});
