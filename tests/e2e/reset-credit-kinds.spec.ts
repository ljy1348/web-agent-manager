import { expect, test } from "@playwright/test";

// 초기화권을 종류별로 보고 골라 쓰는 화면(#352). 종류가 많고 이름이 긴 계정과, 종류를 모르는 옛 버전 값을 함께 둔다.
const windows = [{ id: "session", label: "Current session", usedPercent: 100, remainingPercent: 0, resetAt: "2026-12-31T06:10:00.000Z" }, { id: "weekly_all", label: "Current week (all models)", usedPercent: 69, remainingPercent: 31, resetAt: "2027-01-03T22:00:00.000Z" }, { id: "weekly_fable", label: "Current week (Fable)", usedPercent: 100, remainingPercent: 0, resetAt: "2027-01-03T22:00:00.000Z" }];
const LONG = "Holiday thank-you reset for early annual subscribers (December 2026 – January 2027)";
const kinds = [
  { id: "full", label: "One full limit reset (December 2026)", count: 2, expiresAt: "2027-01-05T07:59:00.000Z" },
  { id: "fable", label: "Fable reset", count: 1, expiresAt: "2027-01-02T07:59:00.000Z", next: { label: "Fable reset (February)", expiresAt: "2027-02-02T07:59:00.000Z" } },
  { id: `other:${LONG}`, label: LONG, count: 12, expiresAt: null },
  { id: "weekly_five_hour", label: null, count: 1, expiresAt: "2027-01-03T22:00:00.000Z", limitOnly: true },
];

for (const [name, width, height] of [["desktop", 1280, 900], ["mobile", 390, 844]] as const) {
  test(`초기화권을 종류별로 보고 골라 쓴다(${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const sent: unknown[] = []; const dialogs: string[] = []; let gone = false;
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/reset-credit/redeem")) {
        sent.push([pathname, route.request().postDataJSON()]);
        return gone ? route.fulfill({ status: 400, json: { error: "고른 Claude 초기화권이 더 없습니다. 다른 초기화권은 쓰지 않았습니다. 목록을 확인하고 다시 골라 주세요." } }) : route.fulfill({ json: { outcome: "reset", credits: sent.length > 1 ? { availableCount: 0, expiresAt: null } : null } });
      }
      const row = (provider: string, accountId: number, credits: object) => ({ provider, account_id: accountId, monitor_status: "ready", data_status: "fresh", used_percent: 43, last_checked_at: "2026-12-31T04:00:00.000Z", details_json: JSON.stringify({ windows, rateLimitResetCredits: credits }) });
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "t" },
        "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "session" }, { id: "claude", label: "Claude", usageWindowId: "session" }] },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] }, "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/system": { latest: null },
        // 받은 개수(16)가 종류별 합(15)보다 많으면 나머지를 숨기지 않는다.
        "/api/usage": { usage: [row("claude", 2, { availableCount: 16, expiresAt: "2027-01-02T07:59:00.000Z", kinds }), row("codex", 1, { availableCount: 1, expiresAt: "2027-01-02T07:59:00.000Z" }), row("claude", 3, { availableCount: 1, expiresAt: null, limitOnly: true })] },
      };
      await route.fulfill({ json: responses[pathname] ?? {} });
    });
    page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.accept(); });
    await page.goto("/?tab=overview");
    const rows = page.locator(".usage-card").filter({ hasText: "Claude" }).first().locator(".usage-reset-kinds li");
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(0)).toContainText("전체 한도 초기화 · 2개채워지는 한도: 5시간·주간 등 모든 한도가장 이른 기한 01월 05일 16:59");
    await expect(rows.nth(1)).toContainText("주간 한도 중 이번 주 Fable로 쓴 만큼");
    await expect(rows.nth(2)).toContainText(`${LONG} · 12개채워지는 한도: 확인할 수 없음`);
    await expect(rows.nth(3)).toContainText("5시간 한도에 걸린 동안만 사용 가능");
    await expect(rows.nth(4)).toHaveText("종류를 확인하지 못한 초기화권 · 1개");
    expect(await page.evaluate(() => [document.documentElement.scrollWidth <= window.innerWidth, [...document.querySelectorAll(".usage-reset-kinds *")].filter((item) => { const box = item.getBoundingClientRect(); return box.right > innerWidth || box.left < 0; }).length])).toEqual([true, 0]);
    await page.locator(".usage-card").filter({ hasText: "Claude" }).first().screenshot({ path: `artifacts/352-reset-kinds-${name}.png` });

    await rows.nth(2).getByRole("button", { name: `${LONG} 사용하기` }).click();
    await expect.poll(() => dialogs.length).toBe(2);
    expect(dialogs[0]).toBe(`Claude ${LONG} 1개를 사용할까요?\n채워지는 한도: 확인할 수 없음\n\n사용한 초기화권은 되돌릴 수 없습니다.`);
    // 남은 수를 확인하지 못했으면 그렇다고 알린다.
    expect(dialogs[1]).toContain("초기화권을 사용했습니다."); expect(dialogs[1]).toContain("남은 초기화권은 아직 확인하지 못했습니다.");
    gone = true;
    await rows.nth(1).getByRole("button").click();
    await expect.poll(() => dialogs.length).toBe(4);
    expect(dialogs[2]).toBe("Claude Fable 사용량 초기화 1개를 사용할까요?\n채워지는 한도: 주간 한도 중 이번 주 Fable로 쓴 만큼\n공급자가 준 이름: Fable reset (February)\n기한: 02월 02일 16:59\n\n사용한 초기화권은 되돌릴 수 없습니다.");
    expect(dialogs[3]).toContain("다른 초기화권은 쓰지 않았습니다");
    // 종류가 없는 옛 버전 값은 전처럼 쓰되 채워지는 한도를 모른다고 알린다.
    await page.locator(".usage-card").filter({ hasText: "Codex" }).getByRole("button", { name: "사용하기" }).click();
    await expect.poll(() => dialogs.length).toBe(6);
    expect(dialogs[4]).toContain("채워지는 한도: 확인할 수 없음");
    // 옛 버전이 저장한 주 1회 초기화는 종류를 밝혀 보내, 그사이 생긴 다른 것이 쓰이지 않게 한다.
    gone = false; await page.locator(".usage-card").filter({ hasText: "Claude" }).nth(1).getByRole("button", { name: "주 1회 5시간 한도 초기화 사용하기" }).click(); await expect.poll(() => dialogs.length).toBe(8);
    expect(dialogs[6]).toContain("채워지는 한도: 5시간 한도"); expect(dialogs[7]).not.toContain("확인하지 못했습니다"); expect(sent.pop()).toEqual(["/api/usage/claude/reset-credit/redeem", { accountId: 3, kind: "weekly_five_hour", confirmed: { label: null, expiresAt: null } }]);
    expect(sent).toEqual([["/api/usage/claude/reset-credit/redeem", { accountId: 2, kind: `other:${LONG}`, confirmed: { label: LONG, expiresAt: null } }], ["/api/usage/claude/reset-credit/redeem", { accountId: 2, kind: "fable", confirmed: kinds[1].next }], ["/api/usage/codex/reset-credit/redeem", { accountId: 1, confirmed: { expiresAt: "2027-01-02T07:59:00.000Z" } }]]);
  });
}
