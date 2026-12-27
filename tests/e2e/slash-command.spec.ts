import { expect, test } from "@playwright/test";

// 기록에 남지 않는 명령(/status)과 그 뒤의 대화를 실제 API 형태로 흉내 낸다.
for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`창만 여는 슬래시 명령은 전송 중으로 붙박이지 않고 보낸 자리에 남는다(${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const messages: Array<Record<string, unknown>> = [
      { id: "m0", role: "user", kind: "text", content: "빌드가 깨지는 원인을 찾아 주세요", createdAt: "2026-12-22T04:00:00.000Z" },
      { id: "m1", role: "assistant", kind: "turn_end", content: "의존성 버전이 어긋나 있어 맞췄습니다.", createdAt: "2026-12-22T04:01:00.000Z" },
    ];
    let socket: { send(data: string): void } | undefined;
    await page.routeWebSocket("**/ws", (ws) => { socket = ws; });
    const command = (provider: string, value: string, description: string) => ({ id: `${provider}:command:${value}`, provider, kind: "commands", name: `/${value}`, label: `/${value}`, description, status: "active", scope: "builtin", source: "CLI", command: `/${value}`, template: `/${value}` });
    await page.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/chats/146/messages" && route.request().method() === "POST") {
        await route.fulfill({ json: { command: { id: "c1", state: "accepted" } } });
        return;
      }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "antigravity", label: "Antigravity", usageWindowId: "weekly", supportsPermissionMode: false }] },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
        "/api/chats": { chats: [{ id: 146, project_id: 1, provider: "antigravity", status: "running", title: "빌드 오류 수정", busy: 0 }] },
        "/api/chats/146/messages": { messages, hasMore: false },
        "/api/chats/146/subagents": { chatId: 146, nativeSubagents: [], swarm: null, delegations: [], discussions: [] },
        "/api/tools/catalog": { items: [command("antigravity", "usage", "모델 사용량 한도를 봅니다."), command("codex", "usage", "다른 공급자 명령")] },
        "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {} },
        "/api/projects/1/session-backups": { backups: [] }, "/api/approvals": { approvals: [] },
        "/api/models/antigravity": { options: { provider: "antigravity", models: [], efforts: [] } },
        "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      };
      await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
    });
    await page.goto("/?project=1&chat=146");
    const input = page.locator(".composer textarea, textarea").first();
    await input.fill("/usa");
    await expect(page.getByText("모델 사용량 한도를 봅니다.")).toBeVisible();
    await expect(page.getByText("다른 공급자 명령")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`slash-${name}-menu.png`) });
    await input.fill("/usage ");
    await page.getByRole("button", { name: "전송", exact: true }).click();
    await expect(page.locator(".message.user").last()).toContainText("명령 전송됨 · 결과는 터미널 모드에서 확인");
    // 서버가 작업 중을 풀고, 뒤이은 대화가 기록되면 명령은 그 위에 남아야 한다.
    socket?.send(JSON.stringify({ type: "chat_busy", payload: { chatId: 146, busy: false } }));
    messages.push({ id: "m2", role: "user", kind: "text", content: "이어서 테스트도 돌려 주세요", createdAt: new Date(Date.now() + 5_000).toISOString() });
    socket?.send(JSON.stringify({ type: "history_updated", payload: { chatId: 146 } }));
    await expect(page.locator(".message.user").last()).toContainText("이어서 테스트도 돌려 주세요", { timeout: 15_000 });
    await expect(page.locator(".message.user").nth(1)).toContainText("/usage");
    await page.screenshot({ path: test.info().outputPath(`slash-${name}.png`) });
  });
}
