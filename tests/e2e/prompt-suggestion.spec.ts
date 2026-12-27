import { expect, test, type WebSocketRoute } from "@playwright/test";

const SUGGESTION = "환불 화면도 같은 방식으로 고치고, 결제 테스트 파일에 이어서 확인용 테스트를 추가해줘";

// CLI가 제안한 다음 문장을 빈 입력창에 옅게 보여주고, 그대로 보낼 수 있는지 확인한다(#228).
// 다른 프로젝트에서 뒤에서 일하는 채팅이 대기중으로 보이지 않는지도 함께 본다(#229).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`미리 제안과 다른 프로젝트의 작업 상태 (${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const sent: string[] = [];
    let socket: WebSocketRoute | null = null;
    const chat = { id: 1, project_id: 1, project_name: "shop-web", provider: "claude", status: "running", title: "결제가 두 번 되는 문제", busy: 0, working_subagents: 0 };
    const elsewhere = [
      { id: 21, project_id: 2, project_name: "mobile-app", provider: "codex", status: "running", title: "알림 설정 화면을 새 디자인으로 바꾸고 접근성까지 점검", busy: 0, working_subagents: 2 },
      { id: 22, project_id: 2, project_name: "mobile-app", provider: "antigravity", status: "running", title: "문서 정리", busy: 0, working_subagents: 0 },
    ];
    await page.routeWebSocket("**/ws", (route) => { socket = route; });
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() === "POST" && /^\/api\/chats\/1\//.test(url.pathname)) {
        const body = route.request().postDataJSON() ?? {};
        if (typeof body.prompt === "string" || typeof body.text === "string") sent.push(body.prompt ?? body.text);
        return route.fulfill({ status: 202, json: { accepted: true } });
      }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [["claude", "Claude"], ["codex", "Codex"], ["antigravity", "Antigravity"]].map(([id, label]) => ({ id, label, usageWindowId: "weekly", supportsPermissionMode: false })) },
        "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }, { id: 2, name: "mobile-app", path: "/workspace/mobile-app" }] },
        "/api/chats": { chats: url.searchParams.get("scope") === "active" ? [chat, ...elsewhere] : [chat] },
        "/api/chats/1/messages": { messages: [
          { id: "m1", role: "user", kind: "text", content: "결제가 두 번 됩니다. 고쳐 주세요.", createdAt: "2026-12-25T04:00:00.000Z" },
          { id: "m2", role: "assistant", kind: "turn_end", content: "버튼을 두 번 누르면 요청이 겹쳤습니다. 한 번만 보내도록 고치고 테스트를 추가했습니다.", createdAt: "2026-12-25T04:03:00.000Z" },
        ], hasMore: false, promptSuggestion: SUGGESTION },
        "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {} },
        "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/approvals": { approvals: [] },
        "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      };
      await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
    });
    await page.goto("/?project=1&chat=1");
    const input = page.locator(".composer textarea");
    const send = page.getByRole("button", { name: "전송", exact: true });
    await expect(input).toHaveAttribute("placeholder", SUGGESTION);
    await expect(input).toHaveValue("");
    await expect(send).toBeEnabled();
    await page.screenshot({ path: `artifacts/ui-suggestion-${name}.png` });
    if (name === "desktop") {
      await expect(page.locator(".active-chats-group .active-chat-dot.background")).toHaveCount(1);
      // Tab은 제안을 입력창에 옮겨 고칠 수 있게 한다.
      await input.focus();
      await input.press("Tab");
      await expect(input).toHaveValue(SUGGESTION);
      await input.fill("");
    }
    // 직접 쓴 글이 있으면 제안이 아니라 그 글이 간다.
    await input.fill("직접 쓴 글");
    await Promise.all([page.waitForResponse((response) => response.request().method() === "POST" && /\/chats\/1\//.test(response.url())), send.click()]);
    await expect.poll(() => sent).toEqual(["직접 쓴 글"]);
    await expect(input).not.toHaveAttribute("placeholder", SUGGESTION);
    // 답변하는 동안에는 숨기고, 끝나면 새 제안을 보여준다.
    socket!.send(JSON.stringify({ type: "chat_busy", payload: { chatId: 1, busy: false } }));
    socket!.send(JSON.stringify({ type: "chat_prompt_suggestion", payload: { chatId: 1, suggestion: SUGGESTION } }));
    await expect(input).toHaveAttribute("placeholder", SUGGESTION);
    await send.click();
    await expect.poll(() => sent).toEqual(["직접 쓴 글", SUGGESTION]);
    socket!.send(JSON.stringify({ type: "chat_prompt_suggestion", payload: { chatId: 1, suggestion: null } }));
    await expect(input).not.toHaveAttribute("placeholder", SUGGESTION);
    await expect(send).toBeDisabled();

    await page.goto("/?tab=overview");
    const row = page.locator(".dash-now-row", { hasText: "알림 설정 화면을" });
    await expect(row).toContainText("뒤에서 작업중 2");
    await expect(page.locator(".dash-now-row", { hasText: "문서 정리" })).toHaveCount(0);
    await page.screenshot({ path: `artifacts/ui-background-dashboard-${name}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
