import { expect, test } from "@playwright/test";

// 메인에서 링크를 만들고, 다른 컴퓨터에서는 받은 링크로 연결한다(#167).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`링크로 컴퓨터 연결 (${name})`, async ({ page }) => {
    const link = `https://wam.example.com/connect#${"eyJ2IjoxLCJpIjoi".repeat(14)}`;
    const nodes: Array<Record<string, unknown>> = [{ id: "n1", name: "작업용 PC", base_url: "http://100.64.0.2:4317", tunnel: 0 }];
    const uplinks: Array<Record<string, unknown>> = [];
    const posted: unknown[] = []; const saved: unknown[] = []; const changed: unknown[] = [];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      const method = route.request().method();
      if (pathname === "/api/federation/pairings") { nodes.push({ id: "n2", name: "맥미니", base_url: "http://tunnel.invalid", tunnel: 1, direct: true }); return route.fulfill({ status: 201, json: { link, expiresAt: "2026-12-24T01:10:00.000Z" } }); }
      if (pathname === "/api/federation/uplinks" && method === "POST") { posted.push(route.request().postDataJSON()); uplinks.push({ id: "u1", token_id: "t1", access: "view", main_url: "https://wam.example.com", state: "connected" }); return route.fulfill({ status: 201, json: { uplink: { id: "u1", name: "맥미니" } } }); }
      if (pathname === "/api/federation/settings" && method === "PUT") { saved.push(route.request().postDataJSON()); return route.fulfill({ json: route.request().postDataJSON() }); }
      if (pathname === "/api/federation/agent-tokens/t1/access") { const body = route.request().postDataJSON(); changed.push(body); uplinks[0].access = body.access; return route.fulfill({ json: body }); }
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
    await expect(card.getByText("메인의 관리자가 이 컴퓨터의 채팅, 파일, 터미널을 모두 다룰 수 있습니다.")).toBeVisible();
    await card.getByLabel("메인이 할 수 있는 일").selectOption("보기만");
    await expect(card.getByText("모두 거절합니다.")).toBeVisible();
    await card.getByRole("button", { name: "연결", exact: true }).click();
    await expect(card.getByText("메인 https://wam.example.com")).toBeVisible();
    await expect(card.getByText("연결됨", { exact: true })).toBeVisible();
    expect(posted).toEqual([{ link, name: "맥미니", access: "view" }]);
    // 늘린 뒤 다시 줄일 때만 확인한다. 취소하면 그대로다.
    const access = card.getByLabel("https://wam.example.com이 할 수 있는 일");
    await expect(access).toHaveValue("view");
    await access.selectOption("full");
    await expect(card.getByText("메인이 이 컴퓨터를 모두 관리할 수 있습니다.", { exact: false })).toBeVisible();
    page.once("dialog", (dialog) => void dialog.dismiss());
    await access.selectOption("view");
    await expect(access).toHaveValue("full");
    page.once("dialog", (dialog) => void dialog.accept());
    await access.selectOption("view");
    await expect(card.getByText("메인은 이제 이 컴퓨터의 상태만 볼 수 있습니다.")).toBeVisible();
    expect(changed).toEqual([{ access: "full" }, { access: "view" }]);
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    // 주소가 길어도 고르는 칸에 가려지지 않는다.
    expect(await access.evaluate((select) => { const text = select.parentElement!.querySelector("strong")!; return text.scrollWidth <= text.clientWidth + 1; })).toBe(true);
    await access.evaluate((select) => select.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: `artifacts/275-access-${name}.png` });
  });
}

// 상태만 보게 연결한 컴퓨터는 전체 현황에만 나오고, 채팅과 파일을 여는 곳에는 나오지 않는다(#275).
for (const [name, width, height] of [["mobile", 360, 740], ["desktop", 1280, 800]] as const) {
  test(`보기만 되는 컴퓨터 (${name})`, async ({ page }) => {
    const asked: string[] = []; const now = new Date().toISOString();
    const gib = 1024 ** 3; const summary = { measuredAt: now, version: "1.0.0", platform: "darwin", container: false, uptimeSeconds: 86_400, cpu: { percent: 12, cores: 8, scope: "computer" }, memory: { total: 32 * gib, available: 20 * gib, scope: "computer" }, disks: [{ mount: "/", size: 500 * gib, used: 200 * gib, usePercent: 40 }] };
    const nodes = [
      { id: "full", name: "작업용 PC", base_url: "http://tunnel.invalid", tunnel: 1, access: "full" },
      { id: "view", name: "아주 긴 이름을 붙여 둔 거실의 공용 컴퓨터 2호기", base_url: "http://tunnel.invalid", tunnel: 1, access: "view" },
    ];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws*", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url()); asked.push(pathname);
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] },
        "/api/providers": { providers: [] }, "/api/federation/nodes": { nodes }, "/api/federation/uplinks": { uplinks: [] }, "/api/federation/agent-tokens": { tokens: [] },
        "/api/federation/computers": { channelReady: true, computers: nodes.map((node) => ({ id: node.id, name: node.name, access: node.access, mode: "always", state: "online", checkedAt: now, lastResponseAt: now, summary, mutedUntil: null, limits: { memory: true, disks: [] }, alerts: [] })) },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (name === "mobile") {
      await page.getByRole("button", { name: "더보기" }).click();
      await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /^컴퓨터/ }).click();
    } else await page.locator("header nav").getByRole("button", { name: "컴퓨터", exact: true }).click();
    const card = page.locator(".federation-computer-card", { hasText: "공용 컴퓨터" });
    await expect(card.getByText("보기만", { exact: true })).toBeVisible();
    await expect(card.getByRole("button")).toHaveCount(0);
    await expect(page.locator(".federation-computer-card", { hasText: "작업용 PC" }).getByRole("button").first()).toBeVisible();
    expect(asked.filter((item) => item.startsWith("/api/federation/nodes/view/"))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/275-view-only-${name}.png` });
  });
}
