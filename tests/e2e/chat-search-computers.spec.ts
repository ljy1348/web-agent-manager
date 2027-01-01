import { expect, test, type Page } from "@playwright/test";

// 보고 있는 컴퓨터와 상관없이 연결된 모든 컴퓨터의 대화를 한 번에 찾는지 확인한다.
const hit = (messageId: string, createdAt: string, snippet: string) => ({ messageId, role: "assistant", createdAt, snippet });
const result = (chatId: number, title: string, projectId: number, projectName: string, hits: unknown[]) => ({ chatId, title, provider: "claude", projectId, projectName, updatedAt: "2026-12-20 01:00:00", titleMatch: false, count: hits.length, hits });
const backedUp = (id: string, title: string, projectName: string, hits: unknown[]) => ({ ...result(-1, title, 0, projectName, hits), backup: { id, backedUpAt: "2026-12-28T00:00:00.000Z" } });
const NODES = [["mac", "작업용 맥"], ["old", "옛 버전 노트북"], ["off", "꺼진 PC"], ["studio", "이름이 아주 길어서 한 줄에 다 들어가지 않는 작업실 컴퓨터"]];

// 메인과 맥에 번호가 같은 채팅 1번을 두고, 맥의 답은 release를 부를 때까지 붙잡는다.
async function open(page: Page, width: number, height: number) {
  const searches: string[] = []; const restored: string[] = [];
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const node = /^\/api\/federation\/nodes\/(\w+)\/api/.exec(url.pathname)?.[1] ?? null;
    const path = node ? url.pathname.replace(`/api/federation/nodes/${node}`, "") : url.pathname;
    if (node === "off") return route.fulfill({ status: 400, json: { error: "fetch failed" } });
    const upstream = node ? { "x-wam-federation-upstream": "1" } : undefined;
    if (path === "/api/chats/search") {
      searches.push(`${node ?? "main"}${url.search}`);
      if (node === "old") return route.fulfill({ status: 400, headers: upstream, json: { error: "채팅 번호가 올바르지 않습니다." } });
      if (node === "mac") await held;
      const results = node === "mac" && url.searchParams.get("q") === "백업" ? [backedUp("b1", "지난달에 지운 결제 화면 채팅 — 제목이 아주 길어서 한 줄에 다 들어가지 않는 경우입니다", "shop-web", [hit("m300", "2026-12-28T00:00:00.000Z", "맥에서 결제 단추를 고쳤습니다.")]), backedUp("broken", "되돌릴 수 없는 백업", "old-project", [hit("m2", "2026-12-27T00:00:00.000Z", "예전 결제 기록입니다.")])]
        : node === "mac" ? [result(1, "맥에서 결제 화면 고치기", 5, "shop-web", [hit("m300", "2026-12-20T00:00:00.000Z", "맥에서 결제 단추를 고쳤습니다.")])]
        : node === "studio" ? Array.from({ length: 12 }, (_, index) => result(50 + index, `결제 모듈 점검 ${index + 1} — 제목이 아주 길어서 한 줄에 다 들어가지 않는 채팅입니다`, 9, "payment-gateway-integration-service", [hit(`s${index}`, "2026-11-01T00:00:00.000Z", "결제 점검을 마쳤습니다. ".repeat(12))]))
        : [result(1, "메인 결제 점검", 1, "shop-web", [hit("m1", "2026-12-10T00:00:00.000Z", "메인에서 결제를 점검했습니다.")])];
      return route.fulfill({ headers: upstream, json: { terms: ["결제"], results, truncated: false, indexing: false, indexedAt: null } });
    }
    if (path.startsWith("/api/session-backups/") && route.request().method() === "POST") {
      restored.push(`${node ?? "main"}:${path.split("/")[3]}`);
      return path.includes("broken") ? route.fulfill({ status: 400, headers: upstream, json: { error: "예전 방식의 백업이라 이 컴퓨터에서 되살릴 수 없습니다." } })
        : route.fulfill({ status: 201, headers: upstream, json: { chat: { id: 1, title: "맥에서 결제 화면 고치기" }, resumable: true, permissionsUnknown: false } });
    }
    const project = { id: node === "mac" ? 5 : node === "studio" ? 9 : 1, name: node === "studio" ? "payment" : "shop-web", path: "/work/shop" };
    const chat = { id: 1, project_id: project.id, provider: "claude", status: "stopped", title: node === "mac" ? "맥에서 결제 화면 고치기" : "메인 결제 점검" };
    const text = (id: string, content: string) => ({ id, role: "assistant", kind: "text", content, createdAt: "2026-12-20T00:00:00.000Z" });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/federation/nodes": { nodes: NODES.map(([id, name]) => ({ id, name, base_url: "http://tunnel.invalid", tunnel: true })) },
      "/api/providers": { providers: [{ id: "claude", label: "Claude" }] }, "/api/projects": { projects: [project] }, "/api/chats": { chats: [chat] }, "/api/chats/1": { chat },
      "/api/chats/1/messages": node === "mac"
        ? { messages: url.searchParams.get("around") === "m300" ? [text("m299", "앞의 글"), text("m300", "맥에서 결제 단추를 고쳤습니다. 원문")] : [text("m900", "맥의 최신 답")], hasMore: true, hasNewer: url.searchParams.has("around") }
        : { messages: [text("m1", "메인에서 온 답변")], hasMore: false },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/security/deployment": { issues: [] },
    };
    return route.fulfill({ headers: upstream, json: responses[path] ?? {} });
  });
  await page.goto("/?chat=1");
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  const button = page.getByRole("button", { name: "대화 검색" });
  if (!(await button.isVisible())) await page.getByRole("button", { name: "메뉴 열기" }).first().click();
  await button.click();
  return { searches, restored, release: () => release(), dialog: page.getByRole("dialog", { name: "대화 검색" }) };
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`모든 컴퓨터의 대화를 함께 찾고 고른 컴퓨터의 그 글로 간다 (${viewport.name})`, async ({ page }) => {
    const { dialog, release } = await open(page, viewport.width, viewport.height);
    await dialog.getByLabel("찾을 말").fill("결제");
    // 맥이 늦게 답해도 먼저 온 결과부터 보인다.
    await expect(dialog.getByRole("button", { name: /메인 결제 점검/ })).toBeVisible();
    await expect(dialog.getByRole("status")).toHaveText("작업용 맥에서 더 찾는 중…");
    release();
    // 번호가 같은 두 채팅이 따로, 최근 것부터 나온다.
    const titles = dialog.locator(".chat-search-chat");
    await expect(titles).toHaveCount(14);
    await expect(titles.nth(0)).toContainText("맥에서 결제 화면 고치기");
    await expect(titles.nth(0).locator("em")).toHaveText("작업용 맥");
    await expect(titles.nth(1).locator("em")).toHaveText("메인");
    // 찾지 못한 컴퓨터는 이유를 컴퓨터마다 알린다.
    const missed = dialog.getByRole("alert");
    await expect(missed).toContainText("꺼진 PC: 연결되지 않아 찾지 못했습니다.");
    await expect(missed).toContainText("옛 버전 노트북: 이 컴퓨터의 WAM이 대화 검색을 지원하지 않습니다.");
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/search-computers-${viewport.name}.png` });

    await dialog.getByRole("button", { name: /맥에서 결제 단추를/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".message-focused")).toContainText("맥에서 결제 단추를 고쳤습니다. 원문");
    expect(new URL(page.url()).searchParams.get("node")).toBe("mac");
  });
}

test("프로젝트로 좁히면 같은 프로젝트가 있는 컴퓨터에서만 찾는다", async ({ page }) => {
  const { dialog, release, searches } = await open(page, 1440, 900);
  release();
  await dialog.getByLabel("shop-web에서만 찾기").check();
  await dialog.getByLabel("찾을 말").fill("결제");
  await expect(dialog.locator(".chat-search-chat")).toHaveCount(2);
  expect(searches.filter((item) => item.startsWith("mac")).at(-1)).toContain("projectId=5");
  expect(searches.some((item) => item.startsWith("studio"))).toBe(false);
});

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`백업만 남은 대화도 찾아 그 컴퓨터에 되돌린 뒤 그 글을 연다 (${viewport.name})`, async ({ page }) => {
    const { dialog, release, restored, searches } = await open(page, viewport.width, viewport.height); release();
    const asked: string[] = []; let accept = false;
    page.on("dialog", (dialogBox) => { asked.push(dialogBox.message()); void (accept ? dialogBox.accept() : dialogBox.dismiss()); });
    await dialog.getByLabel("찾을 말").fill("백업");
    const found = dialog.locator(".chat-search-chat").filter({ hasText: "지난달에 지운" });
    await expect(found.locator("em")).toHaveText(["작업용 맥", "백업"]);
    expect(searches.every((search) => search.includes("backups=1"))).toBe(true);
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    // 되돌리지 않겠다고 하면 아무것도 바꾸지 않는다.
    await found.click(); expect(asked).toHaveLength(1); expect(restored).toEqual([]); await expect(dialog).toBeVisible();
    accept = true;
    await dialog.locator(".chat-search-chat").filter({ hasText: "되돌릴 수 없는 백업" }).click();
    await expect(dialog.getByText("예전 방식의 백업이라 이 컴퓨터에서 되살릴 수 없습니다.")).toBeVisible();
    await page.screenshot({ path: `artifacts/search-backup-${viewport.name}.png` });
    await dialog.getByRole("button", { name: /맥에서 결제 단추를/ }).click();
    await expect(dialog).toBeHidden(); expect(restored).toEqual(["mac:broken", "mac:b1"]);
    await expect(page.locator(".message-focused")).toContainText("맥에서 결제 단추를 고쳤습니다. 원문");
  });
}
