import { expect, test } from "@playwright/test";

// 한도 글이 길어도 머리글의 단추를 덮지 않는지 확인한다(#321).
for (const [name, resetAt, width] of [["CLI 문구", "3:30pm (Asia/Seoul) · 2h 2m of 5h", 390], ["읽지 못한 긴 글", "다음 결제 주기가 시작되는 날의 오전 아홉 시 무렵부터 차례로", 390], ["좁은 화면", "다음 결제 주기가 시작되는 날의 오전 아홉 시 무렵부터 차례로", 320], ["넓은 화면", "다음 결제 주기가 시작되는 날의 오전 아홉 시 무렵부터 차례로", 1100]] as const) {
  test(`머리글의 한도가 단추와 겹치지 않는다: ${name}`, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-12-29T03:33:00Z"));
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", (route) => {
      const windows = [{ id: "session", label: "Current session", usedPercent: 9, remainingPercent: 91, resetAt }];
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session", supportsPermissionMode: false }] },
        "/api/projects": { projects: [{ id: 1, name: "order-api", path: "/workspace/order-api" }] },
        "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", busy: 1, model: "Opus 5.6", account_id: 1, title: "아주 긴 제목이 붙은 주문 API 채팅에서 결제 오류 찾기" }] },
        "/api/chats/1/messages": { messages: [] }, "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
        "/api/approvals": { approvals: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
        "/api/usage": { usage: [{ provider: "claude", account_id: 1, monitor_status: "ready", data_status: "fresh", used_percent: 9, reset_at: resetAt, details_json: JSON.stringify({ windows }) }] },
      };
      const { pathname } = new URL(route.request().url()); return route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
    });
    await page.setViewportSize({ width, height: 800 }); await page.goto("/?chat=1");
    const usage = page.locator(".workspace-head .summary-usage"); await expect(usage).toContainText("한도 9%");
    if (name === "CLI 문구") await expect(usage).toHaveText("한도 9% · 2h 57m");
    const [left, right] = await Promise.all([usage.boundingBox(), page.locator(".workspace-head-actions").boundingBox()]);
    const apart = left!.x + left!.width <= right!.x + 1 || left!.y >= right!.y + right!.height - 1;
    expect(apart).toBe(true);
    // 상태·모델·한도의 글자 높이가 어긋나지 않는다(#368).
    const model = (await page.locator(".workspace-head .summary-model").boundingBox())!;
    expect(Math.abs(model.y + model.height - left!.y - left!.height)).toBeLessThanOrEqual(0.5);
    await page.screenshot({ path: `artifacts/321-chat-head-${width}-${name === "CLI 문구" ? "cli" : "long"}.png`, clip: { x: 0, y: 0, width, height: 200 } });
  });
}
