import { expect, test, type Page } from "@playwright/test";

// 채팅 상세 정보에서 목표를 정하고, 진행·평가·끝남에 맞는 안내와 버튼이 나오는지 확인한다(#164).
async function mockApi(page: Page) {
  const state = { goal: null as Record<string, unknown> | null, posted: [] as Record<string, unknown>[], stopped: 0, missing: false, fail: "" };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats/1/goal") {
      if (state.missing) return route.fulfill({ status: 404, json: { error: "없음" } });
      const method = route.request().method();
      if (method === "POST") {
        const input = route.request().postDataJSON(); state.posted.push(input);
        if (state.fail) return route.fulfill({ status: 400, json: { error: state.fail } });
        state.goal = { id: "g1", ...input, judgeProvider: input.judgeProvider ?? "codex", round: 1, status: "running", phase: "working", judgeChatId: null, verdict: "", detail: "", createdAt: "2026-12-24T00:00:00Z", endedAt: null };
      }
      if (method === "DELETE") { state.stopped += 1; Object.assign(state.goal!, { status: "stopped", detail: "사용자가 멈췄습니다." }); }
      return route.fulfill({ json: { goal: state.goal } });
    }
    if (url.pathname === "/api/chats/1/messages") return route.fulfill({ json: { messages: [{ id: "m1", role: "user", kind: "text", content: "주문 중복을 막아줘", createdAt: "2026-12-24T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "주문 중복 막기" }] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}

const GOAL = "주문 버튼을 연달아 눌러도 결제가 한 번만 되게 한다. 모바일 앱과 웹, 관리자 화면에서 만드는 주문을 모두 포함한다.";
const CRITERIA = "같은 주문 번호로 두 번 요청해도 결제가 하나만 생긴다\n기존 주문 테스트와 새 회귀 테스트가 모두 통과한다\n관리자 화면의 수동 주문은 그대로 동작한다";
for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`목표를 정해 반복하고 멈춘 뒤 이어서 한다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.clock.install();
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    await expect(page.getByText("주문 중복을 막아줘")).toBeVisible();
    if (viewport.name === "mobile") await page.getByRole("button", { name: /상세 정보 열기/ }).click();
    await page.getByRole("tab", { name: "작업" }).click();
    const panel = page.getByLabel("상세 정보", { exact: true }).locator("section").filter({ hasText: "목표까지 반복" });
    await panel.getByRole("button", { name: "목표 정하기" }).click();
    await panel.getByRole("textbox", { name: "목표", exact: true }).fill(GOAL);
    await panel.getByRole("textbox", { name: "완료 기준" }).fill(CRITERIA);
    await panel.getByLabel("최대 횟수").selectOption("3");
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/346-goal-form-${viewport.name}.png` });
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    state.fail = "터미널을 시작한 뒤 다시 눌러주세요.";
    await panel.getByRole("button", { name: "시작", exact: true }).click();
    await expect(panel.getByRole("alert")).toHaveText(state.fail);
    await expect(panel.getByRole("textbox", { name: "목표", exact: true })).toHaveValue(GOAL);
    state.fail = "";
    await panel.getByRole("button", { name: "시작", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("3번 중 1번째 작업 중");
    expect(state.posted.at(-1)).toEqual({ goal: GOAL, criteria: CRITERIA, maxRounds: 3 });
    // 평가가 끝나고 다음 회차로 넘어간 상태를 스스로 다시 읽는다.
    Object.assign(state.goal!, { round: 2, phase: "judging", judgeChatId: 2, verdict: "1. 같은 주문 번호: 충족. 연속 요청 테스트를 직접 실행했습니다.\n2. 테스트: 부족. 관리자 주문 테스트 2개가 실패합니다.\n\n남은 일: 수동 주문에서 주문 번호가 비어 있을 때를 처리하세요.\n\n판정: 미달" });
    await page.clock.runFor(11_000);
    await expect(panel.getByRole("status")).toContainText("3번 중 2번째 · 다른 에이전트가 평가하는 중");
    await panel.getByText("마지막 평가").click();
    await expect(panel.getByText("관리자 주문 테스트 2개가 실패합니다")).toBeVisible();
    await expect(panel.getByRole("button", { name: "평가 채팅 열기" })).toBeVisible();
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/346-goal-running-${viewport.name}.png` });
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await expect(panel.getByText("지금 하던 작업은 끝까지 하고")).toBeVisible();
    await panel.getByRole("button", { name: "반복 멈추기" }).click();
    await expect(panel.getByRole("status")).toHaveText("사용자가 멈췄습니다.");
    expect(state.stopped).toBe(1);
    await panel.getByRole("button", { name: "이어서 하기" }).click();
    await expect(panel.getByRole("textbox", { name: "완료 기준" })).toHaveValue(CRITERIA);
  });
}

test("이 기능이 없는 이전 버전 컴퓨터에서는 목표 칸을 숨긴다", async ({ page }) => {
  const state = await mockApi(page);
  state.missing = true;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?chat=1");
  await page.getByRole("tab", { name: "설정" }).click();
  await expect(page.getByRole("heading", { name: "오케스트레이션" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "목표까지 반복" })).toHaveCount(0);
});
