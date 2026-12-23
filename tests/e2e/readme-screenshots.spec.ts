import { expect, test, type Page } from "@playwright/test";

// README에 싣는 화면을 예시 데이터로 찍는다. 실제 채팅·경로·계정 정보는 쓰지 않는다.
const providers = [["claude", "Claude"], ["codex", "Codex"], ["grok", "Grok"], ["antigravity", "Antigravity"]]
  .map(([id, label]) => ({ id, label, usageWindowId: "weekly", supportsPermissionMode: false, supportsCliUpdate: true }));
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const usage = [["claude", 38, 21], ["codex", 54, 12], ["grok", 17, null], ["antigravity", 46, 63]].map(([provider, weekly, fiveHour]) => {
  const windows = [{ id: "weekly", label: "주간", usedPercent: weekly, remainingPercent: 100 - Number(weekly), resetAt: later(74) },
    ...(fiveHour === null ? [] : [{ id: "five_hour", label: "5시간", usedPercent: fiveHour, remainingPercent: 100 - Number(fiveHour), resetAt: later(2.4) }])];
  return { provider, monitor_status: "ready", data_status: "fresh", used_percent: weekly, remaining_percent: 100 - Number(weekly), reset_at: later(74), last_checked_at: new Date().toISOString(), checked_at: new Date().toISOString(), details_json: JSON.stringify({ windows }) };
});
const chat = (id: number, provider: string, title: string, extra: Record<string, unknown> = {}) =>
  ({ id, project_id: 1, project_name: "shop-web", provider, status: "running", title, busy: 0, git_branch: null, model: null, ...extra });
const chats = [
  chat(21, "claude", "결제 화면 오류 수정", { model: "Opus 5.6" }),
  chat(22, "codex", "주문 목록 검색 속도 개선", { busy: 1 }),
  chat(23, "antigravity", "상품 이미지 용량 줄이기", { busy: 1 }),
  chat(24, "grok", "배포 문서 오탈자 정리", { status: "stopped" }),
  chat(25, "codex", "장바구니 테스트 보강", { status: "stopped", git_branch: "feat/cart-tests" }),
];
const answer = `결제 버튼이 두 번 눌리면 요청도 두 번 나가던 문제였습니다. 고쳤고 테스트도 추가했습니다.

| 파일 | 바꾼 내용 |
| --- | --- |
| \`src/checkout/PayButton.tsx\` | 요청 중에는 버튼을 잠금 |
| \`src/api/payments.ts\` | 같은 주문의 중복 요청을 한 번만 처리 |

\`\`\`bash
npm test -- checkout   # 24개 통과
\`\`\`

전체 테스트와 코드 리뷰를 뒤에서 돌리고 있습니다. 끝나면 결과를 정리하겠습니다.`;
const gib = 1024 ** 3;
const process = (pid: number, name: string, cpu: number, memory: number, key: string, kind: string, label: string, chatId: number | null = null) =>
  ({ pid, name, cpu, memory: memory * 1024 ** 2, chat: null, group: { key, kind, label, chatId } });
const system = { timestamp: new Date().toISOString(), cpuPercent: 31.4, loadAverage: [0.8, 0.7, 0.6], memory: { total: 16 * gib, used: 9 * gib, available: 9.3 * gib, swapTotal: 0, swapUsed: 0 },
  disks: [{ mount: "/", size: 200 * gib, used: 84 * gib, usePercent: 42 }], network: { rxBytes: 0, txBytes: 0 }, uptimeSeconds: 86_400, sessions: { total: 5, running: 3, starting: 0, stopped: 2, error: 0 },
  processes: [process(4101, "codex", 14.2, 410, "chat:22", "chat", "주문 목록 검색 속도 개선", 22), process(4102, "agy", 7.8, 350, "chat:23", "chat", "상품 이미지 용량 줄이기", 23), process(4103, "claude", 3.1, 520, "chat:21", "chat", "결제 화면 오류 수정", 21), process(4001, "node", 1.9, 280, "system", "system", "web-agent-manager")] };
const row = (key: string, label: string, input: number, cache: number, output: number, messages: number) => ({ key, label, totalTokens: input + cache + output, inputTokens: input, cachedInputTokens: cache, outputTokens: output, reasoningOutputTokens: Math.round(output / 5), messageCount: messages });
const rows = [row("1", "shop-web", 2_140_000, 48_200_000, 910_000, 1_284), row("2", "design-system", 830_000, 15_700_000, 342_000, 467), row("3", "docs", 190_000, 2_900_000, 88_000, 121)];
const summary = { ...row("all", "", 3_160_000, 66_800_000, 1_340_000, 1_872), chatCount: 46, projectCount: 3 };
const diff = `diff --git a/src/checkout/PayButton.tsx b/src/checkout/PayButton.tsx
index 1a2b3c4..5d6e7f8 100644
--- a/src/checkout/PayButton.tsx
+++ b/src/checkout/PayButton.tsx
@@ -12,9 +12,13 @@ export function PayButton({ order }: Props) {
   const { pay } = usePayment();
+  const [pending, setPending] = useState(false);

-  const onClick = () => pay(order.id);
+  const onClick = async () => {
+    setPending(true);
+    try { await pay(order.id); } finally { setPending(false); }
+  };

   return (
-    <button onClick={onClick}>결제하기</button>
+    <button onClick={onClick} disabled={pending}>결제하기</button>
   );
 }
diff --git a/src/api/payments.ts b/src/api/payments.ts
index 2b3c4d5..6e7f8a9 100644
--- a/src/api/payments.ts
+++ b/src/api/payments.ts
@@ -4,3 +4,4 @@
 export async function pay(orderId: string) {
-  return post("/payments", { orderId });
+  const key = \`pay:\${orderId}\`;
+  return post("/payments", { orderId }, { idempotencyKey: key });
 }`;

async function mockApi(page: Page, approvals: unknown[] = []) {
  await page.routeWebSocket("**/ws", () => undefined);
  const pullRequest = { number: 42, title: "결제 버튼 중복 요청 방지", state: "OPEN", headRefName: "fix/double-payment", baseRefName: "main", author: { login: "sample-dev" }, updatedAt: "2026-12-20T05:00:00.000Z", body: "결제 버튼을 빠르게 두 번 누르면 요청이 두 번 나가는 문제를 고칩니다." };
  const responses: Record<string, unknown> = {
    "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" },
    "/api/providers": { providers }, "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web", chat_count: 5 }] },
    "/api/chats": { chats }, "/api/chats/21": { chat: chats[0] }, "/api/approvals": { approvals },
    "/api/chats/21/messages": { messages: [
      { id: "m1", role: "user", kind: "text", content: "결제 버튼을 빠르게 누르면 결제가 두 번 됩니다. 고치고 테스트까지 돌려 주세요.", createdAt: "2026-12-20T04:00:00.000Z" },
      { id: "m2", role: "assistant", kind: "turn_end", content: answer, createdAt: "2026-12-20T04:06:00.000Z" }], hasMore: false },
    "/api/chats/21/git/workspace": { isRepository: true, branch: "main", branches: ["main"], path: "/workspace/shop-web", mode: "shared", dirty: false },
    "/api/chats/21/subagents": { chatId: 21, nativeSubagents: [], swarm: null, delegations: [], discussions: [] },
    "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: { 21: 2 } }, "/api/projects/1/session-backups": { backups: [] },
    "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
    "/api/usage": { usage }, "/api/system": { latest: system }, "/api/runtime": { claude: "2.1.355", codex: "0.179.0", grok: "1.0.116", antigravity: "1.6.2" },
    "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/token-usage": { summary, rows },
    "/api/projects/1/git": { status: "", log: "", commits: [], remotes: "" }, "/api/projects/1/git/changes": { changes: [] },
    "/api/projects/1/git/workspace": { isRepository: true, branch: "main", branches: ["main"], worktrees: [], path: "/workspace/shop-web" },
    "/api/projects/1/github": { repository: { url: "https://github.com/example/shop-web", nameWithOwner: "example/shop-web" }, issues: [], pullRequests: [pullRequest], runs: [] },
    "/api/projects/1/github/pr/42": { pullRequest }, "/api/projects/1/github/pr/42/diff": { diff },
  };
  await page.route("**/api/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    // 실행 중 목록은 실제 서버처럼 종료된 채팅을 빼고 돌려준다.
    if (pathname === "/api/chats" && searchParams.get("scope") === "active") return route.fulfill({ json: { chats: chats.filter((item) => item.status === "running") } });
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
}

test("README 채팅 화면", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockApi(page);
  await page.goto("/?project=1&chat=21");
  await expect(page.locator(".busy-indicator.background")).toContainText("서브 에이전트 2개");
  await expect(page.locator(".messages table")).toBeVisible();
  await page.screenshot({ path: "artifacts/readme-chat.png" });
});

test("README 모바일 승인 화면", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, [{ id: "a1", chat_id: 21, chat_project_id: 1, provider: "claude", status: "pending", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test -- checkout" } }), created_at: "2026-12-20 04:05:00" }]);
  await page.goto("/?project=1&chat=21");
  await expect(page.getByText("npm test -- checkout").first()).toBeVisible();
  await page.screenshot({ path: "artifacts/readme-mobile-approval.png" });
});

test("README 대시보드 화면", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await mockApi(page);
  await page.goto("/?project=1&tab=overview");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect(page.getByText("design-system")).toBeVisible();
  await page.screenshot({ path: "artifacts/readme-dashboard.png" });
});

test("README PR diff 화면", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await mockApi(page);
  await page.goto("/?project=1");
  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.locator(".git-tabs").getByRole("button", { name: "깃허브", exact: true }).click();
  await page.getByRole("button", { name: "PR", exact: true }).click();
  await page.getByText("#42 결제 버튼 중복 요청 방지").click();
  await page.locator(".github-pr-diff .diff-file-toggle").first().click();
  await page.locator(".github-pr-diff").getByRole("button", { name: "분할", exact: true }).click();
  await expect(page.locator(".github-pr-diff .diff-body-split .diff-token").first()).toBeVisible();
  await page.locator(".github-pr-diff").scrollIntoViewIfNeeded();
  await page.locator(".github-pr-diff").screenshot({ path: "artifacts/readme-pr-diff.png" });
});
