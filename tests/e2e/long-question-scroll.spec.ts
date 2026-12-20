import { expect, test, type Page } from "@playwright/test";

// 긴 AskUserQuestion 카드가 모바일 화면 높이를 넘어도 카드 영역 안에서 스크롤해 마지막 질문과 제출 버튼에
// 닿는지 확인한다(#203, 2026-12-19 휴대폰에서 질문 카드가 화면을 덮고 스크롤이 안 돼 답을 못 함).
const QUESTION = "카나리는 운영에 검사 프로그램·테스트 계정이 없어서 동작할 수 없고, 대시보드 CLI '업데이트' 버튼이 카나리 통과를 요구해서 업데이트도 영영 못 누르는 상태입니다. 어떻게 할까요?";
const DESCRIPTION = "기능·화면·서버 코드를 정리하고 확인창 뒤 공식 명령을 바로 실행하며 기존 데이터는 보존하는 긴 설명 문장입니다";

// 승인 목록에 긴 질문 4개짜리 AskUserQuestion 요청을 넣고, 나머지 API는 빈 응답으로 흉내 낸다.
async function mockApi(page: Page) {
  const decisions: unknown[] = [];
  const questions = Array.from({ length: 4 }, (_, index) => ({
    header: `질문${index + 1}`,
    multiSelect: false,
    question: `${QUESTION} (${index + 1})`,
    options: ["첫 번째 선택지 (추천)", "두 번째 선택지", "세 번째 선택지"].map((label) => ({ label: `${label} ${index + 1}`, description: DESCRIPTION })),
  }));
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/approvals") {
      return route.fulfill({ json: { approvals: decisions.length ? [] : [{
        id: "long-question", chat_id: 1070, chat_title: "전체 기능 점검", chat_project_id: 1, chat_origin: "user",
        provider: "claude", status: "pending", request_type: "permission",
        request_payload: JSON.stringify({ tool_name: "AskUserQuestion", tool_input: { questions } }),
      }] } });
    }
    if (pathname === "/api/approvals/long-question/decision" && request.method() === "POST") {
      decisions.push(request.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "myagent", path: "/workspace/myagent" }] },
      "/api/chats": { chats: [{ id: 1070, project_id: 1, provider: "claude", status: "running", title: "전체 기능 점검", busy: 1 }] },
      "/api/chats/1070/messages": { messages: Array.from({ length: 12 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", kind: "text", content: `메시지 ${index + 1}` })), hasMore: false },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  return decisions;
}

for (const viewport of [{ width: 390, height: 664 }, { width: 1440, height: 900 }]) {
  test(`긴 질문 카드도 ${viewport.width}px에서 카드 영역 스크롤로 모든 질문에 답하고 전송할 수 있다`, async ({ page }) => {
    const decisions = await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1070");
    const card = page.locator(".inline-approvals .approval-question").first();
    await expect(card).toBeVisible();
    for (let index = 1; index <= 4; index += 1) {
      const option = card.getByRole("button", { name: `첫 번째 선택지 (추천) ${index}` });
      await option.scrollIntoViewIfNeeded();
      await expect(option).toBeInViewport();
      await option.click();
    }
    const submit = card.getByRole("button", { name: "답변 전송" });
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport();
    // 카드가 길어도 입력창은 화면 안에 남아야 한다.
    await expect(page.getByPlaceholder(/질문을 입력하세요/)).toBeInViewport();
    await page.screenshot({ path: `artifacts/ui-203-long-question-${viewport.width}.png` });
    await submit.click();
    await expect.poll(() => decisions.length).toBe(1);
  });
}
