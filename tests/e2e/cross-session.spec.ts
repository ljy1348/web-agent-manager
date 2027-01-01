import { expect, test, type Page } from "@playwright/test";

const TAGGED = '<cross-session-message from="uds:/tmp/cc-socks/1.sock" hop-chain="92257b3c0ee2b3f1758c2587" from-name="리뷰 세션" from-mode="prompting">\n결제 모듈은 제가 고치는 중입니다. 환불 쪽만 봐 주세요.\n</cross-session-message>';

// 다른 Claude 세션과 메시지를 주고받고, 같은 대화가 다른 곳에도 열려 있는 채팅을 흉내 낸다.
async function open(page: Page, elsewhere: object | null, provider = "claude"): Promise<void> {
  const label = provider === "claude" ? "Claude" : "Codex";
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "x" },
      "/api/providers": { providers: [{ id: provider, label, usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider, status: "running", title: "환불 화면 고치기", busy: 1 }] },
      "/api/chats/1/open-elsewhere": { elsewhere },
      "/api/chats/1/messages": { messages: [
        { id: "m1", role: "user", kind: "text", content: "환불 화면을 고쳐 주세요." },
        { id: "m2", role: "system", kind: "peer_message", sender: "리뷰 세션", content: "환불 금액이 음수로 나옵니다. `refund.ts`를 확인해 주세요." },
        { id: "m3", role: "assistant", kind: "text", content: "확인했습니다. 부호가 뒤집혀 있었습니다." },
      ], hasMore: false, queuedPrompts: [], cliQueue: provider === "claude" ? { items: [TAGGED, "끝나면 표로 정리해 줘"], canSendNow: true } : { items: [], canSendNow: false } },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {},
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      [`/api/models/${provider}`]: { options: { provider, models: [], efforts: [] } },
    };
    return route.fulfill({ json: responses[new URL(route.request().url()).pathname] ?? {} });
  });
  await page.goto("/?chat=1");
}

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`다른 세션의 메시지는 보낸 쪽과 함께, 중복으로 열린 대화는 안내와 함께 보여준다 (${device}) #295 #296`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { where: "app", blocked: false });
    const peer = page.locator(".message.automatic");
    await expect(peer).toHaveCount(1);
    await expect(peer).toContainText("다른 Claude 세션 · 리뷰 세션");
    await expect(peer).toContainText("환불 금액이 음수로 나옵니다.");
    await expect(page.locator(".message.user")).toHaveCount(1);

    await expect(page.getByRole("status").filter({ hasText: "Claude 데스크톱 앱에도 열려 있습니다" })).toBeVisible();
    const panel = page.getByRole("region", { name: "대기 중인 요청" });
    await panel.locator(".queue-toggle").click();
    const queue = panel.getByRole("group", { name: "Claude 대기열" });
    await expect(queue).toContainText("다른 Claude 세션(리뷰 세션)이 보낸 메시지");
    await expect(queue).toContainText("환불 쪽만 봐 주세요.");
    await expect(queue).toContainText("끝나면 표로 정리해 줘");
    await expect(page.getByText("cross-session-message")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/295-peer-message-${device}.png` });
  });
}

test("Codex가 막은 대화는 보기만 된다고 알리고, 한 곳에만 열려 있으면 알리지 않는다 (#296)", async ({ page }) => {
  await open(page, { where: "unknown", blocked: true }, "codex");
  await expect(page.getByRole("status").filter({ hasText: "여기서는 보기만 됩니다" })).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await open(page, null, "codex");
  await expect(page.getByText("환불 화면을 고쳐 주세요.")).toBeVisible();
  await expect(page.getByText("한쪽만 쓰세요")).toHaveCount(0);
  await expect(page.getByText("보기만 됩니다")).toHaveCount(0);
});
