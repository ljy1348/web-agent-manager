import { expect, test } from "@playwright/test";

// 답변은 끝났지만 뒤에서 서브 에이전트와 명령이 도는 채팅을 실제 API 형태로 흉내 낸다.
for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`뒤에서 작업이 도는 채팅을 대기중과 구분해 보여준다(${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    let running = true;
    const chat = (id: number, provider: string, title: string, busy = 0) => ({ id, project_id: 1, provider, status: "running", title, busy });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [["claude", "Claude"], ["codex", "Codex"], ["antigravity", "Antigravity"]].map(([id, label]) => ({ id, label, usageWindowId: "weekly", supportsPermissionMode: false })) },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
        "/api/chats": { chats: [chat(146, "claude", "결제 화면 오류 수정"), chat(147, "codex", "알림 설정 화면 정리"), chat(148, "antigravity", "빌드 시간 줄이기", 1), chat(149, "codex", "문서 오탈자 정리")] },
        "/api/chats/146/messages": { messages: [
          { id: "m0", role: "user", kind: "text", content: "결제 화면 오류를 고치고 테스트까지 돌려 주세요", createdAt: "2026-12-22T04:00:00.000Z" },
          { id: "m1", role: "assistant", kind: "turn_end", content: "오류를 고쳤습니다. 전체 테스트와 코드 리뷰를 돌려 두었고, 결과가 나오면 정리하겠습니다.", createdAt: "2026-12-22T04:01:00.000Z" },
        ], hasMore: false },
        "/api/chats/146/subagents": { chatId: 146, nativeSubagents: [], swarm: null, delegations: [], discussions: [] },
        "/api/projects/1/agent-delegations": running
          ? { delegations: [], nativeWorkingByChatId: { 146: 1, 147: 2, 148: 1 }, backgroundCommandsByChatId: { 146: 1 } }
          : { delegations: [], nativeWorkingByChatId: {}, backgroundCommandsByChatId: {} },
        "/api/projects/1/session-backups": { backups: [] }, "/api/approvals": { approvals: [] },
        "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
        "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      };
      const pathname = new URL(route.request().url()).pathname;
      await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
    });
    await page.goto("/?project=1&chat=146");
    if (name === "desktop") {
      await expect(page.locator(".busy-indicator.background")).toHaveText("답변은 끝났고 뒤에서 작업중 · 서브 에이전트 1개 · 명령 1개");
      const chip = (title: string) => page.locator(".chat-item", { hasText: title }).locator(".activity-chip").first();
      await expect(chip("결제 화면 오류 수정")).toHaveText("뒤에서 작업중 2");
      await expect(chip("알림 설정 화면 정리")).toHaveText("뒤에서 작업중 2");
      await expect(chip("빌드 시간 줄이기")).toHaveText("작업중");
      await expect(chip("문서 오탈자 정리")).toHaveText("대기중");
      await expect(page.locator(".active-chat-dot.background")).toHaveCount(2);
    } else {
      await expect(page.locator(".model-bar-summary .activity-text")).toHaveText("뒤에서 작업중 2");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await page.screenshot({ path: test.info().outputPath(`background-${name}.png`) });
    running = false;
    await page.reload();
    await expect(page.locator(name === "desktop" ? ".chat-item.active .activity-chip" : ".model-bar-summary .activity-text").first()).toHaveText("대기중");
    await expect(page.locator(".busy-indicator.background")).toHaveCount(0);
  });
}
