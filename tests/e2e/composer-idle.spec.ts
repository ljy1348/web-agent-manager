import { expect, test, type Page } from "@playwright/test";

// 입력창은 쓰지 않을 때 한 줄로 줄고, 누르면 첨부 줄까지 펼쳐진다(#159).
async function open(page: Page, width: number, height: number): Promise<{ interrupts: number }> {
  const state = { interrupts: 0 };
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/chats/1/interrupt") { state.interrupts += 1; return route.fulfill({ status: 204 }); }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour" }] }, "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "입력창 확인", busy: 1 }] },
      "/api/chats/1/messages": { messages: Array.from({ length: 24 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", kind: "text", content: `${index}번째 글입니다. 대화가 길어서 화면을 넘칩니다.` })), hasMore: false },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/usage": { usage: [] }, "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?chat=1");
  await expect(page.getByText("23번째 글입니다")).toBeVisible();
  return state;
}

for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`쓰지 않을 때 한 줄, 누르면 펼쳐진다 (${name})`, async ({ page }) => {
    const state = await open(page, width, height);
    const row = page.locator(".composer-row");
    const input = page.getByPlaceholder("질문을 입력하세요");
    const attach = page.getByRole("button", { name: "파일 첨부" });
    const rowHeight = async () => Math.round((await row.boundingBox())!.height);
    const send = page.getByRole("button", { name: "전송" });
    // 한 줄일 때는 첨부 버튼이 안내 글 왼쪽에 있고, 눌러도 키보드가 뜨지 않게 입력창에 포커스를 주지 않는다.
    await expect(send).toBeHidden();
    expect(await rowHeight()).toBeLessThanOrEqual(50);
    const [attachBox, inputBox] = [(await attach.boundingBox())!, (await input.boundingBox())!];
    expect(attachBox.x + attachBox.width).toBeLessThanOrEqual(inputBox.x);
    expect(Math.abs(attachBox.y + attachBox.height / 2 - inputBox.y - inputBox.height / 2)).toBeLessThan(4);
    const idleChooser = page.waitForEvent("filechooser");
    await attach.click();
    await idleChooser;
    await expect(input).not.toBeFocused();
    await expect(send).toBeHidden();
    await page.screenshot({ path: `artifacts/341-composer-idle-${name}.png` });

    await input.click();
    await expect(input).toBeFocused();
    await expect(send).toBeVisible();
    expect(await rowHeight()).toBeGreaterThan(75);
    // 펼쳐져도 맨 아래 글이 가려지지 않는다.
    await expect.poll(async () => page.locator(".messages").evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(24);
    await page.screenshot({ path: `artifacts/341-composer-open-${name}.png` });

    // 첨부 버튼을 눌러도 줄지 않고 파일 창이 열린다.
    const chooser = page.waitForEvent("filechooser");
    await attach.click();
    await chooser;
    await expect(input).toBeFocused();

    // 펼친 상태에서 위쪽 중지 버튼을 천천히 눌러도 버튼이 움직이지 않아 한 번에 눌린다.
    const stop = page.getByRole("button", { name: "중지", exact: true });
    const box = (await stop.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(400);
    await page.mouse.up();
    await expect.poll(() => state.interrupts).toBe(1);
    await expect(send).toBeHidden();

    // 쓰던 글이 있으면 다른 곳을 눌러도 펼친 채로 전송 버튼이 남는다.
    await input.click();
    await input.fill("아직 쓰는 중");
    await input.blur();
    await page.waitForTimeout(300);
    await expect(send).toBeEnabled();
  });
}
