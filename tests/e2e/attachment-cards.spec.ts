import { expect, test, type Page } from "@playwright/test";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const fits = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

// 채팅 하나와 파일 올리기, 보내기를 흉내 낸다. 보낸 글과 올린 이름을 돌려준다.
async function open(page: Page, width: number, height: number): Promise<{ sent: string[]; uploaded: number; hold: Array<() => void> | null; failSend: boolean }> {
  const state = { sent: [] as string[], uploaded: 0, hold: null as Array<() => void> | null, failSend: false };
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/api/chats/1/attachments") {
      const name = /filename="([^"]+)"/.exec(request.postDataBuffer()!.toString("utf8"))![1]!;
      if (state.hold) await new Promise<void>((resolve) => state.hold!.push(resolve));
      if (name === "실패.txt") return route.fulfill({ status: 500, json: { error: "저장하지 못했습니다." } });
      state.uploaded += 1;
      return route.fulfill({ status: 201, json: { uploads: [{ name, path: `.web-agent-manager-uploads/1/179819000000${state.uploaded}_0a1b2c3d_${name}` }] } });
    }
    if (pathname.startsWith("/api/projects/1/attachments/content")) return route.fulfill({ contentType: "image/png", body: PNG });
    if (pathname === "/api/chats/1/messages" && request.method() === "POST") {
      if (state.failSend) return route.fulfill({ status: 500, json: { error: "보내지 못했습니다." } });
      state.sent.push(request.postDataJSON().text);
      return route.fulfill({ json: { ok: true } });
    }
    const chat = (id: number, title: string): Record<string, unknown> => ({ id, project_id: 1, provider: "claude", status: "running", title, busy: 0 });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour" }] }, "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
      "/api/chats": { chats: [chat(1, "첨부 확인"), chat(2, "다른 채팅")] },
      "/api/chats/1/messages": { messages: [{ id: "a", role: "user", kind: "text", content: "이 자료 봐줘\n[첨부: .web-agent-manager-uploads/1/1798190000000_0a1b2c3d_지난_회의록.pdf]", createdAt: "2026-12-25T01:00:00Z" }, { id: "b", role: "assistant", kind: "text", content: "확인했습니다.", createdAt: "2026-12-25T01:01:00Z" }] },
      "/api/chats/2/messages": { messages: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/usage": { usage: [] }, "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?chat=1");
  await expect(page.getByText("확인했습니다.")).toBeVisible();
  return state;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  // #233: 올린 파일 경로가 입력창에 글자로 들어가 글을 쓰기 불편했다.
  test(`올린 파일은 카드로 보이고 입력창에는 쓴 글만 남는다 (${viewport.name})`, async ({ page }) => {
    const state = await open(page, viewport.width, viewport.height);
    const input = page.getByPlaceholder("질문을 입력하세요");
    const cards = page.locator(".attachment-card");
    const send = page.getByRole("button", { name: "전송", exact: true });
    // 보낸 글에도 긴 경로 대신 파일 이름이 보인다.
    await expect(page.getByRole("link", { name: "첨부: 지난_회의록.pdf" })).toBeVisible();

    state.hold = [];
    const files = [{ name: "화면 캡처.png", mimeType: "image/png", buffer: PNG }, { name: "2026년 4분기 매출 정리와 다음 분기 계획 초안 최종본.xlsx", mimeType: "application/octet-stream", buffer: PNG }, { name: "README", mimeType: "text/plain", buffer: PNG }, { name: "실패.txt", mimeType: "text/plain", buffer: PNG }, { name: "설계서.pdf", mimeType: "application/pdf", buffer: PNG }];
    await page.locator('.composer input[type="file"]').setInputFiles(files);
    await expect(cards).toHaveCount(5);
    await expect(send).toBeDisabled();
    await input.fill("비교해줘");
    const held = state.hold; state.hold = null;
    for (const done of held) done();

    // 하나가 실패해도 나머지는 올라가고, 실패한 이름을 알려준다.
    await expect(cards).toHaveCount(4);
    await expect(page.locator(".attachment-status")).toContainText("실패.txt: 저장하지 못했습니다.");
    await expect(input).toHaveValue("비교해줘");
    await expect(cards.nth(0).locator("img")).toBeVisible();
    await expect(cards.nth(1)).toContainText("XLSX");
    expect(await fits(page)).toBe(true);
    // 여러 개여도 첫 카드부터 보이고, 넘치는 카드는 입력창 안에서 옆으로 넘긴다.
    const row = (await page.locator(".composer-row").boundingBox())!;
    const list = (await page.locator(".attachment-cards").boundingBox())!;
    expect((await cards.nth(0).boundingBox())!.x).toBeLessThan(row.x + 24);
    expect(list.x + list.width).toBeLessThanOrEqual(row.x + row.width);
    await page.screenshot({ path: `artifacts/ui-attachment-cards-${viewport.name}.png` });

    await page.getByRole("button", { name: "README 첨부 제거" }).click();
    await expect(cards).toHaveCount(3);

    // 전송에 실패하면 글과 파일이 모두 돌아온다.
    state.failSend = true;
    await send.click();
    await expect(page.locator(".send-error")).toBeVisible();
    await expect(input).toHaveValue("비교해줘");
    await expect(cards).toHaveCount(3);
    state.failSend = false;
    await send.click();
    await expect.poll(() => state.sent.length).toBe(1);
    expect(state.sent[0]!.split("\n")).toEqual(["비교해줘", expect.stringMatching(/^\[첨부: .*화면 캡처\.png\]$/), expect.stringMatching(/최종본\.xlsx\]$/), expect.stringMatching(/설계서\.pdf\]$/)]);
    await expect(cards).toHaveCount(0);

    // 글 없이 파일만 보낼 수 있다.
    await page.locator('.composer input[type="file"]').setInputFiles(files[0]!);
    await expect(cards).toHaveCount(1);
    await expect(send).toBeEnabled();
    await send.click();
    await expect.poll(() => state.sent[1]).toMatch(/^\[첨부: .*화면 캡처\.png\]$/);
  });
}
