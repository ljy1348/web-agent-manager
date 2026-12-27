import { expect, test } from "@playwright/test";

// 다른 컴퓨터에 맡긴 작업을 서브 에이전트 창에서 보고 새로 맡긴다(#168).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`다른 컴퓨터에 작업 맡기기 (${name})`, async ({ page }) => {
    const base = { source_chat_id: 146, node_id: "node-1", node_name: "맥미니", error: null, open_question: null, offline_since: null, created_at: "2026-12-23T12:00:00.000Z", updated_at: "2026-12-23T12:10:00.000Z" };
    const remoteDelegations: Array<Record<string, unknown>> = [
      { ...base, id: "r1", remote_chat_id: 12, provider: "codex", title: "iOS 빌드 오류 고치기", prompt: "Xcode에서만 나는 빌드 오류를 재현하고 고쳐 주세요. 기준 브랜치는 main입니다.", status: "sent", route_json: JSON.stringify({ modelLabel: "GPT-6.3-Astra", accountLabel: "회사", reasons: ["지금 여유가 큰 컴퓨터", "오류 수정·어려움 벤치마크로 고름", "한도 62% 남음, 9시간 뒤 초기화"] }) },
      { ...base, id: "r2", remote_chat_id: 13, provider: "claude", title: "결제 화면 문구 정리", prompt: "결제 화면 문구를 정리해 주세요.", status: "sent", open_question: "영어 문구도 함께 바꿀까요, 한국어만 바꿀까요?" },
      { ...base, id: "r3", remote_chat_id: 4, node_name: "회사 데스크탑", provider: "grok", title: "로그 분석", prompt: "지난주 오류 로그를 분석해 주세요.", status: "sent", offline_since: "2026-12-23T12:09:00.000Z" },
      { ...base, id: "r4", remote_chat_id: null, provider: "antigravity", title: null, prompt: "문서를 번역해 주세요.", status: "failed", error: "컴퓨터 연결이 해제돼 결과를 받을 수 없습니다." },
      { ...base, id: "r5", source_chat_id: 999, remote_chat_id: 20, provider: "codex", title: "다른 채팅의 작업", prompt: "x", status: "completed" },
    ];
    const posted: Array<Record<string, unknown>> = [];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/agent-delegations" && route.request().method() === "POST") { posted.push(route.request().postDataJSON()); return route.fulfill({ status: 201, json: { delegation: { id: "r6" } } }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "weekly" }, { id: "codex", label: "Codex", usageWindowId: "weekly" }] },
        "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] }, "/api/chats": { chats: [{ id: 146, project_id: 1, provider: "claude", status: "running", title: "앱 출시 준비", busy: 0 }] },
        "/api/chats/146/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "맡겼습니다." }], hasMore: false },
        "/api/chats/146/subagents": { chatId: 146, nativeSubagents: [], swarm: null, delegations: [], discussions: [], remoteDelegations },
        "/api/agent-delegations/computers": { computers: [{ id: "node-1", name: "맥미니", online: true }, { id: "node-2", name: "회사 데스크탑", online: false }] },
        "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {}, remoteWorkingByChatId: { 146: 1 } }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?chat=146&project=1&tab=chat");
    // 다른 컴퓨터에서만 일하고 있어도 채팅에 작업 표시가 나온다(#261).
    await expect(page.getByText("답변은 끝났고 뒤에서 작업중 · 서브 에이전트 1개")).toBeVisible();
    await expect(page.locator(".chat-subagent-badge:visible").first()).toHaveText("1");
    await page.screenshot({ path: `artifacts/261-remote-badge-${name}.png` });
    await page.getByRole("button", { name: /서브 에이전트/ }).first().click();
    const panel = page.getByRole("dialog", { name: "서브 에이전트" });
    await expect(panel.getByRole("heading", { name: "다른 컴퓨터에 맡긴 작업" })).toBeVisible();
    for (const [title, state] of [["iOS 빌드 오류 고치기", "작업 중"], ["결제 화면 문구 정리", "답변 대기"], ["로그 분석", "연결 끊김"], ["맡긴 작업", "실패"]]) {
      await expect(panel.locator("article").filter({ has: page.locator("strong", { hasText: new RegExp(`^${title}$`) }) }).locator(".activity-chip")).toHaveText(state!);
    }
    await expect(panel.getByText("다른 채팅의 작업")).toHaveCount(0);
    await expect(panel.getByRole("link", { name: "채팅 열기" }).first()).toHaveAttribute("href", "/?node=node-1&chat=12");
    await expect(panel.getByRole("link", { name: "채팅 열기" })).toHaveCount(3);

    await panel.getByRole("button", { name: "새 위임" }).click();
    const select = panel.getByLabel("실행할 컴퓨터");
    await expect(select.locator("option")).toHaveText(["이 컴퓨터", "맥미니", "회사 데스크탑 · 연결 안 됨"]);
    await select.selectOption({ label: "맥미니" });
    await panel.getByLabel("서브 에이전트 작업").fill("앱을 빌드해 주세요.");
    await page.screenshot({ path: `artifacts/350-remote-delegation-${name}.png` });
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await panel.getByRole("button", { name: "작업 시작" }).click();
    await expect.poll(() => posted.length).toBe(1);
    // 작업 종류를 고르면 공급자 대신 작업 정보만 보낸다(#169).
    await expect(panel.getByText("자동 선택: GPT-6.3-Astra · 회사 계정")).toBeVisible();
    await panel.getByRole("button", { name: "새 위임" }).click();
    await panel.getByLabel("모델 고르기").selectOption({ label: "코드 구현" });
    await expect(panel.getByRole("group", { name: "서브 에이전트 공급자" })).toHaveCount(0);
    await panel.getByRole("group", { name: "난이도" }).getByRole("button", { name: "어려움" }).click();
    await panel.getByLabel("빌드·전체 테스트처럼 무거운 작업").check();
    await panel.getByLabel("실행할 컴퓨터").selectOption("auto");
    await panel.getByLabel("서브 에이전트 작업").fill("결제 오류를 고쳐 주세요.");
    await page.screenshot({ path: `artifacts/351-auto-delegation-${name}.png` });
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await panel.getByRole("button", { name: "작업 시작" }).click();
    await expect.poll(() => posted.length).toBe(2);
    expect(posted[1]).toMatchObject({ computer: "auto", work: { kind: "implement", difficulty: "hard", load: "heavy" } });
    expect(posted[1]).not.toHaveProperty("provider");
    expect(posted[0]).toMatchObject({ computer: "node-1", sourceChatId: 146, projectId: 1, prompt: "앱을 빌드해 주세요.", createNew: true });
  });
}
