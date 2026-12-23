import { expect, test } from "@playwright/test";

// 메시지마다 붙던 분기·되감기 버튼은 ⋯로 접히고, Git 문구는 제목 옆을 여러 줄로 차지하지 않는다(#122·#123).
const turns = ["gd", "ㅎㅇ", "컴퓨터에 램을 추가하려는데 어떤 제품을 사야 하는지 보드와 지금 램을 확인해서 추천해 줘", "그럼 지금 램은 그대로 두는 게 나아?"];
const messages = turns.flatMap((text, index) => [
  { id: `u${index}`, role: "user", kind: "message", content: text, turnId: `t${index}`, createdAt: `2026-12-23T00:0${index}:00.000Z` },
  { id: `a${index}`, role: "assistant", kind: "message", content: "확인했어요. 지금 구성으로도 충분하니 먼저 써 보고 결정해도 됩니다.", turnId: `t${index}`, createdAt: `2026-12-23T00:0${index}:30.000Z` },
]);

for (const [name, viewport] of Object.entries({ mobile: { width: 360, height: 700 }, desktop: { width: 1280, height: 800 } })) {
  test(`${name}: 분기·되감기는 접혀 있고 Git 오류는 한 줄이다`, async ({ page }) => {
    let gitError = "fatal: not a git repository (or any of the parent directories): .git";
    await page.setViewportSize(viewport);
    await page.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/projects/1/git/workspace") return route.fulfill({ status: 400, json: { error: gitError } });
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false, supportsTurnFork: true, supportsTurnRewind: true }] },
        "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
        "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "codex", status: "running", title: "컴퓨터에서 32기가 램을 추가해서 64기가로", provider_session_id: "s-1", interactive_transport: "app_server", transport_cohort: "app-server-only", model: "gpt-6.1-sol high", updated_at: "2026-12-23T00:00:00.000Z" }] },
        "/api/chats/11/messages": { messages, hasMore: false },
        "/api/models/codex": { options: { provider: "codex", models: [], efforts: [] } },
        "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?tab=chat");
    await expect(page.locator(".message.user")).toHaveCount(turns.length);
    await expect(page.getByText("not a git repository")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "되감기" })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`${name}-closed.png`) });

    const target = page.locator(".message.user").last();
    await target.locator(".message-turn-menu > summary").click();
    await expect(page.getByRole("button", { name: "되감기" })).toHaveCount(1);
    await expect(target.getByRole("button", { name: "이 턴까지 분기" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`${name}-open.png`) });

    gitError = "fatal: detected dubious ownership in repository at '/workspace/sample/very/long/path/that/does/not/fit'";
    await page.reload();
    // Git 오류는 상세 정보의 브랜치 자리에 나온다. 휴대폰에서는 상태를 눌러 연다.
    if (name === "mobile") await page.locator(".workspace-status").click();
    const error = page.locator(".git-branch-error").first();
    await expect(error).toHaveAttribute("title", gitError);
    expect((await error.boundingBox())!.height).toBeLessThan(30);
    await page.screenshot({ path: test.info().outputPath(`${name}-error.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}
