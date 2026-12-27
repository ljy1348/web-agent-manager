import { expect, test } from "@playwright/test";

// 예약에서 요일과 간격을 골라 저장하고, 저장한 예약을 다시 열면 같은 값이 나온다(#161).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`매주와 간격 예약 (${name})`, async ({ page }) => {
    const saved: Array<Record<string, unknown>> = [];
    const base = { project_id: 1, project_name: "shop-web", mode: "new_chat", provider: "claude", prompt: "밤사이 바뀐 내용을 확인하고 정리해줘.", timezone: "Asia/Seoul", enabled: 1, last_status: "success" };
    const schedules = [
      { ...base, id: 1, name: "평일 점검", daily_time: "09:00", weekdays: "1,2,3,4,5" }, { ...base, id: 2, name: "리뷰 확인", daily_time: "00:00", interval_minutes: 120, next_run_at: "2026-12-24T02:00:00.000Z" },
      { ...base, id: 3, name: "매일 정리", daily_time: "18:00" }, { ...base, id: 4, name: "출시 확인", daily_time: "10:00", run_date: "2026-12-31" },
    ];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.startsWith("/api/prompt-schedules") && route.request().method() !== "GET") { saved.push(route.request().postDataJSON()); return route.fulfill({ status: 201, json: { schedule: {} } }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/prompt-schedules": { schedules },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour" }] }, "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /예약/ }).first().click();
    await expect(page.getByText("매주 월·화·수·목·금 09:00")).toBeVisible();
    await expect(page.getByText("2시간마다")).toBeVisible();
    await expect(page.getByText("매일 18:00")).toBeVisible();
    await expect(page.getByText("2026-12-31 10:00 1회")).toBeVisible();

    await page.getByLabel("일정 이름").fill("주간 정리");
    await page.getByLabel("입력할 문구").fill("이번 주 작업을 정리해줘.");
    await page.getByLabel("반복").selectOption("weekly");
    for (const day of ["월요일", "화요일", "수요일", "목요일"]) await page.getByRole("button", { name: day }).click();
    await page.getByLabel("실행 시각").fill("17:30");
    await page.getByLabel("반복").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/343-schedule-weekly-${name}.png` });
    // 요일을 모두 빼면 저장할 수 없다.
    await page.getByRole("button", { name: "금요일" }).click();
    await expect(page.getByRole("button", { name: "일정 추가", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "금요일" }).click();
    await page.getByRole("button", { name: "일정 추가", exact: true }).click();
    await expect.poll(() => saved.length).toBe(1);
    expect(saved[0]).toMatchObject({ weekdays: [5], intervalMinutes: null, runDate: null, dailyTime: "17:30" });

    // 간격 예약을 열면 2시간으로 나오고, 30분으로 바꿔 저장한다.
    await page.locator(".schedule-card", { hasText: "리뷰 확인" }).getByRole("button", { name: "수정" }).click();
    await expect(page.getByLabel("반복")).toHaveValue("interval");
    await expect(page.getByLabel("간격", { exact: true })).toHaveValue("2");
    await expect(page.getByLabel("단위")).toHaveValue("60");
    await page.getByLabel("간격", { exact: true }).fill("30");
    await page.getByLabel("단위").selectOption("1");
    await page.screenshot({ path: `artifacts/343-schedule-interval-${name}.png` });
    await page.getByRole("button", { name: "수정 저장" }).click();
    await expect.poll(() => saved.length).toBe(2);
    expect(saved[1]).toMatchObject({ weekdays: null, intervalMinutes: 30, runDate: null });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
