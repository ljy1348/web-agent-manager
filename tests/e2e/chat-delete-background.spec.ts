import { expect, test, type WebSocketRoute } from "@playwright/test";

// 연결이 멈춰 답이 오지 않으면 기다리는 중이라고 알리고, 다시 보내 마무리한다(#307).
test("답이 없는 삭제 요청을 알리고 다시 보낸다", async ({ page }) => {
  test.setTimeout(45_000);
  await page.setViewportSize({ width: 390, height: 844 });
  let chats = [{ id: 26, project_id: 1, provider: "codex", status: "stopped", title: "지울 채팅" }];
  let requests = 0;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats/delete") {
      requests += 1;
      if (requests === 1) return; // 첫 요청에는 답하지 않는다.
      chats = [];
      await route.fulfill({ status: 202, json: { deletedIds: [26] } }); return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex" }] }, "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
      "/api/chats": { chats: url.searchParams.get("scope") === "active" ? [] : chats }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null },
      "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/projects/1/session-backups": { backups: [] },
    };
    if (/\/messages$/.test(url.pathname)) { await route.fulfill({ json: { messages: [], hasMore: false } }); return; }
    await route.fulfill({ json: url.pathname === "/api/chats/26" ? { chat: chats[0] } : responses[url.pathname] ?? {} });
  });
  await page.goto("/?project=1&tab=chat&chat=26");
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  const list = page.getByLabel("모바일 메뉴");
  await list.getByRole("button", { name: "목록 메뉴" }).click();
  await list.getByRole("button", { name: "다중 선택", exact: true }).click();
  await list.getByLabel("채팅 #26 선택", { exact: true }).check();
  page.once("dialog", (dialog) => void dialog.accept());
  await list.getByRole("button", { name: "선택 백업 후 삭제" }).click();
  await expect(list.getByText("삭제 요청 중…")).toBeVisible();
  await expect(list.getByText("연결이 느려 삭제 요청의 답을 기다리고 있습니다.")).toBeVisible({ timeout: 8_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/307-delete-waiting-mobile.png" });
  await expect(page.getByText("1개 채팅을 목록에서 지웠습니다.").first()).toBeVisible({ timeout: 15_000 });
  expect(requests).toBe(2);
});

// 21개를 한 번에 지우면 목록에서 바로 사라지고, 서버가 지우지 못한 채팅만 이유와 함께 돌아온다(#112).
for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test.setTimeout(25_000);
  test(`여러 채팅 삭제를 서버에 맡긴다 (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const make = (id: number) => ({ id, project_id: 1, provider: id % 3 ? "codex" : "claude", status: "stopped", title: `운영 서버 배포 전 점검과 회귀 테스트 결과를 정리하는 긴 제목의 채팅 ${id}`, git_branch: null, delete_error: null as string | null });
    let chats = Array.from({ length: 24 }, (_, index) => make(index + 1));
    const requests: Array<{ chatIds: number[]; backup: boolean }> = [];
    const singles: string[] = [];
    let socket: WebSocketRoute | undefined;
    await page.routeWebSocket("**/ws", (route) => { socket = route; });
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/chats/delete") {
        const body = JSON.parse(route.request().postData() || "{}"); requests.push(body);
        chats = chats.filter((chat) => !body.chatIds.includes(chat.id));
        await route.fulfill({ status: 202, json: { deletedIds: body.chatIds } }); return;
      }
      if (route.request().method() === "DELETE") singles.push(url.pathname);
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }] }, "/api/projects": { projects: [{ id: 1, name: "sample", path: "/workspace/sample" }] },
        "/api/chats": { chats: url.searchParams.get("scope") === "active" ? [] : chats }, "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null },
        "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
        "/api/projects/1/session-backups": { backups: [{ id: "b", provider: "claude", title: "오래된 대화", backedUpAt: "2026-12-20T00:00:00.000Z", chatExists: false, auto: true }] },
      };
      if (/\/messages$/.test(url.pathname)) { await route.fulfill({ json: { messages: [], hasMore: false } }); return; }
      const single = /^\/api\/chats\/(\d+)$/.exec(url.pathname);
      await route.fulfill({ json: single ? { chat: chats.find((chat) => chat.id === Number(single[1])) } : responses[url.pathname] ?? {} });
    });
    await page.goto("/?project=1&tab=chat");
    if (viewport.name === "mobile") {
      await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).first().click();
      await page.getByRole("button", { name: "메뉴 열기" }).click();
    }
    const list = viewport.name === "mobile" ? page.getByLabel("모바일 메뉴") : page.locator(".chat-list");
    // 휴대폰에서는 가끔 쓰는 동작이 목록 메뉴 안에 있다.
    const openListMenu = async () => { if (viewport.name === "mobile") await list.getByRole("button", { name: "목록 메뉴" }).click(); };
    await openListMenu();
    await list.getByRole("button", { name: "다중 선택", exact: true }).click();
    for (let id = 1; id <= 21; id += 1) await list.getByLabel(`채팅 #${id} 선택`, { exact: true }).check();
    let confirmText = "";
    page.once("dialog", (dialog) => { confirmText = dialog.message(); void dialog.accept(); });
    await list.getByRole("button", { name: "선택 백업 후 삭제" }).click();
    await expect((viewport.name === "desktop" ? page.locator(".workspace") : list).getByText("21개 채팅을 목록에서 지웠습니다. 백업과 정리는 서버가 이어서 합니다.")).toBeVisible();
    expect(confirmText).toContain("백업할 기록이 없는 채팅은 그냥 삭제합니다");
    await expect(list.locator(".chat-item")).toHaveCount(3);
    expect(requests).toEqual([{ chatIds: Array.from({ length: 21 }, (_, index) => index + 1), backup: true, requestId: expect.any(String) }]);
    expect(singles).toEqual([]);

    // 작업공간에 커밋하지 않은 변경이 있어 지우지 못한 채팅은 이유와 함께 돌아온다.
    chats = [...chats, { ...make(7), delete_error: "작업공간에 커밋하지 않은 변경이 있어 삭제할 수 없습니다." }];
    socket!.send(JSON.stringify({ type: "chat_delete_failed", payload: { chatId: 7, title: "채팅 7", message: "커밋하지 않은 변경" } }));
    await expect(list.locator(".chat-delete-error")).toHaveText("삭제하지 못함: 작업공간에 커밋하지 않은 변경이 있어 삭제할 수 없습니다.");
    await openListMenu();
    await list.getByRole("button", { name: "백업 목록 보기 (1)" }).click();
    await expect(list.getByText("[자동] 오래된 대화")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await list.locator(".chat-delete-error").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/ui-chat-delete-background-${viewport.name}.png` });
  });
}
