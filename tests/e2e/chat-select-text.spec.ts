import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 글을 고르는 동안 답변이 들어와도 화면이 움직이지 않고, 고른 글이 그대로 복사되는지 확인한다(#374).
const text = (index: number, lines = 3): Record<string, unknown> => ({
  id: `m${index}`, role: index % 4 ? "assistant" : "user", kind: "text", createdAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString(),
  content: Array.from({ length: lines }, (_, line) => `[${index}-${line}] 결제 버튼을 빠르게 누르면 요청이 두 번 나가서 서버에서도 한 번 더 확인합니다.`).join("\n\n"),
});

// 긴 대화의 응답을 준비하고 같은 답변을 늘리거나 새 답변을 보낼 수 있게 한다.
async function open(page: Page, provider = "claude") {
  const state = { all: Array.from({ length: 60 }, (_, index) => text(index)), socket: undefined as WebSocketRoute | undefined, busy: 1 };
  await page.routeWebSocket("**/ws", (socket) => { state.socket = socket; });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const responses: Record<string, unknown> = {
      "/api/chats/1/messages": { messages: state.all, hasMore: false, queuedPrompts: [] },
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: provider, label: provider, usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider, status: "running", title: "긴 대화", busy: state.busy }, { id: 2, project_id: 1, provider, status: "running", title: "다른 대화", busy: 0 }] },
      "/api/chats/2/messages": { messages: Array.from({ length: 40 }, (_, index) => ({ ...text(index), id: `n${index}`, content: `[다른 ${index}] ${"다른 대화의 글입니다. ".repeat(12)}` })), hasMore: false, queuedPrompts: [] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      [`/api/models/${provider}`]: { options: { provider, models: [], efforts: [] } }, "/api/approvals": { approvals: [] },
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
// 브라우저가 실제로 선택한 글을 읽는다.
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
  const picked = await selection(page); expect(picked).toContain("[59-2]");
  await push({ ...text(59), content: text(59).content + " 같은 문단의 다음 문장입니다." }); expect(await selection(page)).toBe(picked);
  await push(text(59, 12)); expect(await selection(page)).toBe(picked);
  await push(text(61, 6)); await page.waitForTimeout(600); expect(await selection(page)).toBe(picked);
  await list.hover(); for (let step = 0; step < 12; step += 1) { await page.mouse.wheel(0, -600); await page.waitForTimeout(40); } await page.waitForTimeout(300);
  expect(await list.locator("[data-row-key]").count()).toBeLessThan(40); expect(await selection(page)).toBe(picked);
});

test("같은 줄에서 다시 여백까지 고르면 전의 긴 선택이 섞이지 않는다 (#374)", async ({ page }) => {
  await open(page, "codex");
  const list = page.locator(".conversation .messages"); const box = (await list.boundingBox())!;
  // 같은 곳에서 시작해 첫 번째만 크게 올린다.
  const drag = async (scroll: boolean): Promise<string> => {
    const from = await place(page, "[59-2]");
    await page.mouse.move(from.x + 200, from.y + 8); await page.mouse.down();
    await page.mouse.move(from.x + 100, box.y - 30, { steps: 12 });
    if (scroll) { await list.evaluate((el) => { el.scrollTop -= 4000; }); await page.waitForTimeout(400); }
    await page.mouse.up();
    return selection(page);
  };
  const long = await drag(true);
  expect(long).toContain("[45-");
  await page.evaluate(() => document.getSelection()!.removeAllRanges());
  await list.evaluate((el) => { el.scrollTop = el.scrollHeight; }); await expect(page.getByText("[59-2]")).toBeInViewport();
  const short = await drag(false);
  expect(short).toContain("[58-"); expect(short).not.toContain("[45-");
});

test("양 끝이 모두 줄 밖인 선택도 화면을 벗어난 뒤 그대로 복사된다 (#374)", async ({ page, context }) => {
  const { push } = await open(page, "grok");
  const list = page.locator(".messages");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await list.evaluate((element) => {
    const rows = element.querySelector(".message-rows")!;
    document.getSelection()!.setBaseAndExtent(element, element.childNodes.length, rows, rows.childNodes.length - 3);
  });
  await expect.poll(() => selection(page)).toContain("[57-0]");
  const picked = await selection(page);
  expect(picked).toContain("[59-2]"); expect(picked).not.toContain("[56-");
  await list.evaluate((el) => { el.scrollTop = 0; }); await expect(page.getByText("[0-0]")).toBeInViewport();
  await push(text(59, 12)); expect(await selection(page)).toBe(picked);
  await page.keyboard.press("Control+c");
  // 윈도우의 클립보드는 줄바꿈을 CRLF로 바꿔 담는다.
  expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe(picked);
});

test("휴대폰에서 포인터를 놓는 신호 없이 손잡이로 대화 밖까지 늘린 선택도 고정된다 (#374)", async ({ page }) => {
  const { push } = await open(page, "antigravity");
  await page.setViewportSize({ width: 384, height: 720 });
  const list = page.locator(".messages");
  await expect(page.getByText("[59-2]")).toBeInViewport();
  // 기기가 직접 손잡이를 처리할 때와 같이 선택 변경만 전달한다.
  await page.locator('[data-row-key="m59"] p').nth(1).evaluate((p) => {
    document.getSelection()!.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, 6);
  });
  await expect.poll(() => selection(page)).toBe("[59-1]");
  await list.evaluate((el) => document.getSelection()!.extend(el.parentNode!, el.parentNode!.childNodes.length));
  await expect.poll(() => selection(page)).toContain("[59-2]");
  const picked = await selection(page);
  await push(text(59, 12)); await push(text(60)); expect(await selection(page)).toBe(picked);
  // 대화 바깥에서 본문으로 고르는 방향도 확인한다.
  await list.evaluate((el) => {
    const text = el.querySelector('[data-row-key="m59"] p')!.firstChild!;
    document.getSelection()!.setBaseAndExtent(el.parentNode!, 0, text, 6);
  });
  await expect.poll(() => selection(page)).toContain("[58-1]");
  const backwards = await selection(page);
  await list.evaluate((el) => { el.scrollTop = 0; }); await expect(page.getByText("[0-0]")).toBeInViewport();
  expect(await selection(page)).toBe(backwards);
});

test("답변을 고른 채 Home을 누르면 위에 머물고, 선택을 푼 뒤 End로 내려가면 다시 따라간다 (#374)", async ({ page }) => {
  const { push } = await open(page); const list = page.locator(".messages");
  await list.focus(); const from = await place(page, "[59-1]");
  await page.mouse.move(from.x + 4, from.y + 8); await page.mouse.down(); await page.mouse.move(from.x + 190, from.y + 8, { steps: 5 }); await page.mouse.up();
  expect(await selection(page)).toContain("59-1]");
  const growing = push(text(59, 14));
  await page.getByText("[59-13]").waitFor({ state: "attached" });
  await page.keyboard.press("Home"); await growing;
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeLessThanOrEqual(1);
  await expect(page.getByText("[0-0]")).toBeInViewport(); await push(text(60));
  await expect(page.getByText("[0-0]")).toBeInViewport();
  await page.evaluate(() => document.getSelection()!.removeAllRanges());
  await list.focus(); await page.keyboard.press("End"); await expect(page.getByText("[60-2]")).toBeInViewport();
  await push(text(61)); await expect(page.getByText("[61-2]")).toBeInViewport();
});

test.describe("터치가 있는 휴대폰 화면", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("길게 누르는 동안 답변이 자라도 누른 글이 움직이지 않는다 (#374)", async ({ page }) => {
    const { push } = await open(page);
    await page.setViewportSize({ width: 384, height: 720 });
    await expect(page.getByText("[59-2]")).toBeInViewport();
    const from = await place(page, "[59-1]");
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x + 80, y: from.y + 8 }] });
    await page.waitForTimeout(650);
    await push(text(59, 10));
    expect(Math.abs((await place(page, "[59-1]")).y - from.y)).toBeLessThanOrEqual(1);
    // 리눅스 Chrome에는 휴대폰의 낱말 선택 메뉴가 없어 터치가 유지된 상태에서 브라우저로 한 낱말을 고른다.
    await page.locator('[data-row-key="m59"] p').nth(1).evaluate((p) => {
      const selection = document.getSelection()!;
      selection.collapse(p.firstChild!, p.textContent!.indexOf("결제"));
      selection.modify("extend", "forward", "word");
    });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => selection(page)).toContain("결제");
    const picked = await selection(page);
    await push(text(60)); expect(await selection(page)).toBe(picked);
    await page.screenshot({ path: "artifacts/374-touch.png" });
  });
});

// 앞줄을 늘리고, 목록이 보정하기 직전에 고른 글이 대화 상자 아래로 완전히 밀렸는지 읽는다.
async function growAbove(page: Page, growth: number, ids = [58]): Promise<boolean> {
  return page.locator(`[data-row-key="m${ids[0]}"]`).evaluate(async (row, [px, keys]) => {
    for (const key of keys) document.querySelector<HTMLElement>(`[data-row-key="m${key}"]`)!.style.paddingBottom = `${px}px`;
    const top = document.getSelection()!.getRangeAt(0).getBoundingClientRect().top;
    const bottom = row.closest(".messages")!.getBoundingClientRect().bottom;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return top >= bottom;
  }, [growth, ids] as const);
}

test("앞의 두 줄이 한꺼번에 크게 늘어도 고른 글이 제자리에 남는다 (#374)", async ({ page }) => {
  await open(page);
  await page.locator('[data-row-key="m59"] p').nth(1).evaluate((p) => document.getSelection()!.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, 6));
  await expect(page.getByText("[59-1]")).toBeInViewport();
  const before = await place(page, "[59-1]");
  expect(await growAbove(page, 450, [57, 58])).toBe(true);
  expect(Math.abs((await place(page, "[59-1]")).y - before.y)).toBeLessThanOrEqual(1);
  expect(await selection(page)).toBe("[59-1]");
});

test("글을 한 번 누른 직후 앞줄이 늘어도 읽던 자리가 밀리지 않는다 (#374)", async ({ page }) => {
  await open(page);
  // 57번까지 화면 위로 지나가게 두고 그 아래 글을 누른다.
  await page.locator(".messages").hover();
  await page.mouse.wheel(0, 5_000); await page.waitForTimeout(300);
  const from = await place(page, "[59-1]"); await page.mouse.click(from.x + 4, from.y + 8);
  const hidden = await page.locator("[data-row-key]").evaluateAll((rows) => { const top = rows[0].closest(".messages")!.getBoundingClientRect().top; return rows.filter((row) => row.getBoundingClientRect().bottom < top).map((row) => Number((row as HTMLElement).dataset.rowKey!.slice(1))); });
  expect(hidden.length).toBeGreaterThan(0);
  await growAbove(page, 300, [hidden.at(-1)!]);
  expect(Math.abs((await place(page, "[59-1]")).y - from.y)).toBeLessThanOrEqual(1);
});

for (const growth of [60, 900]) {
  test(`선택을 옮긴 뒤 앞줄이 ${growth}px 늘어도 새로 고른 글이 제자리에 남는다 (#374)`, async ({ page }) => {
    await open(page);
    // 선택을 해제하지 않고 옆 문단을 바로 고른다.
    const pick = (id: number) => page.locator(`[data-row-key="m${id}"] p`).nth(1).evaluate((p) => new Promise<void>((resolve) => {
      document.addEventListener("selectionchange", () => resolve(), { once: true });
      document.getSelection()!.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, 6);
    }));
    await pick(58); expect(await selection(page)).toBe("[58-1]");
    await pick(59); expect(await selection(page)).toBe("[59-1]");
    await expect(page.getByText("[59-1]")).toBeInViewport();
    const before = await place(page, "[59-1]");
    const outside = await growAbove(page, growth);
    if (growth === 900) expect(outside).toBe(true);
    expect(Math.abs((await place(page, "[59-1]")).y - before.y)).toBeLessThanOrEqual(1);
    expect(await selection(page)).toBe("[59-1]");
    if (growth === 900) await page.screenshot({ path: "artifacts/374-large-resize.png" });
  });
}

test("직접 스크롤해 고른 글을 벗어나면 앞줄이 크게 늘어도 읽던 자리에 머문다 (#374)", async ({ page }) => {
  await open(page);
  const from = await place(page, "[59-1]");
  await page.mouse.move(from.x + 2, from.y + 8); await page.mouse.down();
  await page.mouse.move(from.x + 200, from.y + 8, { steps: 5 }); await page.mouse.up();
  const picked = await selection(page); expect(picked).toContain("59-1]");
  // 57번을 방금 고른 59번의 자리로 옮긴다.
  await page.mouse.wheel(0, (await place(page, "[57-1]")).y - from.y);
  await expect(page.getByText("[59-1]")).not.toBeInViewport();
  await expect(page.getByText("[57-1]")).toBeInViewport();
  const before = await place(page, "[57-1]");
  await growAbove(page, 900);
  expect(Math.abs((await place(page, "[57-1]")).y - before.y)).toBeLessThanOrEqual(1);
  expect(await selection(page)).toBe(picked);
});

test("창 밖에서 마우스를 놓고 돌아오면 멈췄던 따라가기가 풀린다 (#374)", async ({ page }) => {
  const { push } = await open(page); const from = await place(page, "[59-1]");
  await page.locator('[data-row-key="m59"] p').nth(1).dispatchEvent("pointerdown", { pointerType: "mouse", button: 0, buttons: 1, clientX: from.x + 10, clientY: from.y + 8 });
  await push(text(59, 16));
  expect(Math.abs((await place(page, "[59-1]")).y - from.y)).toBeLessThanOrEqual(1);
  await page.mouse.move(from.x + 80, from.y + 8);
  await expect(page.getByText("[59-15]")).toBeInViewport();
});

test("입력창이 커져 고른 글이 가려지면 스크롤 입력 없이도 미룬 답변을 따라간다 (#374)", async ({ page }) => {
  const { push } = await open(page);
  const from = await place(page, "[59-1]");
  await page.mouse.move(from.x + 2, from.y + 8); await page.mouse.down();
  await page.mouse.move(from.x + 200, from.y + 8, { steps: 5 }); await page.mouse.up();
  const picked = await selection(page); expect(picked).toContain("59-1]");
  await push(text(59, 20));
  await expect(page.getByText("[59-19]")).not.toBeInViewport();
  await page.locator("form.composer").evaluate((form) => { form.style.minHeight = "300px"; });
  await expect(page.getByText("[59-19]")).toBeInViewport();
  expect(await selection(page)).toBe(picked);
});

test("글을 보내면 선택을 바로 풀고 내가 보낸 글까지 따라간다 (#374)", async ({ page }) => {
  const { push, finish } = await open(page); await finish();
  await page.locator("form.composer textarea").fill("다음 답변을 부탁합니다.");
  await page.locator('[data-row-key="m58"] p').nth(1).evaluate((p) => {
    document.getSelection()!.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, 6);
  });
  await push(text(59, 20)); expect(await selection(page)).toBe("[58-1]");
  // 마우스로 다른 곳을 눌러 먼저 선택을 풀지 않고, 폼의 전송 동작만 실행한다.
  await page.locator("form.composer").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => selection(page)).toBe("");
  await expect(page.locator(".messages").getByText("다음 답변을 부탁합니다.")).toBeInViewport();
});
