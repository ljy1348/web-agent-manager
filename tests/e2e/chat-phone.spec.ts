import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { PhoneInfo, PhoneState } from "../../src/shared/phones";

// 채팅의 AI가 휴대폰을 쓰는 동안의 표시와 멈추기, 결제 허용, 채팅 설정의 켜는 방법을 확인한다(#372).
async function open(page: Page, width: number, phones: PhoneInfo[] | null, autoForAll = false): Promise<{ push: (state: Partial<PhoneState>) => void; sent: Array<[string, unknown]> }> {
  const sent: Array<[string, unknown]> = []; let socket: WebSocketRoute | undefined; let state: PhoneState = { chatId: 1, phone: null, active: false, stopped: false, approval: null }; let auto = 0;
  await page.setViewportSize({ width, height: 844 });
  await page.routeWebSocket("**/ws", (route) => { socket = route; });
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const { pathname } = new URL(request.url());
    if (request.method() !== "GET" && pathname.includes("/phone")) {
      const body = request.postDataJSON() as { enabled?: boolean }; sent.push([pathname, body]);
      if (pathname.endsWith("phone-auto")) { auto = body.enabled ? 1 : 0; return route.fulfill({ json: { auto: { enabled: body.enabled } } }); }
      state = { ...state, approval: null, ...(pathname.endsWith("stop") ? { stopped: true, active: false } : pathname.endsWith("resume") ? { stopped: false } : {}) }; return route.fulfill({ json: { state } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" }, "/api/providers": { providers: [{ id: "codex", label: "Codex", supportsPermissionMode: true }] }, "/api/agent-accounts": { accounts: [] },
      "/api/projects": { projects: [{ id: 1, name: "장보기", path: "/workspace/shop" }] }, "/api/chats": { chats: [{ id: 1, project_id: 1, project_name: "장보기", provider: "codex", status: "running", title: "휴대폰으로 장보기", busy: 1, git_branch: "main", phone_auto: auto }] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "우유를 주문해 줘", createdAt: "2026-12-31T01:00:00.000Z" }], hasMore: false }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] },
    };
    if (pathname === "/api/chats/1/phone") return phones ? route.fulfill({ json: { state, phones, autoForAll } }) : route.fulfill({ status: 404, json: { error: "없음" } });
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?project=1&chat=1"); await expect(page.getByText("우유를 주문해 줘")).toBeVisible();
  return { sent, push: (next) => { state = { ...state, ...next }; socket!.send(JSON.stringify({ type: "phone_state", payload: state })); } };
}

for (const width of [390, 1440]) test(`휴대폰을 쓰는 동안 표시가 보이고, 결제를 허용하고 멈출 수 있다 (${width})`, async ({ page }) => {
  const { push, sent } = await open(page, width, [{ id: "a", name: "samsung SM-F966N", status: "ready" }]); const card = page.locator(".phone-requests"); await expect(card).toHaveCount(0);
  push({ phone: "samsung SM-F966N", active: true }); await expect(card).toContainText("AI가 휴대폰을 쓰고 있습니다"); await expect(card).toContainText("SM-F966N");
  push({ approval: { id: "p1", chatId: 1, kind: "payment", phone: "samsung SM-F966N", app: "쇼핑", summary: "쇼핑에서 결제: 합계 12,000원 결제하기", summaryText: { text: "{app}에서 결제: {what}", values: { app: "쇼핑", what: "합계 12,000원 결제하기" } } } });
  await expect(card).toContainText("합계 12,000원 결제하기"); await expect(card).toHaveAttribute("role", "alert");
  for (const button of await card.getByRole("button").all()) { const box = (await button.boundingBox())!; expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width); if (width < 700) expect(box.height).toBeGreaterThanOrEqual(44); }
  await page.screenshot({ path: `artifacts/ui-chat-phone-${width}.png` });
  await card.getByRole("button", { name: "허용" }).click(); await expect(card).not.toContainText("12,000원"); expect(sent).toEqual([["/api/chats/1/phone/approval", { id: "p1", allow: true }]]);
  await card.getByRole("button", { name: "멈추기" }).click(); await expect(card).toContainText("휴대폰 조작을 멈췄습니다"); await card.getByRole("button", { name: "다시 쓰게 하기" }).click(); await expect(card).toHaveCount(0);
  // 다른 채팅의 상태는 보이지 않는다.
  push({ chatId: 2, active: true }); await page.waitForTimeout(200); await expect(card).toHaveCount(0);
});

test("채팅 설정에서 쓸 수 있는 휴대폰과 켜는 방법을 보고 자동 허용을 켠다", async ({ page }) => {
  const { sent } = await open(page, 1440, [{ id: "a", name: "samsung SM-F966N", status: "asleep" }, { id: "b", name: "Google Pixel 9", status: "off" }, { id: "c", name: "LGE V50", status: "old" }]);
  const detail = page.locator("aside.chat-detail"); await detail.getByRole("tab", { name: "설정" }).click(); const section = detail.locator("section", { has: page.getByRole("heading", { name: "휴대폰", exact: true }) });
  await expect(section.locator("li")).toHaveText(["samsung SM-F966N 쓸 수 있음", "Google Pixel 9 앱 설정(톱니)의 '휴대폰 조작'을 켜 주세요", "LGE V50 새 앱을 설치해 주세요"]); await section.scrollIntoViewIfNeeded(); await section.screenshot({ path: "artifacts/ui-chat-phone-settings.png" });
  await section.getByRole("switch").click(); await expect(section).toContainText("실제로 돈이 나갈 수 있습니다"); expect(sent).toEqual([["/api/chats/1/phone-auto", { enabled: true }]]);
});

test("앱 설정에서 모든 채팅을 자동 허용했으면 채팅 설정에도 묻지 않는다고 알린다", async ({ page }) => {
  await open(page, 1440, [{ id: "a", name: "samsung SM-F966N", status: "ready" }], true); const detail = page.locator("aside.chat-detail"); await detail.getByRole("tab", { name: "설정" }).click(); const section = detail.locator("section", { has: page.getByRole("heading", { name: "휴대폰", exact: true }) });
  await expect(section).toContainText("이 채팅도 카드 정보 입력과 결제를 묻지 않습니다"); await expect(section).not.toContainText("결제 단계에서만 묻습니다"); await expect(section.getByRole("switch")).not.toBeChecked(); await section.scrollIntoViewIfNeeded(); await section.screenshot({ path: "artifacts/ui-chat-phone-auto-all.png" });
});

test("휴대폰이 없으면 켜는 방법을 알리고, 옛 버전의 컴퓨터에서는 보이지 않는다", async ({ page }) => {
  await open(page, 1440, []); const detail = page.locator("aside.chat-detail"); await detail.getByRole("tab", { name: "설정" }).click(); await expect(detail).toContainText("아이폰은 다른 앱을 조작할 방법이 없어"); await page.unrouteAll({ behavior: "ignoreErrors" });
  await open(page, 1440, null); await detail.getByRole("tab", { name: "설정" }).click(); await expect(detail).toContainText("AI 브라우저"); await expect(detail.getByRole("heading", { name: "휴대폰", exact: true })).toHaveCount(0);
});
