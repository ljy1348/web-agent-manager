import { expect, test, type Page } from "@playwright/test";

const RESULT = "[WAM 토론 결과] 남은 쟁점이 없어 종료 (4라운드, discussionId: 11111111-2222-4333-8444-555555555555)\n\n참가자:\n- A: claude Opus 5.6 (채팅 #107) · 남은 쟁점 0\n- B: codex gpt-6.3-astra high (채팅 #108) · 남은 쟁점 0\n\n최종 의견(참가자별 마지막 답변, 전체를 읽으세요):\n/workspace/data/discussions/1fbddd35/result.md\n\n의견을 읽고 사용자에게 정리해 주세요.";

// 토론 결과·위임 요청·자식 질문·스킬 설명이 섞인 대화를 실제 기록 형태로 돌려준다.
async function mockApi(page: Page) {
  const at = (index: number) => `2026-12-22T04:0${index}:00.000Z`;
  const messages = [
    { id: "m0", role: "user", kind: "text", content: "설정 화면을 정리하세요. 저장 방식은 기존 카드와 맞춰 주세요.\n\n---\n[WAM 위임 안내] 부모 채팅은 #12입니다. 애매하면 web_agent_manager_ask_parent 도구로 질문하세요.", createdAt: at(0) },
    { id: "m1", role: "user", kind: "text", content: "/web-agent-manager-delegate 기본 참가자 수를 토론해 주세요", createdAt: at(1) },
    { id: "m2", role: "system", kind: "skill_instructions", content: "Base directory for this skill: /skills/delegate\n\n# 작업 전달", createdAt: at(2) },
    { id: "m3", role: "assistant", kind: "turn_end", content: "토론을 시작했습니다. 결과가 오면 정리하겠습니다.", createdAt: at(3) },
    { id: "m4", role: "user", kind: "text", content: RESULT, createdAt: at(4) },
    { id: "m5", role: "assistant", kind: "turn_end", content: "두 참가자 모두 기본 2명을 유지하는 쪽으로 합의했습니다.", createdAt: at(5) },
    { id: "m6", role: "user", kind: "text", content: "[WAM 위임] 작업을 맡긴 자식 채팅 #34(알림 설정 화면 정리)이 질문하고 답을 기다립니다.\n\n질문: 바꿀 때마다 바로 저장할까요, 아니면 저장 버튼을 눌러야 저장할까요? 기존 다른 설정 카드는 모두 저장 버튼을 씁니다.\n\nweb_agent_manager_answer_question 도구로 답하세요.", createdAt: at(6) },
    { id: "m7", role: "user", kind: "text", content: "저장 버튼으로 해 주세요", createdAt: at(7) },
  ];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 146, project_id: 1, provider: "claude", status: "running", title: "설정 화면 개편", busy: 0 }] },
      "/api/chats/146/messages": { messages, hasMore: false },
      "/api/chats/146/subagents": { chatId: 146, nativeSubagents: [], swarm: null, delegations: [], discussions: [] },
      "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {} },
      "/api/projects/1/session-backups": { backups: [] }, "/api/approvals": { approvals: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    const pathname = new URL(route.request().url()).pathname;
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
}

for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`토론·위임 자동 메시지를 사용자 말풍선과 구분해 접는다(${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await mockApi(page);
    await page.goto("/?project=1&chat=146");
    // 직접 쓴 두 문장만 사용자 말풍선이고, 스킬 설명은 상세가 꺼져 있으면 보이지 않는다.
    await expect(page.locator(".message.user")).toHaveText([/기본 참가자 수를 토론해 주세요/, /저장 버튼으로 해 주세요/]);
    await expect(page.getByText("Base directory for this skill")).toHaveCount(0);
    const automatic = page.locator(".message.automatic");
    await expect(automatic).toHaveCount(3);
    await expect(automatic.nth(0)).toContainText("채팅 #12에서 맡긴 작업");
    await expect(automatic.nth(0)).toContainText("저장 방식은 기존 카드와 맞춰 주세요.");
    await expect(automatic.nth(0)).not.toContainText("WAM 위임 안내");
    await expect(automatic.nth(1).locator("summary")).toHaveText("남은 쟁점이 없어 종료 · 4라운드");
    await expect(automatic.nth(1).getByText("의견을 읽고 사용자에게 정리해 주세요.")).toBeHidden();
    await expect(automatic.nth(2)).toContainText("자식 채팅 #34의 질문");
    await page.screenshot({ path: test.info().outputPath(`automatic-${name}.png`) });
    await automatic.nth(1).locator("summary").click();
    await expect(automatic.nth(1).getByText("의견을 읽고 사용자에게 정리해 주세요.")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`automatic-${name}-open.png`) });
  });
}
