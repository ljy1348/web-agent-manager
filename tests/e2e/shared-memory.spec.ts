import { expect, test, type Page } from "@playwright/test";

// 지침 화면에서 공용 기억을 추가·확인·수정·삭제하고, 긴 글이 좁은 화면에서 넘치지 않는지 확인한다(#165).
async function mockApi(page: Page, role = "admin") {
  const state = {
    memories: [
      { id: 1, text: "커밋 메시지와 PR 설명은 한국어로 쓴다", scope: "all", source: "user", chatId: null, active: true },
      { id: 2, text: "결제 모듈은 services/payment 아래에서만 고친다. 외부 결제사 호출은 반드시 PaymentGateway를 거치고, 테스트에서는 가짜 결제사를 쓴다.\n실제 결제 주소로 요청을 보내지 않는다.", scope: "project", source: "user", chatId: null, active: true },
      { id: 3, text: "주문 상태는 enum OrderStatus만 쓴다", scope: "project", source: "agent", chatId: 12, active: true },
      { id: 4, text: "새 기능에는 회귀 테스트를 반드시 추가한다", scope: "all", source: "agent", chatId: 12, active: false },
    ] as Record<string, unknown>[],
    calls: [] as Array<{ method: string; path: string; body: unknown }>, missing: false, fail: "",
  };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const url = new URL(request.url()); const method = request.method();
    if (url.pathname.startsWith("/api/instructions/memories")) {
      if (state.missing) return route.fulfill({ status: 404, json: { error: "없음" } });
      if (method === "GET") return route.fulfill({ json: { memories: state.memories, usedBytes: 2_100, maxBytes: 10_000 } });
      const id = Number(url.pathname.split("/").at(-1)); const body = method === "DELETE" ? null : request.postDataJSON();
      state.calls.push({ method, path: url.pathname, body });
      if (state.fail) return route.fulfill({ status: 400, json: { error: state.fail } });
      if (method === "POST") state.memories.push({ id: 9, source: "user", chatId: null, active: true, ...body });
      if (method === "PATCH") Object.assign(state.memories.find((item) => item.id === id)!, body);
      if (method === "DELETE") { state.memories = state.memories.filter((item) => item.id !== id); return route.fulfill({ status: 204 }); }
      return route.fulfill({ json: {} });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [] }, "/api/instructions/catalog": { project: ["AGENTS.md", "CLAUDE.md"], global: ["codex/AGENTS.md"] }, "/api/instructions": { content: "# 지침\n" },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`공용 기억을 추가하고 확인하고 고치고 지운다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?tab=instructions");
    const panel = page.getByRole("region", { name: "공용 기억" });
    await expect(panel.getByText("커밋 메시지와 PR 설명은 한국어로 쓴다")).toBeVisible();
    await expect(panel.getByText("이 프로젝트 · 에이전트가 저장 (#12)")).toBeVisible();
    await expect(panel.getByText("확인 전이라 아직 쓰지 않음")).toBeVisible();
    await page.screenshot({ path: `artifacts/347-shared-memory-${viewport.name}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await panel.getByRole("button", { name: "사용하기" }).click();
    await expect(panel.getByText("확인 전이라 아직 쓰지 않음")).toHaveCount(0);
    expect(state.calls[0]).toEqual({ method: "PATCH", path: "/api/instructions/memories/4", body: { active: true, projectId: 1 } });
    await panel.getByRole("button", { name: "규칙 추가" }).click();
    await panel.getByLabel("규칙", { exact: true }).fill("배포 전에는 사용자에게 묻는다");
    state.fail = "비밀번호나 토큰으로 보이는 값이 있어 저장하지 않았습니다. 값을 빼고 적어주세요.";
    await panel.getByRole("button", { name: "저장", exact: true }).click();
    await expect(panel.getByRole("alert")).toHaveText(state.fail);
    await expect(panel.getByLabel("규칙", { exact: true })).toHaveValue("배포 전에는 사용자에게 묻는다");
    state.fail = "";
    await panel.getByLabel("적용 범위").selectOption("all");
    await panel.getByRole("button", { name: "저장", exact: true }).click();
    await expect(panel.locator("li")).toHaveCount(5);
    expect(state.calls.at(-1)?.body).toEqual({ text: "배포 전에는 사용자에게 묻는다", scope: "all", projectId: 1 });
    const item = panel.locator("li").filter({ hasText: "OrderStatus" });
    await item.getByRole("button", { name: "고치기" }).click();
    await panel.getByLabel("규칙", { exact: true }).fill("주문 상태는 OrderState만 쓴다");
    await panel.getByRole("button", { name: "저장", exact: true }).click();
    const changed = panel.locator("li").filter({ hasText: "OrderState만" });
    await expect(changed).toBeVisible();
    page.once("dialog", (dialog) => void dialog.dismiss());
    await changed.getByRole("button", { name: "지우기" }).click();
    await expect(panel.locator("li")).toHaveCount(5);
    page.once("dialog", (dialog) => void dialog.accept());
    await changed.getByRole("button", { name: "지우기" }).click();
    await expect(panel.locator("li")).toHaveCount(4);
  });
}

test("관리자가 아니면 보기만 하고, 이전 버전 컴퓨터에서는 칸을 숨긴다", async ({ page }) => {
  const state = await mockApi(page, "member");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?tab=instructions");
  const panel = page.getByRole("region", { name: "공용 기억" });
  await expect(panel.getByText("커밋 메시지와 PR 설명은 한국어로 쓴다")).toBeVisible();
  await expect(panel.getByRole("button")).toHaveCount(0);
  state.missing = true;
  await page.reload();
  await expect(page.getByRole("heading", { name: "지침", exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
});
