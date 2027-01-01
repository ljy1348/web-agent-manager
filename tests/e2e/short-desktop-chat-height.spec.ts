import { expect, test, type Page } from "@playwright/test";

// 노트북(짧은 데스크톱) 높이에서 대화 영역이 넓은지, 다른 폭에서도 배치가 깨지지 않는지 확인한다.
const LONG_TEXT = "운영 반영 전에 쿼터 한도 창 판정이 답변 본문 문구에 반응하지 않는지 확인하고, 넓은 화면에서도 말풍선이 채팅 영역 끝까지 펼쳐지는지 함께 점검합니다. ".repeat(4);

const TITLE = "브랜치 작업 본인인증 지문인식 및 메시지 표시 개선과 채팅 화면 대화 영역 확대 후속 점검";

// 작업 중인 채팅 하나(브랜치·사용량 포함)와 긴 대화 기록만 돌려주고 나머지 API는 빈 응답으로 흉내 낸다.
async function mockApi(page: Page) {
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat" }, csrfToken: "ui-test" },
      "/api/approvals": { approvals: [] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "myagent", path: "/workspace/myagent" }] },
      "/api/chats": { chats: [{ id: 1233, project_id: 1, provider: "claude", status: "running", title: TITLE, busy: 1, git_branch: "chore/worktree-cleanup", model: "Opus 5.5", permission_mode: "auto mode on" }] },
      "/api/chats/1233/messages": {
        messages: Array.from({ length: 14 }, (_, index) => ({
          id: `m${index}`,
          role: index % 2 ? "assistant" : "user",
          kind: "text",
          content: index % 2 ? `답변 ${index + 1}: ${LONG_TEXT}` : `질문 ${index + 1}: 말풍선 폭 확인`,
        })),
        hasMore: false,
      },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [{ provider: "claude", data_status: "fresh", details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "Current session", usedPercent: 7, resetAt: new Date(Date.now() + 206 * 60000).toISOString() }, { id: "weekly_all", label: "Current week (all models)", usedPercent: 48, resetAt: new Date(Date.now() + 3 * 86400000).toISOString() }] }) }] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    if (pathname === "/api/projects/1/git/workspace") {
      await route.fulfill({ json: { chatId: 1233, branch: "chore/worktree-cleanup", path: "/workspace/myagent", mode: "shared", dirty: false, canSwitch: true, branches: [{ name: "chore/worktree-cleanup", remote: false, checkedOutPath: "/workspace/myagent" }, { name: "main", remote: false, checkedOutPath: null }], worktrees: [] } });
      return;
    }
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
}

// 화면 블록의 세로 위치를 읽는다(숨김이면 null).
async function box(page: Page, selector: string): Promise<{ top: number; bottom: number; width: number } | null> {
  const rect = await page.locator(selector).first().boundingBox();
  return rect && rect.height > 0 ? { top: rect.y, bottom: rect.y + rect.height, width: rect.width } : null;
}

// 지정한 크기로 채팅 화면을 연다.
async function openChat(page: Page, width: number, height: number): Promise<void> {
  await mockApi(page);
  await page.setViewportSize({ width, height });
  await page.goto("/?chat=1233");
  await expect(page.locator(".conversation .messages .message").first()).toBeVisible();
  await expect(page.locator(".workspace-meta .summary-usage")).toContainText("7%");
}

test("노트북 높이에서도 머리줄은 한 줄이고 대화 영역이 넓다", async ({ page }) => {
  await openChat(page, 1423, 726);
  // 상태·모델·한도·모드 전환이 모두 제목과 같은 줄에 있다(#130).
  const title = (await box(page, ".workspace-head h2"))!;
  const center = (value: { top: number; bottom: number }) => (value.top + value.bottom) / 2;
  for (const selector of [".workspace-meta", ".chat-view-tabs"]) expect(Math.abs(center(title) - center((await box(page, selector))!))).toBeLessThan(6);
  await expect(page.locator(".workspace-status")).toHaveText("작업중");
  // 브랜치는 옆 상세 정보 칸에 있다.
  await expect(page.locator(".chat-detail .git-branch-trigger code")).toContainText("worktree-cleanup");
  // 예전 배치는 같은 크기에서 366px, 한 줄로 합친 뒤에는 440px 남짓이었다.
  const messages = (await box(page, ".conversation .messages"))!;
  expect(messages.bottom - messages.top).toBeGreaterThan(470);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
  await page.screenshot({ path: "artifacts/ui-237-short-desktop-chat.png" });
  // 상세 정보 칸에서 모델과 권한을 바꾼다.
  await expect(page.locator(".chat-detail .model-bar")).toBeVisible();
});

test("좁은 노트북 폭에서도 긴 제목이 모델과 한도를 밀어내지 않는다", async ({ page }) => {
  await openChat(page, 1000, 700);
  // 화면 배치가 바뀌는 폭의 앞뒤까지 본다.
  for (const width of [701, 800, 1000, 1100, 1101, 1180, 1279, 1280, 1365, 1366]) {
    await page.setViewportSize({ width, height: 700 });
    await expect.poll(async () => (await box(page, ".summary-model"))!.width, { message: `${width}px 모델` }).toBeGreaterThan(40);
    // 가장 좁은 폭에서는 제목이 짧게 줄지만 버튼과 겹치지 않는다.
    const title = (await page.locator(".workspace-head h2").boundingBox())!;
    expect(title.width, `${width}px 제목`).toBeGreaterThanOrEqual(width < 800 ? 40 : 119);
    expect(title.x + title.width, `${width}px 겹침`).toBeLessThanOrEqual((await page.locator(".workspace-head-actions").boundingBox())!.x);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${width}px 가로 넘침`).toBe(0);
    if (width === 701 || width === 1000 || width === 1280) await page.screenshot({ path: `artifacts/298-head-${width}.png` });
  }
});

for (const viewport of [{ width: 1897, height: 968 }, { width: 390, height: 844 }]) {
  test(`${viewport.width}x${viewport.height}에서도 작업중 줄이 입력창 위에 보인다`, async ({ page }) => {
    await openChat(page, viewport.width, viewport.height);
    const busy = (await box(page, ".busy-indicator"))!;
    expect(busy.bottom).toBeLessThanOrEqual((await box(page, ".composer-row"))!.top + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  });
}
