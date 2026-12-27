import { expect, test, type Page } from "@playwright/test";

// 새 채팅 화면(#130)을 실제와 비슷한 양의 데이터로 여러 폭에서 확인한다.
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const chat = (id: number, provider: string, title: string, extra: Record<string, unknown> = {}) => ({ id, project_id: 1, project_name: "shop-web", provider, status: "running", title, busy: 0, git_branch: "main", model: null, ...extra });
const chats = [
  chat(21, "claude", "결제 버튼을 두 번 누르면 결제가 중복되는 문제", { model: "Opus 5.6", effort: "high", busy: 1, permission_mode: "auto mode on" }),
  chat(22, "codex", "주문 목록 검색 속도 개선", { busy: 1 }), chat(23, "antigravity", "상품 이미지 용량 줄이기", { busy: 1 }), chat(24, "grok", "설치 안내서 영어로 옮기기"),
  ...["관리자 주문 취소 화면에서 환불 금액이 다르게 나오는 문제", "장바구니 할인 계산 테스트 추가", "로그인이 30분마다 풀리는 원인 찾기", "배포 문서 오탈자 정리", "검색어 자동완성 개선", "푸시 알림 중복 발송 확인"]
    .map((title, index) => chat(30 + index, index % 2 ? "codex" : "claude", title, { status: "stopped" })),
];
const other = chat(41, "codex", "디자인 토큰 이름 정리", { project_id: 2, project_name: "design-system", busy: 1 });
const answer = `버튼을 빠르게 두 번 누르면 결제 요청도 두 번 나가고 있었습니다. 화면과 서버 양쪽에서 막았습니다.

| 파일 | 바꾼 내용 |
| --- | --- |
| \`src/checkout/PayButton.tsx\` | 요청하는 동안 버튼을 잠금 |
| \`src/api/payments.ts\` | 같은 주문은 한 번만 처리 |

결제 테스트 24개는 모두 통과했습니다. 버튼만 잠그면 새로고침 직후에는 다시 눌릴 수 있어, 서버에서도 주문 번호로 한 번 더 확인합니다.`;
const tool = (id: string, name: string, input: unknown, minute: number) => ({ id, role: "assistant", kind: "tool_use", content: `[도구: ${name}]\n${JSON.stringify(input, null, 2)}`, createdAt: `2026-12-20T04:0${minute}:00.000Z` });
const messages = [
  { id: "u1", role: "user", kind: "text", content: "결제 버튼을 빠르게 누르면 결제가 두 번 됩니다. 고치고 테스트까지 돌려 주세요.", createdAt: "2026-12-20T04:00:00.000Z" },
  tool("t1", "Edit", { file_path: "/workspace/shop-web/src/checkout/PayButton.tsx" }, 1), tool("t2", "Edit", { file_path: "/workspace/shop-web/src/api/payments.ts" }, 2),
  tool("t3", "Bash", { command: "npm test -- checkout" }, 3), { id: "d3", role: "tool", kind: "tool_result", content: "diff --git a/src/checkout/PayButton.tsx b/src/checkout/PayButton.tsx\n@@ -10,3 +10,4 @@\n export function PayButton() {\n-  const pay = () => request();\n+  const [busy, setBusy] = useState(false);\n+  const pay = () => { if (!busy) request(); };\n }", createdAt: "2026-12-20T04:03:30.000Z" },
  { id: "t4", role: "tool", kind: "tool_result", content: "[도구 결과]\n24 passed", createdAt: "2026-12-20T04:04:00.000Z" },
  { id: "a1", role: "assistant", kind: "text", content: answer, createdAt: "2026-12-20T04:06:00.000Z" },
  { id: "u2", role: "user", kind: "text", content: "환불 쪽에도 같은 문제가 있는지 봐줘", createdAt: "2026-12-20T04:08:00.000Z" },
  tool("t5", "Read", { file_path: "/workspace/shop-web/src/api/refund.ts" }, 9),
  { id: "a2", role: "assistant", kind: "text", content: "환불에도 같은 문제가 있었습니다. `refund()`도 주문 번호로 중복을 막도록 고쳤습니다.\n\n지금 전체 테스트를 돌리고 있습니다. 끝나면 결과를 정리하겠습니다.", createdAt: "2026-12-20T04:09:30.000Z" },
];

// 상태·바뀐 파일·한도까지 갖춘 프로젝트 하나를 흉내 낸다.
async function open(page: Page, width: number, height: number, approvals: unknown[] = []): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws", () => undefined);
  const windows = [{ id: "five_hour", label: "5시간", usedPercent: 21, resetAt: later(2.4) }, { id: "weekly", label: "주간", usedPercent: 84, resetAt: later(74) }];
  const responses: Record<string, unknown> = {
    "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" },
    "/api/providers": { providers: [["claude", "Claude"], ["codex", "Codex"], ["grok", "Grok"], ["antigravity", "Antigravity"]].map(([id, label]) => ({ id, label, usageWindowId: "five_hour", supportsPermissionMode: true, supportsFork: true, supportsSessionRename: true })) },
    "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }, { id: 2, name: "design-system", path: "/workspace/design-system" }] },
    "/api/approvals": { approvals }, "/api/chats/21/messages": { messages, hasMore: false }, "/api/projects/1/session-backups": { backups: [] },
    "/api/projects/1/agent-delegations": { delegations: [{ id: "d1", source_chat_id: 21, target_chat_id: 90, target_title: "결제 변경 코드 리뷰", target_provider: "codex", status: "sent", target_busy: 1, target_status: "running" }], backgroundCommandsByChatId: { 21: [{ id: "bg1", label: "결제 화면 전체 테스트와 빌드를 차례로 실행", startedAt: new Date(Date.now() - 12 * 60_000).toISOString() }] }, nativeWorkingByChatId: { 21: 1 } },
    "/api/models/claude": { options: { provider: "claude", models: [{ index: 1, id: "opus", label: "Opus 5.6" }, { index: 2, id: "sonnet", label: "Sonnet 5.6" }], efforts: [{ index: 1, id: "medium", label: "Medium" }, { index: 2, id: "high", label: "High" }] } },
    "/api/usage": { usage: [{ provider: "claude", data_status: "fresh", details_json: JSON.stringify({ windows }) }] },
    "/api/projects/1/git/workspaces": { workspaces: [] }, "/api/projects/1/git/workspace": { chatId: 21, branch: "main", path: "/workspace/shop-web", mode: "shared", dirty: true, canSwitch: true, branches: [{ name: "main", remote: false }] },
    "/api/projects/1/git/changes": { changes: [["src/checkout/PayButton.tsx", 12, 3], ["src/api/payments.ts", 21, 4], ["src/api/refund.ts", 18, 2]].map(([path, additions, deletions]) => ({ path, additions, deletions, indexStatus: " ", worktreeStatus: "M" })).concat([{ path: "tests/refund.test.ts", indexStatus: "?", worktreeStatus: "?" } as never]) },
  };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/chats") return route.fulfill({ json: { chats: url.searchParams.get("scope") === "active" ? [...chats.filter((item) => item.status === "running"), other] : chats } });
    return route.fulfill({ json: responses[url.pathname] ?? {} });
  });
  await page.goto("/?project=1&chat=21");
  await expect(page.getByText("환불에도 같은 문제가")).toBeVisible();
}

const approval = { id: "a1", chat_id: 22, chat_project_id: 1, provider: "codex", status: "pending", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run bench -- orders" } }), created_at: "2026-12-20 04:05:00" };

for (const [width, height] of [[1440, 900], [1920, 1080]]) {
  test(`${width}px에서는 채팅 옆에 상세 정보가 있고 접을 수 있다`, async ({ page }) => {
    await open(page, width, height, width === 1440 ? [approval] : []);
    const detail = page.getByRole("complementary", { name: "상세 정보" });
    await expect(detail).toContainText("PayButton.tsx+12 −3");
    await expect(detail).toContainText("refund.test.ts새 파일");
    await expect(detail).toContainText("결제 변경 코드 리뷰작업 중");
    await expect(detail).toContainText("결제 화면 전체 테스트와 빌드를 차례로 실행12분째");
    await expect(detail).toContainText("84%");
    await expect(page.locator(".tool-steps")).toHaveCount(0);
    await page.screenshot({ path: `artifacts/303-chat-${width}.png` });
    // 바로 쓸 수 있는 대기 중과 끝난 채팅은 점과 글자색이 모두 다르다.
    const look = (state: string) => page.locator(`.chat-item:has(> .active-chat-dot.${state})`).first().evaluate((row) => [".active-chat-dot", "strong", ".activity-chip"]
      .map((selector) => { const style = getComputedStyle(row.querySelector(selector)!); return selector === ".active-chat-dot" ? style.backgroundColor : style.color; }));
    const [idle, stopped] = [await look("idle"), await look("stopped")];
    idle.forEach((value, index) => expect(value).not.toBe(stopped[index]));
    await page.locator(".chat-list").evaluate((list) => { list.scrollTop = list.scrollHeight; });
    await page.locator(".chat-list").screenshot({ path: `artifacts/303-chat-list-${width}.png` });
    // 도구·diff 상세 보기를 켜야 도구 실행 줄이 나오고, 누르면 내용이 펼쳐진다.
    await page.getByLabel("도구·diff 상세 보기").check();
    await page.getByRole("button", { name: "파일 2개 수정, 명령 1개 실행" }).click();
    await expect(page.getByText("Bash · npm test -- checkout")).toBeVisible();
    // 고친 파일은 이름과 줄 수가 제목에 나오고, 누르면 diff가 펼쳐진다(#138).
    await page.getByText("변경 내용 · src/checkout/PayButton.tsx +2 −1").click();
    await expect(page.locator(".diff-row-add")).toHaveCount(2);
    await page.screenshot({ path: `artifacts/303-chat-diff-${width}.png` });
    const before = (await page.locator(".messages").boundingBox())!.width;
    await page.getByRole("button", { name: "상세 정보", exact: true }).click();
    await expect(detail).toHaveCount(0);
    expect((await page.locator(".messages").boundingBox())!.width).toBeGreaterThan(before + 200);
    await page.reload();
    await expect(page.getByText("환불에도 같은 문제가")).toBeVisible();
    await expect(detail).toHaveCount(0);
    expect(await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight])).toEqual([0, 0]);
  });
}

test("태블릿에서는 상세 정보가 눌러서 여는 창이다", async ({ page }) => {
  await open(page, 1024, 768);
  await expect(page.getByLabel("상세 정보", { exact: true }).and(page.locator("aside"))).toHaveCount(0);
  await page.screenshot({ path: "artifacts/303-chat-1024.png" });
  await page.getByRole("button", { name: "상세 정보", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "상세 정보" })).toContainText("바뀐 파일4");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "상세 정보" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
});

test("휴대폰에서는 상태를 눌러 상세 정보를 열고, 전환과 종료는 메뉴에 있다", async ({ page }) => {
  await open(page, 390, 844);
  await expect(page.locator(".workspace-meta .summary-reset")).toBeVisible();
  await page.screenshot({ path: "artifacts/303-chat-mobile.png" });
  await page.getByRole("button", { name: /상세 정보 열기/ }).click();
  const detail = page.getByRole("dialog", { name: "상세 정보" });
  await expect(detail).toContainText("5시간21%");
  await page.screenshot({ path: "artifacts/303-detail-mobile.png" });
  await detail.getByRole("button", { name: "닫기" }).click();
  await page.getByRole("button", { name: "채팅 메뉴" }).click();
  for (const name of ["터미널 모드", "세션 백업", "터미널 종료", "백업 후 삭제"]) await expect(page.getByRole("button", { name, exact: true })).toBeInViewport();
  await page.screenshot({ path: "artifacts/303-menu-mobile.png" });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: "artifacts/303-list-mobile.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
});
