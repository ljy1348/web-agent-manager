import { expect, test } from "@playwright/test";

// 메인에서 링크를 만들고, 다른 컴퓨터에서는 받은 링크로 연결한다(#167).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`링크로 컴퓨터 연결 (${name})`, async ({ page }) => {
    const link = `https://wam.example.com/connect#${"eyJ2IjoxLCJpIjoi".repeat(14)}`;
    const nodes: Array<Record<string, unknown>> = [{ id: "n1", name: "작업용 PC", base_url: "http://100.64.0.2:4317", tunnel: 0 }];
    const uplinks: Array<Record<string, unknown>> = [];
    const posted: unknown[] = []; const saved: unknown[] = [];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      const method = route.request().method();
      if (pathname === "/api/federation/pairings") { nodes.push({ id: "n2", name: "맥미니", base_url: "http://tunnel.invalid", tunnel: 1, direct: true }); return route.fulfill({ status: 201, json: { link, expiresAt: "2026-12-24T01:10:00.000Z" } }); }
      if (pathname === "/api/federation/uplinks" && method === "POST") { posted.push(route.request().postDataJSON()); uplinks.push({ id: "u1", main_url: "https://wam.example.com", state: "connected" }); return route.fulfill({ status: 201, json: { uplink: { id: "u1", name: "맥미니" } } }); }
      if (pathname === "/api/federation/settings" && method === "PUT") { saved.push(route.request().postDataJSON()); return route.fulfill({ json: route.request().postDataJSON() }); }
      const responses: Record<string, unknown> = {
        "/api/federation/settings": { direct: true },
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] },
        "/api/providers": { providers: [] }, "/api/federation/nodes": { nodes }, "/api/federation/uplinks": { uplinks }, "/api/federation/agent-tokens": { tokens: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    const card = page.locator(".federation-settings-card");
    await page.getByRole("button", { name: /컴퓨터 연결/ }).first().click();
    await expect(card).toBeVisible();
    await expect(card.getByLabel("원격 WAM 주소")).toBeHidden();
    await card.getByRole("button", { name: "연결 링크 만들기" }).click();
    await expect(card.getByText(link)).toBeVisible();
    // 상대가 연결하면 새로고침하지 않아도 목록에 나온다.
    await expect(card.getByText("링크로 연결 · 암호화 · 직접 통신 중")).toBeVisible({ timeout: 8_000 });
    const toggle = card.getByLabel("가능하면 두 컴퓨터가 직접 통신");
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(card.getByText("항상 메인 주소를 거칩니다.")).toBeVisible();
    expect(saved).toEqual([{ direct: false }]);
    await card.screenshot({ path: `artifacts/349-computer-link-${name}.png` });
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    await expect(card.getByRole("button", { name: "연결", exact: true })).toBeDisabled();
    await card.getByLabel("받은 링크").fill(link);
    await card.getByLabel("메인에 보일 이름").fill("맥미니");
    await card.getByRole("button", { name: "연결", exact: true }).click();
    await expect(card.getByText("메인 https://wam.example.com")).toBeVisible();
    await expect(card.getByText("연결됨", { exact: true })).toBeVisible();
    expect(posted).toEqual([{ link, name: "맥미니" }]);
  });
}
