import { expect, test, type Page } from "@playwright/test";

// AI에게 맡기기(#273): 상세 창에서 AI와 프로젝트를 골라 그 컴퓨터의 채팅을 열고, 휴대폰 알림을 누르면 그 상세 창이 열린다.
const gib = 1024 ** 3;
const DISK = "/srv/very/long/mount/path/for/customer/backup/archive";
const computer = (id: string, name: string, state = "online", alerts: unknown[] = []) => ({
  id, name, mode: "always", state, checkedAt: null, lastResponseAt: new Date().toISOString(), mutedUntil: null, limits: { memory: true, disks: [] }, alerts,
  summary: state !== "online" ? null : { measuredAt: new Date().toISOString(), version: "1.0.0", platform: "linux", container: false, uptimeSeconds: 90_000, cpu: { percent: 12, cores: 8, scope: "computer" }, memory: { total: 32 * gib, available: 9 * gib, scope: "computer" }, disks: [{ mount: DISK, size: 500 * gib, used: 480 * gib, usePercent: 96 }] },
});
const CHOICES = {
  providers: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }, { id: "grok", label: "Grok" }, { id: "antigravity", label: "Antigravity" }],
  projects: [{ id: 5, name: "customer-backup-archive-verification-service-production", path: `${DISK}/verify` }, ...Array.from({ length: 30 }, (_, index) => ({ id: 10 + index, name: `project-${index}`, path: `/workspace/project-${index}` }))],
};

async function open(page: Page, options: { width?: number; url?: string; alone?: boolean; language?: string; failure?: string } = {}) {
  const state = { sent: [] as Array<{ id: string; body: unknown }>, choices: 0, links: [] as string[] };
  const computers = [computer("local", "")];
  if (!options.alone) computers.push(computer("n1", "backup-storage-server-seoul-idc-02", "online", [{ id: 5, kind: "disk", target: DISK, level: "danger", percent: 96, openedAt: new Date().toISOString(), closedAt: null }]), computer("n2", "mac-mini", "offline"));
  await page.addInitScript((value) => window.localStorage.setItem("web-agent-manager-language", value), options.language ?? "ko");
  await page.setViewportSize({ width: options.width ?? 390, height: 844 });
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const { pathname } = new URL(request.url());
    const assist = pathname.match(/^\/api\/federation\/computers\/([^/]+)\/assist$/)?.[1];
    if (assist && request.method() === "GET") { state.choices += 1; return options.failure ? route.fulfill({ status: 409, json: { error: options.failure } }) : route.fulfill({ json: CHOICES }); }
    if (assist) { state.sent.push({ id: assist, body: request.postDataJSON() }); return route.fulfill({ status: 201, json: { chatId: 9 } }); }
    const link = pathname.match(/^\/api\/federation\/computer-alerts\/(\d+)$/)?.[1];
    if (link) { state.links.push(link); return link.endsWith("5") ? route.fulfill({ json: { computerId: options.alone ? "local" : "n1", alone: Boolean(options.alone) } }) : route.fulfill({ status: 404, json: { error: "알림의 컴퓨터를 찾을 수 없습니다." } }); }
    const path = pathname.replace(/^\/api\/federation\/nodes\/n1\/api/, "/api");
    const chat = { id: 9, project_id: 5, provider: "codex", title: "새 Codex 채팅", status: "running", busy: 0, origin: "user", updated_at: new Date().toISOString() };
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" }, "/api/providers": { providers: CHOICES.providers },
      "/api/projects": { projects: [{ id: 5, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats: [chat] }, "/api/chats/9": { chat }, "/api/chats/9/messages": { messages: [], hasMore: false },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/system": {}, "/api/runtime": {},
      "/api/federation/computers": { computers, channelReady: true }, "/api/federation/nodes": { nodes: computers.slice(1).map(({ id, name }) => ({ id, name, base_url: "http://192.0.2.1:14003" })) },
    };
    return route.fulfill({ json: responses[path] ?? { projects: [], approvals: [], usage: [], providers: [], chats: [] } });
  });
  await page.goto(options.url ?? "/?tab=computers");
  return state;
}
const NAME = "backup-storage-server-seoul-idc-02";

for (const width of [390, 320, 1440]) {
  test(`${width}px: AI와 프로젝트를 골라 그 컴퓨터의 채팅을 연다`, async ({ page }) => {
    const state = await open(page, { width });
    await page.locator(".computer-status-card").nth(1).click();
    const dialog = page.getByRole("dialog", { name: NAME });
    await dialog.getByRole("button", { name: "AI에게 맡기기" }).click();
    await expect(dialog.getByRole("combobox", { name: "AI", exact: true }).locator("option")).toHaveText(["Claude", "Codex", "Grok", "Antigravity"]);
    // 고르는 동안에는 AI를 쓰지 않는다.
    expect(state.sent).toEqual([]);
    await dialog.getByRole("combobox", { name: "AI", exact: true }).selectOption("codex");
    await dialog.getByRole("combobox", { name: "프로젝트" }).selectOption("5");
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `test-results/computer-assist-${width}.png` });
    await dialog.getByRole("button", { name: "채팅 시작" }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get("node")).toBe("n1");
    expect(new URL(page.url()).searchParams.get("chat")).toBe("9");
    await expect(page.getByRole("heading", { name: "새 Codex 채팅" })).toBeVisible();
    expect(state.sent).toEqual([{ id: "n1", body: { provider: "codex", projectId: 5 } }]);
  });
}

test("이 컴퓨터는 프로젝트 없이 바로 맡기고 이 컴퓨터의 채팅을 연다", async ({ page }) => {
  const state = await open(page);
  await page.locator(".computer-status-card").nth(0).click();
  await page.getByRole("button", { name: "AI에게 맡기기" }).click();
  await page.getByRole("button", { name: "채팅 시작" }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("chat")).toBe("9");
  expect(new URL(page.url()).searchParams.get("node")).toBeNull();
  expect(state.sent).toEqual([{ id: "local", body: { provider: "claude", projectId: null } }]);
});

test("응답이 없는 컴퓨터에는 맡길 수 없고, 실패하면 이유를 보인다", async ({ page }) => {
  await open(page, { failure: "이 컴퓨터의 WAM을 업데이트하면 맡길 수 있습니다." });
  await page.locator(".computer-status-card").nth(2).click();
  await expect(page.getByRole("button", { name: "AI에게 맡기기" })).toBeDisabled();
  await expect(page.getByRole("dialog")).toContainText("컴퓨터가 응답해야 맡길 수 있습니다.");
  await page.getByRole("button", { name: "닫기" }).click();
  await page.locator(".computer-status-card").nth(1).click();
  await page.getByRole("button", { name: "AI에게 맡기기" }).click();
  await expect(page.getByRole("alert")).toContainText("업데이트하면");
});

test("꺼진 앱을 알림으로 열면 그 컴퓨터의 상세 창이 뜨고, 닫으면 다시 뜨지 않는다", async ({ page }) => {
  const state = await open(page, { url: "/?chat=800000000005" });
  const dialog = page.getByRole("dialog", { name: NAME });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "AI에게 맡기기" })).toBeVisible();
  expect(state.links).toEqual(["800000000005"]); expect(state.sent).toEqual([]);
  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".computer-status-card")).toHaveCount(3);
});

test("창을 연 채 새로고침해도 다시 연 창이 한 번에 닫힌다", async ({ page }) => {
  await open(page);
  const dialog = page.getByRole("dialog", { name: NAME });
  await page.locator(".computer-status-card").nth(1).click();
  await expect(dialog).toBeVisible();
  await page.reload();
  await page.locator(".computer-status-card").nth(1).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".computer-status-card")).toHaveCount(3);
});

test("켜져 있던 앱에서 알림을 누르면 열리고, 지난 알림이면 알려준다", async ({ page }) => {
  await open(page, { url: "/?tab=chat" });
  await page.waitForFunction(() => Boolean((window as any).__webAgentManagerOpenChat__));
  await page.evaluate(() => (window as any).__webAgentManagerOpenChat__(800_000_000_005));
  const dialog = page.getByRole("dialog", { name: NAME });
  await expect(dialog).toBeVisible();
  // 같은 알림을 다시 눌러도 열린다.
  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => (window as any).__webAgentManagerOpenChat__(800_000_000_005));
  await expect(dialog).toBeVisible();
  const message = page.waitForEvent("dialog").then(async (alert) => { const text = alert.message(); await alert.accept(); return text; });
  await page.evaluate(() => (window as any).__webAgentManagerOpenChat__(800_000_000_006));
  expect(await message).toContain("찾을 수 없습니다");
});

for (const width of [390, 1440]) {
  test(`${width}px: 컴퓨터가 한 대면 설정에서 상태와 알림을 보고, 알림도 여기로 온다`, async ({ page }) => {
    await open(page, { width, alone: true, url: "/?chat=800000000005" });
    const dialog = page.getByRole("dialog", { name: "이 컴퓨터" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "닫기" }).click();
    await expect(page.locator(".computer-status-card")).toHaveCount(1);
    await page.screenshot({ path: `test-results/computer-settings-${width}.png` });
  });
}

for (const language of ["en", "ja", "zh-CN"]) {
  test(`${language}: 맡기기 칸에 한국어가 남지 않고 넘치지 않는다`, async ({ page }) => {
    await open(page, { width: 320, language });
    await page.locator(".computer-status-card").nth(1).click();
    const section = page.locator(".computer-assist");
    await section.getByRole("button").click();
    await expect(section.getByRole("combobox")).toHaveCount(2);
    expect(await section.innerText()).not.toMatch(/[가-힣]/);
    const dialog = page.getByRole("dialog");
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  });
}
