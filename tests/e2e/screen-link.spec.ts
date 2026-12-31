import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 연결 방식 표시(#367): 메인을 거쳐 연결된 컴퓨터를 보다가 바로 이어지면 글자만 바뀌고 화면은 그대로인지 본다.
type Json = Record<string, any>;
const shell = (number: number): Json => ({ id: `s${number}`, number, cwd: `/workspace/${number}`, command: "", direct: false });
const BROWSER = { projectId: 1, running: true, url: "https://admin.shop.example/orders", site: "shop.example", signedIn: false, tabs: Array.from({ length: 7 }, (_, index) => ({ index, label: `${index + 1}번째 주문 관리 - 아주 긴 이름의 화면`, active: index === 0 })), paused: false, agentChatId: null, approval: null, dialog: null, notice: null };
const SHOT = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

// 연결된 맥의 채팅을 연다. connect를 부르면 이 컴퓨터로 바로 붙는 길을 열고, 돌려준 소켓을 닫으면 끊긴다.
async function open(page: Page, width: number, height: number) {
  let main: WebSocketRoute | null = null; let direct: WebSocketRoute | null = null; const views: Json[] = [];
  const answer = (socket: WebSocketRoute, text: string | Buffer): void => {
    const message = JSON.parse(String(text)) as Json;
    if (message.type === "direct_start") direct!.send('{"type":"direct_ready"}');
    if (["shell_view", "shell_resize", "browser_view"].includes(message.type)) views.push(message);
    if (message.type === "shell_view") socket.send(JSON.stringify({ type: "shell_output", payload: { shellId: message.shellId, data: "$ npm test\r\n", cols: message.cols, rows: message.rows } }));
    if (message.type === "browser_view") socket.send(JSON.stringify({ type: "browser_frame", payload: { chatId: 1, data: SHOT, width: message.width, height: message.height } }));
  };
  await page.setViewportSize({ width, height });
  await page.addInitScript(() => { Object.assign(window, { webAgentManagerDesktop: { serverPort: async () => 4100 } }); });
  await page.routeWebSocket(/\/ws(?:\?|\/|$)/, (socket) => {
    if (socket.url().includes("/ws/direct")) direct = socket; else if (socket.url().includes("node=mac")) main = socket;
    socket.onMessage((text) => answer(socket, text));
  });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname.replace("/api/federation/nodes/mac/api/", "/api/");
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", access_scope: "standard" }, csrfToken: "ui-test", temporary: false },
      "/api/federation/nodes": { nodes: [{ id: "mac", name: "작업용 맥", base_url: "http://10.0.0.8:4317" }] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-admin", path: "/workspace/shop-admin" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "관리자 주문 화면 고치기" }] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "주문 화면 확인", createdAt: "2026-12-28T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] },
      "/api/chats/1/browser": { browser: BROWSER }, "/api/chats/1/shells": { shells: { chatId: 1, shells: [1, 2, 3, 4, 5, 6].map(shell), approval: null } },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/security/deployment": { issues: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?node=mac&tab=chat&project=1&chat=1");
  await expect(page.getByText("주문 화면 확인", { exact: true })).toBeVisible();
  const connect = async (): Promise<void> => { main!.send(JSON.stringify({ type: "direct_offer", payload: { port: 4100, ticket: "t", peer: false } })); await expect.poll(() => Boolean(direct)).toBe(true); };
  return { views, connect, cut: () => direct!.close() };
}
const shot = async (page: Page, name: string): Promise<void> => { if (process.env.LINK_SHOTS) await page.screenshot({ path: `${process.env.LINK_SHOTS}/${name}.jpg`, type: "jpeg", quality: 45, clip: { x: Math.max(0, page.viewportSize()!.width - 620), y: 0, width: Math.min(620, page.viewportSize()!.width), height: 330 } }); };

for (const [device, width, height] of [["desktop", 1280, 800], ["mobile", 390, 844], ["small", 344, 720]] as const) {
  // 휴대폰에서는 채팅 메뉴에서 연다.
  const openShell = async (page: Page): Promise<void> => {
    if (width > 760) return page.getByRole("button", { name: "명령 터미널", exact: true }).click();
    await page.getByRole("button", { name: "채팅 메뉴" }).click(); await page.getByRole("button", { name: "명령 터미널 열기" }).click();
  };

  test(`터미널에 연결 방식을 보이고, 바뀌어도 화면의 크기는 그대로다 (${device}, #367)`, async ({ page }) => {
    const { views, connect, cut } = await open(page, width, height); await openShell(page);
    const state = page.locator(".shell-bar .link-state"); const screen = page.locator(".shell-screen"); await expect(state).toHaveText("메인 경유");
    await expect(page.locator(".shell-screen .xterm-rows")).toContainText("npm test"); const before = await screen.boundingBox(); const bar = (await page.locator(".shell-bar").boundingBox())!; const size = views.at(-1)!;
    // 단추는 모두 보이고, 표시를 없앤 때와 도구 줄의 높이가 같다.
    for (const name of ["새 터미널", "AI에게 보여주기", "터미널 접기"]) { const box = (await page.getByRole("button", { name, exact: true }).boundingBox())!; expect(box.x + box.width, name).toBeLessThanOrEqual(width); }
    await shot(page, `shell-relay-${device}`);
    const bare = await page.locator(".shell-bar").evaluate((element) => { const label = element.querySelector<HTMLElement>(".link-state")!; label.style.display = "none"; const { height } = element.getBoundingClientRect(); label.style.display = ""; return height; }); expect(bar.height).toBe(bare);
    await connect(); await expect(state).toHaveText("직접 연결"); await shot(page, `shell-direct-${device}`);
    expect(await screen.boundingBox()).toEqual(before); expect(views.at(-1)).toMatchObject({ cols: size.cols, rows: size.rows });
    cut(); await expect(state).toHaveText("메인 경유"); expect(await screen.boundingBox()).toEqual(before);
  });

  test(`브라우저 메뉴에 연결 방식을 보이고, 바뀌어도 원격 창의 크기는 그대로다 (${device}, #367)`, async ({ page }) => {
    const { views, connect } = await open(page, width, height); await page.getByRole("button", { name: "브라우저", exact: true }).click();
    const menu = page.getByRole("button", { name: "브라우저 메뉴" }); const screen = page.locator(".browser-screen"); await expect(screen.locator("canvas")).toBeVisible(); const before = await screen.boundingBox();
    await expect(menu.locator(".link-state")).not.toHaveClass(/direct/); await menu.click(); const line = page.locator(".action-menu-panel .link-state"); await expect(line).toHaveText("메인 경유"); await shot(page, `browser-relay-${device}`);
    await connect(); await expect(line).toHaveText("직접 연결"); await expect(menu.locator(".link-state")).toHaveClass(/direct/); await shot(page, `browser-direct-${device}`);
    expect(await screen.boundingBox()).toEqual(before); await expect.poll(() => views.length).toBeGreaterThan(1); expect(new Set(views.map((item) => `${item.width}x${item.height}`)).size).toBe(1);
  });
}
