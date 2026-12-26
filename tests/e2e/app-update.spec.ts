import { expect, test, type Page } from "@playwright/test";

const base = { enabled: true, current: "0.9.0", installKind: "archive", canInstall: true, autoPatch: false, checkedAt: "2026-12-23T00:00:00.000Z", checkError: null, required: false, advisories: [], choices: [], progress: null, installError: null, lastResult: null, releasesUrl: "https://github.com/example/wam/releases" };
const PATCH = { kind: "patch", version: "0.9.1" }; const MINOR = { kind: "minor", version: "0.10.0" };
const ADVISORY = { id: "1", title: "채팅 기록이 지워질 수 있는 문제", fixedIn: ["0.9.1", "0.10.0"] };

// 업데이트 상태만 바꿔 가며 실제 화면을 띄운다.
async function open(page: Page, status: Record<string, unknown>, role = "admin", path = "/"): Promise<{ sent: string[]; state: Record<string, any> }> {
  const sent: string[] = []; const state: Record<string, any> = { ...base, ...status };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url()); const method = route.request().method();
    if (pathname.startsWith("/api/admin/updates")) {
      if (method !== "GET") sent.push(`${method} ${pathname} ${route.request().postData() ?? ""}`.trim());
      if (pathname.endsWith("/install")) state.progress = { version: route.request().postDataJSON().version, step: "download" };
      if (pathname.endsWith("/settings")) state.autoPatch = route.request().postDataJSON().autoPatch;
      return route.fulfill({ json: state });
    }
    const responses: Record<string, unknown> = { "/api/auth/me": { user: { id: 1, username: "ui-test", role }, csrfToken: "t" }, "/api/providers": { providers: [] }, "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null } };
    await route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto(path);
  return { sent, state };
}

for (const [name, width, height] of [["desktop", 1280, 800], ["mobile", 390, 844]] as const) {
  test(`필수 업데이트는 다른 화면을 막고 패치와 마이너를 고르게 한다(${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const { sent } = await open(page, { required: true, advisories: [ADVISORY], choices: [PATCH, MINOR] });
    await expect(page.getByRole("heading", { name: "필수 업데이트가 있습니다" })).toBeVisible();
    await expect(page.getByText(ADVISORY.title)).toBeVisible();
    await expect(page.getByText("쓰던 버전대의 패치만 설치해도 되고")).toBeVisible();
    await expect(page.getByRole("button", { name: "채팅", exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/ui-289-required-${name}.png` });
    await page.getByRole("listitem").filter({ hasText: "v0.9.1" }).getByRole("button", { name: "설치" }).click();
    await expect(page.getByRole("status")).toContainText("v0.9.1 내려받는 중");
    expect(sent).toEqual(['POST /api/admin/updates/install {"version":"0.9.1"}']);
  });
}

test("패치로 해결되지 않으면 마이너까지 올려야 한다고 알리고, 일반 사용자에게는 설치 버튼을 보이지 않는다", async ({ page }) => {
  await open(page, { required: true, advisories: [ADVISORY], choices: [MINOR] }, "user");
  await expect(page.getByText("쓰던 버전대에는 고친 패치가 없어")).toBeVisible();
  await expect(page.getByText("관리자에게 업데이트를 요청하세요.")).toBeVisible();
  await expect(page.getByRole("button", { name: "설치" })).toHaveCount(0);
});

test("설정에서 새 버전을 확인하고 자동 패치를 켠다", async ({ page }) => {
  const { sent } = await open(page, { choices: [PATCH, MINOR] });
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(page.getByRole("button", { name: /앱 업데이트.*새 버전/ })).toBeVisible();
  await page.getByText("앱 업데이트", { exact: true }).first().click();
  await expect(page.getByText("현재 버전")).toBeVisible();
  await page.getByLabel("패치 버전 자동 업데이트").click();
  await expect(page.getByText("저장했습니다.")).toBeVisible();
  await page.getByRole("button", { name: "지금 확인" }).click();
  await expect.poll(() => sent.length).toBe(2);
  await page.screenshot({ path: "artifacts/ui-289-settings.png" });
  expect(sent[0]).toBe('PUT /api/admin/updates/settings {"autoPatch":true}');
});

test("필수 업데이트 화면에서도 본인 확인을 하고 설치를 이어간다", async ({ page }) => {
  const { state } = await open(page, { required: true, advisories: [ADVISORY], choices: [PATCH] });
  let confirmed = false; const installs: boolean[] = [];
  await page.route("**/api/auth/reauth", (route) => { confirmed = true; return route.fulfill({ json: { ok: true } }); });
  await page.route("**/api/admin/updates/install", (route) => {
    installs.push(confirmed);
    if (!confirmed) return route.fulfill({ status: 403, json: { error: "본인 확인이 필요합니다.", reauthRequired: true } });
    state.progress = { version: "0.9.1", step: "download" };
    return route.fulfill({ status: 202, json: state });
  });
  await page.getByRole("button", { name: "설치" }).click();
  const dialog = page.getByRole("dialog", { name: "본인 확인 필요" });
  await dialog.locator('input[type="password"]').fill("sample-password-123");
  await dialog.locator("form button.primary").last().click();
  await expect(page.getByRole("status")).toContainText("v0.9.1 내려받는 중");
  expect(installs).toEqual([false, true]);
});

for (const [name, width, height] of [["desktop", 1280, 800], ["mobile", 390, 844]] as const) {
  test(`데스크톱 앱에서도 바로 설치하고, 작업이 중단될 때는 먼저 묻는다(${name}, #148)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const { sent } = await open(page, { installKind: "desktop", busy: true, restartStopsChats: true, required: true, advisories: [ADVISORY], choices: [PATCH, MINOR] });
    await expect(page.getByText("설치하면 앱이 꺼졌다가 새 버전으로 다시 열립니다.")).toBeVisible();
    await page.screenshot({ path: `artifacts/ui-321-desktop-update-${name}.png` });
    const install = page.getByRole("listitem").filter({ hasText: "v0.9.1" }).getByRole("button", { name: "설치" });
    page.once("dialog", (dialog) => void dialog.dismiss());
    await install.click();
    expect(sent).toEqual([]);
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("그 작업이 중단됩니다"); void dialog.accept(); });
    await install.click();
    await expect(page.getByRole("status")).toContainText("v0.9.1 내려받는 중");
    expect(sent).toHaveLength(1);
  });
}
