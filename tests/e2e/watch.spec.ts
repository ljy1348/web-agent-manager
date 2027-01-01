import { expect, test, type Page } from "@playwright/test";

// 웹사이트·백업 확인(#278): 상태를 보고, 등록하고, 받은 알림을 AI에게 맡긴다.
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const later = (days: number): string => new Date(Date.now() + days * 86_400_000 + 3_600_000).toISOString();
const item = (id: number, kind: string, name: string, target: string, result: object | null, extra: object = {}) => ({ id, kind, name, target, hidden: false, maxAgeDays: 1, enabled: true, restoreCheckedOn: null, result: result && { checkedAt: ago(1), ok: true, reason: null, responseMs: null, certificate: null, newest: null, ...result }, ...extra });
const ITEMS = [
  item(1, "web", "고객용 쇼핑몰 결제 페이지 (서울 리전, 운영 서버, 이중화 뒤쪽)", "https://checkout-production-seoul.shop.example.com/health/readiness/very/long/path", { responseMs: 128, certificate: { issuedAt: ago(100_000), expiresAt: later(61) } }, { hidden: true }),
  item(2, "web", "회사 블로그", "https://blog.example.com/", { ok: false, reason: { text: "오류 {status}로 답했습니다.", values: { status: 502 } }, responseMs: 90, certificate: { issuedAt: ago(100_000), expiresAt: later(9) } }),
  item(3, "device", "거실 공유기", "192.168.0.1", { responseMs: 3 }),
  item(4, "backup", "주문 DB 밤 백업", "/srv/very/long/mount/path/for/customer/backup/archive/orders", { newest: { name: "2026/12/orders-2026-12-30-full-dump.sql.zst", at: ago(420), bytes: 7.3e9 } }, { restoreCheckedOn: "2026-11-02" }),
  item(5, "backup", "사진", "/backup/photos", { newest: { name: "a.jpg", at: ago(60), bytes: 1e6 } }),
  item(6, "web", "잠시 멈춘 곳", "https://old.example.com/", null, { enabled: false }),
  ...Array.from({ length: 14 }, (_, index) => item(10 + index, "device", `사무실 장비 ${index + 1}`, `10.0.0.${index + 1}:443`, { responseMs: index })),
];
const alert = (id: number, extra: object) => ({ id, kind: "received", origin: "Uptime Kuma", title: "", body: "", level: "danger", note: false, count: 1, openedAt: ago(30), lastAt: ago(1), closedAt: null, ...extra });
const ALERTS = [
  alert(1, { title: "고객용-쇼핑몰-결제-서비스-production-seoul-idc-02-very-long-monitor-name", body: "connect ECONNREFUSED 10.0.0.7:443\nhttps://checkout.example.com/x?…", count: 12 }),
  alert(2, { kind: "response", origin: "회사 블로그", title: "회사 블로그 응답 이상", body: "https://blog.example.com/\n오류 502로 답했습니다." }),
  ...Array.from({ length: 12 }, (_, index) => alert(20 + index, { origin: "Pulse", title: `db-vm-${index} · memory`, level: "warn", closedAt: ago(10) })),
];
const URL_ONCE = `http://127.0.0.1:14003/api/watch-hook/${"a".repeat(43)}`;

async function open(page: Page, options: { width?: number; url?: string; language?: string; empty?: boolean; nodes?: boolean; old?: boolean } = {}) {
  const state = { sent: [] as string[], view: { items: options.empty ? [] : ITEMS, sources: options.empty ? [] : [{ id: 1, name: "Uptime Kuma", createdAt: ago(9_000), lastReceivedAt: ago(1) }, { id: 2, name: "Pulse 홈서버", createdAt: ago(9_000), lastReceivedAt: null }], alerts: options.empty ? [] : ALERTS, channelReady: !options.empty } };
  await page.addInitScript((value) => window.localStorage.setItem("web-agent-manager-language", value), options.language ?? "ko");
  await page.setViewportSize({ width: options.width ?? 390, height: options.width === 1440 ? 900 : 844 });
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const url = new URL(request.url());
    const remote = /^\/api\/federation\/nodes\/n1\/api(\/.*)$/.exec(url.pathname);
    const path = remote?.[1] ?? url.pathname.replace(/^\/api/, "");
    if (path.startsWith("/watches")) {
      if (remote && options.old) return route.fulfill({ status: 401, headers: { "x-wam-federation-upstream": "1" }, json: { error: "로그인이 필요합니다." } });
      if (request.method() !== "GET") state.sent.push(`${remote ? "n1 " : ""}${request.method()} ${path} ${request.postData() ?? ""}`.trim());
      if (path.endsWith("/assist")) return route.fulfill({ status: 201, json: { chatId: 9 } });
      if (request.method() === "POST" && path === "/watches/items" && request.postDataJSON().target.includes("169.254")) return route.fulfill({ status: 400, json: { error: "클라우드 서버의 내부 주소는 넣을 수 없습니다.", errorText: { text: "클라우드 서버의 내부 주소는 넣을 수 없습니다." } } });
      if (request.method() === "POST" && path === "/watches/items") state.view = { ...state.view, items: [...state.view.items, item(90, request.postDataJSON().kind, request.postDataJSON().name || "새 항목", request.postDataJSON().target, { responseMs: 5 })] as never };
      return route.fulfill({ json: path === "/watches/sources" ? { ...state.view, url: URL_ONCE } : state.view });
    }
    const chat = { id: 9, project_id: 5, provider: "codex", title: "새 Codex 채팅", status: "running", busy: 0, origin: "user", updated_at: ago(0) };
    const providers = [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }, { id: "grok", label: "Grok" }, { id: "antigravity", label: "Antigravity" }];
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" }, "/providers": { providers }, "/system/assist": { providers, projects: [{ id: 5, name: "customer-backup-archive-verification-service-production", path: "/work/a" }] },
      "/projects": { projects: [{ id: 5, name: "shop-web", path: "/workspace/shop-web" }] }, "/chats": { chats: [chat] }, "/chats/9": { chat }, "/chats/9/messages": { messages: [], hasMore: false },
      "/approvals": { approvals: [] }, "/usage": { usage: [] }, "/slack": { enabled: false }, "/ntfy": { enabled: false }, "/system": {}, "/runtime": {},
      "/federation/computers": { computers: [], channelReady: true }, "/federation/nodes": { nodes: options.nodes ? [{ id: "n1", name: "창고 서버", base_url: "http://192.0.2.1:14003" }] : [] },
      "/federation/chat-links/900000000005": { nodeId: "n1", chatId: 700000000000 },
    };
    return route.fulfill({ json: responses[path] ?? { projects: [], approvals: [], usage: [], providers: [], chats: [] } });
  });
  await page.goto(options.url ?? "/?chat=700000000000");
  return state;
}
const panel = (page: Page) => page.locator(".watch-panel");
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const width of [390, 320, 1440]) {
  test(`${width}px: 알림을 누르면 바로 열리고, 문제와 상태를 보고 AI에게 맡긴다`, async ({ page }) => {
    const state = await open(page, { width });
    await expect(panel(page)).toContainText("지금 살펴볼 일");
    await expect(panel(page).locator(".watch-item")).toHaveCount(ITEMS.length);
    // 파일이 있다는 것과 복구를 확인했다는 것을 따로 보인다.
    const backup = panel(page).locator(".watch-item", { hasText: "주문 DB 밤 백업" });
    await expect(backup).toContainText("파일 있음 · 7시간 전"); await expect(backup).toContainText("직접 적음");
    await expect(panel(page).locator(".watch-item", { hasText: "사진" })).toContainText("복구는 확인 안 됨");
    expect(await fits(page)).toBe(true);
    await page.screenshot({ path: `test-results/watch-${width}.png`, fullPage: true });
    await backup.getByRole("button").first().click();
    await expect(backup).toContainText("WAM은 파일이 있는지만 봅니다");
    await panel(page).getByRole("button", { name: "확인할 곳 추가" }).click();
    expect(await fits(page)).toBe(true);
    await page.screenshot({ path: `test-results/watch-open-${width}.png`, fullPage: true });
    const problem = panel(page).locator(".watch-alert").first();
    await problem.getByRole("button", { name: "AI에게 맡기기" }).click();
    await expect(problem.getByRole("combobox", { name: "AI", exact: true }).locator("option")).toHaveText(["Claude", "Codex", "Grok", "Antigravity"]);
    expect(state.sent).toEqual([]);
    await problem.getByRole("combobox", { name: "AI", exact: true }).selectOption("codex");
    await problem.getByRole("combobox", { name: "프로젝트" }).selectOption("5");
    expect(await fits(page)).toBe(true);
    await problem.screenshot({ path: `test-results/watch-assist-${width}.png` });
    await problem.getByRole("button", { name: "채팅 시작" }).click();
    await expect(page.getByRole("heading", { name: "새 Codex 채팅" })).toBeVisible();
    expect(state.sent).toEqual(['POST /watches/alerts/1/assist {"provider":"codex","projectId":5}']);
  });
}

test("처음에는 빈 화면에서 등록하고, 넣을 수 없는 주소는 이유를 보인다", async ({ page }) => {
  const state = await open(page, { empty: true });
  await expect(panel(page)).toContainText("알림을 받을 곳이 없습니다");
  await panel(page).getByRole("button", { name: "확인할 곳 추가" }).click();
  await panel(page).getByLabel("주소").fill("http://169.254.169.254/");
  await panel(page).getByRole("button", { name: "확인하고 등록" }).click();
  await expect(panel(page).getByRole("alert")).toContainText("클라우드");
  await panel(page).getByLabel("종류").selectOption("backup");
  await expect(panel(page)).toContainText("복구가 되는지는 알 수 없습니다");
  await panel(page).getByLabel("파일이나 폴더").fill("/backup/db");
  await panel(page).getByLabel("알리는 때").selectOption("7");
  await panel(page).getByRole("button", { name: "확인하고 등록" }).click();
  await expect(panel(page).locator(".watch-item")).toHaveCount(1);
  expect(state.sent[1]).toBe('POST /watches/items {"name":"","maxAgeDays":7,"kind":"backup","target":"/backup/db"}');
});

test("받는 주소는 만든 직후에만 보이고, 이 컴퓨터 안에서만 열리는 주소면 알려 준다", async ({ page }) => {
  await open(page);
  await panel(page).getByLabel("알림을 보낼 도구의 이름").fill("Kuma");
  await panel(page).getByRole("button", { name: "받는 주소 만들기" }).click();
  const created = panel(page).locator(".watch-created");
  await expect(created).toContainText(URL_ONCE); await expect(created).toContainText("이 컴퓨터 안에서만 열립니다");
  expect(await fits(page)).toBe(true);
  await created.screenshot({ path: "test-results/watch-source.png" });
  await created.getByRole("button", { name: "옮겼습니다" }).click();
  await expect(panel(page)).not.toContainText("watch-hook");
});

test("가린 값이 있는 주소는 이름만 고쳐도 그대로 두고, 빼기 전에는 묻는다", async ({ page }) => {
  const state = await open(page);
  const row = panel(page).locator(".watch-item").first();
  await row.getByRole("button").first().click();
  await row.getByRole("button", { name: "고치기" }).click();
  await expect(row.getByLabel("주소")).toHaveValue("");
  await row.getByLabel("이름").fill("결제");
  await row.getByRole("button", { name: "저장" }).click();
  await expect.poll(() => state.sent).toEqual(['PUT /watches/items/1 {"name":"결제"}']);
  page.once("dialog", (dialog) => void dialog.dismiss());
  await row.getByRole("button", { name: "목록에서 빼기" }).click();
  expect(state.sent).toHaveLength(1);
});

test("연결된 컴퓨터의 알림을 누르면 그 컴퓨터의 것을 열고, 채팅도 그쪽에서 연다", async ({ page }) => {
  const state = await open(page, { nodes: true, url: "/?chat=900000000005" });
  await expect(page.getByRole("combobox", { name: "설정할 컴퓨터" })).toHaveValue("n1");
  const problem = panel(page).locator(".watch-alert").first();
  await problem.getByRole("button", { name: "AI에게 맡기기" }).click();
  await problem.getByRole("button", { name: "채팅 시작" }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("node")).toBe("n1");
  expect(state.sent).toEqual(['n1 POST /watches/alerts/1/assist {"provider":"claude","projectId":null}']);
});

test("컴퓨터 관리 화면에서도 열리고, 옛 버전 컴퓨터면 업데이트하라고 알린다", async ({ page }) => {
  await open(page, { nodes: true, old: true, width: 1440, url: "/?tab=computers" });
  await page.locator(".federation-computer-card", { hasText: "창고 서버" }).getByRole("button", { name: "관리", exact: true }).click();
  await page.getByRole("tab", { name: "사이트·백업" }).click();
  await expect(panel(page).getByRole("alert")).toContainText("업데이트");
});

for (const language of ["en", "ja", "zh-CN"]) {
  test(`${language}: 긴 말에도 화면이 넘치지 않는다`, async ({ page }) => {
    await open(page, { language, width: 320 });
    await expect(panel(page).locator(".watch-item")).toHaveCount(ITEMS.length);
    expect(await panel(page).innerText()).not.toMatch(/확인할 곳 추가|받는 주소 만들기|복구는 확인 안 됨/);
    expect(await fits(page)).toBe(true);
    await page.screenshot({ path: `test-results/watch-${language}.png` });
  });
}
