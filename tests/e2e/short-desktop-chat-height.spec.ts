import { expect, test, type Page } from "@playwright/test";

// #237: 노트북(짧은 데스크톱) 높이에서 모드 탭과 모델 요약을 한 줄로 합쳐 대화 영역을 넓혔는지,
// 넓은 화면과 모바일 배치는 그대로인지 확인한다.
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
  await expect(page.locator(".git-branch-trigger code")).toContainText("worktree-cleanup");
}

test("노트북 높이에서는 모드 탭·모델 요약이 한 줄이고 대화 영역이 넓어진다", async ({ page }) => {
  await openChat(page, 1423, 726);
  const tabs = (await box(page, ".chat-view-tabs"))!;
  const summary = (await box(page, ".model-bar-summary"))!;
  expect(Math.abs(tabs.top - summary.top)).toBeLessThan(6);
  // 별도 작업중 줄은 숨기고, 상태는 요약 칩에 그대로 남는다.
  await expect(page.locator(".busy-indicator")).toBeHidden();
  await expect(page.locator(".model-bar-summary .activity-text")).toHaveText("작업중");
  await expect(page.locator(".model-bar-summary .summary-usage")).toContainText("7%");
  // 제목과 메타(브랜치)는 한 줄이고, 긴 제목이 먼저 말줄임되어 브랜치 이름이 남는다.
  const title = (await box(page, ".workspace-head h2"))!;
  const meta = (await box(page, ".workspace-meta"))!;
  expect(Math.abs(title.top - meta.top)).toBeLessThan(16);
  expect((await box(page, ".git-branch-trigger code"))!.width).toBeGreaterThan(60);
  // 수정 전 같은 크기에서 366px이었다.
  expect((await box(page, ".conversation .messages"))!.bottom - (await box(page, ".conversation .messages"))!.top).toBeGreaterThan(440);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
  await page.screenshot({ path: "artifacts/ui-237-short-desktop-chat.png" });
  // '자세히'는 한 줄 아래로 상세 모델 바를 그대로 펼친다.
  await page.getByRole("button", { name: "자세히 ▾" }).click();
  const detail = (await box(page, ".model-bar"))!;
  expect(detail.top).toBeGreaterThanOrEqual(summary.bottom - 1);
});

test("좁은 노트북 폭에서도 긴 제목이 브랜치 이름을 밀어내지 않는다", async ({ page }) => {
  await openChat(page, 1000, 700);
  expect((await box(page, ".git-branch-trigger code"))!.width).toBeGreaterThan(60);
  expect((await box(page, ".workspace-head h2"))!.width).toBeGreaterThanOrEqual(119);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

for (const viewport of [{ width: 1897, height: 968 }, { width: 390, height: 844 }]) {
  test(`${viewport.width}x${viewport.height}에서는 기존처럼 탭과 모델 줄이 나뉘고 작업중 줄이 보인다`, async ({ page }) => {
    await openChat(page, viewport.width, viewport.height);
    const tabs = (await box(page, ".chat-view-tabs"))!;
    const next = (await box(page, ".model-bar-summary")) ?? (await box(page, ".model-bar"))!;
    expect(next.top).toBeGreaterThanOrEqual(tabs.bottom - 1);
    await expect(page.locator(".busy-indicator")).toBeVisible();
  });
}
