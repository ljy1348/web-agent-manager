import { expect, test } from "@playwright/test";

// 목 API 응답 한 벌. 소켓 동작만 보면 되므로 화면이 뜨는 데 필요한 최소만 채운다.
const API_RESPONSES: Record<string, unknown> = {
  "/api/auth/me": { user: { id: 1, username: "ws-test", role: "admin", chat_view_mode: "chat" }, csrfToken: "ws-test" },
  "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session", supportsPermissionMode: true }] },
  "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
  "/api/usage": { usage: [] },
  "/api/system": { latest: null },
  "/api/runtime": { claude: "disabled" },
  "/api/slack": { enabled: false },
  "/api/approvals": { approvals: [] },
  "/api/chats": { chats: [] },
};

// 실제 브라우저에서 서버 하트비트에 응답하는지 확인한다. 모바일에서 연결이 조용히 죽는 문제(#54)의
// 감지가 성립하려면 클라이언트가 ping에 실제로 답해야 서버가 그 연결을 살아있다고 볼 수 있다.
test("서버 하트비트 ping에 pong으로 답한다", async ({ page }) => {
  const received: string[] = [];
  let sendPing: () => void = () => undefined;

  await page.routeWebSocket("**/ws", (webSocket) => {
    sendPing = () => webSocket.send(JSON.stringify({ type: "ping", payload: { at: Date.now() } }));
    webSocket.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (typeof message.type === "string") received.push(message.type);
    });
  });

  await mockApi(page);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();

  sendPing();
  await expect.poll(() => received.filter((type) => type === "pong").length, { timeout: 5_000 }).toBe(1);

  // 하트비트가 화면 상태를 건드리지 않아야 한다 — ping/pong은 연결 유지 신호일 뿐이다.
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
});

// 목 API를 한 번에 걸어준다.
async function mockApi(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname in API_RESPONSES) {
      await route.fulfill({ json: API_RESPONSES[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });
}

// 앱을 켜둔 채 대기하는 동안 소켓이 close 없이 죽으면, 서버 하트비트가 끊긴 걸 감시자가 알아채고
// 소켓을 새로 연결해야 한다(#54). 실제 70초를 기다리지 않도록 가상 시계로 시간을 돌린다.
test("하트비트가 끊기면 소켓을 새로 연결한다", async ({ page }) => {
  let connections = 0;
  await page.routeWebSocket("**/ws", () => { connections += 1; });
  await mockApi(page);
  await page.clock.install();

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect.poll(() => connections, { timeout: 5_000 }).toBe(1);

  // 서버 ping이 25초마다 오므로 이 정도 침묵은 정상이다.
  await page.clock.fastForward(30_000);
  await expect.poll(() => connections, { timeout: 2_000 }).toBe(1);

  // 한계를 넘긴 침묵은 죽은 연결로 보고 갈아끼워야 한다.
  await page.clock.fastForward(60_000);
  await expect.poll(() => connections, { timeout: 5_000 }).toBe(2);
});

// 휴대폰은 회선이 바뀌어도 옛 소켓이 닫혔다고 한참 알리지 않는다. 바뀐 것을 알면 바로 새로 잇고, 같은 화면임을 알려 옛 연결을 정리하게 한다(#378).
test("와이파이와 이동통신이 바뀌면 바로 새로 잇고 같은 화면으로 알린다", async ({ page }) => {
  const screens: string[] = [];
  await page.addInitScript(() => Object.defineProperty(navigator, "connection", { value: Object.assign(new EventTarget(), { type: "wifi" }) }));
  await page.routeWebSocket("**/ws", (socket) => socket.onMessage((raw) => { const message = JSON.parse(String(raw)); if (message.type === "screen_id") screens.push(message.id); }));
  await mockApi(page); await page.goto("/");
  await expect.poll(() => screens.length).toBe(1);
  const change = (type: string): Promise<void> => page.evaluate((next) => { const link = (navigator as any).connection; link.type = next; link.dispatchEvent(new Event("change")); }, type);
  await change("wifi"); await page.waitForTimeout(500); expect(screens).toHaveLength(1);
  const before = Date.now(); await change("cellular");
  await expect.poll(() => screens.length, { intervals: [50] }).toBe(2);
  expect(Date.now() - before).toBeLessThan(2_000); expect(screens[1]).toBe(screens[0]);
});

// PC와 아이폰의 브라우저는 회선의 종류를 알려 주지 않는다. 다시 온라인이 됐다는 신호만으로도 죽은 연결을 바로 찾아야 한다(#378).
test("다시 온라인이 되면 살아 있는지 물어보고, 답이 없는 연결만 새로 잇는다", async ({ page }) => {
  let connections = 0; let asked = 0; let alive = true;
  await page.routeWebSocket("**/ws", (socket) => { connections += 1; socket.onMessage((raw) => { if (JSON.parse(String(raw)).type !== "ping") return; asked += 1; if (alive) socket.send(JSON.stringify({ type: "pong" })); }); });
  await mockApi(page); await page.goto("/"); await expect.poll(() => connections).toBe(1);
  const online = (): Promise<void> => page.evaluate(() => { window.dispatchEvent(new Event("online")); });
  await online(); await expect.poll(() => asked).toBe(1); await page.waitForTimeout(4_000); expect(connections).toBe(1);
  alive = false; await online(); await expect.poll(() => connections, { timeout: 8_000 }).toBe(2);
});

// 회선이 막 바뀐 때에는 로그인 확인의 답이 오지 않을 수 있다. 답을 끝까지 기다리지 않고 잇는다(#378).
test("연결이 끊긴 뒤 로그인 확인의 답이 없어도 몇 초 안에 다시 잇는다", async ({ page }) => {
  const sockets: Array<{ close(): Promise<void> }> = [];
  await page.routeWebSocket("**/ws", (socket) => { sockets.push(socket); });
  await mockApi(page); await page.goto("/");
  await expect.poll(() => sockets.length).toBe(1); await page.waitForTimeout(500);
  await page.route("**/api/auth/me", () => undefined);
  const before = Date.now(); await sockets[0].close();
  await expect.poll(() => sockets.length, { intervals: [100] }).toBe(2);
  expect(Date.now() - before).toBeLessThan(8_000);
});
