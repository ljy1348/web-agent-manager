import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 휴대폰과 PC가 같은 채팅 터미널을 함께 볼 때의 크기(#358). 서버를 흉내 내 줄 수가 실린 출력을 보낸다.
type Json = Record<string, any>;
const SHOTS = process.env.TERMINAL_SHOTS;
const COLS = 256;

// CLI처럼 위에는 대화를, 맨 아래에는 입력창과 오른쪽에 붙은 상태를 그린다.
function screen(rows: number): string {
  const right = "| 345.2k tokens END";
  const lines = Array.from({ length: rows }, (_, index) => {
    if (index === rows - 3) return "─".repeat(COLS);
    if (index === rows - 2) return "❯ 입력창";
    if (index === rows - 1) return `  auto mode on${" ".repeat(COLS - 14 - right.length)}${right}`;
    return `${String(index + 1).padStart(3)}  ● 주문 목록과 결제 취소를 확인하고 재고를 되돌리는 시험을 돌렸습니다. Ran ${index + 1} shell commands`;
  });
  return `\x1b[0m\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[${rows - 1};9H`;
}

async function open(page: Page, width: number, height: number) {
  const log = { sent: [] as Json[], socket: null as WebSocketRoute | null };
  const draw = (rows: number, prefix = ""): void => log.socket!.send(JSON.stringify({ type: "terminal_output", payload: { chatId: 1, data: prefix + screen(rows), rows } }));
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws**", (socket) => {
    log.socket = socket;
    socket.onMessage((text) => {
      const message = JSON.parse(String(text)) as Json;
      if (!/terminal/.test(String(message.type))) return;
      log.sent.push(message);
      if (message.type === "subscribe_terminal" || message.type === "terminal_resize") draw(message.rows);
    });
  });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "terminal" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-admin", path: "/workspace/shop-admin" }] },
      "/api/chats": { chats: Array.from({ length: 24 }, (_, index) => ({ id: index + 1, project_id: 1, provider: "claude", status: "running", title: `관리자 주문 화면에서 결제 취소 뒤 재고를 되돌리지 않는 문제 고치기 ${index + 1}` })) },
      "/api/chats/1/messages": { messages: [], hasMore: false, queuedPrompts: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?tab=chat&project=1&chat=1");
  await expect(page.locator(".terminal-panel-full .xterm-rows")).toContainText("입력창");
  const resizes = (): Json[] => log.sent.filter((item) => item.type === "terminal_resize");
  const wanted = (): number => log.sent.filter((item) => item.rows).at(-1)!.rows;
  // 처음 크기를 맞추며 보내는 요청이 끝날 때까지 기다린다.
  await page.waitForTimeout(300);
  return { log, draw, resizes, wanted };
}

// 터미널의 줄 수, 글자 크기, 상자 밖으로 나간 양
const view = (page: Page) => page.locator(".terminal-host").evaluate((host) => {
  const rows = host.querySelector(".xterm-rows")!; const box = rows.getBoundingClientRect(); const outer = host.getBoundingClientRect();
  // 마지막 줄 오른쪽 끝 글자가 잘린 양. 줄이 자르지 않으면 터미널 상자의 끝까지 보인다.
  const text = [...rows.lastElementChild!.querySelectorAll("span")].filter((span) => span.textContent!.trim()).at(-1);
  const edge = getComputedStyle(rows.lastElementChild!).overflowX === "visible" ? outer.left + host.clientLeft + host.clientWidth : box.right;
  const clipped = text ? text.getBoundingClientRect().right - edge : 0;
  return { clipped, rows: rows.childElementCount, font: parseFloat(getComputedStyle(rows).fontSize), right: box.right - outer.right, bottom: box.bottom - outer.bottom, blank: outer.bottom - box.bottom, width: outer.width, scrollTop: host.scrollTop, scrollable: host.scrollWidth - host.clientWidth };
});
const shot = async (page: Page, name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
const note = (page: Page) => page.getByRole("button", { name: /다른 기기 크기에 맞춰져 있습니다/ });

test("PC에서 휴대폰의 작은 크기를 따라 그리며 안내를 띄우고, 누르면 자기 크기를 다시 청한다", async ({ page }) => {
  const { log, draw, resizes, wanted } = await open(page, 1440, 1000);
  const own = wanted();
  expect(own).toBeGreaterThan(45);
  expect((await view(page)).rows).toBe(own);
  await expect(note(page)).toHaveCount(0);
  await shot(page, "pc-1440-own");

  // 휴대폰이 쓰기 시작했다. 켜 두기만 한 PC는 따라 그리기만 하고 크기를 청하지 않는다.
  const before = resizes().length;
  draw(36, "\x1b[?1003h\x1b[?1006h");
  await expect(note(page)).toBeVisible();
  await page.waitForTimeout(300);
  expect((await view(page)).rows).toBe(36);
  expect(resizes().length).toBe(before);
  // 안내는 터미널 글을 가리지 않는다.
  const gap = await page.evaluate(() => document.querySelector(".terminal-follow-note")!.getBoundingClientRect().top - document.querySelector(".xterm-rows")!.getBoundingClientRect().bottom);
  expect(gap).toBeGreaterThanOrEqual(-1);
  await shot(page, "pc-1440-following");

  // 상자 크기가 바뀌면 쓴 지 얼마나 됐는지를 실어 보내, 서버가 휴대폰의 크기를 지킬 수 있게 한다.
  await page.setViewportSize({ width: 1440, height: 940 });
  await expect.poll(() => resizes().length).toBe(before + 1);
  expect(resizes().at(-1)!.idleMs).toBeGreaterThan(300);
  draw(36);
  await expect(note(page)).toBeVisible();

  // 터미널을 누르면 바로 자기 크기를 청하고, 그 누름은 CLI에 보내지 않는다.
  log.sent.length = 0;
  await page.locator(".xterm-screen").click({ position: { x: 200, y: 200 } });
  await expect(note(page)).toHaveCount(0);
  expect(resizes()).toEqual([{ type: "terminal_resize", chatId: 1, rows: wanted(), idleMs: expect.any(Number) }]);
  expect(resizes()[0].idleMs).toBeLessThan(100);
  expect(wanted()).toBeGreaterThan(40);
  expect((await view(page)).rows).toBe(wanted());
  expect(log.sent.filter((item) => item.type === "terminal_input" && /\[<0;/.test(item.data))).toEqual([]);

  // 이미 자기 크기면 글자를 쳐도 크기를 청하지 않는다.
  await page.keyboard.type("npm test");
  await expect.poll(() => log.sent.filter((item) => item.type === "terminal_input").map((item) => item.data).join("")).toContain("npm test");
  expect(resizes().length).toBe(1);
});

test("빈 곳의 안내를 누르거나, 글자를 치거나, 창으로 돌아와도 자기 크기를 청한다", async ({ page }) => {
  const { log, draw, resizes, wanted } = await open(page, 1440, 1000);
  const own = wanted();
  const actions: Array<() => Promise<unknown>> = [
    () => note(page).click(),
    () => page.keyboard.press("a"),
    () => page.evaluate(() => window.dispatchEvent(new Event("focus"))),
  ];
  for (const action of actions) {
    draw(36);
    await expect(note(page)).toBeVisible();
    await page.waitForTimeout(1_050);
    log.sent.length = 0;
    await action();
    await expect(note(page)).toHaveCount(0);
    expect(resizes().map((item) => item.rows)).toEqual([own]);
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  }
});

test("줄 수를 보내지 않는 옛 버전 컴퓨터에서는 지금처럼 자기 크기로 그린다", async ({ page }) => {
  const { log, resizes, wanted } = await open(page, 1440, 1000);
  const before = resizes().length;
  log.socket!.send(JSON.stringify({ type: "terminal_output", payload: { chatId: 1, data: screen(36) } }));
  await page.locator(".xterm-screen").click({ position: { x: 200, y: 200 } });
  await page.waitForTimeout(200);
  expect((await view(page)).rows).toBe(wanted());
  expect(resizes().length).toBe(before);
  await expect(note(page)).toHaveCount(0);
});

test("휴대폰이 PC의 큰 크기를 따라 그릴 때는 입력창이 있는 아래쪽을 보이고, 누르면 36줄을 청한다", async ({ page }) => {
  const { log, draw, resizes, wanted } = await open(page, 390, 844);
  expect(wanted()).toBe(36);
  expect((await view(page)).font).toBe(13);
  await shot(page, "phone-390-own");
  const before = resizes().length;
  draw(70);
  await expect.poll(async () => (await view(page)).rows).toBe(70);
  await expect.poll(async () => (await view(page)).scrollTop).toBeGreaterThan(200);
  const following = await view(page);
  // 마지막 줄이 상자 안에 있고, 바로 아래에서 끝난다.
  expect(following.bottom).toBeLessThanOrEqual(1);
  expect(following.blank).toBeLessThan(30);
  expect(resizes().length).toBe(before);
  await expect(note(page)).toHaveCount(0);
  await shot(page, "phone-390-following");

  // 새 대화처럼 위쪽만 찬 화면은 글이 있는 마지막 줄을 보인다.
  log.socket!.send(JSON.stringify({ type: "terminal_output", payload: { chatId: 1, data: "\x1b[2J\x1b[H첫 줄\r\n❯ 위쪽 입력창", rows: 70 } }));
  await expect.poll(async () => (await view(page)).scrollTop).toBe(0);

  log.sent.length = 0;
  await page.locator(".terminal-host").dispatchEvent("pointerdown", { pointerType: "touch", pointerId: 7, clientX: 180, clientY: 380, bubbles: true });
  await expect.poll(async () => (await view(page)).rows).toBe(36);
  expect(resizes().map((item) => item.rows)).toEqual([36]);
});

test("휴대폰에서 36줄이 다 들어가지 않으면 입력창이 있는 아래쪽을 보이고, 위로 올려 보는 동안에는 끌어내리지 않는다", async ({ page }) => {
  const { draw } = await open(page, 360, 640);
  const hidden = async (): Promise<number> => (await view(page)).bottom;
  expect((await view(page)).rows).toBe(36);
  await expect.poll(hidden).toBeLessThanOrEqual(1);
  await shot(page, "phone-360-input");
  // 화면 키보드가 열려 자리가 줄어도 입력창이 보인다.
  await page.setViewportSize({ width: 360, height: 480 });
  await expect.poll(hidden).toBeLessThanOrEqual(1);
  expect((await view(page)).scrollTop).toBeGreaterThan(60);
  // 키보드를 닫았다가 다시 열어도 마찬가지다.
  await page.setViewportSize({ width: 360, height: 640 }); await page.waitForTimeout(300); await expect.poll(hidden).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 360, height: 480 }); await page.waitForTimeout(300); await expect.poll(hidden).toBeLessThanOrEqual(1);
  // 손가락으로 위를 보는 동안에는 새 출력이 와도 그 자리에 있다.
  const swipe = (type: string, clientY: number) => page.locator(".terminal-host").dispatchEvent(type, { pointerType: "touch", pointerId: 7, clientX: 180, clientY, bubbles: true, cancelable: true });
  await swipe("pointerdown", 150); await swipe("pointermove", 170); await swipe("pointermove", 200); await swipe("pointerup", 200);
  const lifted = (await view(page)).scrollTop;
  await expect.poll(hidden).toBeGreaterThan(20);
  draw(36); await page.waitForTimeout(300);
  expect((await view(page)).scrollTop).toBe(lifted);
  // 키를 누르면 입력창으로 돌아온다.
  await page.getByRole("button", { name: "Tab", exact: true }).click(); draw(36);
  await expect.poll(hidden).toBeLessThanOrEqual(1);
});

// 사용자의 화면(패널 약 1,980px)처럼 256열이 조금 넘칠 때만 글자를 줄인다.
for (const [width, height, label] of [[1440, 900, "1440"], [1990, 1100, "1990"], [2160, 1100, "2160"], [2310, 1200, "2310"], [2400, 1200, "2400"], [2500, 1280, "2500"], [2570, 1280, "2570"]] as const) {
  test(`${width}px 폭에서 오른쪽 끝 글자가 잘리지 않고 크기가 오락가락하지 않는다`, async ({ page }) => {
    const { log, resizes } = await open(page, width, height);
    const first = await view(page);
    expect(first.font).toBeGreaterThanOrEqual(11);
    // 11px로 들어가는 폭(1,710px 남짓)부터는 옆으로 굴리지 않아도 모두 보인다.
    if (first.width >= 1_760) expect(first.scrollable).toBe(0);
    if (first.scrollable > 1) {
      // 11px로도 넘치는 폭에서는 13px 그대로 두고 옆으로 굴려 끝까지 본다.
      expect(first.font).toBe(13);
      await page.locator(".terminal-host").evaluate((host) => { host.scrollLeft = host.scrollWidth; });
    }
    expect((await view(page)).right).toBeLessThanOrEqual(1);
    expect((await view(page)).clipped).toBeLessThanOrEqual(0);
    expect((await view(page)).bottom).toBeLessThanOrEqual(1);
    await shot(page, `pc-width-${label}`);
    const count = log.sent.length;
    await page.waitForTimeout(500);
    expect(log.sent.length).toBe(count);
    expect(resizes().length).toBeLessThanOrEqual(1);
    expect((await view(page)).font).toBe(first.font);
    console.log(label, JSON.stringify(first));
  });
}
