import { expect, test } from "@playwright/test";

// 채팅마다 오케스트레이션을 켜고, 나눠 맡긴 작업을 한 카드에서 보고 멈추고 답한다(#170).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`나눠 맡긴 작업 (${name})`, async ({ page }) => {
    const chat = { id: 146, project_id: 1, provider: "claude", status: "running", title: "주문 기능 만들기", busy: 0, orchestration_enabled: 0 };
    const route = { provider: "codex", providerLabel: "Codex", model: "GPT-6.3-Astra", account: "회사", reasons: ["화면 개발·보통 벤치마크로 고름"], computer: "이 컴퓨터", nodeId: null };
    const task = (key: string, title: string, status: string, value: Record<string, unknown> = {}): Record<string, unknown> => ({ key, title, status, dependsOn: [], attempt: 1, note: null, error: null, branch: `wam/1a2b3c4d/${key}`, chatId: 200, question: null, result: null, ...route, ...value });
    const tasks = [
      task("types", "주문 데이터 형식과 저장 구조", "completed", { chatId: 201 }),
      task("api", "주문 생성·취소 API와 권한 검사, 잘못된 요청에 대한 오류 메시지까지", "running", { dependsOn: ["types"], chatId: 202 }),
      task("ui", "주문 목록 화면", "running", { dependsOn: ["types"], provider: "claude", providerLabel: "Claude", model: "Opus 5.6", account: "개인", computer: "맥미니", nodeId: "node-1", chatId: 12, question: { id: "q1", question: "취소한 주문도 목록에 보일까요, 숨길까요?" } }),
      task("docs", "안내 문서", "failed", { provider: "antigravity", providerLabel: "Antigravity", model: "Gemini 3.6 Pro", account: "기본", attempt: 3, error: "대상 채팅이 error 상태로 종료됐습니다.", chatId: 204 }),
      task("test", "전체 흐름 테스트", "waiting", { dependsOn: ["api", "ui"], attempt: 0, provider: null, model: null, account: null, computer: null, chatId: null, branch: null }),
    ];
    const posted: Array<{ path: string; body: unknown }> = [];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (request) => {
      const { pathname } = new URL(request.request().url());
      if (["PUT", "POST"].includes(request.request().method()) && /orchestration/.test(pathname)) {
        const body = request.request().postDataJSON() as { enabled?: boolean };
        posted.push({ path: pathname, body });
        if (typeof body.enabled === "boolean") chat.orchestration_enabled = body.enabled ? 1 : 0;
        return request.fulfill({ json: { ok: true } });
      }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "weekly" }, { id: "codex", label: "Codex", usageWindowId: "weekly" }] },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] }, "/api/chats": { chats: [chat] }, "/api/chats/146": { chat },
        "/api/chats/146/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "다섯 개로 나눠 맡겼습니다." }], hasMore: false },
        "/api/chats/146/subagents": { chatId: 146, nativeSubagents: [], swarm: null, remoteDelegations: [], discussions: [],
          delegations: [{ id: "d1", source_chat_id: 146, target_chat_id: 202, target_title: "중복으로 보이면 안 되는 위임", target_provider: "codex", target_status: "running", target_busy: 1, status: "sent", prompt: "x", updated_at: "2026-12-24 00:00:00", orchestration_id: "o1" }],
          orchestrations: [{ id: "o1", title: "주문 기능", status: "running", sourceChatId: 146, enabled: Boolean(chat.orchestration_enabled), branch: "wam/1a2b3c4d/main", tasks }, { id: "o2", title: "다른 채팅의 작업", status: "completed", sourceChatId: 999, enabled: false, branch: null, tasks: [tasks[0]] }] },
        "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {} }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] },
      };
      return request.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?chat=146&project=1&tab=chat");
    const detail = page.getByLabel("상세 정보", { exact: true });
    if (!await detail.isVisible()) await page.getByRole("button", { name: /상세/ }).first().click();
    await detail.getByRole("tab", { name: "설정" }).click();
    const toggle = detail.getByRole("switch", { name: "큰 작업을 여러 에이전트에게 나눠 맡기기" });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect(posted).toEqual([{ path: "/api/chats/146/orchestration", body: { enabled: true } }]);
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/352-orchestration-toggle-${name}.png` });

    await detail.getByRole("button", { name: "진행 상황 보기" }).click();
    const panel = page.getByRole("dialog", { name: "서브 에이전트" });
    const card = panel.locator("article.orchestration");
    await expect(card).toHaveCount(1);
    await expect(card.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
    await expect(card.locator("li .activity-chip")).toHaveText(["완료", "작업 중", "답변 대기", "실패", "순서 대기"]);
    await expect(panel.getByText("중복으로 보이면 안 되는 위임")).toHaveCount(0);
    await expect(card.getByText("맥미니 · Claude Opus 5.6 · 개인 계정")).toBeVisible();
    await expect(card.getByRole("link", { name: "채팅 열기" })).toHaveAttribute("href", "/?node=node-1&chat=12");
    await page.screenshot({ path: `artifacts/352-orchestration-${name}.png` });
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    await card.getByLabel("주문 목록 화면 질문에 답하기").fill("보여 주되 흐리게 해 주세요.");
    await card.getByRole("button", { name: "답하기" }).click();
    await expect.poll(() => posted.at(-1)).toEqual({ path: "/api/orchestrations/o1/answer", body: { questionId: "q1", answer: "보여 주되 흐리게 해 주세요." } });
    await card.getByRole("button", { name: "다시 하기" }).click();
    await expect.poll(() => posted.at(-1)).toEqual({ path: "/api/orchestrations/o1/act", body: { action: "retry", task: "docs" } });
    // 확인을 거절하면 멈추지 않는다.
    page.once("dialog", (dialog) => void dialog.dismiss());
    await card.getByRole("button", { name: "전체 멈추기" }).click();
    expect(posted).toHaveLength(3);
    page.once("dialog", (dialog) => void dialog.accept());
    await card.getByRole("button", { name: "전체 멈추기" }).click();
    await expect.poll(() => posted.at(-1)).toEqual({ path: "/api/orchestrations/o1/act", body: { action: "cancel" } });
  });
}
