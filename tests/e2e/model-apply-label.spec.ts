import { expect, test, type Page } from "@playwright/test";

// 모델 적용 요청에 목록 항목의 실제 이름(resolvedLabel)이 함께 실려, 서버가 새 /model 메뉴 표기
// (`Opus 5.6`)에서도 항목을 찾을 수 있는지 확인한다(#236).
const CLAUDE_MODELS = {
  provider: "claude",
  currentModel: "exact:opus-5-5",
  currentEffort: "high",
  models: [
    { index: 1, id: "default", label: "Default (recommended)", description: "Opus 5.6 · For complex work and everyday tasks", selectionKind: "default", resolvedModelId: "claude-opus-5-6", resolvedLabel: "Opus 5.6" },
    { index: 2, id: "alias:opus", label: "Opus", description: "Opus 5.6 · For complex work and everyday tasks", selectionKind: "alias", resolvedModelId: "claude-opus-5-6", resolvedLabel: "Opus 5.6" },
    { index: 3, id: "alias:sonnet", label: "Sonnet", description: "Sonnet 5.6 · Most efficient for simpler tasks", selectionKind: "alias", resolvedModelId: "claude-sonnet-5-6", resolvedLabel: "Sonnet 5.6" },
    { index: 4, id: "exact:opus-5-5", label: "Opus 5.5", description: "Opus 5.5 · For complex work and everyday tasks", selectionKind: "exact", resolvedModelId: "claude-opus-5-5", resolvedLabel: "Opus 5.5", current: true },
  ],
  efforts: [{ index: 1, id: "high", label: "High", current: true }, { index: 2, id: "xhigh", label: "xHigh" }],
};

// Claude 채팅 하나와 모델 목록만 돌려주고, 모델 적용 요청 본문을 모아 둔다.
async function mockApi(page: Page, modelRequests: unknown[]) {
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/chats/1236/model" && request.method() === "POST") {
      modelRequests.push(request.postDataJSON());
      await route.fulfill({ status: 202, json: { accepted: true } });
      return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/approvals": { approvals: [] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "myagent", path: "/workspace/myagent" }] },
      "/api/chats": { chats: [{ id: 1236, project_id: 1, provider: "claude", status: "running", title: "Opus 5.6 전환 점검", busy: 0, model: "Opus 5.5" }] },
      "/api/chats/1236/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "Opus 5.6으로 바꿔줘" }], hasMore: false },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: CLAUDE_MODELS },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
}

test("빠른 선택 모델을 적용하면 실제 이름(Opus 5.6)을 함께 보낸다", async ({ page }) => {
  const modelRequests: unknown[] = [];
  await mockApi(page, modelRequests);
  await page.goto("/?chat=1236");
  const select = page.getByLabel("모델 선택");
  await expect(select.locator("option", { hasText: "Opus — Opus 5.6" })).toHaveCount(1);
  await select.selectOption("2");
  await page.screenshot({ path: "artifacts/ui-236-model-apply.png" });
  await page.getByRole("button", { name: "모델 적용", exact: true }).click();
  await expect.poll(() => modelRequests.length).toBe(1);
  expect(modelRequests[0]).toMatchObject({ modelIndex: 2, modelId: "alias:opus", modelLabel: "Opus 5.6" });
});
