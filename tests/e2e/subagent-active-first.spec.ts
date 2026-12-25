import { expect, test } from "@playwright/test";

// 끝난 자동 서브에이전트 30개 뒤에 작업 중인 위임이 있는 목록을 흉내 낸다(#223).
for (const [name, viewport] of [["desktop", { width: 1423, height: 726 }], ["mobile", { width: 390, height: 844 }]] as const) {
  test(`작업 중인 서브 에이전트를 종류와 관계없이 맨 위에 모은다(${name})`, async ({ page }) => {
    const native = (index: number, status: string) => ({ id: `n${index}`, provider: "claude", kind: "agent", parentSessionId: "s", sessionId: null, role: "Explore", title: `끝난 코드 조사 ${index} · 서버와 화면의 상태 표시 비교`, description: null, model: null, depth: 1, status, startedAt: null, updatedAt: "2026-12-25T07:00:00.000Z", hasTranscript: false });
    const base = { source_chat_id: 146, depth: 0, error: null, completed_at: null, created_at: "2026-12-25 07:00:00", updated_at: "2026-12-25 07:10:00", source_provider: "claude", source_title: "부모", target_native_subagents: [], target_swarm: null, target_model: null, open_question: null, target_status: "running", target_busy: 0, status: "sent" };
    const delegations = [
      { ...base, id: "d1", target_chat_id: 101, target_provider: "codex", target_title: "끝난 검토", prompt: "검토", status: "completed", completed_at: "2026-12-25 07:05:00" },
      { ...base, id: "d2", target_chat_id: 102, target_provider: "antigravity", target_title: "이력서 형식 분석", prompt: "분석", target_busy: 1 },
      { ...base, id: "d3", target_chat_id: 103, target_provider: "grok", target_title: "보관 기간 정하기", prompt: "정리", open_question: "며칠 보관할까요?" },
    ];
    const nativeSubagents = [...Array.from({ length: 30 }, (_, index) => native(index + 1, "completed")), { ...native(31, "working"), title: "지금 도는 조사" }];
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "weekly", supportsPermissionMode: false }] },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
        "/api/chats": { chats: [{ id: 146, project_id: 1, provider: "claude", status: "running", title: "이력서 정리", busy: 0 }] },
        "/api/chats/146/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "맡겼습니다." }], hasMore: false },
        "/api/chats/146/subagents": { chatId: 146, nativeSubagents, swarm: null, delegations, discussions: [] },
        "/api/projects/1/agent-delegations": { delegations, nativeWorkingByChatId: {} },
        "/api/projects/1/session-backups": { backups: [] }, "/api/approvals": { approvals: [] },
        "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
        "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      };
      const { pathname } = new URL(route.request().url());
      await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
    });
    await page.setViewportSize(viewport);
    await page.goto("/?chat=146");
    await page.getByRole("button", { name: /서브 에이전트/ }).first().click();
    const manager = page.getByRole("dialog", { name: "서브 에이전트" });
    await expect(manager.locator(".subagent-group-head")).toHaveText(["진행 중3", "자동 서브에이전트 · 스웜30", "WAM 교차 위임1"]);
    const titles = manager.locator(".subagent-item strong");
    await expect(titles.nth(0)).toHaveText("이력서 형식 분석");
    await expect(titles.nth(1)).toContainText("보관 기간 정하기");
    await expect(manager.locator(".subagent-item").nth(2)).toContainText("지금 도는 조사");
    await expect(manager.locator(".subagent-item").first()).toBeInViewport();
    expect(await manager.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/ui-405-active-first-${name}.png` });
    // 종류를 고르면 그 종류의 진행 중 항목만 위에 남는다.
    await manager.getByRole("tab", { name: /자동·스웜/ }).click();
    await expect(manager.locator(".subagent-item").first()).toContainText("지금 도는 조사");
    await expect(manager.locator(".subagent-item")).toHaveCount(31);
  });
}
