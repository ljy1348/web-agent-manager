import { expect, test, type Page } from "@playwright/test";

// 대기 요청 창이 WAM 대기열과 CLI 대기열을 나눠 보여주고, 접은 상태를 기억하는지 확인한다(#133).
const QUEUED = [
  { id: "q1", chatId: 1, text: "환불 화면도 같은 방식으로 고쳐 주세요. 테스트는 결제 테스트 파일에 이어서 추가하고, 끝나면 바뀐 파일을 표로 정리해 주세요.", status: "queued", error: null },
  { id: "q2", chatId: 1, text: "배포 전에 문서도 갱신", status: "queued", error: null },
];
const CLI_ITEMS = ["주문 번호가 비어 있을 때도 확인해 줘", "로그에는 카드 번호가 남지 않게 해 줘"];

// 작업 중인 채팅과 두 대기열을 흉내 낸다.
async function mockApi(page: Page) {
  const state = { queued: [...QUEUED], cli: { items: [...CLI_ITEMS], canSendNow: true }, calls: [] as string[] };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET") state.calls.push(`${request.method()} ${pathname}`);
    if (pathname === "/api/chats/1/cli-queue/send-now") { state.cli = { items: [], canSendNow: false }; return route.fulfill({ status: 202, json: { accepted: true, cliQueue: state.cli } }); }
    if (pathname === "/api/chats/1/queue/q1/send-now") { state.queued = []; state.cli = { items: [QUEUED[0].text], canSendNow: true }; return route.fulfill({ status: 202, json: { accepted: true, queuedPrompts: [], cliQueue: state.cli } }); }
    if (pathname === "/api/chats/1/queue/q1/interrupt-send") { state.queued = state.queued.filter((item) => item.id !== "q1"); state.cli = { items: [], canSendNow: false }; return route.fulfill({ status: 202, json: { accepted: true, queuedPrompts: state.queued, cliQueue: state.cli } }); }
    if (pathname === "/api/chats/1/queue/q2" && request.method() === "DELETE") { state.queued = state.queued.slice(0, 1); return route.fulfill({ json: { queuedPrompts: state.queued } }); }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "결제가 중복되는 문제", busy: 1 }] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "결제가 두 번 됩니다. 고쳐 주세요." }, { id: "m2", role: "assistant", kind: "text", content: "버튼을 두 번 누르면 요청도 두 번 나가고 있었습니다. 서버에서도 막겠습니다." }], hasMore: false, queuedPrompts: state.queued, cliQueue: state.cli },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/approvals": { approvals: [] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  return state;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`두 대기열을 나눠 보여주고 숨길 수 있다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    const panel = page.getByRole("region", { name: "대기 중인 요청" });
    const cli = panel.getByRole("group", { name: "Claude 대기열" });
    const wam = panel.getByRole("group", { name: "WAM 대기열" });
    // CLI에 이미 들어간 묶음은 접힌 채로 나온다(#157).
    await expect(cli).toContainText("2개가 CLI에 있습니다");
    await expect(cli).not.toContainText(CLI_ITEMS[0]);
    await expect(cli.getByRole("button", { name: "멈추고 바로 실행" })).toHaveCount(0);
    await page.screenshot({ path: `artifacts/339-queue-${viewport.name}.png` });
    // 휴대폰에서도 버튼 네 개가 한 줄에 들어간다.
    const tops = await wam.locator(".queued-prompt-actions").first().getByRole("button").evaluateAll((list) => list.map((item) => Math.round(item.getBoundingClientRect().top)));
    expect(tops).toHaveLength(4);
    expect(new Set(tops).size).toBe(1);
    await cli.getByRole("button", { name: "Claude 대기열 펼치기" }).click();
    await expect(cli).toContainText(CLI_ITEMS[0]);
    await expect(wam).toContainText("환불 화면도");
    // CLI에 이미 들어간 글은 WAM에서 수정·취소할 수 없으므로 버튼이 없어야 한다.
    await expect(cli.getByRole("button", { name: /수정|취소/ })).toHaveCount(0);
    await page.screenshot({ path: `artifacts/306-queue-${viewport.name}.png` });

    await wam.getByRole("button", { name: "취소" }).nth(1).click();
    await expect(wam).not.toContainText("배포 전에 문서도 갱신");

    // 하던 작업을 멈추는 버튼은 확인창에서 거절하면 아무 요청도 보내지 않는다.
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("멈추고"); void dialog.dismiss(); });
    await cli.getByRole("button", { name: "멈추고 바로 실행" }).click();
    expect(state.calls.filter((call) => call.includes("cli-queue"))).toEqual([]);
    page.once("dialog", (dialog) => void dialog.accept());
    await cli.getByRole("button", { name: "멈추고 바로 실행" }).click();
    await expect(cli).toHaveCount(0);

    await panel.getByRole("button", { name: /대기 요청/ }).click();
    await expect(wam).toHaveCount(0);
    await expect(panel).toContainText("WAM 1");
    expect((await panel.boundingBox())!.height).toBeLessThan(50);
    await page.reload();
    await expect(panel).toContainText("WAM 1");
    await expect(wam).toHaveCount(0);
    await page.screenshot({ path: `artifacts/306-queue-hidden-${viewport.name}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("한 번에 멈추고 보내며, CLI로만 보내면 뒤에 뜨는 창은 접혀 있다 (#157)", async ({ page }) => {
  const state = await mockApi(page);
  state.cli = { items: [], canSendNow: false };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?chat=1");
  const panel = page.getByRole("region", { name: "대기 중인 요청" });
  await panel.getByRole("button", { name: "멈추고 보내기" }).first().click();
  await expect(panel).not.toContainText("환불 화면도");
  await expect(panel).toContainText("배포 전에 문서도 갱신");
  expect(state.calls.filter((call) => call.includes("/queue/"))).toEqual(["POST /api/chats/1/queue/q1/interrupt-send"]);

  state.queued = [QUEUED[0]];
  await page.reload();
  await panel.getByRole("button", { name: "CLI로 보내기" }).click();
  await expect(panel).toContainText("Claude 1");
  await expect(panel.getByRole("button", { name: "멈추고 바로 실행" })).toHaveCount(0);
  expect((await panel.boundingBox())!.height).toBeLessThan(50);
  await page.screenshot({ path: "artifacts/339-queue-cli-only-mobile.png" });
  await panel.getByRole("button", { name: /대기 요청/ }).click();
  await expect(panel.getByRole("button", { name: "멈추고 바로 실행" })).toBeVisible();
});
