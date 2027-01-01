import { expect, test, type Page } from "@playwright/test";

// 채팅을 다른 작업 폴더로 옮기는 메뉴(#267)와 작업 폴더 밖 접근 카드(#268), 모든 폴더 항상 허용(#293)을 확인한다.
const TREE = "/workspace/shop-web-payment-retry";
const outside = (id: string, payload: unknown) => ({ id, chat_id: 1, chat_title: "결제 재시도", chat_project_id: 1, chat_origin: "user", provider: "codex", status: "pending", request_type: "permission", request_payload: JSON.stringify(payload), created_at: "2026-12-27 00:00:00" });

async function mockApi(page: Page, approvals: unknown[]) {
  const sent: Array<{ path: string; body: unknown }> = [];
  let move: unknown = null;
  let allowOutside = 0; let browserAuto = 0; let browserSites = 0;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === "POST" && /git\/move|decision/.test(pathname)) {
      const body = JSON.parse(route.request().postData() || "{}"); sent.push({ path: pathname, body });
      if (pathname.endsWith("/move")) move = body.cancel ? null : { path: body.path, status: "pending", error: null };
    }
    if (route.request().method() === "PUT" && pathname.endsWith("/browser-auto")) {
      const body = JSON.parse(route.request().postData() || "{}"); sent.push({ path: pathname, body }); browserAuto = body.enabled ? 1 : 0;
      return route.fulfill({ json: { auto: { enabled: body.enabled } } });
    }
    if (route.request().method() === "PUT" && pathname.endsWith("/browser-sites")) {
      const body = JSON.parse(route.request().postData() || "{}"); sent.push({ path: pathname, body }); browserSites = body.enabled ? 1 : 0;
      return route.fulfill({ json: { auto: { enabled: body.enabled } } });
    }
    if (route.request().method() === "PUT" && pathname.endsWith("/outside-access")) {
      const body = JSON.parse(route.request().postData() || "{}"); sent.push({ path: pathname, body }); allowOutside = body.enabled ? 1 : 0;
    }
    const workspace = { chatId: 1, branch: "main", path: "/workspace/shop-web", mode: "shared", dirty: true, canSwitch: false, move, branches: [{ name: "main", remote: false, checkedOutPath: "/workspace/shop-web" }],
      worktrees: [{ path: "/workspace/shop-web", branch: "main", main: true, appManaged: false, assignedChatId: 1 }, { path: TREE, branch: "fix/payment-retry-timeout", main: false, appManaged: false, assignedChatId: 9 }] };
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "codex", status: "running", title: "결제 재시도", busy: 1, git_branch: "main", allow_outside: allowOutside, browser_auto: browserAuto, browser_sites: browserSites }] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "결제 재시도 시간을 고쳐 주세요.", createdAt: "2026-12-27T00:00:00.000Z" }], hasMore: false },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] }, "/api/projects/1/git/workspace": workspace, "/api/projects/1/git/move": workspace,
      "/api/projects/1/git/workspaces": { workspaces: workspace.worktrees }, "/api/approvals": { approvals }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: responses[pathname] ?? {} });
  });
  return sent;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`일하는 채팅도 다른 작업 폴더로 옮기기를 예약하고 취소한다 (${viewport.name})`, async ({ page }) => {
    const sent = await mockApi(page, []);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    if (viewport.name === "mobile") await page.locator(".workspace-status").click();
    const control = page.locator(".chat-detail .git-branch-control");
    await control.getByRole("button", { name: "Git 작업공간 변경" }).click();
    await control.getByLabel("옮길 작업 폴더 선택").selectOption(TREE);
    await expect(control).toContainText("일하는 중이면 끝난 뒤에 옮깁니다");
    await control.getByRole("button", { name: "채팅을 선택한 폴더로 옮기기" }).click();
    await expect(control).toContainText(`일이 끝나면 옮깁니다: ${TREE}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/267-chat-move-${viewport.name}.png` });
    await control.getByRole("button", { name: "취소", exact: true }).click();
    await expect(control).not.toContainText("일이 끝나면 옮깁니다");
    expect(sent.map((item) => item.body)).toEqual([{ chatId: 1, path: TREE }, { chatId: 1, cancel: true }]);
  });

  test(`작업 폴더 밖 접근은 어디인지 보여주고, 폴더 허용과 채팅 옮기기를 고른다 (${viewport.name})`, async ({ page }) => {
    const sent = await mockApi(page, [
      outside("a1", { tool_name: "Bash", tool_input: { command: `cd ${TREE} && npm test` }, outside: [TREE], folders: [TREE], worktree: TREE }),
      outside("a2", { tool_name: "Read", tool_input: { file_path: "/etc/hosts" }, outside: ["/etc/hosts"], folders: [], worktree: null }),
    ]);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    const card = (text: string) => page.locator(".approval").filter({ hasText: text }).first();
    await expect(card("npm test")).toContainText("작업 폴더 밖");
    await expect(card("npm test").locator("footer button, .approval-actions button, button.primary, button.danger").first()).toBeVisible();
    for (const name of ["1회 허용", "이 폴더 계속 허용", "모든 폴더 항상 허용", "허용하고 채팅 옮기기", "거부"]) await expect(card("npm test").getByRole("button", { name, exact: true })).toBeVisible();
    await expect(card("/etc/hosts").getByRole("button", { name: "이 폴더 계속 허용" })).toHaveCount(0);
    await expect(card("/etc/hosts").getByRole("button", { name: "모든 폴더 항상 허용" })).toBeVisible();
    for (const text of ["npm test", "/etc/hosts"]) expect(await card(text).evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await card("npm test").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/268-outside-${viewport.name}.png` });
    await card("npm test").getByRole("button", { name: "허용하고 채팅 옮기기" }).click();
    await expect.poll(() => sent).toEqual([{ path: "/api/approvals/a1/decision", body: expect.objectContaining({ decision: "acceptAndMove" }) }]);
  });

  test(`이 채팅만 모든 폴더를 항상 허용하고 다시 끈다 (${viewport.name})`, async ({ page }) => {
    const sent = await mockApi(page, [outside("a2", { tool_name: "Read", tool_input: { file_path: "/etc/hosts" }, outside: ["/etc/hosts"], folders: [], worktree: null })]);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    await page.locator(".approval").filter({ hasText: "/etc/hosts" }).first().getByRole("button", { name: "모든 폴더 항상 허용" }).click();
    await expect.poll(() => sent.at(-1)).toEqual({ path: "/api/approvals/a2/decision", body: expect.objectContaining({ decision: "acceptAllFolders" }) });
    if (viewport.name === "mobile") await page.locator(".workspace-status").click();
    await page.getByRole("tab", { name: "설정" }).click();
    const toggle = page.locator(".chat-detail").getByRole("switch", { name: "이 채팅은 모든 폴더 항상 허용" });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/293-allow-outside-${viewport.name}.png` });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(sent.slice(1)).toEqual([true, false].map((enabled) => ({ path: "/api/chats/1/outside-access", body: { enabled } })));
  });

  test(`이 채팅의 AI 브라우저가 사이트를 묻지 않게 켜고 끈다 (#394, ${viewport.name})`, async ({ page }) => {
    const sent = await mockApi(page, []);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    if (viewport.name === "mobile") await page.locator(".workspace-status").click();
    await page.getByRole("tab", { name: "설정" }).click();
    const detail = page.locator(".chat-detail"); const toggle = detail.getByRole("switch", { name: "이 채팅은 사이트 조작 자동 허용" });
    await expect(detail).toContainText("처음 쓰는 사이트마다 묻습니다");
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(detail).toContainText("카드 정보 입력과 결제는 묻습니다");
    await expect(detail.getByRole("switch", { name: "이 채팅은 결제까지 자동 허용" })).not.toBeChecked();
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/394-browser-sites-${viewport.name}.png` });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(sent).toEqual([true, false].map((enabled) => ({ path: "/api/chats/1/browser-sites", body: { enabled } })));
  });

  test(`이 채팅의 AI 브라우저가 결제까지 묻지 않게 켜고 끈다 (#346, ${viewport.name})`, async ({ page }) => {
    const sent = await mockApi(page, []);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    if (viewport.name === "mobile") await page.locator(".workspace-status").click();
    await page.getByRole("tab", { name: "설정" }).click();
    const toggle = page.locator(".chat-detail").getByRole("switch", { name: "이 채팅은 결제까지 자동 허용" });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(page.locator(".chat-detail")).toContainText("실제로 돈이 나갈 수 있습니다");
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/346-browser-auto-${viewport.name}.png` });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(sent).toEqual([true, false].map((enabled) => ({ path: "/api/chats/1/browser-auto", body: { enabled } })));
  });
}
