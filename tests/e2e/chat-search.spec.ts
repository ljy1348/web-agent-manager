import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 지난 대화를 검색해 찾은 자리로 이동하고, 다시 최신 대화로 돌아오는지 확인한다(#162).
const TOTAL = 900;
const FOUND = 300;
const LINE = "결제 버튼을 빠르게 누르면 요청이 두 번 나가서 서버에서도 주문 번호로 한 번 더 확인합니다. ";

function makeMessage(index: number, total = TOTAL): Record<string, unknown> {
  const base = { id: `m${index}`, createdAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString(), kind: "text" };
  if (index === FOUND) return { ...base, role: "assistant", content: `[${index}] 중복 결제는 멱등 키로 막았습니다.` };
  if (index % 5 === 0) return { ...base, role: "user", content: `[${index}] 이어서 진행해 주세요` };
  if (index % 5 === 3) return { ...base, role: "assistant", kind: "tool", content: `도구 호출: Bash\n{"command":"npm test -- ${index}"}` };
  return { ...base, role: "assistant", content: `[${index}] ${LINE.repeat(1 + (index * 7) % 9)}${index === total - 1 ? "마지막 답" : ""}` };
}

// 실제 서버처럼 before·around·after로 구간을 잘라 준다.
async function mockApi(page: Page) {
  const state = { all: Array.from({ length: TOTAL }, (_, index) => makeMessage(index)), socket: undefined as WebSocketRoute | undefined, searches: [] as string[], indexing: 0, prompts: 0, unsupported: false, restores: 0, backupLists: 0 };
  const chats = [
    { id: 1, project_id: 1, provider: "claude", status: "stopped", title: "주문 중복 막기" },
    { id: 2, project_id: 1, provider: "codex", status: "stopped", title: "로그인 화면 정리" },
  ];
  await page.routeWebSocket("**/ws", (socket) => { state.socket = socket; });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const messages = /^\/api\/chats\/(\d+)\/messages$/.exec(url.pathname);
    if (messages) {
      if (messages[1] !== "1") return route.fulfill({ json: { messages: [{ id: "x1", role: "user", kind: "text", content: "로그인 화면을 정리해줘", createdAt: "2026-12-20T00:00:00.000Z" }], hasMore: false, hasNewer: false, queuedPrompts: [] } });
      const limit = Number(url.searchParams.get("limit") || 60);
      const at = (name: string): number => state.all.findIndex((message) => message.id === url.searchParams.get(name));
      let end = url.searchParams.has("before") ? at("before") : state.all.length;
      let start = Math.max(0, end - limit);
      if (at("around") >= 0) { start = Math.max(0, at("around") - limit / 2); end = Math.min(state.all.length, start + limit); }
      if (at("after") >= 0) { start = at("after") + 1; end = Math.min(state.all.length, start + limit); }
      return route.fulfill({ json: { messages: state.all.slice(start, end), hasMore: start > 0, hasNewer: end < state.all.length, queuedPrompts: [] } });
    }
    if (url.pathname === "/api/session-backups/b1/restore") {
      state.restores += 1;
      if (!chats.some((chat) => chat.id === 3)) chats.unshift({ id: 3, project_id: 1, provider: "claude", status: "stopped", title: "되돌린 환불 채팅" });
      return route.fulfill({ status: 201, json: { chat: chats[0], resumable: true, permissionsUnknown: false } });
    }
    if (url.pathname === "/api/projects/1/session-backups") state.backupLists += 1;
    if (url.pathname === "/api/chats/search") {
      if (state.unsupported) return route.fulfill({ status: 404, json: { error: "채팅을 찾을 수 없습니다." } });
      state.searches.push(url.search);
      const q = url.searchParams.get("q")!;
      const found = q.includes("옮긴") ? [{ chatId: 2, title: "로그인 화면 정리", provider: "codex", projectId: 1, projectName: "shop-web", updatedAt: "2026-12-20 01:00:00", titleMatch: false, count: 1, earlierAccount: "회사 계정", hits: [{ messageId: "earlier", role: "assistant", createdAt: "2026-12-10T05:00:00.000Z", snippet: "옮긴 계정에서 나눈 답변" }] }] : q.includes("환불") ? [{ chatId: null, title: "지운 환불 채팅", provider: "claude", projectId: 1, projectName: "shop-web", updatedAt: "2026-12-20 01:00:00", titleMatch: true, count: 1, hits: [{ messageId: "x1", role: "user", createdAt: "2026-12-20T00:00:00.000Z", snippet: "환불 화면" }], backup: { id: "b1", backedUpAt: "2026-12-21T00:00:00.000Z" } }] : q.includes("결제") ? [
        { chatId: 1, title: "주문 중복 막기", provider: "claude", projectId: 1, projectName: "shop-web", updatedAt: "2026-12-20 01:00:00", titleMatch: false, count: 41, hits: [
          { messageId: `m${FOUND}`, role: "assistant", createdAt: "2026-12-01T05:00:00.000Z", snippet: "중복 결제는 멱등 키로 막았습니다." },
          { messageId: "m6", role: "assistant", createdAt: "2026-12-01T00:06:00.000Z", snippet: `…${LINE.repeat(2)}…` },
        ] },
        ...Array.from({ length: 9 }, (_, index) => ({ chatId: 20 + index, title: `결제 모듈 점검 ${index + 1} — 제목이 아주 길어서 한 줄에 다 들어가지 않는 채팅입니다`, provider: ["codex", "grok", "antigravity"][index % 3], projectId: 2, projectName: "정산 자동화", updatedAt: "2025-11-02 01:00:00", titleMatch: true, count: 1, hits: [{ messageId: "z", role: "user", createdAt: "2025-11-02T01:00:00.000Z", snippet: "결제 실패 로그를 확인해줘. src/payments/very/long/path/without/any/space/PaymentConfirmationController.ts" }] })),
      ] : [];
      const indexing = state.indexing > 0;
      if (indexing) state.indexing -= 1;
      return route.fulfill({ json: { terms: q.split(/\s+/), results: indexing ? [] : found, truncated: false, indexing, indexedAt: null } });
    }
    const single = /^\/api\/chats\/(\d+)$/.exec(url.pathname);
    if (single) return route.fulfill({ json: { chat: chats.find((chat) => chat.id === Number(single[1])) } });
    if (url.pathname === "/api/chats/1/prompts" || url.pathname === "/api/chats/1/prompt") state.prompts += 1;
    if (url.pathname === "/api/auth/chat-view-mode") return route.fulfill({ json: route.request().postDataJSON() });
    const provider = (id: string, label: string) => ({ id, label, usageWindowId: "five_hour", supportsPermissionMode: false });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [provider("claude", "Claude"), provider("codex", "Codex"), provider("grok", "Grok"), provider("antigravity", "agy")] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}

async function openSearch(page: Page): Promise<void> {
  const button = page.getByRole("button", { name: "대화 검색" });
  // 화면이 그려지기 전에 보면 넓은 화면에서도 메뉴 버튼을 찾다가 멈춘다.
  await expect(button.or(page.getByRole("button", { name: "메뉴 열기" })).filter({ visible: true }).first()).toBeVisible();
  if (!(await button.isVisible())) await page.getByRole("button", { name: "메뉴 열기" }).first().click();
  await button.click();
}

// 글이 대화 화면 안에 실제로 보이는지 확인한다.
async function expectInView(page: Page, text: string): Promise<void> {
  await expect(page.locator(".conversation .messages").getByText(text)).toBeInViewport();
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`지난 대화를 찾아 그 자리로 갔다가 최신 대화로 돌아온다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    state.indexing = 1;
    await page.setViewportSize(viewport);
    await page.goto("/?chat=2");
    await expect(page.getByText("로그인 화면을 정리해줘")).toBeVisible();
    await openSearch(page);
    const dialog = page.getByRole("dialog", { name: "대화 검색" });
    await dialog.getByLabel("찾을 말").fill("결");
    await expect(dialog.getByRole("status")).toHaveText("두 글자 이상 입력하세요.");
    await dialog.getByLabel("찾을 말").fill("결제");
    await expect(dialog.getByRole("status")).toContainText("지난 대화를 읽는 중");
    // 색인이 끝나면 다시 입력하지 않아도 결과가 나온다.
    await expect(dialog.getByText("이 채팅에 39곳 더 있음")).toBeVisible({ timeout: 8_000 });
    await expect(dialog.locator("mark").first()).toHaveText("결제");
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    // 긴 미리보기는 잘리지 않고 다음 줄로 넘어간다.
    expect((await dialog.locator(".chat-search-hit").nth(1).boundingBox())!.height).toBeGreaterThan(50);
    await page.screenshot({ path: `artifacts/344-chat-search-${viewport.name}.png` });

    await dialog.getByRole("button", { name: /멱등 키로 막았습니다/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/chat=1/);
    await expectInView(page, `[${FOUND}] 중복`);
    await expect(page.locator(".message-focused")).toContainText(`[${FOUND}]`);
    await page.waitForTimeout(500);
    await expectInView(page, `[${FOUND}] 중복`);
    await page.screenshot({ path: `artifacts/344-chat-search-found-${viewport.name}.png` });

    // 과거를 보는 동안 새 답이 와도 자리와 순서가 바뀌지 않는다.
    state.all.push(makeMessage(TOTAL, TOTAL + 1));
    state.socket!.send(JSON.stringify({ type: "history_updated", payload: { chatId: 1 } }));
    await page.waitForTimeout(600);
    await expectInView(page, `[${FOUND}] 중복`);
    // 아래로 내려가면 빠진 곳 없이 이어진다.
    const list = page.locator(".conversation .messages");
    await list.hover();
    const seen = new Set<number>();
    for (let step = 0; step < 400 && !seen.has(FOUND + 131); step += 1) {
      await page.mouse.wheel(0, 500);
      await page.waitForTimeout(25);
      for (const value of (await list.innerText()).matchAll(/\[(\d+)\]/g)) seen.add(Number(value[1]));
    }
    const expected = Array.from({ length: 130 }, (_, index) => FOUND + 1 + index).filter((index) => index % 5 !== 3);
    expect(expected.filter((index) => !seen.has(index))).toEqual([]);

    await page.getByRole("button", { name: "최신 대화로" }).click();
    await expectInView(page, "마지막 답");
    await expect(page.getByRole("button", { name: "최신 대화로" })).toHaveCount(0);
    // 최신으로 돌아온 뒤에는 새 답을 다시 따라간다.
    state.all.push({ id: "tail", role: "assistant", kind: "text", content: "새로 도착한 답", createdAt: new Date(Date.UTC(2026, 11, 3)).toISOString() });
    state.socket!.send(JSON.stringify({ type: "history_updated", payload: { chatId: 1 } }));
    await expectInView(page, "새로 도착한 답");

    // 이미 열린 채팅에서도 불러오지 않은 옛 글로 갈 수 있다.
    await openSearch(page);
    await dialog.getByLabel("찾을 말").fill("결제");
    await dialog.getByRole("button", { name: /주문 번호로 한 번 더/ }).first().click();
    await expectInView(page, "[6]");
  });
}

test("검색에서 백업을 되돌리면 채팅 목록과 백업 목록에도 바로 반영되고, 채팅을 열 때는 백업 목록을 다시 받지 않는다 (#405)", async ({ page }) => {
  const state = await mockApi(page);
  page.on("dialog", (dialogBox) => void dialogBox.accept());
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?chat=2");
  await expect(page.getByText("로그인 화면을 정리해줘")).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "대화 검색" });
  const before = state.backupLists;
  await openSearch(page);
  await dialog.getByLabel("찾을 말").fill("결제");
  await dialog.getByRole("button", { name: /멱등 키로 막았습니다/ }).click();
  await expect(page).toHaveURL(/chat=1/);
  expect(state.backupLists).toBe(before);
  await openSearch(page);
  await dialog.getByLabel("찾을 말").fill("환불");
  await dialog.getByRole("button", { name: /지운 환불 채팅/ }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/chat=3/);
  await expect(page.getByText("되돌린 환불 채팅").first()).toBeVisible();
  expect(state.restores).toBe(1);
  expect(state.backupLists).toBe(before + 1);
});

test("계정을 바꾸기 전에 나눈 대화는 어느 계정인지 보이고, 누르면 복원하지 않고 그 채팅을 연다 (#435)", async ({ page }) => {
  const state = await mockApi(page); await page.goto("/?chat=1"); await expect(page.getByText("마지막 답")).toBeVisible(); const dialog = page.getByRole("dialog", { name: "대화 검색" });
  await openSearch(page); await dialog.getByLabel("찾을 말").fill("옮긴"); await expect(dialog.getByText("앞 계정 회사 계정의 대화")).toBeVisible();
  await dialog.getByRole("button", { name: /옮긴 계정에서 나눈 답변/ }).click(); await expect(dialog).toBeHidden(); await expect(page).toHaveURL(/chat=2/); await expect(page.getByText("로그인 화면을 정리해줘")).toBeVisible(); expect(state.restores).toBe(0);
});

test("프로젝트 하나로 좁히고, 이전 버전 컴퓨터에서는 업데이트를 안내한다", async ({ page }) => {
  const state = await mockApi(page);
  await page.goto("/?chat=2");
  await openSearch(page);
  const dialog = page.getByRole("dialog", { name: "대화 검색" });
  await dialog.getByLabel("찾을 말").fill("결제");
  await dialog.getByLabel("shop-web에서만 찾기").check();
  await expect.poll(() => state.searches.at(-1)).toContain("projectId=1");
  await dialog.getByLabel("찾을 말").fill("없는말");
  await expect(dialog.getByRole("status")).toHaveText("찾은 대화가 없습니다.");
  state.unsupported = true;
  await dialog.getByLabel("찾을 말").fill("다시");
  await expect(dialog.getByRole("alert")).toContainText("새 버전으로 업데이트");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/chat=2/);
});
