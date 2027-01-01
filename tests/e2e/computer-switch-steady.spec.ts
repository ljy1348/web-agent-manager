import { expect, test, type Page } from "@playwright/test";

// 다른 컴퓨터의 채팅을 열어도 옆 목록과 한도가 사라졌다 나타나지 않는지 프레임마다 확인한다(#324).
const chatsOf = (mac: boolean) => Array.from({ length: 14 }, (_, index) => ({
  id: index + 1, project_id: mac ? 5 : 1, project_name: mac ? "ios-app" : "shop-web", provider: index % 2 ? "codex" : "claude", account_id: 1, status: "running", busy: index < 4 ? 1 : 0,
  title: `${mac ? "맥" : "메인"} 채팅 ${index + 1} 결제 오류를 찾아 고치고 시험까지 돌리는 긴 제목`, updated_at: `2026-12-29T0${index % 9}:00:00Z`,
}));

async function open(page: Page, width: number): Promise<void> {
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const mac = pathname.startsWith("/api/federation/nodes/mac/api/"); const path = mac ? pathname.replace("/api/federation/nodes/mac", "") : pathname;
    const chats = chatsOf(mac); const one = path.match(/^\/api\/chats\/(\d+)$/); const messages = path.match(/^\/api\/chats\/(\d+)\/messages$/);
    const windows = [{ id: "session", label: "Current session", usedPercent: mac ? 41 : 9, remainingPercent: 50, resetAt: new Date(Date.now() + 7_200_000).toISOString() }];
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/federation/nodes": { nodes: [{ id: "mac", name: "작업용 맥", base_url: "http://tunnel.invalid", tunnel: true }] },
      "/api/projects": { projects: mac ? [{ id: 5, name: "ios-app", path: "/work/ios" }] : [{ id: 1, name: "shop-web", path: "/work/shop" }] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }, { id: "codex", label: "Codex" }] },
      "/api/chats": { chats }, "/api/approvals": { approvals: [] }, "/api/security/deployment": { issues: [] },
      "/api/usage": { usage: [{ provider: "claude", account_id: 1, monitor_status: "ready", data_status: "fresh", used_percent: windows[0].usedPercent, reset_at: windows[0].resetAt, details_json: JSON.stringify({ windows }) }] },
    };
    // 실제 연결처럼 다른 컴퓨터의 답은 늦게 온다.
    await new Promise((resolve) => setTimeout(resolve, mac ? 500 : 200));
    if (one) return route.fulfill({ json: { chat: chats.find((chat) => chat.id === Number(one[1])) } });
    if (messages) return route.fulfill({ json: { messages: [{ id: `m${messages[1]}`, role: "assistant", kind: "text", content: `${mac ? "맥" : "메인"} ${messages[1]}번의 답변` }], hasMore: false } });
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.setViewportSize({ width, height: 800 }); await page.goto("/?chat=1");
  await expect(page.getByText("메인 1번의 답변")).toBeVisible();
  await expect(page.locator(".active-chats-group:visible .active-chat-row")).toHaveCount(28);
}

// 누른 순간부터 답변이 보일 때까지 프레임마다 목록의 줄 수, 스크롤, 한도를 적는다.
async function switchTo(page: Page, name: RegExp, answer: string): Promise<{ rows: number; list: number; moved: number; project: number; frames: number }> {
  // 누를 줄이 화면 밖이면 시험 도구가 누르기 전에 목록을 굴린다. 그것까지 움직인 것으로 세지 않게 먼저 보이게 해 두고 잰다.
  const target = page.locator(".active-chats-group:visible").getByRole("button", { name }); await target.scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    const from = document.querySelector<HTMLElement>("aside.chat-list")!.scrollTop; const seen = { rows: Infinity, list: Infinity, moved: 0, project: 1, frames: 0 }; (window as never as { seen: typeof seen }).seen = seen;
    const look = (): void => {
      const list = document.querySelector<HTMLElement>("aside.chat-list")!; seen.frames += 1;
      seen.rows = Math.min(seen.rows, list?.querySelectorAll(".active-chat-row").length ?? 0); seen.list = Math.min(seen.list, list?.querySelectorAll(".chat-item").length ?? 0);
      seen.moved = Math.max(seen.moved, Math.abs((list?.scrollTop ?? 0) - from)); if (!document.querySelector<HTMLSelectElement>("select[aria-label='작업 프로젝트']")?.value) seen.project = 0;
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await target.click();
  await expect(page.getByText(answer)).toBeVisible(); await page.waitForTimeout(900);
  return page.evaluate(() => (window as never as { seen: { rows: number; list: number; moved: number; project: number; frames: number } }).seen);
}

test("다른 컴퓨터의 채팅을 오가도 옆 목록이 그대로 있다", async ({ page }) => {
  await open(page, 1440);
  await page.locator("aside.chat-list").getByRole("button", { name: /^▾열려 있음|열려 있음/ }).first().scrollIntoViewIfNeeded();
  expect(await page.locator("aside.chat-list").evaluate((list) => { list.scrollTop = 220; return list.scrollTop; })).toBeGreaterThan(100);
  const steps: Array<[RegExp, string]> = [[/^맥 채팅 6 /, "맥 6번의 답변"], [/^메인 채팅 6 /, "메인 6번의 답변"], [/^맥 채팅 7 /, "맥 7번의 답변"]];
  for (const [name, answer] of steps) {
    const seen = await switchTo(page, name, answer); console.log(answer, JSON.stringify(seen));
    expect.soft(seen.rows, answer).toBe(28); expect.soft(seen.list, answer).toBeGreaterThan(0); expect.soft(seen.project, answer).toBe(1); expect.soft(seen.moved, answer).toBeLessThan(120);
  }
});
