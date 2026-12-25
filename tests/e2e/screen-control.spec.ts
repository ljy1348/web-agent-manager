import { expect, test } from "@playwright/test";

// 설정에서 허용하고, 채팅에서 시작해 쉬운 명령을 시키고 멈춘다(#216).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`화면 조작 (${name})`, async ({ page }) => {
    const info = { supported: true, os: "windows", settings: { enabled: false, admin: false }, session: null as null | Record<string, unknown> };
    const sent: string[] = []; const calls: string[] = [];
    const chat = { id: 41, project_id: 1, provider: "codex", provider_session_id: "s", title: "엑셀 정리", status: "running", busy: 0, model: "gpt-6.2-sol", origin: "user", created_at: "2026-12-25T00:00:00Z", updated_at: "2026-12-25T00:00:00Z" };
    page.on("console", (entry) => { if (entry.type() === "error") console.log("화면 오류", entry.text().slice(0, 500)); });
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url()); const method = route.request().method();
      const body = method === "GET" ? {} : route.request().postDataJSON() ?? {};
      if (pathname.startsWith("/api/system/screen-control")) {
        calls.push(`${method} ${pathname.slice("/api/system/screen-control".length)}`);
        if (method === "PUT") info.settings = body;
        if (pathname.endsWith("/start")) { if (info.settings.admin) return route.fulfill({ status: 400, json: { error: "관리자 권한을 받지 못했습니다. 그 컴퓨터 화면의 확인 창에서 '예'를 눌러야 합니다." } }); info.session = { chatId: body.chatId, expiresAt: "2026-12-25T01:00:00Z", last: "" }; }
        if (pathname.endsWith("/stop")) info.session = null;
        if (pathname.endsWith("/command")) return route.fulfill({ json: { ...(body.text === "저장 눌러" ? { handled: true, did: "'저장(S)'을(를) 눌렀습니다", by: "rule" } : { handled: false }), state: info } });
        return route.fulfill({ json: info });
      }
      if (pathname === "/api/chats/41/messages" && method === "POST") { sent.push(body.text); return route.fulfill({ status: 202, json: { accepted: true, state: "sent" } }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [{ id: 1, name: "문서", path: "/work", active: 1 }] },
        "/api/chats": { chats: [chat] }, "/api/projects/1/chats": { chats: [chat] }, "/api/usage": { usage: [] }, "/api/federation/nodes": { nodes: [] },
        "/api/providers": { providers: [{ id: "codex", label: "Codex", available: true, enabled: true }] },
        "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {} },
        "/api/models/codex": { options: { provider: "codex", models: [], efforts: [] } }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
        "/api/chats/41/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "준비됐습니다.", createdAt: "2026-12-25T00:00:00Z" }], hasMore: false },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    await page.getByRole("button", { name: /^화면 조작/ }).first().click();
    const card = page.locator(".screen-control-card");
    await expect(card.getByRole("switch", { name: "관리자 권한으로 조작" })).toBeDisabled();
    await card.getByRole("switch", { name: "화면 조작 허용" }).click();
    await expect(card.getByRole("switch", { name: "화면 조작 허용" })).toBeChecked();
    await page.screenshot({ path: `artifacts/398-screen-settings-${name}.png` });

    await page.goto("/?project=1&chat=41");
    await expect(page.getByText("준비됐습니다.")).toBeVisible();
    const menu = page.getByRole("button", { name: "채팅 메뉴" });
    await menu.click();
    await page.getByRole("button", { name: "화면 조작 시작" }).click();
    const bar = page.locator(".screen-control-bar.active");
    await expect(bar).toBeVisible();
    await bar.getByLabel("화면에 바로 시키기").fill("저장 눌러");
    await bar.getByRole("button", { name: "실행" }).click();
    await expect(bar.getByText("'저장(S)'을(를) 눌렀습니다")).toBeVisible();
    expect(sent).toEqual([]);
    await page.screenshot({ path: `artifacts/398-screen-chat-${name}.png` });
    expect(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await bar.getByLabel("화면에 바로 시키기").fill("표에서 가장 큰 값을 찾아줘");
    await bar.getByRole("button", { name: "실행" }).click();
    await expect(bar.getByText("AI에게 맡겼습니다")).toBeVisible();
    expect(sent).toEqual(["표에서 가장 큰 값을 찾아줘"]);
    await bar.getByRole("button", { name: "멈추기" }).click();
    await expect(bar).toBeHidden();
    // 권한을 받지 못하면 이유를 보여준다.
    info.settings.admin = true;
    await menu.click();
    await page.getByRole("button", { name: "화면 조작 시작" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "관리자 권한을 받지 못했습니다" })).toBeVisible();
    expect(calls).toContain("POST /stop");
  });
}
