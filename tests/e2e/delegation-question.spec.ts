import { expect, test, type Page } from "@playwright/test";

const LONG_QUESTION = "설정 화면의 저장 방식이 요구에 없습니다.\n1) 바꿀 때마다 바로 저장\n2) 저장 버튼을 눌러야 저장(추천: 기존 다른 설정 카드와 같음)\n어느 쪽으로 할까요?";

// 부모(#146)가 맡긴 위임 네 건을 실제 목록 API 형태로 돌려준다. 유휴 정리로 닫힌 자식의 질문도 포함한다.
async function mockApi(page: Page) {
  const base = { source_chat_id: 146, depth: 0, error: null, completed_at: null, created_at: "2026-12-22 04:00:00", updated_at: "2026-12-22 04:10:00", source_provider: "claude", source_title: "부모", target_native_subagents: [], target_swarm: null, open_question: null };
  const delegations = [
    { ...base, id: "d1", target_chat_id: 101, prompt: "알림 설정 화면을 정리하고 저장 흐름을 통일해 주세요.", status: "sent", target_provider: "codex", target_title: "알림 설정 화면 정리", target_status: "running", target_busy: 0, target_model: "gpt-6.1-sol high", open_question: LONG_QUESTION },
    { ...base, id: "d2", target_chat_id: 102, prompt: "로그 보관 기간을 정해 주세요.", status: "sent", target_provider: "grok", target_title: "로그 보관 정책", target_status: "stopped", target_busy: 0, target_model: null, open_question: "며칠 보관할까요?" },
    { ...base, id: "d3", target_chat_id: 103, prompt: "[WAM 토론 1라운드 · 독립 의견] 캐시 계층을 둘지 검토", discussion_id: "t1", status: "completed", completed_at: "2026-12-22 04:09:00", target_provider: "claude", target_title: "캐시 계층 토론", target_status: "running", target_busy: 0, target_model: "claude-opus-5-6" },
    { ...base, id: "d4", target_chat_id: 104, prompt: "테스트를 보강해 주세요.", status: "sent", target_provider: "codex", target_title: "테스트 보강", target_status: "running", target_busy: 1, target_model: null },
  ];
  const person = (seat: number, provider: string, chatId: number | null, model: string | null, turnStatus: string | null, dropped: string | null = null) => ({ seat, name: "ABC"[seat], provider, chat_id: chatId, title: `참가자 ${seat}`, model, chat_status: "running", busy: 0, turn_status: turnStatus, dropped_reason: dropped });
  const discussions = [
    { id: "t1", source_chat_id: 146, topic: "캐시 계층을 둘지, 둔다면 어디에 둘지 정한다.\n\n배경: 목록 조회가 3초마다 반복되고 채팅이 1,000개를 넘는다. 메모리 사용량과 무효화 실수의 위험, 구현 난이도를 함께 비교한다. 결론에는 되돌리는 방법도 포함한다.", max_rounds: 3, current_round: 2, status: "running", end_reason: null, end_reason_label: null, created_at: "2026-12-22T04:00:00.000Z", completed_at: null,
      participants: [person(0, "claude", 103, "claude-opus-5-6", "done"), person(1, "codex", 105, "gpt-6.3-astra high", "pending"), person(2, "grok", 106, null, "failed", "30분 안에 답하지 않았습니다.")] },
    { id: "t2", source_chat_id: 146, topic: "토론 결과에 의견 원문을 얼마나 담을까?", max_rounds: 2, current_round: 2, status: "completed", end_reason: "max_rounds", end_reason_label: "정해진 라운드를 모두 마침", open_issues: 1, created_at: "2026-12-22T03:00:00.000Z", completed_at: "2026-12-22T03:01:05.000Z",
      participants: [person(0, "claude", 107, "Opus 5.6", "done"), person(1, "codex", 108, "gpt-6.3-astra high", "done")] },
    { id: "t3", source_chat_id: 999, topic: "다른 채팅에서 시작한 토론", max_rounds: 2, current_round: 1, status: "completed", end_reason: "converged", end_reason_label: "남은 쟁점이 없어 종료", open_issues: 0, created_at: "2026-12-22T02:00:00.000Z", completed_at: null, participants: [person(0, "claude", 109, null, "done"), person(1, "codex", 110, null, "done")] },
  ];
  const approvals = [{ id: "a1", chat_id: 105, chat_project_id: 1, chat_origin: "delegation", delegation_source_chat_id: 146, provider: "codex", status: "pending", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rg cache src" } }), created_at: "2026-12-22 04:05:00" }];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 146, project_id: 1, provider: "claude", status: "running", title: "설정 화면 개편", busy: 0 }] },
      "/api/chats/146/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "하위 작업을 맡겼습니다." }], hasMore: false },
      "/api/chats/146/subagents": { chatId: 146, nativeSubagents: [], swarm: null, delegations, discussions },
      "/api/projects/1/agent-delegations": { delegations, nativeWorkingByChatId: {} },
      "/api/projects/1/session-backups": { backups: [] }, "/api/approvals": { approvals },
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
    expect(await manager.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/ui-245-delegation-question-${name}.png` });
  });

  // #248: 토론은 맡긴 작업과 섞이지 않고 토론 하나가 카드 하나로 보인다.
  test(`토론을 맡긴 작업과 구분해 묶어 보여준다(${name})`, async ({ page }) => {
    await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=146");
    await page.getByRole("button", { name: /서브 에이전트/ }).first().click();
    const manager = page.getByRole("dialog", { name: "서브 에이전트" });
    await expect(manager.getByRole("tab", { name: "WAM 위임 (3)" })).toBeVisible();
    await expect(manager.getByText("캐시 계층 토론")).toHaveCount(0);
    await manager.getByRole("tab", { name: "토론 (2)" }).click();
    const cards = manager.locator(".subagent-item");
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText("3명 · 2/3라운드");
    await expect(cards.first().locator(".subagent-nested-row .activity-chip")).toHaveText(["답변함", "작성 중", "제외"]);
    // 참가자의 권한 요청을 놓치지 않도록 토론 카드에서 바로 결정할 수 있다.
    await expect(cards.first().locator(".subagent-item-head .activity-chip")).toHaveText("권한 요청");
    await expect(cards.first().locator(".subagent-item-approvals")).toContainText("rg cache src");
    await expect(cards.nth(1)).toContainText("정해진 라운드를 모두 마침");
    // 라운드를 다 써서 끝난 토론이 합의된 것처럼 보이지 않아야 한다(#251).
    await expect(cards.nth(1).locator(".subagent-item-head .activity-chip")).toHaveText("쟁점 1개 남음");
    expect(await manager.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/ui-248-discussion-${name}.png` });
    await cards.nth(1).getByRole("button", { name: "채팅 #107 대화 보기" }).click();
    await expect(manager.getByText("토론 참가자 채팅 #107")).toBeVisible();
    await manager.getByRole("button", { name: "목록" }).click();
    await manager.getByRole("button", { name: "프로젝트 전체" }).click();
    await expect(manager.locator(".subagent-item.discussion")).toHaveCount(3);
    await expect(manager.locator(".subagent-item:not(.discussion)")).toHaveCount(3);
    const converged = manager.locator(".subagent-item.discussion").nth(2);
    await expect(converged.locator(".subagent-item-head .activity-chip")).toHaveText("합의");
    await converged.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/ui-251-discussion-outcome-${name}.png` });
  });
}

// #249: 패널 뒤의 막이 button이라 공통 hover 배경(흰색)이 적용돼 채팅 화면이 하얗게 가려졌다.
test("서브 에이전트 패널을 열고 채팅 영역에 마우스를 올려도 화면이 하얗게 가려지지 않는다", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 1423, height: 726 });
  await page.goto("/?chat=146");
  await page.getByRole("button", { name: /서브 에이전트/ }).first().click();
  const backdrop = page.locator(".subagent-backdrop");
  const background = () => backdrop.evaluate((element) => { const style = getComputedStyle(element); return `${style.backgroundColor} ${style.backgroundImage}`; });
  await page.mouse.move(1200, 400);
  const before = await background();
  await page.mouse.move(500, 400);
  await page.waitForTimeout(400);
  await page.screenshot({ path: "artifacts/ui-249-backdrop-hover.png" });
  expect(await background()).toBe(before);
  // 일반 버튼의 hover 색은 그대로 적용된다.
  const scope = page.getByRole("button", { name: "프로젝트 전체" });
  const color = () => scope.evaluate((element) => getComputedStyle(element).backgroundColor);
  await scope.hover();
  await expect.poll(color).toBe("rgb(248, 250, 252)");
  // 바깥을 눌러 닫는 동작은 그대로다.
  await page.mouse.click(500, 400);
  await expect(page.getByRole("dialog", { name: "서브 에이전트" })).toHaveCount(0);
});
