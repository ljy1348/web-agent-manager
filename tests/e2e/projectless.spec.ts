import { expect, test } from "@playwright/test";

// 데스크톱 앱에서 프로젝트 없이 시작한 대화 여러 개가 폴더별로 흩어지지 않고 한 묶음으로 보이는지 확인한다(#260).
for (const [name, viewport] of [["desktop", { width: 1423, height: 726 }], ["mobile", { width: 390, height: 844 }]] as const) {
  test(`프로젝트 없는 대화를 한 묶음으로 보여주고 삭제할 때 폴더가 남는다고 알린다(${name})`, async ({ page }) => {
    const folder = (index: number) => index % 2 ? `C:\\Users\\me\\Documents\\Codex\\2026-12-${10 + index}\\new-chat-${index}` : `C:\\Users\\me\\AppData\\Local\\Claude-Data\\claude_x\\scratch-workspaces\\a\\b\\scratch-2026-12-${10 + index}-1b9ecc`;
    const titles = ["엑셀 매출표에서 월별 합계를 뽑고 전년 대비 증감률까지 정리해 줘", "여행 일정 짜기", "PDF 세 개를 하나로 합치는 스크립트"];
    const chats = Array.from({ length: 12 }, (_, index) => ({ id: 501 + index, project_id: 9, provider: index % 2 ? "codex" : "claude", status: "stopped", title: titles[index % 3], busy: 0, worktree_path: folder(index), git_branch: null, updated_at: "2026-12-22 04:00:00" }));
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === "/api/chats" && searchParams.get("scope") === "active") return route.fulfill({ json: { chats: [] } });
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "weekly" }, { id: "codex", label: "Codex", usageWindowId: "weekly" }] },
        "/api/projects": { projects: [{ id: 9, name: "프로젝트 없음", path: "C:\\Users\\me\\Projects\\wam-no-project", projectless: 1 }] },
        "/api/chats": { chats }, "/api/chats/501/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "월별 합계를 정리했습니다." }], hasMore: false },
        "/api/projects/9/session-backups": { backups: [] }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      };
      await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
    });
    await page.setViewportSize(viewport);
    await page.goto("/?chat=501");
    if (name === "mobile") await page.getByRole("button", { name: "메뉴 열기" }).first().click();
    const heads = page.locator(".chat-group-head:visible").filter({ hasNotText: "실행 중" });
    await expect(heads).toHaveCount(1);
    await expect(heads).toContainText("프로젝트 없는 채팅");
    await expect(heads).toContainText("12");
    await expect(page.getByText("워크트리")).toHaveCount(0);
    // 아무것도 고르지 않은 항목과 이름이 겹치지 않고, 내부용 폴더 경로도 보이지 않는다.
    await expect(page.locator("select:visible").first().locator("option")).toHaveText(["프로젝트 선택", "프로젝트 없음"]);
    await page.screenshot({ path: `artifacts/ui-260-projectless-${name}.png` });
    let message = "";
    page.once("dialog", (dialog) => { message = dialog.message(); void dialog.dismiss(); });
    await page.locator(".session-actions:visible").getByRole("button", { name: "삭제", exact: true }).click();
    expect(message).toContain("작업 폴더와 파일은 그대로 남습니다");
    expect(message).not.toContain("함께 정리");
  });
}
