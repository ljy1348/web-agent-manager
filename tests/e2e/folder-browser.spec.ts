import { expect, test, type Page } from "@playwright/test";

const folder = (parent: string, name: string, extra: object = {}) => ({ name, path: `${parent}/${name}`, git: false, project: null, ...extra });
const places = [{ kind: "home", path: "/Users/me" }, { kind: "projects", path: "/Users/me/Projects" }, { kind: "root", path: "/" }, { kind: "recent", path: "/Users/me/work/clients" }];
const longName = "아주-긴-이름의-프로젝트-폴더-2026-쇼핑몰-관리자-화면-개편-최종-수정본";
const tree: Record<string, object[]> = {
  "/Users/me": ["Desktop", "Documents", "Downloads", "Projects", "work"].map((name) => folder("/Users/me", name)),
  "/Users/me/Projects": [folder("/Users/me/Projects", "shop-web", { git: true, project: "우리 가게" }), folder("/Users/me/Projects", longName, { git: true }), ...Array.from({ length: 40 }, (_, index) => folder("/Users/me/Projects", `sample-${index + 1}`))],
  "/Users/me/Projects/sample-1": [],
};

// 연결된 맥을 보고 있는 화면을 연다. 폴더 요청은 그 맥으로 가야 한다.
async function open(page: Page, width: number, height: number, old = false): Promise<{ created: unknown[]; projects: unknown[]; main: number }> {
  const calls = { created: [] as unknown[], projects: [] as unknown[], main: 0 };
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const mac = url.pathname.startsWith("/api/federation/nodes/mac/api/");
    const path = mac ? url.pathname.replace("/api/federation/nodes/mac", "") : url.pathname;
    const post = route.request().method() === "POST";
    if (path === "/api/folders") {
      if (!mac) calls.main += 1;
      if (old) return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>web-agent-manager</title>" });
      if (post) { const body = route.request().postDataJSON(); calls.created.push(body); const created = `${body.parent}/${body.name}`; tree[created] = []; return route.fulfill({ status: 201, json: { path: created } }); }
      const target = (url.searchParams.get("path") || "/Users/me").replace(/(.)\/$/, "$1");
      if (!tree[target]) return route.fulfill({ status: 400, json: { error: "폴더를 찾을 수 없습니다." } });
      return route.fulfill({ json: { path: target, parent: target.slice(0, target.lastIndexOf("/")) || "/", places, folders: tree[target], truncated: false } });
    }
    if (path === "/api/projects" && post) { calls.projects.push(route.request().postDataJSON()); return route.fulfill({ status: 201, json: { project: { id: 5, name: "ios-app", path: "/work/ios" } } }); }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/federation/nodes": { nodes: [{ id: "mac", name: "작업용 맥", base_url: "http://tunnel.invalid", tunnel: true }] },
      "/api/projects": { projects: [mac ? { id: 5, name: "ios-app", path: "/work/ios" } : { id: 1, name: "shop-web", path: "/work/shop" }], defaultPath: "/Users/me", defaultWorkspacePath: "/Users/me/Projects" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/security/deployment": { issues: [] },
    };
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto("/?node=mac&tab=chat&project=5");
  if (width < 800) { await page.getByRole("button", { name: /메뉴/ }).first().click(); }
  return calls;
}

// 프로젝트 추가 창을 연다. 휴대폰은 목록 메뉴 안에 있다.
async function openDialog(page: Page, mobile: boolean) {
  if (mobile) {
    await page.getByRole("button", { name: "목록 메뉴" }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "프로젝트 추가" }).filter({ visible: true }).click();
  }
  else await page.locator("header").getByRole("button", { name: "프로젝트", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "프로젝트 생성" });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const [name, width, height] of [["desktop", 1280, 860], ["mobile", 390, 844]] as const) {
  test(`연결된 컴퓨터의 폴더를 눌러서 골라 프로젝트로 등록한다(${name}, #326)`, async ({ page }) => {
    const calls = await open(page, width, height);
    const dialog = await openDialog(page, name === "mobile");
    await dialog.getByRole("button", { name: "기존 폴더", exact: true }).click();
    await dialog.getByRole("button", { name: "폴더 고르기" }).click();
    const browser = dialog.getByRole("group", { name: "폴더 고르기" });
    await browser.getByRole("button", { name: "Projects", exact: true }).click();
    await expect(browser.getByText("등록됨")).toBeVisible();
    await expect(browser.locator(".folder-list li")).toHaveCount(42);
    await page.screenshot({ path: `artifacts/326-folders-${name}.png` });
    // 긴 이름과 많은 폴더에도 옆으로 넘치지 않고 선택 단추가 보인다.
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    const choose = browser.getByRole("button", { name: `${longName} 선택` });
    const box = (await choose.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await choose.click();
    await expect(browser).toHaveCount(0);
    await expect(dialog.getByLabel("서버의 프로젝트 절대 경로")).toHaveValue(`/Users/me/Projects/${longName}`);
    await dialog.getByRole("button", { name: "기존 폴더 등록", exact: true }).click();
    await expect.poll(() => calls.projects).toEqual([expect.objectContaining({ mode: "register", path: `/Users/me/Projects/${longName}` })]);
    expect(calls.main).toBe(0);
  });
}

test("새 폴더를 만들어 고르고, 그동안 프로젝트가 등록되지 않는다 (#326)", async ({ page }) => {
  const calls = await open(page, 1280, 860);
  const dialog = await openDialog(page, false);
  await dialog.getByRole("button", { name: "폴더 고르기" }).click();
  const browser = dialog.getByRole("group", { name: "폴더 고르기" });
  // 새 프로젝트의 경로 칸은 프로젝트 폴더에서 바로 시작한다.
  await expect(browser.locator(".folder-current")).toContainText("/Users/me/Projects");
  await browser.getByRole("button", { name: "새 폴더" }).click();
  await browser.getByLabel("새 폴더 이름").fill("clients");
  await browser.getByLabel("새 폴더 이름").press("Enter");
  await expect(browser.locator(".folder-current")).toContainText("/Users/me/Projects/clients");
  await expect(browser.getByText("안에 폴더가 없습니다.")).toBeVisible();
  await browser.getByRole("button", { name: "지금 폴더 선택" }).click();
  await expect(dialog.getByLabel("워크스페이스 경로")).toHaveValue("/Users/me/Projects/clients");
  expect(calls.created).toEqual([{ parent: "/Users/me/Projects", name: "clients" }]);
  expect(calls.projects).toEqual([]);
});

test("경로를 입력하면 맞는 폴더를 제안하고, 없는 경로에서 고르기를 누르면 홈에서 시작한다 (#326)", async ({ page }) => {
  await open(page, 1280, 860);
  const dialog = await openDialog(page, false);
  await dialog.getByRole("button", { name: "기존 폴더", exact: true }).click();
  const input = dialog.getByLabel("서버의 프로젝트 절대 경로");
  await input.fill("/Users/me/Projects/sh");
  await expect(dialog.locator('datalist option[value="/Users/me/Projects/shop-web"]')).toHaveCount(1);
  await input.fill("/Users/me/없는 폴더");
  await dialog.getByRole("button", { name: "폴더 고르기" }).click();
  await expect(dialog.locator(".folder-current")).toHaveText("/Users/me");
});

test("옛 버전 컴퓨터에서는 업데이트하라고 알리고 직접 입력은 그대로 된다 (#326)", async ({ page }) => {
  await open(page, 1280, 860, true);
  const dialog = await openDialog(page, false);
  await dialog.getByRole("button", { name: "폴더 고르기" }).click();
  await expect(dialog.getByRole("alert")).toContainText("업데이트해야");
  await dialog.getByLabel("워크스페이스 경로").fill("/srv/apps");
  await expect(dialog.getByLabel("워크스페이스 경로")).toHaveValue("/srv/apps");
});
