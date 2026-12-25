import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 이전 메시지를 불러오거나 답변이 들어오는 동안에도 읽던 자리가 움직이지 않는지 픽셀로 확인한다(#132).
const TOTAL = 399;
const PAGE = 30;
const LINE = "결제 버튼을 빠르게 누르면 요청이 두 번 나가서 서버에서도 주문 번호로 한 번 더 확인합니다. ";

// 실제 대화처럼 짧은 질문, 긴 답변, 표, 코드, 도구 기록이 섞인 메시지를 만든다.
function makeMessage(index: number): Record<string, unknown> {
  const base = { id: `m${index}`, createdAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString() };
  const kind = index % 9;
  if (kind === 0) return { ...base, role: "user", kind: "text", content: `[${index}] 이어서 진행해 주세요` };
  if (kind === 3 || kind === 4) return { ...base, role: "assistant", kind: "tool", content: `도구 호출: Bash\n{"command":"npm test -- ${index}"}` };
  if (kind === 6) return { ...base, role: "assistant", kind: "text", content: `[${index}] 바뀐 파일\n\n| 파일 | 내용 |\n|---|---|\n${Array.from({ length: 6 }, (_, row) => `| src/file-${row}.ts | ${LINE} |`).join("\n")}` };
  if (kind === 7) return { ...base, role: "assistant", kind: "text", content: `[${index}] 코드\n\n\`\`\`ts\n${"const value = 1;\n".repeat(14)}\`\`\`` };
  return { ...base, role: "assistant", kind: "text", content: `[${index}] ${LINE.repeat(1 + (index * 7) % 11)}` };
}

// 실제 서버처럼 커서(before) 기준으로 이전 구간을 잘라 주는 API를 흉내 낸다.
async function mockApi(page: Page) {
  const state = { all: Array.from({ length: TOTAL }, (_, index) => makeMessage(index)), socket: undefined as WebSocketRoute | undefined, olderRequests: 0, hold: null as Promise<void> | null };
  await page.routeWebSocket("**/ws", (socket) => { state.socket = socket; });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats/1/messages") {
      const before = url.searchParams.get("before");
      const end = before ? state.all.findIndex((message) => message.id === before) : state.all.length;
      if (before) { state.olderRequests += 1; if (state.hold) await state.hold; }
      const start = Math.max(0, end - PAGE);
      return route.fulfill({ json: { messages: state.all.slice(start, end), hasMore: start > 0, queuedPrompts: [] } });
    }
    if (url.pathname === "/api/auth/chat-view-mode") return route.fulfill({ json: route.request().postDataJSON() });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "긴 대화", busy: 1 }] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/approvals": { approvals: [] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}

// 화면 가운데에 보이는 메시지의 번호와 위치를 읽는다.
function readAnchor(page: Page): Promise<{ text: string; top: number }> {
  return page.evaluate(() => {
    const box = document.querySelector(".conversation .messages")!.getBoundingClientRect();
    const rows = [...document.querySelectorAll<HTMLElement>(".conversation .messages [data-index]")];
    const row = rows.find((item) => /\[\d+\]/.test(item.textContent ?? "") && item.getBoundingClientRect().bottom > box.top + box.height / 3)!;
    return { text: /\[\d+\]/.exec(row.textContent!)![0], top: row.getBoundingClientRect().top - box.top };
  });
}

// 같은 메시지가 지금 있는 위치를 읽는다. 화면에서 사라졌으면 null이다.
function topOf(page: Page, text: string): Promise<number | null> {
  return page.evaluate((label) => {
    const box = document.querySelector(".conversation .messages")!.getBoundingClientRect();
    const row = [...document.querySelectorAll<HTMLElement>(".conversation .messages [data-index]")].find((item) => item.textContent!.includes(label));
    return row ? row.getBoundingClientRect().top - box.top : null;
  }, text);
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`이전 메시지를 불러와도 읽던 자리가 그대로다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    const list = page.locator(".conversation .messages");
    await expect(page.getByText(`[${TOTAL - 1}]`)).toBeVisible();
    await page.waitForTimeout(600);
    await list.hover();
    const jumps: number[] = [];
    for (let round = 0; round < 4; round += 1) {
      let release = (): void => undefined;
      state.hold = new Promise((resolve) => { release = resolve; });
      const requested = state.olderRequests;
      for (let step = 0; step < 200 && state.olderRequests === requested; step += 1) { await page.mouse.wheel(0, -900); await page.waitForTimeout(40); }
      expect(state.olderRequests).toBe(requested + 1);
      await page.waitForTimeout(200);
      const anchor = await readAnchor(page);
      state.hold = null;
      release();
      await page.waitForTimeout(500);
      const top = await topOf(page, anchor.text);
      jumps.push(top === null ? Number.POSITIVE_INFINITY : Math.round(Math.abs(top - anchor.top)));
    }
    console.log(`${viewport.name} 불러오기 이동(px): ${jumps.join(", ")}`);
    expect(Math.max(...jumps)).toBeLessThanOrEqual(2);
  });

  test(`위로 넘기는 동안 손가락이 움직인 만큼만 움직인다 (${viewport.name})`, async ({ page }) => {
    // 50번을 차례로 재므로 서버가 바쁘면 기본 제한(30초)에 닿는다.
    test.setTimeout(90_000);
    const state = await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    await expect(page.getByText(`[${TOTAL - 1}]`)).toBeVisible();
    await page.waitForTimeout(600);
    await page.locator(".conversation .messages").hover();
    const errors: number[] = [];
    for (let step = 0; step < 50; step += 1) {
      const anchor = await readAnchor(page);
      await page.mouse.wheel(0, -300);
      await page.waitForTimeout(60);
      // 서버가 바빠 휠이 아직 반영되지 않았으면 움직일 때까지 기다렸다가 잰다.
      for (let wait = 0; wait < 40 && (await topOf(page, anchor.text)) === anchor.top; wait += 1) await page.waitForTimeout(25);
      const top = await topOf(page, anchor.text);
      errors.push(top === null ? Number.POSITIVE_INFINITY : Math.round(Math.abs(top - anchor.top - 300)));
      // 읽는 동안에도 답변이 계속 들어온다.
      if (step % 6 === 5) {
        state.all.push(makeMessage(state.all.length));
        state.socket?.send(JSON.stringify({ type: "history_updated", payload: { chatId: 1 } }));
      }
    }
    const worst = Math.max(...errors);
    console.log(`${viewport.name} 넘기기 오차(px): 최대 ${worst}, 3px 넘은 횟수 ${errors.filter((value) => value > 3).length}/50, 이전 불러오기 ${state.olderRequests}번`);
    expect(worst).toBeLessThanOrEqual(3);
  });
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`터미널과 대시보드를 거쳐 돌아와도 보던 자리에서 이어진다 (${viewport.name}, #136)`, async ({ page }) => {
    await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    const last = page.getByText(`[${TOTAL - 1}]`);
    const mode = async (label: string): Promise<void> => {
      if (viewport.name === "mobile") await page.getByRole("button", { name: "채팅 메뉴" }).click();
      await page.getByRole("button", { name: label }).click();
    };
    const tab = (label: string): Promise<void> => page.getByRole("navigation").getByRole("button", { name: label, exact: true }).first().click();
    // 터미널 → 대시보드 → 채팅(터미널) → 채팅 모드를 차례로 거친다.
    const roundTrip = async (): Promise<void> => {
      await mode("터미널 모드");
      await expect(page.locator(".terminal-panel")).toBeVisible();
      await tab("대시보드");
      await expect(page.locator(".conversation, .terminal-panel")).toHaveCount(0);
      await tab("채팅");
      await expect(page.locator(".terminal-panel")).toBeVisible();
      await mode("채팅 모드");
      await expect(page.locator(".conversation .messages [data-index]").first()).toBeVisible();
      await page.waitForTimeout(700);
    };
    await expect(last).toBeVisible();
    await page.waitForTimeout(600);
    await roundTrip();
    await expect(last).toBeInViewport();

    await page.locator(".conversation .messages").hover();
    for (let step = 0; step < 4; step += 1) { await page.mouse.wheel(0, -500); await page.waitForTimeout(150); }
    await page.waitForTimeout(500);
    const before = await readAnchor(page);
    await roundTrip();
    expect(Math.abs((await topOf(page, before.text))! - before.top)).toBeLessThan(4);
    // 터미널을 거치지 않고 다른 화면만 다녀와도 같다.
    await tab("대시보드");
    await tab("채팅");
    await page.waitForTimeout(700);
    expect(Math.abs((await topOf(page, before.text))! - before.top)).toBeLessThan(4);
  });
}
