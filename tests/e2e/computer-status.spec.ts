import { expect, test, type Page } from "@playwright/test";

// 전체 현황(#271): 이름이 길고 상태가 제각각인 컴퓨터 여섯 대를 휴대폰과 PC 폭에서 본다.
const gib = 1024 ** 3;
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const summary = (cpu: number, memoryUsed: number, disks: Array<[string, number]>, extra: Record<string, unknown> = {}) => ({
  measuredAt: ago(0), version: "1.0.0", platform: "linux", container: false, uptimeSeconds: 86_400 * 12, cpu: { percent: cpu, cores: 8, scope: "computer" },
  memory: { total: 32 * gib, available: 32 * gib * (1 - memoryUsed / 100), scope: "computer" }, disks: disks.map(([mount, used]) => ({ mount, size: 500 * gib, used: 5 * gib * used, usePercent: used })), ...extra,
});
const node = (id: string, name: string, state: string, minutes: number | null, value: unknown = null, mode = "sometimes") => ({ id, name, mode, state, checkedAt: ago(0), lastResponseAt: minutes === null ? null : ago(minutes), summary: value, mutedUntil: null as string | null, limits: { memory: true, disks: [] as Array<{ mount: string; limit: number }> }, alerts: [] as unknown[] });

async function open(page: Page, width: number, height: number, language = "ko") {
  const state = { refreshed: 0, modes: [] as unknown[], changes: [] as unknown[], channelReady: true, computers: [
    node("local", "", "online", 0, summary(23, 32, [["/", 67]], { container: true, limit: { cores: 2, cpuPercent: 46, memoryTotal: 8 * gib, memoryAvailable: gib } }), "always"),
    node("n1", "backup-storage-server-seoul-idc-02", "online", 0, summary(100, 94, [["/", 41], ["/srv/very/long/mount/path/for/customer/backup/archive", 96]]), "always"),
    node("n2", "사무실 데스크톱(RTX 워크스테이션)", "offline", 190),
    node("n3", "mac-mini", "online", 1, summary(4, 38, [["/", 91]], { platform: "darwin" })),
    node("n4", "old-server", "outdated", 0), node("n5", "new-laptop", "checking", null),
  ] };
  state.computers[1].alerts = [
    { id: 3, kind: "disk", target: "/srv/very/long/mount/path/for/customer/backup/archive", level: "danger", percent: 96, openedAt: ago(40), closedAt: null },
    { id: 2, kind: "memory", target: "", level: "warn", percent: 94, openedAt: ago(15), closedAt: null },
    { id: 1, kind: "offline", target: "", level: "danger", percent: null, openedAt: ago(4000), closedAt: ago(3900) },
  ];
  await page.addInitScript((value) => window.localStorage.setItem("web-agent-manager-language", value), language);
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const { pathname } = new URL(request.url());
    if (pathname === "/api/federation/computers/refresh") { state.refreshed += 1; return route.fulfill({ json: { computers: state.computers, channelReady: state.channelReady } }); }
    if (pathname === "/api/federation/computers/n2" && request.method() === "PUT") { state.modes.push(request.postDataJSON()); state.computers = state.computers.map((item) => (item.id === "n2" ? { ...item, ...request.postDataJSON() } : item)); return route.fulfill({ json: { computers: state.computers } }); }
    if (pathname === "/api/federation/computers/n1/alerts") {
      const body = request.postDataJSON(); state.changes.push(body); const target = state.computers[1];
      if ("muteHours" in body) target.mutedUntil = body.muteHours ? ago(-60 * body.muteHours) : null;
      if ("memory" in body) target.limits.memory = body.memory;
      if (body.disk) target.limits.disks = [body.disk];
      return route.fulfill({ json: { computers: state.computers, channelReady: state.channelReady } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" }, "/api/providers": { providers: [{ id: "claude", label: "Claude" }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] },
      "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/system": {}, "/api/runtime": {}, "/api/federation/computers": { computers: state.computers, channelReady: state.channelReady, heartbeat: { configured: false, host: null, lastSuccessAt: null, error: null } },
      "/api/federation/nodes": { nodes: state.computers.slice(1).map(({ id, name }) => ({ id, name, base_url: "http://192.0.2.1:14003" })) },
    };
    return route.fulfill({ json: responses[pathname] ?? { projects: [], approvals: [], usage: [], providers: [], chats: [] } });
  });
  await page.goto("/?tab=computers");
  await expect(page.locator(".computer-status-card")).toHaveCount(6);
  return state;
}

// 카드가 두 줄로 고정되고 글자가 겹치거나 옆으로 넘치지 않는지 잰다.
async function layout(page: Page) {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll<HTMLElement>(".computer-status-card")];
    const overflow = [...document.querySelectorAll<HTMLElement>(".computer-status-top > :not(b), .computer-metric b, .computer-status-card")].filter((item) => item.scrollWidth > item.clientWidth + 1 && item.clientWidth > 0).map((item) => item.textContent);
    return { heights: [...new Set(cards.map((card) => Math.round(card.getBoundingClientRect().height)))], overflow, sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
}

for (const [name, width, height] of [["mobile", 390, 844], ["small", 320, 640], ["desktop", 1440, 900]] as const) {
  test(`${name}: 모든 컴퓨터를 같은 높이의 두 줄 카드로 본다`, async ({ page }) => {
    await open(page, width, height);
    const cards = page.locator(".computer-status-card");
    await expect(cards.nth(0)).toContainText("이 컴퓨터"); await expect(cards.nth(0)).toContainText("67%");
    await expect(cards.nth(1).locator(".level-danger")).toContainText("96%"); await expect(cards.nth(1).locator(".level-warn")).toContainText("94%");
    await expect(cards.nth(2)).toContainText("응답 없음 · 3시간 전"); await expect(cards.nth(2)).toContainText("확인 불가");
    await expect(cards.nth(3).locator(".level-warn")).toContainText("91%"); await expect(cards.nth(4)).toContainText("업데이트 필요"); await expect(cards.nth(5)).toContainText("확인 중");
    const measured = await layout(page);
    expect(measured.heights).toHaveLength(1); expect(measured.overflow).toEqual([]); expect(measured.sideways).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `test-results/computer-status-${name}.png` });
  });
}

test("카드를 누르면 볼륨별 값을 보고, 뒤로가기로 닫힌다", async ({ page }) => {
  await open(page, 390, 844);
  await page.locator(".computer-status-card").nth(1).click();
  const dialog = page.getByRole("dialog", { name: "backup-storage-server-seoul-idc-02" });
  await expect(dialog.locator(".computer-disks li")).toHaveCount(2);
  await expect(dialog.locator(".computer-disks .level-danger")).toContainText("500.0 GiB 중 480.0 GiB 사용");
  await expect(dialog).toContainText("12일");
  expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: "test-results/computer-status-detail.png" });
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".computer-status-card")).toHaveCount(6);
  await page.locator(".computer-status-card").nth(0).click();
  const local = page.getByRole("dialog", { name: "이 컴퓨터" });
  // 카드와 상세는 컴퓨터 전체 값이고, 컨테이너의 몫은 따로 적는다(#344).
  await expect(page.locator(".computer-status-card").nth(0)).toContainText("32%");
  await expect(local).toContainText("컨테이너의 몫: CPU 2코어 중 46%, 메모리 8.0 GiB 중 1.0 GiB 남음");
  expect(await local.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: "test-results/computer-status-container.png" });
  // 자기가 꺼진 것은 알릴 수 없으므로 켜 두는 방식을 고르게 하지 않는다.
  await expect(local).toContainText("스스로 알리지 못합니다"); await expect(local.getByRole("radio")).toHaveCount(0);
});

for (const width of [390, 320]) {
  test(`${width}px: 알림을 멈추고 기준을 바꾸고 최근 알림을 본다`, async ({ page }) => {
    const state = await open(page, width, 844);
    const card = page.locator(".computer-status-card").nth(1);
    await card.click();
    const dialog = page.getByRole("dialog", { name: "backup-storage-server-seoul-idc-02" });
    const history = dialog.getByRole("list", { name: "최근 알림" }).getByRole("listitem");
    await expect(history).toHaveCount(3);
    await expect(history.nth(0)).toContainText("디스크 96%"); await expect(history.nth(2)).toContainText("응답 없음"); await expect(history.nth(2)).toContainText("끝남");
    await dialog.getByRole("combobox", { name: /archive 알림 기준$/ }).selectOption({ label: "98%부터 알림" });
    await dialog.getByRole("combobox", { name: "메모리 부족" }).selectOption({ label: "알리지 않음" });
    const mute = dialog.getByRole("combobox", { name: "점검할 때 멈추기" });
    await mute.selectOption({ label: "1시간 동안 멈추기" });
    await expect(mute.locator("option").first()).toHaveText(/까지 멈춤$/);
    await expect(dialog.getByRole("combobox", { name: /archive 알림 기준$/ })).toHaveValue("98");
    expect(state.changes).toEqual([{ disk: { mount: "/srv/very/long/mount/path/for/customer/backup/archive", limit: 98 } }, { memory: false }, { muteHours: 1 }]);
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await mute.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `test-results/computer-alerts-${width}.png` });
    await dialog.getByRole("button", { name: "닫기" }).click();
    await expect(card.locator("small").first()).toHaveText("알림 멈춤");
    expect((await layout(page)).heights).toHaveLength(1);
  });
}

test("알림을 받을 곳이 없으면 알려준다", async ({ page }) => {
  const state = await open(page, 1440, 900);
  state.channelReady = false;
  await page.getByRole("button", { name: "전체 새로고침" }).click();
  await expect.poll(() => state.refreshed).toBe(1);
  await page.locator(".computer-status-card").nth(1).click();
  await expect(page.getByRole("dialog")).toContainText("알림을 받을 곳이 없습니다");
  await page.screenshot({ path: "test-results/computer-alerts-desktop.png" });
});

test("상시로 바꾸면 카드에 바로 보이고, 새로고침은 지금 다시 묻는다", async ({ page }) => {
  const state = await open(page, 390, 844);
  const card = page.locator(".computer-status-card").nth(2);
  await card.click();
  await page.getByRole("radio", { name: /^상시/ }).check();
  await page.getByRole("button", { name: "닫기" }).click();
  await expect(card.locator("small").first()).toHaveText("상시");
  expect(state.modes).toEqual([{ mode: "always" }]);
  expect(state.refreshed).toBe(0);
  await page.getByRole("button", { name: "전체 새로고침" }).click();
  await expect.poll(() => state.refreshed).toBe(1);
});

for (const language of ["en", "ja", "zh-CN"]) {
  test(`${language}: 글자가 길어져도 카드가 깨지지 않고 한국어가 남지 않는다`, async ({ page }) => {
    await open(page, 390, 844, language);
    const measured = await layout(page);
    expect(measured.heights).toHaveLength(1); expect(measured.overflow).toEqual([]); expect(measured.sideways).toBeLessThanOrEqual(0);
    const text = await page.locator(".computer-status").evaluate((element) => { const copy = element.cloneNode(true) as HTMLElement; copy.querySelectorAll(".computer-status-top > b").forEach((item) => item.remove()); return copy.textContent; });
    expect(text).not.toMatch(/[가-힣]/);
    await page.screenshot({ path: `test-results/computer-status-${language}.png` });
    await page.locator(".computer-status-card").nth(1).click();
    const dialog = page.getByRole("dialog");
    expect(await dialog.innerText()).not.toMatch(/[가-힣]/);
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await dialog.getByRole("list").last().scrollIntoViewIfNeeded();
    await page.screenshot({ path: `test-results/computer-alerts-${language}.png` });
    await page.goBack(); await expect(dialog).toHaveCount(0);
    await page.locator(".computer-status-card").nth(0).click();
    expect(await dialog.innerText()).not.toMatch(/[가-힣]/);
  });
}

// 이 WAM이 꺼졌을 때 알려 줄 외부 감시(#274): 거절된 주소, 연결, 실패 경고, 끊기까지 본다.
for (const [name, width, height, language] of [["mobile", 390, 844, "ko"], ["desktop", 1440, 900, "ko"], ["small-en", 320, 640, "en"]] as const) {
  test(`외부 감시를 연결하고 문제가 생기면 알려준다 (${name}, #274)`, async ({ page }) => {
    const state = await open(page, width, height, language); const sent: unknown[] = [];
    let heartbeat: Record<string, unknown> = { configured: false, host: null, lastSuccessAt: null, error: null };
    await page.route("**/api/federation/computers", (route) => route.fulfill({ json: { computers: state.computers, channelReady: true, heartbeat } }));
    await page.route("**/api/federation/heartbeat", (route) => {
      const body = route.request().method() === "PUT" ? route.request().postDataJSON() : null; sent.push(body);
      if (body?.url.includes("wrong")) return route.fulfill({ status: 400, json: { error: "감시 서비스에 없는 주소입니다. 주소를 다시 복사해 주세요.", errorText: { text: "감시 서비스에 없는 주소입니다. 주소를 다시 복사해 주세요." } } });
      heartbeat = body ? { configured: true, host: "hc-ping.com", lastSuccessAt: ago(0), error: null } : { configured: false, host: null, lastSuccessAt: null, error: null };
      return route.fulfill({ json: { computers: state.computers, channelReady: true, heartbeat } });
    });
    await page.reload();
    await page.locator(".computer-status-card").first().click();
    const box = page.locator(".computer-heartbeat");
    await expect(box).toBeVisible();
    await box.getByRole("textbox").fill("https://hc-ping.com/wrong"); await box.locator("button.primary").click();
    await expect(box.getByRole("alert")).toBeVisible();
    await box.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/274-heartbeat-${name}.png` });
    await box.getByRole("textbox").fill("https://hc-ping.com/0b7f0f3e-secret"); await box.locator("button.primary").click();
    await expect(box).toContainText("hc-ping.com");
    await expect(box.getByRole("textbox")).toHaveCount(0);
    expect(await box.textContent()).not.toContain("secret");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    heartbeat = { ...heartbeat, lastSuccessAt: ago(4), error: { text: "감시 서비스에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요." } };
    await page.reload();
    await expect(page.locator(".computer-heartbeat-warning")).toBeVisible();
    await page.screenshot({ path: `artifacts/274-heartbeat-warning-${name}.png` });
    await page.locator(".computer-heartbeat-warning").click();
    await box.getByRole("button").last().click();
    await expect(box.getByRole("textbox")).toBeVisible();
    expect(sent).toHaveLength(3);
  });
}

test("상태를 조회하다 권한이 바뀐 것을 알면 아래 컴퓨터 카드도 함께 바뀐다(#275)", async ({ page }) => {
  const state = await open(page, 1440, 900);
  const card = page.locator(".federation-computer-card", { hasText: "mac-mini" });
  await expect(card).toHaveCount(1); await expect(card.locator(".settings-status", { hasText: "보기만" })).toHaveCount(0);
  const change = (access: string) => { state.computers = state.computers.map((item) => (item.id === "n3" ? { ...item, access } : item)); };
  change("view");
  await page.getByRole("button", { name: "전체 새로고침" }).click();
  await expect(card.locator(".settings-status", { hasText: "보기만" })).toHaveCount(1);
  change("full");
  // 새로고침이 아니라 설정을 바꾸고 받은 답으로 알아도 같다.
  await page.locator(".computer-status-card").nth(2).click(); await page.getByRole("radio", { name: /^상시/ }).check(); await page.getByRole("button", { name: "닫기" }).click();
  await expect(card.locator(".settings-status", { hasText: "보기만" })).toHaveCount(0);
});
