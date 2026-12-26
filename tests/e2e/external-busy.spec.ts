import { expect, test } from "@playwright/test";

const base = { project_id: 1, project_name: "샘플 프로젝트", busy: 0, external_busy: 0, rate_limit_waiting: 0, origin: "user", created_at: "2026-12-23T00:00:00.000Z", updated_at: "2026-12-23T01:00:00.000Z" };
const chats = [
  { ...base, id: 1, provider: "claude", title: "결제 모듈 리팩터링과 회귀 테스트 보강", status: "stopped", external_busy: 1, model: "Opus 5.6" },
  { ...base, id: 2, provider: "codex", title: "문서 17개 코드 대조", status: "stopped", external_busy: 1, model: "gpt-6.2-sol" },
  { ...base, id: 3, provider: "claude", title: "WAM에서 돌고 있는 채팅", status: "running", busy: 1 },
  { ...base, id: 4, provider: "codex", title: "어제 끝난 대화", status: "stopped" },
];

for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`다른 앱에서 작업 중인 대화를 작업 중으로 묶고, 끝나면 앱 완료로 열려 있음에 둔다(${name}, #151·#197)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const state = structuredClone(chats); let send: (message: object) => void = () => undefined;
    await page.routeWebSocket("**/ws", (socket) => { send = (message) => socket.send(JSON.stringify(message)); });
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      const active = state.filter((chat) => chat.status === "running" || chat.external_busy || "external_done_at" in chat);
      const single = /^\/api\/chats\/(\d+)$/.exec(url.pathname);
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat", last_project_id: 1, last_chat_id: 1 }, csrfToken: "t" }, "/api/providers": { providers: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }] },
        "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] }, "/api/chats": { chats: url.searchParams.get("scope") === "active" ? active : state },
        "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null },
      };
      if (single) return route.fulfill({ json: { chat: state.find((chat) => chat.id === Number(single[1])) } });
      if (url.pathname.endsWith("/messages")) return route.fulfill({ json: { messages: [], hasMore: false } });
      await route.fulfill({ json: responses[url.pathname] ?? {} });
    });
    await page.goto("/?chat=1");
    if (name === "mobile") await page.getByRole("button", { name: "메뉴 열기" }).click();
    const row = page.locator(".active-chat-row:visible").filter({ hasText: "문서 17개" });
    await expect(row).toContainText("앱 작업중");
    await expect(page.locator(".active-chats-section:visible").filter({ hasText: "작업 중" }).locator(".active-chat-row")).toHaveCount(3);
    await page.screenshot({ path: `artifacts/ui-324-external-busy-${name}.png` });
    state[1]!.external_busy = 0;
    const doneAt = new Date().toISOString(); Object.assign(state[1]!, { external_done_at: doneAt });
    send({ type: "chat_external_busy", payload: { chatId: 2, busy: false, doneAt } });
    await expect(page.locator(".active-chats-section:visible").filter({ hasText: "열려 있음" }).locator(".active-chat-row")).toContainText("앱 완료");
    await expect(row).toHaveCount(1);
    await page.screenshot({ path: `artifacts/ui-197-external-done-${name}.png` });
  });
}
