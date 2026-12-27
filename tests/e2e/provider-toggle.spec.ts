import { expect, test, type Page } from "@playwright/test";

type ProviderId = "codex" | "claude" | "grok";

// 공급자 3개와 기존 Grok 채팅이 있는 화면을 띄운다. 서버처럼 끈 공급자는 CLI 인증 상태에서 빼고,
// 사용 여부 변경 요청을 기록한다.
async function mockProviderApi(page: Page, initiallyEnabled: Record<ProviderId, boolean>) {
  const enabled = { ...initiallyEnabled };
  const puts: Array<{ provider: string; enabled: boolean }> = [];
  await page.addInitScript(() => {
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onclose?: () => void;
      constructor() { setTimeout(() => this.onopen?.(), 0); }
      addEventListener(): void {}
      removeEventListener(): void {}
      send(): void {}
      close(): void { this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeWebSocket });
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const toggle = pathname.match(/^\/api\/providers\/(codex|claude|grok)\/enabled$/);
    if (toggle && request.method() === "PUT") {
      const body = JSON.parse(request.postData() || "{}");
      enabled[toggle[1] as ProviderId] = body.enabled;
      puts.push({ provider: toggle[1], enabled: body.enabled });
      await route.fulfill({ json: { provider: toggle[1], enabled: body.enabled } });
      return;
    }
    const meta = (id: ProviderId, label: string) => ({ id, label, usageWindowId: "session", usageWindowLabels: {}, supportsPermissionMode: false, enabled: enabled[id] });
    const accountIds: Record<string, number> = { codex: 1, claude: 2, grok: 3 };
    const auth = (provider: string, authenticated: boolean) => ({ provider, accountId: accountIds[provider] ?? null, accountLabel: null, key: provider, installed: true, authenticated, running: false, exitCode: null });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [meta("codex", "Codex"), meta("claude", "Claude"), meta("grok", "Grok")] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled", grok: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/agent-accounts": { accounts: Object.entries(accountIds).map(([provider, id]) => ({ id, provider, label: "기본", is_default: 1 })), usageScope: "default" },
      "/api/agent-integrations": { integrations: [] },
      // 서버는 끈 공급자를 CLI 인증 상태에서 뺀다. Grok은 설치됐지만 로그인하지 않은 상태다.
      "/api/cli-auth": { providers: [auth("codex", true), auth("claude", true), ...(enabled.grok ? [auth("grok", false)] : []), auth("github", true)] },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/chats": { chats: [
        { id: 1, project_id: 1, provider: "claude", status: "stopped", title: "Claude 작업", busy: 0 },
        { id: 2, project_id: 1, provider: "grok", status: "stopped", title: "예전 Grok 작업", busy: 0 },
      ] },
    };
    if (/^\/api\/chats\/\d+\/messages$/.test(pathname)) { await route.fulfill({ json: { messages: [], hasMore: false } }); return; }
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  return { puts };
}

const noHorizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test("설정에서 Grok을 끄면 인증 창이 다시 뜨지 않고 새 채팅 버튼에서 빠지며 기존 채팅은 남는다 (#194)", async ({ page }) => {
  const { puts } = await mockProviderApi(page, { codex: true, claude: true, grok: true });
  await page.goto("/");
  // 기존 동작: 로그인 안 된 Grok 때문에 CLI 인증 창이 자동으로 열린다.
  const authDialog = page.getByRole("dialog", { name: "CLI 인증 관리" });
  await expect(authDialog).toBeVisible();
  await expect(authDialog.getByText("인증 필요", { exact: true })).toBeVisible();
  await authDialog.getByRole("button", { name: "닫기" }).click();

  await page.locator("header nav").getByRole("button", { name: "설정" }).click();
  await page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /공급자 사용/ }).click();
  const card = page.locator(".settings-detail");
  const grokToggle = card.getByLabel("Grok 사용");
  await expect(grokToggle).toBeChecked();
  await grokToggle.uncheck();
  await expect.poll(() => puts).toEqual([{ provider: "grok", enabled: false }]);
  await expect(card.getByText("Grok을(를) 껐습니다.")).toBeVisible();
  await expect(grokToggle).not.toBeChecked();
  await page.screenshot({ path: "artifacts/ui-provider-toggle-1440.png" });

  await page.locator("header nav").getByRole("button", { name: "채팅", exact: true }).click();
  const chatList = page.locator(".chat-list");
  await chatList.getByRole("button", { name: "새 채팅", exact: true }).click();
  const newChat = chatList.locator(".action-menu-panel");
  await expect(newChat.getByRole("button", { name: "Claude", exact: true })).toBeVisible();
  await expect(newChat.getByRole("button", { name: "Codex", exact: true })).toBeVisible();
  await expect(newChat.getByRole("button", { name: "Grok", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(chatList.getByText("예전 Grok 작업").first()).toBeVisible();

  // 새로고침해도 끈 Grok 때문에 인증 창이 다시 열리지 않는다.
  await page.reload();
  await expect(page.locator("header nav").getByRole("button", { name: "설정" })).toBeVisible();
  await page.waitForTimeout(800);
  await expect(authDialog).toHaveCount(0);
});

test("390px에서 공급자 사용 카드는 넘치지 않고 마지막으로 켜진 공급자는 끌 수 없다 (#194)", async ({ page }) => {
  await mockProviderApi(page, { codex: false, claude: true, grok: false });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "더보기", exact: true }).click();
  await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /설정/ }).click();
  await page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /공급자 사용/ }).click();
  const card = page.locator(".settings-detail");
  await expect(card.getByLabel("Claude 사용 (마지막 공급자는 끌 수 없음)")).toBeDisabled();
  await expect(card.getByLabel("Codex 사용")).not.toBeChecked();
  await expect(card.getByLabel("Grok 사용")).not.toBeChecked();
  expect(await noHorizontalOverflow(page)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-provider-toggle-390.png" });
});
