import { expect, test, type Page } from "@playwright/test";

// 전체 현황(#271): 이름이 길고 상태가 제각각인 컴퓨터 여섯 대를 휴대폰과 PC 폭에서 본다.
const gib = 1024 ** 3;
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const summary = (cpu: number, memoryUsed: number, disks: Array<[string, number]>, extra: Record<string, unknown> = {}) => ({
  measuredAt: ago(0), version: "1.0.0", platform: "linux", container: false, uptimeSeconds: 86_400 * 12, cpu: { percent: cpu, cores: 8, scope: "computer" },
  memory: { total: 32 * gib, available: 32 * gib * (1 - memoryUsed / 100), scope: "computer" }, disks: disks.map(([mount, used]) => ({ mount, size: 500 * gib, used: 5 * gib * used, usePercent: used })), ...extra,
});
const node = (id: string, name: string, state: string, minutes: number | null, value: unknown = null, mode = "sometimes") => ({ id, name, mode, state, checkedAt: ago(0), lastResponseAt: minutes === null ? null : ago(minutes), summary: value });

async function open(page: Page, width: number, height: number, language = "ko") {
  const state = { refreshed: 0, modes: [] as unknown[], computers: [
    node("local", "", "online", 0, summary(23, 61, [["/", 67]], { container: true, cpu: { percent: 23, cores: 2, scope: "container" } }), "always"),
    node("n1", "backup-storage-server-seoul-idc-02", "online", 0, summary(100, 94, [["/", 41], ["/srv/very/long/mount/path/for/customer/backup/archive", 96]]), "always"),
    node("n2", "사무실 데스크톱(RTX 워크스테이션)", "offline", 190),
    node("n3", "mac-mini", "online", 1, summary(4, 38, [["/", 91]], { platform: "darwin" })),
    node("n4", "old-server", "outdated", 0), node("n5", "new-laptop", "checking", null),
  ] };
  await page.addInitScript((value) => window.localStorage.setItem("web-agent-manager-language", value), language);
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const { pathname } = new URL(request.url());
    if (pathname === "/api/federation/computers/refresh") { state.refreshed += 1; return route.fulfill({ json: { computers: state.computers } }); }
    if (pathname === "/api/federation/computers/n2" && request.method() === "PUT") { state.modes.push(request.postDataJSON()); state.computers = state.computers.map((item) => (item.id === "n2" ? { ...item, ...request.postDataJSON() } : item)); return route.fulfill({ json: { computers: state.computers } }); }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" }, "/api/providers": { providers: [{ id: "claude", label: "Claude" }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] },
      "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/system": {}, "/api/runtime": {}, "/api/federation/computers": { computers: state.computers },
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
  await expect(page.getByRole("dialog", { name: "이 컴퓨터" })).toContainText("이 컨테이너에 할당된 만큼");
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
  });
}
