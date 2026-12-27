import { expect, test } from "@playwright/test";

// 자주 쓰는 문구를 골라 넣고, 바로 보내고, 지금 쓴 글을 저장한다(#160).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`자주 쓰는 문구 (${name})`, async ({ page }) => {
    const prompts = ["운영 반영하고 재시작해줘", "PR 올리고 코덱스 리뷰 확인해서 문제없을 때까지 수정 루프를 돌려줘. 머지는 내가 할게", ...Array.from({ length: 12 }, (_, index) => `저장한 문구 ${index + 1}`)].map((text, index) => ({ id: index + 1, text }));
    const sent: string[] = [];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      const method = route.request().method();
      if (pathname === "/api/chats/1/messages" && method === "POST") { sent.push(route.request().postDataJSON().text); return route.fulfill({ status: 202, json: { command: { state: "submitted" } } }); }
      if (pathname === "/api/quick-prompts" && method === "POST") { const prompt = { id: 100, text: route.request().postDataJSON().text }; prompts.push(prompt); return route.fulfill({ status: 201, json: { prompt } }); }
      if (pathname.startsWith("/api/quick-prompts/") && method === "DELETE") { prompts.splice(prompts.findIndex((item) => item.id === Number(pathname.split("/").pop())), 1); return route.fulfill({ status: 204 }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/quick-prompts": { prompts },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour" }] }, "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] },
        "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "문구 확인", busy: 0 }] },
        "/api/chats/1/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "준비됐습니다." }], hasMore: false },
        "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/usage": { usage: [] }, "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?chat=1");
    await expect(page.getByText("준비됐습니다.")).toBeVisible();
    const input = page.getByPlaceholder("질문을 입력하세요");
    const toggle = page.getByRole("button", { name: "자주 쓰는 문구" });
    const panel = page.getByRole("dialog", { name: "자주 쓰는 문구" });

    await input.click();
    await toggle.click();
    await expect(panel.getByText("저장한 문구 1", { exact: true })).toBeVisible();
    // 화면 밖으로 나가지 않고, 긴 문구도 한 줄로 줄어든다.
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    await page.screenshot({ path: `artifacts/342-quick-prompts-${name}.png` });

    // 문구를 누르면 입력창에 들어가고 보내지지는 않는다.
    await panel.getByRole("button", { name: "운영 반영하고 재시작해줘", exact: true }).click();
    await expect(input).toHaveValue("운영 반영하고 재시작해줘");
    await expect(panel).toBeHidden();
    expect(sent).toEqual([]);

    // 지금 쓴 글을 새 문구로 저장한다.
    await input.fill("테스트부터 돌려줘");
    await toggle.click();
    await panel.getByRole("button", { name: "지금 쓴 글 저장" }).click();
    await expect(panel.getByLabel("문구 내용")).toHaveValue("테스트부터 돌려줘");
    await panel.getByLabel("문구 내용").click();
    await panel.getByRole("button", { name: "저장", exact: true }).click();
    await expect(panel.getByRole("button", { name: "테스트부터 돌려줘", exact: true })).toBeVisible();

    // 바로 보내기는 쓰던 글을 건드리지 않고 문구만 한 번 보낸다.
    await panel.getByRole("button", { name: "바로 보내기: 운영 반영하고 재시작해줘" }).click();
    await expect.poll(() => sent).toEqual(["운영 반영하고 재시작해줘"]);
    await expect(input).toHaveValue("테스트부터 돌려줘");

    await toggle.click();
    await panel.getByRole("button", { name: "편집" }).click();
    await panel.getByRole("button", { name: "삭제: 저장한 문구 1", exact: true }).click();
    await expect(panel.getByText("저장한 문구 1", { exact: true })).toHaveCount(0);
  });
}
