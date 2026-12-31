import { expect, test, type Locator, type Page } from "@playwright/test";

// 칸 사이의 경계선(#392): 끌기, 기억, 되돌리기, 키보드, 최소 폭, 창을 줄였을 때를 가짜 서버로 확인한다.
type Json = Record<string, any>;
const SHOT = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const BROWSER = { projectId: 1, running: true, url: "https://admin.shop.example/orders/2026/12/28?status=waiting&sort=created_at&page=12", site: "shop.example", signedIn: false, tabs: [{ index: 0, label: "주문 관리 - 아주 긴 이름의 쇼핑몰 관리자", active: true }, { index: 1, label: "결제 내역", active: false }], paused: false, agentChatId: null, approval: null, dialog: null, notice: null };
const SHELLS = { chatId: 1, approval: null, shells: [{ id: "s1", number: 1, cwd: "/workspace/shop-admin/packages/very-long-package-name", command: "", direct: false }] };
const LINES = ["$ npm test", "\x1b[32m✓\x1b[0m 주문 목록을 보여준다", "\x1b[31m✗ 결제 취소 뒤 재고를 되돌린다\x1b[0m", "  expected 5, received 4", "$ "].join("\r\n");
const PROVIDERS = [["claude", "Claude"], ["codex", "Codex"], ["grok", "Grok"], ["antigravity", "Antigravity (agy)"]];

// 화면의 실시간 연결을 끊는다.
const cuts = new WeakMap<Page, Array<() => void>>();

// 이름이 긴 채팅이 많은 화면을 연다. 화면이 실시간 연결로 보낸 것을 모은다.
async function open(page: Page, width: number, height = 900, image = SHOT): Promise<Json[]> {
  const sent: Json[] = [];
  await page.setViewportSize({ width, height });
  const lines: Array<() => void> = []; cuts.set(page, lines);
  await page.routeWebSocket("**/ws**", (socket) => { lines.push(() => void socket.close({ code: 1001, reason: "끊김" })); socket.onMessage((text) => {
    const message = JSON.parse(String(text)) as Json;
    sent.push(message);
    if (message.type === "browser_view") socket.send(JSON.stringify({ type: "browser_frame", payload: { chatId: message.chatId, data: image, width: message.width, height: message.height } }));
    if (message.type === "shell_view") socket.send(JSON.stringify({ type: "shell_output", payload: { shellId: message.shellId, data: LINES, cols: message.cols, rows: message.rows } }));
  }); });
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: PROVIDERS.map(([id, label]) => ({ id, label, usageWindowId: "five_hour", supportsPermissionMode: false })) },
      "/api/projects": { projects: [{ id: 1, name: "shop-admin", path: "/workspace/shop-admin" }] },
      "/api/chats": { chats: Array.from({ length: 40 }, (_, index) => ({ id: index + 1, project_id: 1, provider: PROVIDERS[index % 4][0], status: "running", title: `관리자 주문 화면에서 결제 취소와 환불을 연달아 누르면 재고가 두 번 돌아오는 문제 고치기 ${index + 1}` })) },
      "/api/chats/1/messages": { messages: Array.from({ length: 30 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", kind: "text", content: `주문 화면 확인 ${index + 1}${index % 2 ? " - 결제 취소를 두 번 눌러도 재고는 한 번만 돌아옵니다. `src/features/orders/components/OrderCancelButtonWithConfirm.tsx`에서 막았습니다." : ""}`, createdAt: "2026-12-28T00:00:00.000Z" })), hasMore: false, queuedPrompts: [] },
      "/api/chats/1/browser": { browser: BROWSER }, "/api/chats/1/shells": { shells: SHELLS },
      "/api/projects/1/files": { path: "", entries: Array.from({ length: 30 }, (_, index) => ({ name: `order-cancel-and-refund-with-inventory-restore-${index}.spec.ts`, directory: index < 5, size: 2048, modifiedAt: "2026-12-28T00:00:00.000Z" })) },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?tab=chat&project=1&chat=1");
  await expect(page.getByText("주문 화면 확인 29", { exact: true })).toBeVisible();
  return sent;
}

// 옆 칸을 여는 단추와 칸, 끌어서 줄일 수 있는 최소 폭.
const SIDES = {
  browser: { button: "브라우저", panel: ".browser-panel:not(.shell-panel)", min: 360 },
  shell: { button: "명령 터미널", panel: ".shell-panel", min: 320 },
  files: { button: "채팅 옆 파일", panel: ".files-panel", min: 320 },
  detail: { button: "상세 정보", panel: ".chat-detail", min: 240 },
};
const listSeam = (page: Page): Locator => page.getByRole("separator", { name: "채팅 목록 폭 조절" });
const sideSeam = (page: Page): Locator => page.getByRole("separator", { name: "채팅 옆 칸 폭 조절" });
const widthOf = async (page: Page, selector: string): Promise<number> => Math.round((await page.locator(selector).boundingBox())!.width);
const now = async (seam: Locator): Promise<number> => Number(await seam.getAttribute("aria-valuenow"));

// 옆 칸을 연다. 넓은 화면의 상세 정보는 처음부터 열려 있다.
async function show(page: Page, side: keyof typeof SIDES): Promise<void> {
  if (side !== "detail") await page.getByRole("button", { name: SIDES[side].button, exact: true }).click();
  await expect(page.locator(SIDES[side].panel)).toBeVisible();
  await expect(sideSeam(page)).toBeVisible();
}

// 경계선을 가로로 끈다. release가 false면 누른 채 둔다.
async function drag(page: Page, seam: Locator, by: number, release = true): Promise<void> {
  const box = (await seam.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + by, y + 30, { steps: 12 });
  if (release) await page.mouse.up();
}

// 가로로 넘친 것이 없고 세 칸이 창 안에 있는지 본다.
async function expectFits(page: Page, side?: string): Promise<void> {
  const state = await page.evaluate(async (panel) => {
    // 창의 크기를 바꾼 직후면 다음 그림이 나올 때까지 기다린다. 사용자가 보는 것은 그 뒤다.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const right = (selector: string): number => document.querySelector(selector)!.getBoundingClientRect().right;
    const work = document.querySelector(".workspace")!;
    // 머리줄의 제목, 단추, 상태, 모드 전환이 서로 겹치지 않는지 본다. display가 없는 것은 폭이 0이라 겹치지 않는다.
    const parts = [...work.querySelectorAll(".workspace-head h2 .title-text, .workspace-status, .model-chip, .workspace-head-actions > .chat-view-tabs, .workspace-head-actions > .icon-button, .chat-actions-menu")].map((element) => element.getBoundingClientRect()).filter((box) => box.width > 0);
    const overlaps = parts.flatMap((a, index) => parts.slice(index + 1).filter((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1)).length;
    return { overlaps, title: parts[0].width, page: document.documentElement.scrollWidth - document.documentElement.clientWidth, body: document.body.scrollWidth - document.body.clientWidth, right: right(panel ?? ".workspace") - window.innerWidth, work: work.scrollWidth - work.clientWidth, chat: work.getBoundingClientRect().width };
  }, side);
  expect(state.overlaps).toBe(0); expect(state.title).toBeGreaterThan(50); expect(state.page).toBe(0); expect(state.body).toBeLessThanOrEqual(0); expect(state.work).toBe(0);
  expect(Math.abs(state.right)).toBeLessThan(1); expect(state.chat).toBeGreaterThanOrEqual(359);
}

for (const width of [1024, 1280, 1440, 1990]) test(`채팅 목록을 끌어 바꾸고 새로고침해도 남으며 두 번 누르면 되돌아온다 (${width}px)`, async ({ page }) => {
  await open(page, width);
  const first = await widthOf(page, ".chat-list"), last = width < 1280 ? undefined : ".chat-detail";
  await drag(page, listSeam(page), 90);
  expect(await widthOf(page, ".chat-list")).toBe(first + 90); expect(await now(listSeam(page))).toBe(first + 90);
  await expectFits(page, last);
  expect(await page.evaluate(() => String(window.getSelection()))).toBe("");
  await page.reload(); await expect(listSeam(page)).toBeVisible();
  await expect.poll(() => widthOf(page, ".chat-list")).toBe(first + 90);

  // 양 끝으로 끝까지 끌어도 칸과 채팅의 최소 폭은 남는다.
  await drag(page, listSeam(page), -width); expect(await widthOf(page, ".chat-list")).toBe(240); await expectFits(page, last);
  await drag(page, listSeam(page), width); await expectFits(page, last);
  expect(await now(listSeam(page))).toBe(Number(await listSeam(page).getAttribute("aria-valuemax")));

  await listSeam(page).dblclick();
  expect(await widthOf(page, ".chat-list")).toBe(first);
  await page.reload(); await expect(listSeam(page)).toBeVisible(); expect(await widthOf(page, ".chat-list")).toBe(first);
});

for (const side of ["browser", "shell", "files", "detail"] as const) for (const width of side === "detail" ? [1280, 1440, 1990] : [1100, 1280, 1440, 1990]) test(`옆 칸을 끌어 바꾸고 기억하며 두 번 누르면 되돌아온다 (${side}, ${width}px)`, async ({ page }) => {
  await open(page, width); await show(page, side);
  const { panel, min } = SIDES[side];
  const first = await widthOf(page, panel);
  // 1100px에서는 넓힐 자리가 없어 좁혀 본다.
  const by = width === 1100 ? -30 : 60;
  await drag(page, sideSeam(page), -by);
  expect(Math.abs(await widthOf(page, panel) - first - by)).toBeLessThanOrEqual(1);
  await expectFits(page, panel);
  const chosen = await widthOf(page, panel);
  await page.reload(); await expect(listSeam(page)).toBeVisible(); await show(page, side);
  await expect.poll(() => widthOf(page, panel)).toBe(chosen);

  await drag(page, sideSeam(page), width); expect(await widthOf(page, panel)).toBe(min); await expectFits(page, panel);
  await drag(page, sideSeam(page), -width); await expectFits(page, panel);
  expect(await widthOf(page, ".workspace")).toBe(360);
  await sideSeam(page).dblclick();
  expect(Math.abs(await widthOf(page, panel) - first)).toBeLessThanOrEqual(1);
});

test("화살표와 Home, End로 조절하고 칸마다 폭을 따로 기억한다", async ({ page }) => {
  await open(page, 1440); await show(page, "browser");
  const list = listSeam(page), side = sideSeam(page);
  await expect(list).toHaveAttribute("aria-orientation", "vertical"); await expect(side).toHaveAttribute("aria-valuemin", "360");
  const first = await now(list);
  await list.focus();
  await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowRight"); expect(await now(list)).toBe(first + 32);
  await page.keyboard.press("ArrowLeft"); expect(await widthOf(page, ".chat-list")).toBe(first + 16);
  await page.keyboard.press("Home"); expect(await widthOf(page, ".chat-list")).toBe(240);
  const before = await now(side);
  await side.focus();
  await page.keyboard.press("ArrowLeft"); expect(await now(side)).toBe(before + 16);
  await page.keyboard.press("End"); await expectFits(page, SIDES.browser.panel); expect(await widthOf(page, ".workspace")).toBe(360);
  await page.keyboard.press("Home"); expect(await now(side)).toBe(360);

  // 터미널의 폭은 브라우저의 폭을 따라가지 않고, 돌아오면 브라우저의 폭이 남아 있다.
  await show(page, "shell"); expect(await now(side)).toBeGreaterThan(420);
  await show(page, "browser"); expect(await now(side)).toBe(360);
});

for (const language of ["en", "ja", "zh-CN"]) test(`채팅을 가장 좁혀도 다른 언어의 머리줄이 겹치지 않는다 (${language})`, async ({ page }) => {
  await page.addInitScript((value) => { localStorage.setItem("web-agent-manager-language", value); localStorage.setItem("web_agent_manager_pane_list", "900"); }, language);
  await open(page, 1440); await expect(page.locator(".chat-detail")).toBeVisible();
  await expect.poll(() => widthOf(page, ".workspace")).toBeLessThanOrEqual(370); await expectFits(page, ".chat-detail");
  await expect(page.locator(".pane-resizer.list")).not.toHaveAttribute("aria-label", /[가-힣]/);
});

test("창을 줄이면 들어가는 만큼만 보이고 다시 넓히면 정한 폭으로 돌아온다", async ({ page }) => {
  await open(page, 1990); await show(page, "browser");
  await drag(page, listSeam(page), 160); await drag(page, sideSeam(page), -200);
  const list = await widthOf(page, ".chat-list"), side = await widthOf(page, SIDES.browser.panel);
  expect(list + side + 360).toBeGreaterThan(1440);
  for (const width of [1440, 1280, 1100]) { await page.setViewportSize({ width, height: 900 }); await expect.poll(() => widthOf(page, ".workspace")).toBe(360); await expectFits(page, SIDES.browser.panel); }
  await page.setViewportSize({ width: 1024, height: 900 }); await expect(sideSeam(page)).toBeHidden(); await expect(page.locator(".browser-panel.floating")).toBeVisible();
  await page.setViewportSize({ width: 1990, height: 900 });
  await expect.poll(() => widthOf(page, SIDES.browser.panel)).toBe(side); expect(await widthOf(page, ".chat-list")).toBe(list);
});

test("태블릿에서 채팅 목록을 접으면 그 경계선도 사라지고 옆 칸은 그대로 조절된다", async ({ page }) => {
  await open(page, 1150); await show(page, "files");
  await page.locator(".tablet-sidebar-toggle").click();
  await expect(listSeam(page)).toBeHidden(); await expectFits(page, ".files-panel");
  const first = await widthOf(page, ".files-panel");
  await drag(page, sideSeam(page), -80); expect(Math.abs(await widthOf(page, ".files-panel") - first - 80)).toBeLessThanOrEqual(1);
  await page.locator(".tablet-sidebar-toggle").click();
  await expect(listSeam(page)).toBeVisible(); await expect.poll(() => widthOf(page, ".workspace")).toBeGreaterThanOrEqual(359); await expectFits(page, ".files-panel");
});

test("휴대폰에서는 경계선이 없다", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("web_agent_manager_pane_list", "420"));
  await open(page, 390, 844);
  await expect(page.getByRole("separator")).toHaveCount(0); await expect(page.locator(".pane-resizer")).toHaveCount(0);
  await expectFits(page); expect(await widthOf(page, ".workspace")).toBe(390);
});

test("손가락으로도 끈다", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, hasTouch: true, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await open(page, 1280);
  const first = await widthOf(page, ".chat-list");
  const box = (await listSeam(page).boundingBox())!, y = box.y + 300, x = box.x + box.width / 2;
  const client = await context.newCDPSession(page);
  const touch = (type: string, at?: number): Promise<unknown> => client.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: at === undefined ? [] : [{ x: at, y }] });
  await touch("touchStart", x); for (let step = 1; step <= 10; step += 1) await touch("touchMove", x + step * 7); await touch("touchEnd");
  await expect.poll(() => widthOf(page, ".chat-list")).toBe(first + 70);
  await context.close();
});

test("끄는 동안 터미널은 크기를 알리지 않고 놓으면 한 번만 알린다", async ({ page }) => {
  const sent = await open(page, 1440); await show(page, "shell");
  await expect(page.locator(".shell-panel .xterm-rows")).toContainText("결제 취소 뒤 재고를 되돌린다");
  const resizes = (): Json[] => sent.filter((item) => item.type === "shell_resize");
  await page.waitForTimeout(400); const before = resizes().length;
  await drag(page, sideSeam(page), -150, false); await page.waitForTimeout(500);
  expect(resizes().length).toBe(before);
  await page.mouse.up();
  await expect.poll(() => resizes().length).toBe(before + 1); await page.waitForTimeout(500); expect(resizes().length).toBe(before + 1);
  const host = await page.evaluate(() => { const element = document.querySelector(".shell-screen .terminal-host")!; return element.scrollWidth - element.clientWidth; });
  expect(host).toBeLessThanOrEqual(0);
});

test("목록을 넓혀 둔 채 옆 칸을 넓히거나 좁혀도 목록은 그대로다", async ({ page }) => {
  await page.addInitScript(() => { if (!sessionStorage.getItem("started")) { sessionStorage.setItem("started", "1"); localStorage.setItem("web_agent_manager_pane_list", "790"); } });
  await open(page, 1440); await show(page, "browser"); const { panel } = SIDES.browser; const list = await widthOf(page, ".chat-list"), first = await widthOf(page, panel);
  await sideSeam(page).press("ArrowLeft"); expect(await widthOf(page, panel)).toBeGreaterThanOrEqual(first); expect(await widthOf(page, ".chat-list")).toBe(list);
  await sideSeam(page).press("ArrowRight"); await sideSeam(page).press("ArrowRight"); const narrow = await widthOf(page, panel); expect(narrow).toBeLessThan(first); expect(await widthOf(page, ".chat-list")).toBe(list);
  await page.reload(); await show(page, "browser"); expect(await widthOf(page, ".chat-list")).toBe(list); expect(await widthOf(page, panel)).toBe(narrow);
});

test("폭을 저장하지 못해도 터미널의 크기를 맞추고, 끄는 중에 다시 연결돼도 중간 크기를 보내지 않는다", async ({ page }) => {
  const sent = await open(page, 1440); await show(page, "shell"); await expect(page.locator(".shell-panel .xterm-rows")).toContainText("결제 취소 뒤 재고를 되돌린다");
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("자리가 없음", "QuotaExceededError"); }; });
  await page.waitForTimeout(400); const sizes = (): Json[] => sent.filter((item) => item.type === "shell_view" || item.type === "shell_resize"); const settled = sizes().at(-1)!, before = sizes().length, lines = cuts.get(page)!, connected = lines.length;
  await drag(page, sideSeam(page), -150, false); for (const cut of lines.slice()) cut();
  await expect.poll(() => lines.length, { timeout: 15_000 }).toBeGreaterThan(connected); await page.waitForTimeout(1_500); expect(sizes().length).toBe(before);
  await page.mouse.up(); await expect.poll(() => sizes().length).toBeGreaterThan(before); await page.waitForTimeout(500);
  expect(sizes().slice(before).some((item) => item.type === "shell_view")).toBe(true); const after = sizes().slice(before); expect(new Set(after.map((item) => `${item.cols}x${item.rows}`)).size).toBe(1); expect(after[0]).toMatchObject({ rows: settled.rows }); expect(after[0].cols).toBeGreaterThan(settled.cols);
  await expect(page.locator(".shell-panel .xterm-rows")).toContainText("결제 취소 뒤 재고를 되돌린다"); expect(await page.evaluate(() => document.documentElement.hasAttribute("data-panes-moving"))).toBe(false);
});

test("브라우저 칸 위로 끌어도 놓치지 않고, 원격 창의 크기는 놓은 뒤에 한 번만 바뀐다", async ({ page }) => {
  const sent = await open(page, 1440); await show(page, "browser");
  // 원격 페이지를 직접 그리는 iframe이 칸을 덮은 때와 같게 한다.
  await page.locator(".browser-screen").evaluate((element) => { const frame = document.createElement("iframe"); frame.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;z-index:4"; frame.srcdoc = "<p>원격 페이지의 긴 글</p>".repeat(80); element.append(frame); });
  const views = (): Json[] => sent.filter((item) => item.type === "browser_view");
  await expect.poll(() => views().length).toBeGreaterThan(0); await page.waitForTimeout(500);
  const before = views().length, first = await widthOf(page, SIDES.browser.panel), typed = sent.filter((item) => item.type === "browser_input").length;
  const box = (await sideSeam(page).boundingBox())!;
  await page.mouse.move(box.x + 4, 500); await page.mouse.down();
  for (let step = 1; step <= 40; step += 1) { await page.mouse.move(box.x + 4 + step * 3, 500 + step); await page.waitForTimeout(16); }
  await page.mouse.up();
  expect(Math.abs(await widthOf(page, SIDES.browser.panel) - first + 120)).toBeLessThanOrEqual(1);
  await expect.poll(() => views().length).toBe(before + 1); await page.waitForTimeout(500); expect(views().length).toBe(before + 1);
  expect(sent.filter((item) => item.type === "browser_input").length).toBe(typed);
  // 놓은 뒤에는 마우스를 움직여도 따라오지 않는다.
  const settled = await widthOf(page, SIDES.browser.panel); await page.mouse.move(700, 400); expect(await widthOf(page, SIDES.browser.panel)).toBe(settled);
});

// 전과 후를 견주는 캡처. PANE_SHOTS에 폴더를 주었을 때만 찍는다.
const shots = process.env.PANE_SHOTS;
for (const side of ["browser", "shell", "files", "detail"] as const) test(`칸 크기 캡처 (${side})`, async ({ page }) => {
  test.skip(!shots, "캡처할 때만 돌린다");
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas"); canvas.width = 700; canvas.height = 760; const pen = canvas.getContext("2d")!;
    pen.fillStyle = "#fff"; pen.fillRect(0, 0, 700, 760); pen.fillStyle = "#1f2937"; pen.font = "bold 26px sans-serif"; pen.fillText("주문 관리", 24, 50); pen.font = "16px sans-serif";
    for (let row = 0; row < 16; row += 1) { pen.fillStyle = row % 2 ? "#f3f4f6" : "#e5e7eb"; pen.fillRect(24, 80 + row * 40, 652, 36); pen.fillStyle = "#374151"; pen.fillText(`#20261228-${row + 1}  결제 완료`, 36, 104 + row * 40); }
    return canvas.toDataURL("image/jpeg", .9).split(",")[1];
  });
  await open(page, 1440, 900, image); await show(page, side); await page.waitForTimeout(600);
  await page.screenshot({ path: `${shots}/${side}-1-before.png` });
  await drag(page, sideSeam(page), side === "detail" ? -120 : 140, false); await page.waitForTimeout(300); await page.screenshot({ path: `${shots}/${side}-2-dragging.png` });
  await page.mouse.up(); await page.mouse.move(600, 400); await page.waitForTimeout(700); await page.screenshot({ path: `${shots}/${side}-3-after.png` });
  await listSeam(page).hover(); await page.waitForTimeout(300); await page.screenshot({ path: `${shots}/${side}-4-hover.png` });
  await drag(page, listSeam(page), 1000); await drag(page, sideSeam(page), -1000); await page.mouse.move(700, 400); await page.waitForTimeout(700); await page.screenshot({ path: `${shots}/${side}-5-narrow-chat.png` });
  await drag(page, sideSeam(page), 1000); await drag(page, listSeam(page), -1000); await page.mouse.move(700, 400); await page.waitForTimeout(700); await page.screenshot({ path: `${shots}/${side}-6-min.png` });
});
