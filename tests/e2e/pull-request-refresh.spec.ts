import { expect, test } from "@playwright/test";

test("PR 자동 새로고침의 늦은 응답이 그사이 연 다른 PR 화면을 되돌리지 않는다(#110)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  const pull = (number: number) => ({ number, title: `PR ${number} 제목`, state: "OPEN", url: "https://github.com/o/r", headRefName: "b", baseRefName: "main", author: { login: "a" }, comments: [] });
  let release: (() => void) | undefined;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] }, "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
      "/api/chats": { chats: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null },
      "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      "/api/projects/1/github": { repository: { nameWithOwner: "o/r", url: "https://github.com/o/r" }, issues: [{ number: 5, title: "이슈", state: "OPEN", author: { login: "a" } }], pullRequests: [pull(10), pull(11)] },
      "/api/projects/1/github/pr/10": { pullRequest: pull(10) }, "/api/projects/1/github/pr/11": { pullRequest: pull(11) },
    };
    if (url.pathname.endsWith("/pr/10") && url.searchParams.get("refresh")) await new Promise<void>((resolve) => { release = resolve; });
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} }).catch(() => undefined);
  });
  await page.goto("/?project=1&view=git");
  await page.getByRole("button", { name: "GitHub", exact: true }).first().click();
  await page.getByRole("button", { name: "깃허브", exact: true }).click();
  await page.locator(".git-subtabs").getByRole("button", { name: "PR", exact: true }).click();
  await page.locator(".github-list button", { hasText: "#10" }).click();
  await expect(page.locator(".github-detail h3").first()).toContainText("PR 10 제목");
  await page.clock.runFor(15_500);
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.locator(".github-list button", { hasText: "#11" }).click();
  await expect(page.locator(".github-detail h3").first()).toContainText("PR 11 제목");
  const late = page.waitForResponse((response) => response.url().includes("/pr/10"));
  release!();
  await late;
  await page.clock.runFor(500);
  await expect(page.locator(".github-detail h3").first()).toContainText("PR 11 제목");
});
