import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 실제 승인 API처럼 처리 완료 이력을 유지해 원격 권한 카드가 사라지는지 확인한다.
async function mockApprovals(page: Page, pending = true) {
  const decisions: Array<{ decision: string; answer?: string }> = [];
  const approvals = [
    { id: "current", status: pending ? "pending" : "accepted", summary: "npm run lint" },
    { id: "accepted", status: "accepted", summary: "이전에 허용한 요청" },
    { id: "declined", status: "declined", summary: "이전에 거부한 요청" },
    { id: "dismissed", status: "dismissed", summary: "이전에 닫은 요청" },
  ].map(({ summary, ...item }) => ({
    ...item, chat_id: 9, provider: "codex", request_type: "permission",
    request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: summary } }),
  }));
  let remoteSocket: WebSocketRoute | undefined;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.routeWebSocket("**/ws?node=node-1", (socket) => { remoteSocket = socket; });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith("/api/federation/nodes/node-1/api/")) {
      const remote = pathname.slice("/api/federation/nodes/node-1/api".length);
      if (remote === "/approvals/current/decision" && route.request().method() === "POST") {
        const body = route.request().postDataJSON();
        decisions.push(body);
        approvals[0].status = body.decision === "dismiss" ? "dismissed" : body.decision === "accept" ? "accepted" : "declined";
        return route.fulfill({ status: 204 });
      }
      const responses: Record<string, unknown> = {
        "/projects": { projects: [{ id: 3, name: "원격 프로젝트", path: "/work", chat_count: 1 }] },
        "/providers": { providers: [{ id: "codex", label: "Codex" }] },
        "/providers/capabilities": { providers: [] },
        "/agent-accounts": { accounts: [] },
        "/projects/3/session-backups": { backups: [] },
        "/usage": { usage: [] },
        "/approvals": { approvals },
        "/chats": { chats: [{ id: 9, title: "원격 채팅", provider: "codex", project_id: 3, status: "running", busy: 0 }] },
        "/chats/9/messages": { messages: [{ id: "message-1", role: "assistant", content: "권한 요청 처리 확인" }], hasMore: false },
      };
      return route.fulfill({ json: responses[remote] ?? {} });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", access_scope: "standard" }, csrfToken: "ui-test", temporary: false },
      "/api/providers": { providers: [] }, "/api/providers/capabilities": { providers: [] }, "/api/agent-accounts": { accounts: [] },
      "/api/projects": { projects: [] }, "/api/usage": { usage: [] },
      "/api/system": {}, "/api/runtime": {}, "/api/slack": {}, "/api/ntfy": {}, "/api/approvals": { approvals: [] },
      "/api/security/deployment": { issues: [] },
      "/api/federation/nodes": { nodes: [{ id: "node-1", name: "작업용 PC", base_url: "https://remote.example.test", created_at: "2026-09-30", updated_at: "2026-09-30" }] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  return {
    decisions,
    // 원격 컴퓨터에서 처리된 요청의 상태 변경과 실시간 이벤트를 재현한다.
    async resolveRemotely(): Promise<void> {
      await expect.poll(() => !!remoteSocket).toBe(true);
      approvals[0].status = "accepted";
      remoteSocket!.send(JSON.stringify({ type: "approval_resolved", payload: { id: "current", decision: "accept", chatId: 9 } }));
    },
  };
}

// 화면 폭에 맞는 메뉴로 컴퓨터 관리 화면을 연다.
async function openComputers(page: Page, mobile = false): Promise<void> {
  if (mobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  if (mobile) {
    await page.getByRole("button", { name: "더보기", exact: true }).click();
    await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /컴퓨터/ }).click();
  } else {
    await page.locator("header nav").getByRole("button", { name: "컴퓨터", exact: true }).click();
  }
  await expect(page.locator(".federation-computer-card")).toContainText("작업용 PC");
  await expect(page.locator(".federation-computer-card")).toContainText("연결됨");
}

for (const action of [
  { decision: "accept", label: "1회 허용", mobile: false },
  { decision: "decline", label: "거부", mobile: true },
  { decision: "dismiss", label: "닫기", mobile: false },
]) {
  test(`컴퓨터 권한 요청은 ${action.label} 후 카드와 개수가 사라진다`, async ({ page }) => {
    const { decisions } = await mockApprovals(page);
    await openComputers(page, action.mobile);
    const view = page.locator(".federation-page");
    const current = view.locator(".approval", { hasText: "npm run lint" });
    await expect(current).toBeVisible();
    await current.getByRole("button", { name: action.label, exact: true }).click();
    await expect.poll(() => decisions).toEqual([{ decision: action.decision }]);
    await expect(view.locator(".approval")).toHaveCount(0);
    await expect(view.getByText(/대기 중인 권한 요청/)).toHaveCount(0);
    const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/federation/nodes/node-1/api/approvals");
    await view.locator(".federation-computer-card").getByRole("button", { name: "새로고침", exact: true }).click();
    await refreshed;
    await expect(view.locator(".approval")).toHaveCount(0);
  });
}

test("컴퓨터 권한 요청에는 완료 이력이 빠지고 대기 중인 요청만 표시된다", async ({ page }) => {
  await mockApprovals(page);
  await openComputers(page);
  const view = page.locator(".federation-page");
  await expect(view.locator(".approval")).toHaveCount(1);
  await expect(view).toContainText("대기 중인 권한 요청 (1)");
  await expect(view.getByText(/이전에 (허용|거부|닫은)/)).toHaveCount(0);
});

test("완료 이력만 있는 컴퓨터는 권한 요청 영역을 표시하지 않는다", async ({ page }) => {
  await mockApprovals(page, false);
  await openComputers(page);
  await expect(page.locator(".federation-page .approval")).toHaveCount(0);
  await expect(page.locator(".federation-page").getByText(/대기 중인 권한 요청/)).toHaveCount(0);
});

test("원격 컴퓨터에서 처리한 권한 요청은 실시간으로 사라진다", async ({ page }) => {
  const { resolveRemotely, decisions } = await mockApprovals(page);
  await openComputers(page);
  // 통합 워크스페이스로 진입하면 원격 WebSocket(/ws?node=node-1)을 통해 실시간 approval_resolved를 수신한다.
  await page.locator(".federation-computer-card").getByRole("button", { name: "워크스페이스 열기", exact: true }).click();
  await expect(page.locator(".inline-approvals .approval", { hasText: "npm run lint" })).toBeVisible();
  await resolveRemotely();
  await expect(page.locator(".inline-approvals .approval")).toHaveCount(0);
  expect(decisions).toEqual([]);
});
