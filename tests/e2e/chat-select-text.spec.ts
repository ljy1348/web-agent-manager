import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 글을 고르는 동안 답변이 들어와도 화면이 움직이지 않고, 고른 글이 그대로 복사되는지 확인한다(#374).
const text = (index: number, lines = 3): Record<string, unknown> => ({
  id: `m${index}`, role: index % 4 ? "assistant" : "user", kind: "text", createdAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString(),
  content: Array.from({ length: lines }, (_, line) => `[${index}-${line}] 결제 버튼을 빠르게 누르면 요청이 두 번 나가서 서버에서도 한 번 더 확인합니다.`).join("\n\n"),
});

async function open(page: Page) {
  const state = { all: Array.from({ length: 60 }, (_, index) => text(index)), socket: undefined as WebSocketRoute | undefined, busy: 1 };
  await page.routeWebSocket("**/ws", (socket) => { state.socket = socket; });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const responses: Record<string, unknown> = {
      "/api/chats/1/messages": { messages: state.all, hasMore: false, queuedPrompts: [] },
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "긴 대화", busy: state.busy }, { id: 2, project_id: 1, provider: "claude", status: "running", title: "다른 대화", busy: 0 }] },
      "/api/chats/2/messages": { messages: Array.from({ length: 40 }, (_, index) => ({ ...text(index), id: `n${index}`, content: `[다른 ${index}] ${"다른 대화의 글입니다. ".repeat(12)}` })), hasMore: false, queuedPrompts: [] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/approvals": { approvals: [] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto("/?chat=1");
  await expect(page.getByText("[59-2]")).toBeVisible(); await page.waitForTimeout(600);
  // 마지막 답변을 길게 하거나 새 답변을 붙이고 알린다.
  const push = async (message: Record<string, unknown>): Promise<void> => {
    state.all = [...state.all.filter((item) => item.id !== message.id), message]; state.socket!.send(JSON.stringify({ type: "history_updated", payload: { chatId: 1 } })); await page.waitForTimeout(500);
  };
  // 턴이 끝났다고 알린다.
  const finish = async (): Promise<void> => { state.busy = 0; state.socket!.send(JSON.stringify({ type: "chat_busy", payload: { chatId: 1, busy: false } })); state.socket!.send(JSON.stringify({ type: "history_updated", payload: { chatId: 1 } })); await page.waitForTimeout(500); };
  return { push, finish };
}

// 글자가 화면의 어디에 있는지 읽는다.
async function place(page: Page, label: string) { return (await page.locator(".messages p", { hasText: label }).first().boundingBox())!; }
const selection = (page: Page): Promise<string> => page.evaluate(() => document.getSelection()!.toString());

test("맨 아래에서 글을 고르는 동안 답변이 자라거나 새로 와도 고른 부분이 달라지지 않는다 (#374)", async ({ page }) => {
  const { push } = await open(page);
  const from = await place(page, "[58-1]"); const to = await place(page, "[59-0]");
  await page.mouse.move(from.x + 4, from.y + 8); await page.mouse.down(); await page.mouse.move(from.x + 200, from.y + 8, { steps: 4 });
  await push(text(59, 12)); await push(text(60, 6));
  expect(Math.abs((await place(page, "[58-1]")).y - from.y)).toBeLessThanOrEqual(1);
  await page.mouse.move(to.x + 200, to.y + 8, { steps: 6 }); await page.mouse.up();
  const picked = await selection(page); expect(picked).toContain("[58-2]"); expect(picked).toContain("[59-0]"); expect(picked).not.toContain("[59-1]"); expect(picked).not.toContain("[57-");
  // 손을 떼고 골라 둔 동안에도 그대로다.
  await push(text(61, 6)); await page.waitForTimeout(600); expect(await selection(page)).toBe(picked); expect(Math.abs((await place(page, "[58-1]")).y - from.y)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: "artifacts/374-select-text.png" });
  // 선택을 풀면 밀린 만큼 내려가 다시 따라간다.
  await page.mouse.click(from.x + 300, from.y + 8); await expect(page.getByText("[61-5]")).toBeInViewport(); await push(text(62, 6)); await expect(page.getByText("[62-5]")).toBeInViewport();
});

test("고른 글이 화면을 벗어나도 문서에 남아 빠짐없이 복사된다 (#374)", async ({ page }) => {
  await open(page);
  const from = await place(page, "[59-2]"); await page.mouse.move(from.x + 300, from.y + 8); await page.mouse.down(); await page.mouse.move(from.x + 200, from.y - 20, { steps: 3 });
  for (let step = 0; step < 14; step += 1) { await page.mouse.wheel(0, -300); await page.waitForTimeout(60); }
  await page.mouse.move(from.x + 100, 400, { steps: 3 }); await page.waitForTimeout(100); await page.mouse.up();
  const picked = await selection(page); const rows = [...new Set([...picked.matchAll(/\[(\d+)-/g)].map((found) => Number(found[1])))];
  expect(rows.length).toBeGreaterThan(15); expect(rows).toEqual(Array.from({ length: rows.length }, (_, index) => 60 - rows.length + index));
});

for (const viewport of [{ name: "mobile", width: 384, height: 720 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`글 옆 여백이나 글 사이로 끌어도 위의 글까지 고르지 않는다 (${viewport.name}, #374)`, async ({ page }) => {
    await open(page); await page.setViewportSize(viewport); await page.waitForTimeout(500);
    const list = page.locator(".conversation .messages"); const box = (await list.boundingBox())!; const top = await list.evaluate((element) => element.scrollTop);
    const from = await place(page, "[59-1]"); const above = await place(page, "[58-2]");
    await page.mouse.move(from.x + 120, from.y + 8); await page.mouse.down();
    // 왼쪽 끝, 오른쪽 끝, 두 답변 사이의 빈 곳을 차례로 지난다.
    for (const [x, y] of [[box.x + 2, from.y + 8], [box.x + box.width - 12, from.y + 8], [box.x + 2, (above.y + above.height + from.y) / 2], [box.x + 2, above.y + 4]]) {
      await page.mouse.move(x, y, { steps: 5 }); await page.waitForTimeout(150);
      const picked = await selection(page); expect(picked, `${x},${y}`).not.toContain("[58-1]"); expect(picked).not.toContain("[57-");
      expect(Math.abs(await list.evaluate((element) => element.scrollTop) - top)).toBeLessThanOrEqual(1);
    }
    await page.mouse.up();
  });
}

test("입력창을 쓰다가 글을 눌러도 화면이 멈춰 있고, 고르는 중에 턴이 끝나도 풀면 다시 따라간다 (#374)", async ({ page }) => {
  const { push, finish } = await open(page); const list = page.locator(".conversation .messages");
  await page.locator(".conversation textarea, .composer textarea, textarea").first().click();
  const from = await place(page, "[59-1]"); await page.mouse.move(from.x + 4, from.y + 8); await page.mouse.down(); await page.waitForTimeout(600);
  await push(text(59, 14)); expect(Math.abs((await place(page, "[59-1]")).y - from.y)).toBeLessThanOrEqual(1);
  await page.mouse.move(from.x + 200, from.y + 8, { steps: 4 }); await page.mouse.up(); await finish(); expect(Math.abs((await place(page, "[59-1]")).y - from.y)).toBeLessThanOrEqual(1);
  await page.mouse.click(from.x + 300, from.y + 8); await expect.poll(() => list.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThanOrEqual(2);
  await push(text(61, 6)); await expect(page.getByText("[61-5]")).toBeInViewport();
});

test("글을 골라 둔 채 위아래로 옮기거나 채팅을 바꿔도 화면이 튀지 않는다 (#374)", async ({ page }) => {
  await open(page); const list = page.locator(".conversation .messages"); const top = (): Promise<number> => list.evaluate((element) => element.scrollTop);
  const pick = async (label: string): Promise<void> => { const at = await place(page, label); await page.mouse.move(at.x + 4, at.y + 8); await page.mouse.down(); await page.mouse.move(at.x + 200, at.y + 8, { steps: 4 }); await page.mouse.up(); };
  await pick("[59-1]"); await list.evaluate((element) => { element.scrollTop = 0; }); await page.waitForTimeout(600); expect(await top()).toBeLessThanOrEqual(1); await expect(page.getByText("[0-0]")).toBeInViewport();
  await page.mouse.click(5, 5); await pick("[1-1]"); await list.evaluate((element) => { element.scrollTop = element.scrollHeight; }); await page.waitForTimeout(600); await expect(page.getByText("[59-2]")).toBeInViewport();
  // 숨은 글자가 대화 상자 밖으로 나가면 글을 찾을 때 화면 전체가 밀려 올라간다.
  expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("body *")].filter((element) => element.querySelector(".messages") && element.scrollHeight > element.clientHeight + 1).map((element) => element.className))).toEqual([]);
  await pick("[59-1]"); await page.getByText("다른 대화", { exact: true }).first().click(); // 늦게 맞추면 대화의 맨 위가 잠깐 보였다가 뛴다. 새 글이 그려진 뒤 매 장면을 본다.
  const late = await page.evaluate(async () => {
    const box = document.querySelector(".conversation .messages")!; const from = performance.now(); let since = 0; let wrong = 0;
    while (performance.now() - from < 2_000) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (!box.textContent!.includes("[다른")) continue;
      since ||= performance.now(); if (box.scrollHeight - box.scrollTop - box.clientHeight > 24) wrong = performance.now() - since;
    }
    return wrong;
  });
  expect(late).toBeLessThan(300); await expect(page.getByText("[다른 39]")).toBeInViewport();
  // 처음 재는 줄의 높이를 맞추면 스크롤 값은 달라지므로, 보이는 글이 굴린 만큼만 내려가는지 본다.
  const look = (label?: string): Promise<{ label: string; y: number }> => list.evaluate((element, wanted) => {
    const row = [...element.querySelectorAll<HTMLElement>("[data-row-key]")].find((item) => wanted ? item.dataset.rowKey === wanted : item.getBoundingClientRect().top >= element.getBoundingClientRect().top)!;
    return { label: row.dataset.rowKey!, y: row.getBoundingClientRect().top };
  }, label);
  await list.hover(); for (let step = 0; step < 6; step += 1) { const before = await look(); await page.mouse.wheel(0, -300); await expect.poll(async () => Math.abs((await look(before.label)).y - before.y - 300)).toBeLessThanOrEqual(3); await page.waitForTimeout(200); expect(Math.abs((await look(before.label)).y - before.y - 300)).toBeLessThanOrEqual(3); }
});

test("고른 글이 화면 밖이면 선택을 남겨 둔 채로도 새 답변을 따라간다 (#374)", async ({ page }) => {
  const { push } = await open(page); const list = page.locator(".conversation .messages"); await list.hover(); await page.mouse.wheel(0, -2_500); await page.waitForTimeout(400);
  const label = await list.evaluate((element) => { const top = element.getBoundingClientRect().top + 150; return [...element.querySelectorAll("p")].find((item) => item.getBoundingClientRect().top > top)!.textContent!.slice(0, 7).trim(); });
  const at = await place(page, label); await page.mouse.move(at.x + 4, at.y + 8); await page.mouse.down(); await page.mouse.move(at.x + 200, at.y + 8, { steps: 4 }); await page.mouse.up(); const picked = await selection(page); expect(picked.length).toBeGreaterThan(3);
  for (let step = 0; step < 12; step += 1) { await page.mouse.wheel(0, 600); await page.waitForTimeout(40); } await expect(page.getByText("[59-2]")).toBeInViewport();
  await push(text(59, 14)); await expect(page.getByText("[59-13]")).toBeInViewport(); await push(text(61, 6)); await expect(page.getByText("[61-5]")).toBeInViewport(); expect(await selection(page)).toBe(picked);
});

test("대화 밖까지 끌어 고르며 굴러가도 가운데 글이 빠지지 않는다 (#374)", async ({ page }) => {
  await open(page); const list = page.locator(".conversation .messages"); const box = (await list.boundingBox())!; const from = await place(page, "[59-2]");
  await page.mouse.move(from.x + 300, from.y + 8); await page.mouse.down(); await page.mouse.move(from.x + 200, box.y + 60, { steps: 6 }); await page.mouse.move(from.x + 200, box.y - 30, { steps: 6 });
  for (let step = 0; step < 14; step += 1) { await page.mouse.wheel(0, -300); await page.mouse.move(from.x + 200 + step % 2, box.y - 30); await page.waitForTimeout(60); }
  await list.evaluate((element) => { element.scrollTop -= 1_500; }); await page.waitForTimeout(300); await page.mouse.up();
  const picked = async (): Promise<number[]> => [...new Set([...(await selection(page)).matchAll(/\[(\d+)-/g)].map((found) => Number(found[1])))];
  const rows = await picked(); expect(rows.length).toBeGreaterThan(8); expect(rows).toEqual(Array.from({ length: rows.length }, (_, index) => 60 - rows.length + index));
  // 놓은 뒤 맨 아래로 돌아오거나 더 위로 올려도 고른 부분은 그대로다.
  for (const where of ["bottom", "top"]) { await list.evaluate((element, to) => { element.scrollTop = to === "top" ? 0 : element.scrollHeight; }, where); await page.waitForTimeout(500); expect(await picked()).toEqual(rows); }
});

test("대화 아래로 끌어 고른 뒤 온 새 답변은 섞이지 않고, 옛 글을 올려 보아도 줄을 쌓지 않는다 (#374)", async ({ page }) => {
  const { push } = await open(page); const list = page.locator(".conversation .messages"); const box = (await list.boundingBox())!; const from = await place(page, "[59-1]");
  await page.mouse.move(from.x + 4, from.y + 8); await page.mouse.down(); await page.mouse.move(from.x + 60, box.y + box.height - 20, { steps: 5 }); await page.mouse.move(from.x + 60, box.y + box.height + 30, { steps: 5 }); await page.mouse.up();
  const picked = await selection(page); expect(picked).toContain("[59-2]"); await push(text(61, 6)); await page.waitForTimeout(600); expect(await selection(page)).toBe(picked);
  await list.hover(); for (let step = 0; step < 12; step += 1) { await page.mouse.wheel(0, -600); await page.waitForTimeout(40); } await page.waitForTimeout(300);
  expect(await list.locator("[data-row-key]").count()).toBeLessThan(40); expect(await selection(page)).toBe(picked);
});
