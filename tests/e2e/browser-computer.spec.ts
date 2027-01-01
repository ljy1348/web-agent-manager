import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 채팅 옆 브라우저를 켤 컴퓨터 고르기(#396): 메인의 채팅에서 연결된 컴퓨터를 골라 여는 화면을 가짜 서버로 확인한다.
type Json = Record<string, any>;
const SHOT = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
const PC = "거실에 있는 아주 긴 이름의 윈도우 컴퓨터";
const NODES = [{ id: "pc", name: PC }, ...Array.from({ length: 8 }, (_, index) => ({ id: `n${index}`, name: `연결된 컴퓨터 ${index + 1}` })), { id: "watch", name: "보기만 하는 서버", access: "view" }].map((node) => ({ base_url: "http://tunnel.invalid", tunnel: true, ...node }));
const IDLE = { running: false, url: "", site: "", signedIn: false, tabs: [], paused: false, agentChatId: null, approval: null, dialog: null, notice: null, device: "fit" };
const RUNNING = { ...IDLE, running: true, url: "http://localhost:3000/orders", site: "localhost", tabs: Array.from({ length: 6 }, (_, index) => ({ index, label: `주문 관리 화면 ${index + 1}`, active: index === 0 })) };
// 그 컴퓨터에 있는 자리의 번호. 프로젝트 번호는 일부러 메인과 같게 두어 섞이지 않는지 본다.
const SEAT = { chatId: 901, projectId: 1 };

async function open(page: Page, width: number, options: { nodes?: Json[]; chosen?: string; pc?: Json; down?: string; delegated?: boolean } = {}) {
  const log = { sent: [] as Json[], calls: [] as Array<{ to: string; method: string; path: string; body: Json }>, chosen: options.chosen ?? null as string | null, down: options.down ?? "", refuse: "", listDelay: 0, main: { projectId: 1, ...IDLE } as Json, pc: { projectId: SEAT.projectId, ...IDLE, ...options.pc } as Json, sockets: {} as Record<string, WebSocketRoute>, opened: [] as string[] };
  const push = (to: "main" | "pc", state: Json): void => { log[to] = { projectId: 1, ...state }; log.sockets[to]?.send(JSON.stringify({ type: "browser_state", payload: log[to] })); };
  await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
  await page.routeWebSocket("**/ws**", (socket) => {
    const to = new URL(socket.url()).searchParams.get("node") ?? "main"; log.sockets[to] = socket; log.opened.push(to);
    // 상대가 꺼져 있어도 메인의 중계는 먼저 열렸다가, 통로를 열지 못하면 닫힌다(federation.ts의 relaySocket).
    if (to !== "main" && log.down) { setTimeout(() => void socket.close({ code: 1011 }), 300); return; }
    socket.onMessage((text) => {
      const message = JSON.parse(String(text)) as Json; if (message.type === "ping") socket.send('{"type":"pong"}');
      if (!String(message.type).startsWith("browser_")) return;
      log.sent.push({ to, ...message }); if (message.type === "browser_view") socket.send(JSON.stringify({ type: "browser_frame", payload: { chatId: message.chatId, data: SHOT, width: message.width, height: message.height } }));
    });
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const { pathname } = new URL(request.url()); const method = request.method(); const node = /^\/api\/federation\/nodes\/([^/]+)(\/api\/.*)$/.exec(pathname);
    const to = node?.[1] ?? "main"; const path = node?.[2] ?? pathname; const body = method === "GET" ? {} : request.postDataJSON() ?? {};
    if (path === "/api/chats/1/browser-computer") {
      log.calls.push({ to, method, path, body }); const wanted = method === "PUT" ? body.computer : log.chosen;
      if (log.down && wanted) return route.fulfill({ status: 502, json: { error: log.down } });
      if (method === "PUT") log.chosen = wanted;
      return route.fulfill({ json: { place: wanted ? { nodeId: wanted, name: NODES.find(({ id }) => id === wanted)!.name, ...SEAT } : { nodeId: null, name: null, chatId: 1, projectId: 1 } } });
    }
    // 메인은 이 채팅이 이어서 할 수 있는지 본 다음에 그 컴퓨터에 전한다(#449).
    if (to === "main" && path === "/api/chats/1/browser-computer/approval") {
      log.calls.push({ to, method, path, body }); if (log.refuse) return route.fulfill({ status: 409, json: { error: log.refuse } });
      log.pc = { ...log.pc, approval: null }; return route.fulfill({ json: { browser: log.pc } });
    }
    const seat = to === "main" ? 1 : SEAT.chatId; const at = to === "main" ? "main" : "pc";
    if (path.startsWith(`/api/chats/${seat}/browser`)) {
      if (method !== "GET") log.calls.push({ to, method, path, body });
      if (to !== "main" && log.down) return route.fulfill({ status: 502, json: { error: log.down } });
      if (path.endsWith("/app")) return route.fulfill({ status: 404, json: { error: "요청한 API가 없습니다." } });
      if (path.endsWith("/open")) log[at] = { ...log[at], ...RUNNING }; if (path.endsWith("/approval")) log[at] = { ...log[at], approval: null };
      return route.fulfill({ json: { browser: log[at] } });
    }
    if (path === "/api/chats/1/grants") return route.fulfill({ json: log.down ? { grants: [{ kind: "folder", target: "/work/a", name: "/work/a" }], unread: [PC] } : { grants: [{ kind: "folder", target: "/work/a", name: "/work/a" }, { kind: "site", target: "shop.example", name: "shop.example" }, { kind: "site", target: "shop.example", name: "shop.example", computer: PC, computerId: "pc" }] } });
    if (path === "/api/chats/1/grants/revoke") { log.calls.push({ to, method, path, body }); return route.fulfill({ json: { grants: [] } }); }
    // 위임한 채팅은 목록에 없고 번호로만 열린다.
    const chats = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, project_id: 1, provider: "claude", status: "running", title: `관리자 주문 화면 고치기 ${index + 1}`, browser_node: index ? null : log.chosen })); if (path === "/api/chats" && log.listDelay) await new Promise((resolve) => setTimeout(resolve, log.listDelay));
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/federation/nodes": { nodes: options.nodes ?? NODES },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] }, "/api/projects": { projects: [{ id: 1, name: "shop-admin", path: "/workspace/shop-admin" }] },
      "/api/chats": { chats: options.delegated ? chats.slice(1) : chats }, "/api/chats/1": { chat: chats[0] },
      "/api/chats/1/messages": { messages: Array.from({ length: 30 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", kind: "text", content: `주문 화면 확인 ${index + 1}`, createdAt: "2026-12-28T00:00:00.000Z" })), hasMore: false, queuedPrompts: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {},
    };
    return route.fulfill({ json: node ? path === "/api/chats" ? { chats: [] } : path === "/api/projects" ? { projects: [] } : responses[path] ?? {} : responses[path] ?? {} });
  });
  await page.goto("/?tab=chat&project=1&chat=1"); await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible();
  const toggle = page.getByRole("button", { name: "브라우저", exact: true }); const panel = page.locator(".browser-panel"); const select = panel.getByRole("combobox", { name: "브라우저를 켤 컴퓨터" });
  return { log, push, toggle, panel, select };
}
const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const width of [390, 820, 1440]) test(`연결된 컴퓨터를 골라 열고, 화면과 누른 것이 그 컴퓨터로 간다 (${width}px)`, async ({ page }) => {
  const { log, push, toggle, panel, select } = await open(page, width); expect(log.opened).toEqual(["main"]); await toggle.click();
  // 상태만 보는 컴퓨터는 고를 수 없다.
  await expect(select).toHaveValue(""); expect(await select.getByRole("option").allTextContents()).toEqual(["이 채팅이 도는 컴퓨터", PC, ...NODES.slice(1, 9).map(({ name }) => name)]); await page.screenshot({ path: `artifacts/browserhost-pick-${width}.png` });
  await select.selectOption("pc"); await expect(panel.getByText(`localhost는 ${PC}을(를) 뜻하고`, { exact: false })).toBeVisible(); expect(log.calls.filter(({ path }) => path.endsWith("browser-computer"))).toEqual([{ to: "main", method: "PUT", path: "/api/chats/1/browser-computer", body: { computer: "pc" } }]); await expect(select).toHaveValue("pc");
  await page.screenshot({ path: `artifacts/browserhost-empty-${width}.png` }); await panel.getByLabel("주소", { exact: true }).fill("localhost:3000"); await panel.getByLabel("주소", { exact: true }).press("Enter");
  const screen = panel.getByRole("img", { name: "브라우저 화면" }); await expect(screen).toBeVisible(); expect(log.calls.filter(({ path }) => path.endsWith("/open")).map(({ to, path }) => [to, path])).toEqual([["pc", "/api/chats/901/browser/open"]]);
  await expect(panel.locator(".browser-computer-name")).toHaveText(PC); const box = (await panel.locator(".browser-screen").boundingBox())!; await page.mouse.click(box.x + 60, box.y + 60); await expect.poll(() => log.sent.some(({ type, input }) => type === "browser_input" && input.type === "down")).toBe(true);
  expect(new Set(log.sent.filter(({ type }) => /view|input/.test(type)).map(({ to, chatId }) => `${to} ${chatId}`))).toEqual(new Set(["pc 901"]));
  // 프로젝트 번호가 같은 메인의 소식이 이 화면을 덮지 않는다.
  push("main", { ...RUNNING, tabs: [{ index: 0, label: "메인의 화면", active: true }] }); await page.waitForTimeout(300); await expect(panel.getByText("메인의 화면")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "주문 관리 화면 1", exact: true })).toBeInViewport({ ratio: 0.9 }); expect(await sideways(page)).toBe(0); expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await panel.getByRole("button", { name: "브라우저 메뉴" }).click(); await expect(select).toBeInViewport({ ratio: 1 }); await page.screenshot({ path: `artifacts/browserhost-open-${width}.png` });
  // 돌아오면 메인의 브라우저가 보인다.
  await select.selectOption(""); await expect(panel.getByText("메인의 화면")).toBeVisible(); await expect(panel.locator(".browser-computer-name")).toHaveCount(0); expect(log.calls.filter(({ method }) => method === "PUT").at(-1)!.body).toEqual({ computer: null });
});

test("고른 컴퓨터는 다시 열어도 그대로이고, AI가 바꾸면 화면도 바뀐다", async ({ page }) => {
  const { log, toggle, panel, select } = await open(page, 1440, { chosen: "pc", pc: RUNNING }); await toggle.click(); await expect(panel.locator(".browser-computer-name")).toHaveText(PC); await expect(panel.getByText("주문 관리 화면 1")).toBeVisible();
  log.chosen = null; log.sockets.main.send(JSON.stringify({ type: "chat_browser_computer", payload: { chatId: 1 } })); await expect(panel.locator(".browser-computer-name")).toHaveCount(0); await expect(select).toHaveValue(""); expect(log.calls.filter(({ method, path }) => method === "PUT" && path.endsWith("browser-computer"))).toEqual([]);
});

// 자리와 실시간 연결이 서로 다른 컴퓨터를 가리키면, 앞 컴퓨터에서 번호만 같은 남의 채팅 브라우저를 보고 누르게 된다.
for (const delegated of [false, true]) test(`컴퓨터를 바꾸면 채팅 목록이 늦거나 오지 않아도, 앞 컴퓨터의 연결로 새 자리를 부르지 않는다 (${delegated ? "위임한 채팅" : "목록에 있는 채팅"})`, async ({ page }) => {
  const { log, push, toggle, panel, select } = await open(page, 1440, { chosen: "pc", pc: RUNNING, delegated }); push("main", { ...RUNNING, tabs: [{ index: 0, label: "메인의 화면", active: true }] }); await toggle.click(); await expect(panel.getByRole("img", { name: "브라우저 화면" })).toBeVisible();
  log.listDelay = 1_500; log.sent.length = 0; await panel.getByRole("button", { name: "브라우저 메뉴" }).click(); await select.selectOption("");
  await expect(panel.getByText("메인의 화면")).toBeVisible(); await expect(panel.locator(".browser-computer-name")).toHaveCount(0); const views = (): Json[] => log.sent.filter(({ type }) => type === "browser_view"); await expect.poll(() => views().at(-1)).toMatchObject({ to: "main", chatId: 1 });
  // 목록이 온 뒤에도 그대로다. 앞 컴퓨터에는 그 컴퓨터의 자리 번호로만 보낸다.
  await page.waitForTimeout(2_500); await expect(panel.getByText("메인의 화면")).toBeVisible(); expect(log.sent.filter(({ to, chatId }) => chatId !== (to === "main" ? 1 : SEAT.chatId))).toEqual([]); expect(views().at(-1)).toMatchObject({ to: "main", chatId: 1 });
  // AI가 다시 그 컴퓨터로 옮기면 목록에 없는 채팅도 따라간다.
  log.chosen = "pc"; log.sockets.main.send(JSON.stringify({ type: "chat_browser_computer", payload: { chatId: 1 } })); await expect(panel.locator(".browser-computer-name")).toHaveText(PC); await expect.poll(() => views().at(-1)).toMatchObject({ to: "pc", chatId: SEAT.chatId });
});

for (const chosen of ["watch", "removed"]) test(`이을 수 없는 컴퓨터를 고른 채팅은 이유만 알리고 되풀이해 잇지 않는다 (${chosen})`, async ({ page }) => {
  const { log, toggle, panel, select } = await open(page, 1440, { chosen, down: "브라우저를 열 컴퓨터를 다시 골라 주세요." }); await toggle.click(); await expect(panel.getByRole("alert")).toHaveText(log.down); await expect(select).toHaveValue(chosen);
  // 연결은 3초마다 다시 해 본다.
  await page.waitForTimeout(4_000); expect(new Set(log.opened)).toEqual(new Set(["main"])); await select.selectOption(""); await expect(panel.getByRole("alert")).toHaveCount(0); await expect(select).toHaveValue("");
});

for (const width of [390, 1440]) test(`꺼진 컴퓨터면 이유를 알리고 다른 곳에서 열지 않으며, 다시 켜지면 이어서 쓴다 (${width}px)`, async ({ page }) => {
  const { log, toggle, panel, select } = await open(page, width, { chosen: "pc", pc: RUNNING }); log.down = `${PC}이(가) 꺼져 있거나 연결이 끊겨 브라우저를 쓸 수 없습니다. 그 컴퓨터를 켜거나 다른 컴퓨터를 골라 주세요.`;
  await page.reload(); await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible(); log.calls.length = 0; await toggle.click(); await expect(panel.getByRole("alert")).toHaveText(log.down); await expect(panel.getByRole("img", { name: "브라우저 화면" })).toHaveCount(0); await expect(select).toHaveValue("pc"); await page.screenshot({ path: `artifacts/browserhost-off-${width}.png` });
  await panel.getByRole("button", { name: "다시 시도" }).click(); await expect(panel.getByRole("alert")).toHaveText(log.down); expect(log.calls.filter(({ to, method }) => to !== "main" || method !== "GET")).toEqual([]);
  log.down = ""; await panel.getByRole("button", { name: "다시 시도" }).click(); await expect(panel.getByRole("img", { name: "브라우저 화면" })).toBeVisible();
});

for (const width of [390, 1440]) test(`쓰던 중에 끊기면 보던 화면 위에 알리고, 다시 켜지면 저절로 이어진다 (${width}px)`, async ({ page }) => {
  const { log, toggle, panel, select } = await open(page, width, { chosen: "pc", pc: RUNNING }); await toggle.click(); const screen = panel.getByRole("img", { name: "브라우저 화면" }); await expect(screen).toBeVisible(); const lost = panel.locator(".browser-lost"); const asked = (): number => log.calls.filter(({ path }) => path.endsWith("browser-computer")).length; const drop = (): Promise<void> => log.sockets.pc.close({ code: 1011 });
  // 잠깐 끊겼다 다시 이어지면 알리지 않고, 자리만 다시 묻는다.
  const [links, before] = [log.opened.length, asked()]; await page.evaluate(() => { const seen = window as unknown as { lost: number }; seen.lost = 0; new MutationObserver(() => { if (document.querySelector(".browser-lost")) seen.lost += 1; }).observe(document.body, { childList: true, subtree: true }); });
  await drop(); await expect.poll(() => log.opened.length, { timeout: 8_000 }).toBe(links + 1); await expect.poll(asked).toBe(before + 1); await page.waitForTimeout(1_000); expect(await page.evaluate(() => (window as unknown as { lost: number }).lost)).toBe(0);
  // 안드로이드 앱이 돌아왔다고 알리면 이 연결도 새로 잇는다.
  await page.waitForTimeout(3_000); await page.evaluate(() => (window as unknown as { __webAgentManagerResume__: () => void }).__webAgentManagerResume__()); await expect.poll(() => log.opened.filter((to) => to === "pc").length).toBe(3); await expect(lost).toHaveCount(0);
  // 꺼졌다. 다시 이어 보는 동안에도 깜빡이지 않고, 고른 컴퓨터와 보던 화면은 그대로다.
  log.down = `${PC}이(가) 꺼져 있거나 연결이 끊겨 브라우저를 쓸 수 없습니다. 그 컴퓨터를 켜거나 다른 컴퓨터를 골라 주세요.`; log.calls.length = 0; await drop(); await expect(lost).toBeVisible({ timeout: 10_000 }); await expect(lost.getByRole("alert")).toContainText(`${PC}과(와) 연결이 끊겼습니다`); await expect(panel.locator(".browser-place-error")).toHaveCount(0);
  const tries = log.opened.length; await page.evaluate(() => { const seen = window as unknown as { gone: number }; seen.gone = 0; new MutationObserver(() => { if (!document.querySelector(".browser-lost")) seen.gone += 1; }).observe(document.body, { childList: true, subtree: true }); }); await expect.poll(() => log.opened.length, { timeout: 12_000 }).toBeGreaterThan(tries + 1); expect(await page.evaluate(() => (window as unknown as { gone: number }).gone)).toBe(0);
  await expect(screen).toBeVisible(); expect(log.calls.filter(({ method }) => method !== "GET")).toEqual([]); expect(await sideways(page)).toBe(0); await expect(lost.getByRole("button")).toBeInViewport({ ratio: 1 }); await page.screenshot({ path: `artifacts/browserhost-lost-${width}.png` });
  await lost.getByRole("button", { name: "다시 시도" }).click(); await expect(panel.locator(".browser-error")).toHaveText(log.down); await expect(lost).toBeVisible(); await panel.getByRole("button", { name: "브라우저 메뉴" }).click(); await expect(select).toHaveValue("pc"); await page.keyboard.press("Escape");
  // 그 컴퓨터를 다시 켰다. 브라우저의 상태도 지금 것으로 바뀐다.
  log.pc = { ...log.pc, ...RUNNING, tabs: [{ index: 0, label: "다시 켠 뒤의 화면", active: true }] }; log.down = ""; await expect(panel.getByText("다시 켠 뒤의 화면")).toBeVisible({ timeout: 12_000 }); await expect(lost).toHaveCount(0); await expect(panel.locator(".browser-error")).toHaveCount(0); await expect(screen).toBeVisible();
});

test("한 채팅에서 컴퓨터를 고르는 사이 다른 채팅으로 옮겨도 그 채팅의 브라우저가 열린다", async ({ page }) => {
  const { panel, select, toggle } = await open(page, 1280); let chosen = (): void => undefined; let asked = (): void => undefined; const asks: string[] = [];
  const chats = [1, 2].map((id) => ({ id, project_id: 1, provider: "claude", status: "running", title: `관리자 주문 화면 고치기 ${id}`, browser_node: id === 2 ? "n0" : null }));
  await page.route(/\/api\/chats(\?|$)/, (route) => route.fulfill({ json: { chats } }));
  await page.route("**/api/chats/2/messages**", (route) => route.fulfill({ json: { messages: [{ id: "b", role: "user", kind: "text", content: "둘째 채팅의 글", createdAt: "2026-12-28T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] } }));
  await page.route("**/api/chats/1/browser-computer", async (route) => { asks.push("1"); await new Promise<void>((resolve) => { chosen = resolve; }); await route.fulfill({ json: { place: { nodeId: "pc", name: PC, ...SEAT } } }); });
  await page.route("**/api/chats/2/browser-computer", async (route) => { asks.push("2"); await new Promise<void>((resolve) => { asked = resolve; }); await route.fulfill({ json: { place: { nodeId: "n0", name: "연결된 컴퓨터 1", chatId: 902, projectId: 1 } } }); });
  await page.reload(); await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible(); await toggle.click(); await select.selectOption("pc"); await expect.poll(() => asks).toEqual(["1"]);
  await page.route("**/federation/nodes/n0/api/chats/902/browser**", (route) => route.fulfill({ json: { browser: { projectId: 1, ...RUNNING, tabs: [{ index: 0, label: "둘째 채팅의 화면", active: true }] } } }));
  // 첫째 채팅의 답이 둘째 채팅의 답보다 먼저 온다.
  await page.locator(".chat-item, .chat-row").filter({ hasText: "관리자 주문 화면 고치기 2" }).first().click(); await expect(page.getByText("둘째 채팅의 글")).toBeVisible(); if (!await panel.isVisible()) await toggle.click();
  await expect.poll(() => asks.at(-1)).toBe("2"); chosen(); await page.waitForTimeout(500); asked(); await expect(panel.locator(".browser-computer-name")).toHaveText("연결된 컴퓨터 1"); await expect(panel.getByText("둘째 채팅의 화면")).toBeVisible();
});

test("컴퓨터를 바꾸는 사이 다른 채팅에 다녀와도 답이 올 때까지 잠겨 있고, 그 뒤에 고른 것이 그대로 남는다", async ({ page }) => {
  const { log, panel, select, toggle } = await open(page, 1280); const answers: Array<() => void> = [];
  await page.route(/\/api\/chats(\?|$)/, (route) => route.fulfill({ json: { chats: [1, 2].map((id) => ({ id, project_id: 1, provider: "claude", status: "running", title: `관리자 주문 화면 고치기 ${id}`, browser_node: id === 1 ? log.chosen : null })) } }));
  await page.route("**/api/chats/2/browser", (route) => route.fulfill({ json: { browser: { projectId: 1, ...IDLE } } }));
  await page.route("**/api/chats/2/messages**", (route) => route.fulfill({ json: { messages: [{ id: "b", role: "user", kind: "text", content: "둘째 채팅의 글", createdAt: "2026-12-28T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] } }));
  await page.route("**/api/chats/1/browser-computer", async (route) => { if (route.request().method() === "PUT") await new Promise<void>((resolve) => { answers.push(resolve); }); await route.fallback(); });
  const go = async (title: string, text: string): Promise<void> => { await page.locator(".chat-item, .chat-row").filter({ hasText: title }).first().click(); await expect(page.getByText(text, { exact: true })).toBeVisible(); if (!await panel.isVisible()) await toggle.click(); };
  await page.reload(); await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible(); await toggle.click(); await select.selectOption("pc"); await expect.poll(() => answers.length).toBe(1);
  await go("관리자 주문 화면 고치기 2", "둘째 채팅의 글"); await expect(select).toBeEnabled(); await go("관리자 주문 화면 고치기 1", "주문 화면 확인 30"); await expect(select).toBeDisabled();
  answers[0](); await expect(select).toHaveValue("pc"); await expect(select).toBeEnabled();
  await select.selectOption("n0"); await expect.poll(() => answers.length).toBe(2); answers[1](); await expect(select).toHaveValue("n0"); await page.waitForTimeout(500); await expect(select).toHaveValue("n0"); expect(log.chosen).toBe("n0");
});

test("새로 고른 컴퓨터가 꺼져 있으면 알리고 쓰던 곳을 그대로 둔다", async ({ page }) => {
  const { log, toggle, panel, select } = await open(page, 390); await toggle.click(); log.down = "그 컴퓨터의 WAM을 업데이트해 주세요."; await select.selectOption("pc"); await expect(panel.getByRole("alert")).toHaveText(log.down); await expect(select).toHaveValue("");
});

test("다른 컴퓨터의 승인도 지금 채팅에 뜨고 메인에 답하며, 이어서 할 수 없으면 까닭을 보인다", async ({ page }) => {
  const approval = { id: "a1", chatId: SEAT.chatId, sourceChatId: 1, chatTitle: "관리자 주문 화면 고치기 1", kind: "site", keep: true, site: "localhost", summary: "그 컴퓨터의 localhost 읽기" };
  const { log } = await open(page, 390, { chosen: "pc", pc: { ...RUNNING, approval } }); const card = page.getByText("그 컴퓨터의 localhost 읽기"); await expect(card).toBeVisible(); await expect(page.locator(".browser-request")).toContainText(`${PC}에서 켠 브라우저`); await expect(page.getByText("#901")).toHaveCount(0); await page.screenshot({ path: "artifacts/browserhost-approval-390.png" });
  const allow = page.getByRole("button", { name: "허용", exact: true }).first(); log.refuse = "그사이 이 채팅에 다른 말을 해서 이 요청은 이어서 하지 않습니다."; await allow.click(); await expect(page.locator(".browser-requests .browser-error")).toHaveText(log.refuse); await expect(card).toBeVisible();
  log.refuse = ""; await allow.click(); await expect(card).toHaveCount(0); const answers = log.calls.filter(({ path }) => path.endsWith("/approval")); expect(answers).toHaveLength(2); expect(answers[1]).toMatchObject({ to: "main", path: "/api/chats/1/browser-computer/approval", body: { id: "a1", allow: true, keep: true, computer: "pc" } });
});

test("연결된 컴퓨터가 없으면 고르는 칸이 늘지 않는다", async ({ page }) => {
  const { log, toggle, panel, select } = await open(page, 1440, { nodes: [] }); await toggle.click(); await expect(panel.getByText("만든 화면은 localhost 주소로", { exact: false })).toBeVisible(); await expect(select).toHaveCount(0); await panel.getByRole("button", { name: "브라우저 메뉴" }).click(); await expect(select).toHaveCount(0); expect(log.opened).toEqual(["main"]); expect(log.calls.some(({ path }) => path.endsWith("browser-computer"))).toBe(false);
});

for (const width of [390, 1440]) test(`채팅 설정에서 다른 컴퓨터에 허용한 것을 함께 보고 거둔다 (${width}px)`, async ({ page }) => {
  const { log } = await open(page, width, { chosen: "pc" }); const detail = page.locator("aside.chat-detail"); if (width < 1280) await page.locator(".workspace-status").click(); await detail.getByRole("tab", { name: "설정" }).click(); const list = page.locator(".chat-detail-grants"); await expect(list.getByRole("listitem")).toHaveCount(3); await expect(list.getByRole("listitem").nth(2)).toContainText(PC);
  await list.scrollIntoViewIfNeeded(); await page.screenshot({ path: `artifacts/browserhost-grants-${width}.png` }); await list.getByRole("listitem").nth(2).getByRole("button").click(); await expect.poll(() => log.calls.find(({ path }) => path.endsWith("/revoke"))?.body).toEqual({ kind: "site", target: "shop.example", computerId: "pc" });
});
