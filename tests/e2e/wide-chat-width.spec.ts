import { expect, test, type Page } from "@playwright/test";

// 와이드 PC에서 대화 본문이 가운데 고정 폭(1120px)으로 몰리지 않고 채팅 영역 전체 폭을 쓰는지 확인한다(#233).
const LONG_TEXT = "운영 반영 전에 쿼터 한도 창 판정이 답변 본문 문구에 반응하지 않는지 확인하고, 넓은 화면에서도 말풍선이 채팅 영역 끝까지 펼쳐지는지 함께 점검합니다. ".repeat(4);

// 채팅 하나와 긴 대화 기록만 돌려주고 나머지 API는 빈 응답으로 흉내 낸다.
async function mockApi(page: Page) {
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/approvals": { approvals: [] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "myagent", path: "/workspace/myagent" }] },
      "/api/chats": { chats: [{ id: 1233, project_id: 1, provider: "claude", status: "running", title: "와이드 화면 말풍선 폭 점검", busy: 0 }] },
      "/api/chats/1233/messages": {
        messages: Array.from({ length: 14 }, (_, index) => ({
          id: `m${index}`,
          role: index % 2 ? "assistant" : "user",
          kind: "text",
          content: index % 2 ? `답변 ${index + 1}: ${LONG_TEXT}` : `질문 ${index + 1}: 말풍선 폭 확인`,
        })),
        hasMore: false,
      },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
}

for (const viewport of [{ width: 2560, height: 1100 }, { width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
  test(`${viewport.width}px에서 대화 본문이 채팅 영역 전체 폭을 쓴다`, async ({ page }) => {
    await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1233");
    const messages = page.locator(".conversation .messages");
    await expect(messages.locator(".message").first()).toBeVisible();
    const container = await messages.boundingBox();
    const rows = await messages.locator(":scope > div").evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().width));
    expect(container).not.toBeNull();
    // 각 행이 컨테이너 안쪽 폭(패딩 제외)을 거의 그대로 써야 한다. 예전 규칙이면 1120px에서 멈춘다.
    for (const width of rows) expect(width).toBeGreaterThan(container!.width - 80);
    await page.screenshot({ path: `artifacts/ui-233-wide-chat-${viewport.width}.png` });
  });
}
