import { expect, test } from "@playwright/test";

// 앱이 뒤로 가 있는 동안 기록이 한 페이지보다 많이 쌓여도, 이미 처리된 메시지가 "작업 시작 중…"으로 남지 않아야 한다(#128).
test("돌아왔을 때 보낸 메시지가 확정되고 중간 대화가 빠지지 않는다", async ({ page }) => {
  const at = (index: number) => new Date(Date.UTC(2026, 11, 23, 0, 0, index)).toISOString();
  const row = (index: number, role = "assistant", content = `기록 ${index}번`) => ({ id: `m${index}`, role, kind: "text", content, createdAt: at(index) });
  let history = Array.from({ length: 30 }, (_, index) => row(index));
  await page.setViewportSize({ width: 360, height: 700 });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats/11/messages") {
      if (route.request().method() === "POST") return route.fulfill({ status: 202, json: { accepted: true, command: { id: "c1", state: "dispatched" } } });
      const limit = Number(url.searchParams.get("limit")) || 60;
      return route.fulfill({ json: { messages: history.slice(-limit), hasMore: history.length > limit } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "claude", status: "running", busy: 0, title: "샘플", provider_session_id: "s", updated_at: at(0) }] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    return route.fulfill({ json: responses[url.pathname] ?? {} });
  });
  await page.goto("/?tab=chat");
  await expect(page.getByText("기록 29번")).toBeVisible();
  await page.getByPlaceholder("질문을 입력하세요").fill("ㅇㅇ");
  await page.getByRole("button", { name: "전송" }).click();
  await expect(page.locator(".message.user")).toHaveCount(1);

  history = [...history, row(30, "user", "ㅇㅇ"), ...Array.from({ length: 70 }, (_, index) => row(31 + index))];
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" }); document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" }); document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByText("기록 100번")).toBeVisible();
  await expect(page.locator(".message").last()).toContainText("기록 100번");
  await expect(page.getByText("작업 시작 중")).toHaveCount(0);
  // 보이는 부분만 그리는 목록이라, 위로 올려 가며 보낸 메시지와 그 앞뒤 기록이 이어지는지 본다.
  const user = page.locator(".message.user");
  for (let step = 0; step < 60 && !(await user.count()); step += 1) {
    await page.locator(".message").first().hover();
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(60);
  }
  await expect(user).toHaveCount(1);
  await user.scrollIntoViewIfNeeded();
  await expect(page.getByText("기록 29번")).toHaveCount(1);
  await expect(page.getByText("기록 31번")).toHaveCount(1);
});
