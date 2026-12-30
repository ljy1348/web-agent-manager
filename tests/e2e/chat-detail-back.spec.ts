import { expect, test, type Page } from "@playwright/test";

// 휴대폰에서 상세 정보 창을 뒤로가기로 닫고, 다시 열면 받아 둔 목록이 바로 보이는지 확인한다(#264).
const FINDINGS = Array.from({ length: 33 }, (_, index) => ({ id: index + 1, title: `다른 사람의 주문과 주소를 볼 수 있음 ${index + 1}`, severity: ["high", "medium", "low"][index % 3], file: `src/main/java/com/example/order/OrderQueryController${index + 1}.java`, line: 42, status: "confirmed", summary: "주문한 사람을 확인하지 않습니다.", scenario: "", fix: "", reply: "", evidence: "", retest: index % 2 ? "fixed" : "unknown", retestNote: "", by: ["claude"] }));
const SCAN = { id: "s1", status: "done", phase: "retest", settings: {}, findings: FINDINGS, overview: "", notes: [], detail: "17개는 확인하지 못했습니다.", tasks: [], createdAt: "2026-12-25T00:00:00Z", endedAt: "2026-12-25T01:00:00Z" };
const OPTIONS = { codes: [{ id: "main", branch: "main", folder: "/workspace/order-api", committedAt: "2026-12-26T03:00:00Z", current: true }], finders: ["claude"], declined: [], code: { branch: "main", committedAt: "2026-12-26T03:00:00Z", newer: null }, depths: [{ id: "normal", label: "보통", areas: 3 }], computers: [{ id: "", name: "이 컴퓨터", docker: "ready", ready: true }] };

async function mockApi(page: Page) {
  // drop: 앞으로 답하지 않고 버릴 요청 수, asked: 취약점 칸이 요청한 횟수
  const state = { hold: null as Promise<void> | null, drop: 0, asked: 0 };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/chats/1/security-scan" || pathname === "/api/chats/1/security-scan/options") {
      if (!pathname.endsWith("/options")) { state.asked += 1; if (state.drop > 0) { state.drop -= 1; return; } }
      if (state.hold) await state.hold;
      return route.fulfill({ json: pathname.endsWith("/options") ? OPTIONS : { scan: SCAN } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "order-api", path: "/workspace/order-api" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "주문 API" }, { id: 2, project_id: 1, provider: "claude", status: "running", title: "상품 API" }] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "주문 조회를 고쳐줘", createdAt: "2026-12-25T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] },
      "/api/chats/2/messages": { messages: [{ id: "m2", role: "user", kind: "text", content: "상품 검색을 고쳐줘", createdAt: "2026-12-25T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] },
      "/api/projects/1/git/changes": { changes: [{ path: "src/Order.java", indexStatus: " ", worktreeStatus: "M", additions: 3, deletions: 1 }] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: responses[pathname] ?? {} });
  });
  return state;
}
// 다른 채팅을 보다가 온 상태를 만들고 상세 정보 창을 연다.
async function openDetail(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?tab=chat&project=1&chat=2"); await expect(page.getByText("상품 검색을 고쳐줘")).toBeVisible();
  await page.goto("/?tab=chat&project=1&chat=1"); await expect(page.getByText("주문 조회를 고쳐줘")).toBeVisible();
  // 화면이 처음부터 다시 열렸는지 가린다.
  await page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
  await page.getByRole("button", { name: /상세 정보 열기/ }).click();
  return page.getByRole("dialog", { name: "상세 정보" });
}
const kept = (page: Page): Promise<boolean> => page.evaluate(() => (window as unknown as { kept?: boolean }).kept === true);

test("상세 정보 창에서 뒤로가기를 누르면 한 겹씩 닫히고 채팅에 남는다", async ({ page }) => {
  await mockApi(page); const detail = await openDetail(page);
  await detail.getByRole("tab", { name: "작업" }).click();
  await expect(detail.getByText("17개는 확인하지 못했습니다.")).toBeVisible();
  await detail.getByRole("button", { name: "다시 검사하기" }).click();
  const dialog = page.getByRole("dialog", { name: "취약점 검사" }); await expect(dialog).toBeVisible();
  await page.goBack(); await expect(dialog).toHaveCount(0); await expect(detail).toBeVisible();
  await page.goBack(); await expect(detail).toHaveCount(0);
  await expect(page.getByText("주문 조회를 고쳐줘")).toBeVisible(); expect(await kept(page)).toBe(true);
  // 닫은 뒤에도 화면이 눌린다. 버튼으로 닫으면 남은 기록 없이 한 번에 앞 화면으로 간다.
  await page.getByRole("button", { name: /상세 정보 열기/ }).click(); await expect(detail).toBeVisible();
  await detail.getByRole("button", { name: "닫기", exact: true }).click(); await expect(detail).toHaveCount(0);
  await page.goBack(); await expect(page.getByText("상품 검색을 고쳐줘")).toBeVisible();
});

test("상세 정보 창에서 다른 화면으로 옮기면 뒤로가기 한 번으로 채팅에 돌아온다", async ({ page }) => {
  await mockApi(page); const detail = await openDetail(page);
  await detail.getByRole("button", { name: "변경 내용 보기" }).click();
  await expect(page).toHaveURL(/tab=git/); await expect(detail).toHaveCount(0);
  await page.goBack(); await expect(page).toHaveURL(/tab=chat.*chat=1|chat=1.*tab=chat/); await expect(page.getByText("주문 조회를 고쳐줘")).toBeVisible();
  await expect(detail).toHaveCount(0); expect(await kept(page)).toBe(true);
  // 서브 에이전트 창으로 옮겨도 상세 정보 창이 뒤에 남지 않는다.
  await page.getByRole("button", { name: /상세 정보 열기/ }).click(); await expect(detail).toBeVisible();
  // 화면이 넓어져 옆 칸으로 바뀌면 남은 기록도 함께 치운다.
  await page.setViewportSize({ width: 1440, height: 900 }); await expect(detail).toHaveCount(0);
  await expect(page.locator("aside.chat-detail")).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(window.history.state))).not.toContain("chat-detail");
});

test("처음에는 불러오는 중이라고 알리고, 다시 열면 받아 둔 목록을 바로 보여준다", async ({ page }) => {
  const state = await mockApi(page); let release = (): void => undefined;
  const hold = (): void => { state.hold = new Promise((resolve) => { release = () => { state.hold = null; resolve(); }; }); };
  hold(); const detail = await openDetail(page); const panel = detail.locator(".security-panel");
  await detail.getByRole("tab", { name: "작업" }).click();
  await expect(panel.getByText("불러오는 중…")).toBeVisible(); await page.screenshot({ path: "artifacts/264-detail-loading-mobile.png" });
  release(); await expect(panel.locator(".security-findings > li")).toHaveCount(33);
  await page.goBack(); await expect(detail).toHaveCount(0);
  // 응답이 오지 않아도 앞서 본 목록과 바뀐 파일이 보인다.
  hold(); await page.getByRole("button", { name: /상세 정보 열기/ }).click();
  await expect(panel.locator(".security-findings > li")).toHaveCount(33);
  await detail.getByRole("tab", { name: "상태" }).click(); await expect(detail.getByText("Order.java")).toBeVisible(); await detail.getByRole("tab", { name: "작업" }).click();
  await expect(panel.getByText("불러오는 중…")).toHaveCount(0);
  await panel.getByRole("button", { name: "이미 고쳤으면 다시 확인만 하기" }).click();
  await expect(panel.getByRole("button", { name: "브랜치를 불러오는 중…" })).toBeVisible();
  await panel.getByRole("button", { name: "브랜치를 불러오는 중…" }).scrollIntoViewIfNeeded(); await page.screenshot({ path: "artifacts/264-detail-again-mobile.png" });
  release(); await expect(panel.getByLabel("확인할 코드")).toBeVisible();
});

test("처음 여는 상세 정보 창도 미리 받아 둔 내용이 바로 보인다", async ({ page }) => {
  const state = await mockApi(page); await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?tab=chat&project=1&chat=1"); await expect(page.getByText("주문 조회를 고쳐줘")).toBeVisible();
  await expect.poll(() => state.asked).toBe(1); await page.waitForTimeout(200);
  // 창을 연 뒤의 요청에는 답이 오지 않는다.
  state.drop = 99; await page.getByRole("button", { name: /상세 정보 열기/ }).click();
  await expect(page.getByRole("dialog", { name: "상세 정보" }).locator(".security-findings > li")).toHaveCount(33, { timeout: 1_000 });
});

test("앱으로 돌아온 직후처럼 답이 오지 않으면 3초 뒤 다시 요청한다", async ({ page }) => {
  const state = await mockApi(page); state.drop = 2; const detail = await openDetail(page); await expect.poll(() => state.asked).toBeGreaterThan(0);
  await expect(detail.locator(".security-findings > li")).toHaveCount(33, { timeout: 6_000 });
  expect(state.asked).toBeGreaterThanOrEqual(3);
});
