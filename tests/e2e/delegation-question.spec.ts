import { expect, test, type Page } from "@playwright/test";

const LONG_QUESTION = "설정 화면의 저장 방식이 요구에 없습니다.\n1) 바꿀 때마다 바로 저장\n2) 저장 버튼을 눌러야 저장(추천: 기존 다른 설정 카드와 같음)\n어느 쪽으로 할까요?";

// 부모(#146)가 맡긴 위임 네 건을 실제 목록 API 형태로 돌려준다. 유휴 정리로 닫힌 자식의 질문도 포함한다.
async function mockApi(page: Page) {
  const base = { source_chat_id: 146, depth: 0, error: null, completed_at: null, created_at: "2026-12-22 04:00:00", updated_at: "2026-12-22 04:10:00", source_provider: "claude", source_title: "부모", target_native_subagents: [], target_swarm: null, open_question: null };
  const delegations = [
    { ...base, id: "d1", target_chat_id: 101, prompt: "알림 설정 화면을 정리하고 저장 흐름을 통일해 주세요.", status: "sent", target_provider: "codex", target_title: "알림 설정 화면 정리", target_status: "running", target_busy: 0, target_model: "gpt-6.1-sol high", open_question: LONG_QUESTION },
    { ...base, id: "d2", target_chat_id: 102, prompt: "로그 보관 기간을 정해 주세요.", status: "sent", target_provider: "grok", target_title: "로그 보관 정책", target_status: "stopped", target_busy: 0, target_model: null, open_question: "며칠 보관할까요?" },
    { ...base, id: "d3", target_chat_id: 103, prompt: "[WAM 토론 1라운드 · 독립 의견] 캐시 계층을 둘지 검토", status: "completed", completed_at: "2026-12-22 04:09:00", target_provider: "claude", target_title: "캐시 계층 토론", target_status: "running", target_busy: 0, target_model: "claude-opus-5-6" },
    { ...base, id: "d4", target_chat_id: 104, prompt: "테스트를 보강해 주세요.", status: "sent", target_provider: "codex", target_title: "테스트 보강", target_status: "running", target_busy: 1, target_model: null },
  ];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 146, project_id: 1, provider: "claude", status: "running", title: "설정 화면 개편", busy: 0 }] },
      "/api/chats/146/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "하위 작업을 맡겼습니다." }], hasMore: false },
      "/api/chats/146/subagents": { chatId: 146, nativeSubagents: [], swarm: null, delegations },
      "/api/projects/1/agent-delegations": { delegations, nativeWorkingByChatId: {} },
      "/api/projects/1/session-backups": { backups: [] }, "/api/approvals": { approvals: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
}

for (const [name, viewport] of [["desktop", { width: 1423, height: 726 }], ["mobile", { width: 390, height: 844 }]] as const) {
  test(`부모에게 질문하고 기다리는 자식을 서브 에이전트 목록에서 알아볼 수 있다(${name})`, async ({ page }) => {
    await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=146");
    await page.getByRole("button", { name: /서브 에이전트/ }).first().click();
    const manager = page.getByRole("dialog", { name: "서브 에이전트" });
    const asking = manager.locator(".subagent-item").filter({ hasText: "알림 설정 화면 정리" });
    await expect(asking.locator(".activity-chip")).toHaveText("답변 대기");
    await expect(asking.locator(".subagent-item-question")).toContainText("저장 버튼을 눌러야 저장");
    // 유휴 정리로 닫힌 자식도 답을 기다리는 중이면 종료됨이 아니라 답변 대기로 보인다.
    await expect(manager.locator(".subagent-item").filter({ hasText: "로그 보관 정책" }).locator(".activity-chip")).toHaveText("답변 대기");
    await expect(manager.locator(".subagent-item").filter({ hasText: "캐시 계층 토론" }).locator(".subagent-item-question")).toHaveCount(0);
    expect(await manager.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/ui-245-delegation-question-${name}.png` });
  });
}
