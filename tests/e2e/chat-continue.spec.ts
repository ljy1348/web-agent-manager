import { expect, test } from "@playwright/test";

// 하던 채팅을 다른 계정·공급자의 새 채팅으로 이어받는 창과, 새 채팅으로 옮겨 가는 동작을 확인한다(#127).
const accounts = [
  { id: 1, provider: "claude", label: "기본 Claude 계정", is_default: 1 }, { id: 5, provider: "claude", label: "회사", is_default: 0 }, { id: 2, provider: "codex", label: "기본 Codex 계정", is_default: 1 },
];
const chat = (id: number, provider: string, accountId: number, title: string) => ({ id, project_id: 1, provider, account_id: accountId, status: "running", busy: 0, title, provider_session_id: `s-${id}`, updated_at: "2026-12-23T00:00:00.000Z" });

for (const [name, viewport] of Object.entries({ mobile: { width: 360, height: 700 }, desktop: { width: 1280, height: 800 } })) {
  test(`${name}: 다른 계정을 골라 이어받으면 새 채팅이 열린다`, async ({ page }) => {
    const chats = [chat(11, "claude", 1, "결제 화면 오류 고치기")];
    let sent: unknown = null;
    let outdated = true;
    await page.setViewportSize(viewport);
    await page.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/chats/11/continue") {
        if (outdated) return route.fulfill({ status: 404, json: { error: "Not Found" } });
        sent = route.request().postDataJSON();
        const created = chat(12, "claude", 5, "결제 화면 오류 고치기 (이어서)");
        chats.unshift(created);
        return route.fulfill({ status: 201, json: { chat: created } });
      }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", enabled: true, usageWindowId: "session" }, { id: "codex", label: "Codex", enabled: true, usageWindowId: "weekly" }] },
        "/api/agent-accounts": { accounts },
        "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
        "/api/chats": { chats },
        "/api/chats/11/messages": { messages: [{ id: "u", role: "user", kind: "text", content: "결제 화면 오류 고쳐줘", createdAt: "2026-12-23T00:00:00.000Z" }], hasMore: false },
        "/api/chats/12/messages": { messages: [{ id: "c", role: "user", kind: "text", content: "[WAM 이어하기] 채팅 #11(Claude)에서 하던 작업을 이 채팅에서 이어받습니다.\n\n[첨부: .web-agent-manager-uploads/12/continued-from-11.md]\n\n이어서 할 일: 테스트까지 끝내줘", createdAt: "2026-12-23T00:01:00.000Z" }], hasMore: false },
        "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
        "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?tab=chat");
    await expect(page.getByText("결제 화면 오류 고쳐줘")).toBeVisible();
    await page.getByText("자세히", { exact: false }).first().click();
    await page.getByRole("button", { name: "다른 계정·공급자로 이어하기" }).click();
    const dialog = page.getByRole("dialog", { name: "채팅 이어하기" });
    // 지금 쓰는 계정이 아닌 계정이 먼저 골라져 있다.
    await expect(dialog.getByLabel("이어서 할 계정")).toHaveValue("claude:5");
    await dialog.getByLabel("이어서 할 일 (선택)").fill("테스트까지 끝내줘");
    await page.screenshot({ path: test.info().outputPath(`${name}-dialog.png`) });
    await dialog.getByRole("button", { name: "이어하기", exact: true }).click();
    await expect(dialog.getByText("새 버전으로 업데이트")).toBeVisible();
    outdated = false;
    await dialog.getByRole("button", { name: "이어하기", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(sent).toEqual({ provider: "claude", accountId: 5, instruction: "테스트까지 끝내줘" });
    await expect(page.getByText("채팅 #11에서 이어받음")).toBeVisible();
    await expect(page.locator(".title-text")).toHaveText("결제 화면 오류 고치기 (이어서)");
    await page.screenshot({ path: test.info().outputPath(`${name}-continued.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}
