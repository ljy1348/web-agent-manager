import { expect, test } from "@playwright/test";

const base = { project_id: 1, project_name: "샘플 프로젝트", provider: "claude", busy: 0, external_busy: 0, rate_limit_waiting: 0, origin: "user", status: "stopped", created_at: "2026-12-01T00:00:00.000Z" };
const all = Array.from({ length: 250 }, (_, index) => ({ ...base, id: 250 - index, title: `지난 작업 ${String(250 - index).padStart(3, "0")} 로그인 흐름 점검과 회귀 테스트 보강`, updated_at: new Date(Date.UTC(2026, 11, 24) - index * 3_600_000).toISOString() }));

for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`채팅 목록은 최근 것부터 받고 끝까지 내리면 이어서 받는다(${name}, #199)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const limits: number[] = [];
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url()); const query = url.searchParams;
      const single = /^\/api\/chats\/(\d+)$/.exec(url.pathname);
      if (url.pathname === "/api/chats" && query.get("projectId")) {
        const limit = Number(query.get("limit")); limits.push(limit); const include = (query.get("include") ?? "").split(",").map(Number);
        return route.fulfill({ json: { chats: all.filter((chat, index) => index < limit || include.includes(chat.id)), total: all.length } });
      }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat", last_project_id: 1, last_chat_id: 3 }, csrfToken: "t" },
        "/api/providers": { providers: [{ id: "claude", displayLabel: "Claude", enabled: true }] }, "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
        "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null },
      };
      if (single) return route.fulfill({ json: { chat: all.find((chat) => chat.id === Number(single[1])) } });
      if (url.pathname.endsWith("/messages")) return route.fulfill({ json: { messages: [], hasMore: false } });
      await route.fulfill({ json: responses[url.pathname] ?? {} });
    });
    // 오래된 채팅을 주소로 열어도 목록에 함께 나온다.
    await page.goto("/?chat=3");
    if (name === "mobile") await page.getByRole("button", { name: "메뉴 열기" }).click();
    const rows = page.locator(".chat-item:visible");
    await expect(rows).toHaveCount(101);
    await expect(page.locator(".chat-group-count:visible")).toHaveText("250");
    await expect(rows.last()).toContainText("지난 작업 003");
    const more = page.getByRole("button", { name: /이전 채팅 .*개 더 보기/ });
    await expect(more.filter({ visible: true })).toHaveText("이전 채팅 149개 더 보기");
    await more.filter({ visible: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/ui-381-chat-paging-${name}.png` });
    await expect(rows).toHaveCount(201);
    await rows.last().scrollIntoViewIfNeeded();
    await expect(rows).toHaveCount(250);
    await expect(more.filter({ visible: true })).toHaveCount(0);
    expect([...new Set(limits)]).toEqual([100, 200, 300]);
  });
}
