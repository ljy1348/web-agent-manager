import { expect, test } from "@playwright/test";

// Slack·Discord 연동 설정: 토큰은 다시 보이지 않고, 말을 건 사용자를 바로 추가하며, 승인할 사람을 따로 고른다(#166).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`Slack·Discord 설정 (${name})`, async ({ page }) => {
    const base = { enabled: false, botTokenConfigured: false, appTokenConfigured: false, allowedUsers: [], approvers: [], allowedChannels: [], projectId: null, provider: "claude", state: "off", error: null, rejected: [] };
    const messengers: Array<Record<string, any>> = [
      { ...base, service: "slack", enabled: true, botTokenConfigured: true, appTokenConfigured: true, allowedUsers: ["U04ABCDEF12"], allowedChannels: ["C04WORKROOM"], projectId: 2, state: "connected", rejected: [{ userId: "U09NEWUSER34", channelId: "C04WORKROOM", at: "2026-12-24T01:00:00.000Z" }] },
      { ...base, service: "discord", enabled: true, botTokenConfigured: true, state: "error", error: "Discord 봇 토큰이 올바르지 않습니다. 토큰을 다시 입력해주세요." },
    ];
    const saved: Array<Record<string, any>> = [];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      const service = /^\/api\/admin\/messengers\/(\w+)$/.exec(pathname)?.[1];
      if (service && route.request().method() === "PUT") {
        const { botToken, appToken, ...body } = route.request().postDataJSON();
        saved.push({ service, botToken, appToken, ...body });
        const item = messengers.find((entry) => entry.service === service)!;
        Object.assign(item, body, { rejected: [] });
        return route.fulfill({ json: { messengers } });
      }
      if (pathname === "/api/admin/messengers") return route.fulfill({ json: { messengers } });
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] },
        "/api/projects": { projects: [{ id: 1, name: "프로젝트 없음", path: "/tmp/a" }, { id: 2, name: "아주-긴-이름을-가진-고객사-결제-정산-서비스-프로젝트", path: "/tmp/b" }] }, "/api/providers": { providers: [] }, "/api/federation/nodes": { nodes: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    await page.getByRole("button", { name: /Slack·Discord에서 일 시키기/ }).first().click();
    const card = page.locator(".messenger-card");
    await expect(card.getByText("연결됨", { exact: true })).toBeVisible();
    await expect(card.getByLabel("봇 토큰")).toHaveValue("");
    await expect(card.getByLabel("봇 토큰")).toHaveAttribute("placeholder", /저장됨/);
    // 말을 건 사용자를 추가해도 승인 권한은 따로 켜야 한다.
    await card.getByRole("button", { name: "사용자 추가" }).click();
    await expect(card.getByLabel("일을 시킬 수 있는 사용자 ID")).toHaveValue("U04ABCDEF12\nU09NEWUSER34");
    await expect(card.getByRole("checkbox", { name: "U09NEWUSER34" })).not.toBeChecked();
    await card.getByRole("checkbox", { name: "U04ABCDEF12" }).check();
    await page.screenshot({ path: `artifacts/348-slack-settings-${name}.png`, fullPage: true });
    await card.getByRole("button", { name: "저장", exact: true }).click();
    await expect(card.getByText("저장했습니다.")).toBeVisible();
    expect(saved[0]).toMatchObject({ service: "slack", botToken: "", appToken: "", enabled: true, allowedUsers: ["U04ABCDEF12", "U09NEWUSER34"], approvers: ["U04ABCDEF12"], allowedChannels: ["C04WORKROOM"], projectId: 2, provider: "claude" });

    await card.getByRole("tab", { name: "Discord" }).click();
    await expect(card.getByRole("alert")).toContainText("토큰이 올바르지 않습니다");
    await expect(card.getByLabel("앱 토큰")).toHaveCount(0);
    await card.getByText("처음 연결하는 방법").click();
    await page.screenshot({ path: `artifacts/348-discord-settings-${name}.png`, fullPage: true });
    await card.getByRole("tab", { name: "Slack" }).click();
    await card.getByText("처음 연결하는 방법").click();
    const manifest = JSON.parse(await card.locator(".messenger-manifest pre").innerText());
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
}
