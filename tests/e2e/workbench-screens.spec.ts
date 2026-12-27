import { expect, test, type Page } from "@playwright/test";

// 채팅·대시보드를 뺀 나머지 화면(#130)이 같은 디자인을 따르는지 실제와 비슷한 양의 데이터로 확인한다.
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const diff = `diff --git a/src/checkout/PayButton.tsx b/src/checkout/PayButton.tsx
--- a/src/checkout/PayButton.tsx
+++ b/src/checkout/PayButton.tsx
@@ -10,3 +10,4 @@ export function PayButton() {
 export function PayButton() {
-  const pay = () => request();
+  const [busy, setBusy] = useState(false);
+  const pay = () => { if (!busy) request(); };
 }
`;
const files = [["src", true], ["tests", true], ["docs", true], ["public", true], ["결제-중복-요청-재현-절차와-고객센터-문의-정리-최종본-2026-12-23.md", false, 48_210], ["package.json", false, 2_184], ["package-lock.json", false, 412_880],
  ["README.md", false, 9_412], ["tsconfig.json", false, 612], ["vite.config.ts", false, 1_904], ["주문내역.xlsx", false, 88_120], [".gitignore", false, 84]]
  .map(([name, directory, size], index) => ({ name, directory, size: size ?? 0, modifiedAt: ago(index * 9 + 1) }));
const issues = ["결제 버튼을 두 번 누르면 결제가 중복되는 문제를 화면과 서버 양쪽에서 막기", "주문 목록 검색이 느림", "환불 메일이 두 번 발송됨", "모바일에서 장바구니 수량 버튼이 잘 안 눌림", "관리자 주문 취소 화면에 사유 입력 추가", "로그인이 30분마다 풀림", "상품 이미지 용량 줄이기"]
  .map((title, index) => ({ number: 131 - index * 3, title, state: index === 5 ? "CLOSED" : "OPEN", url: "https://example.com", updatedAt: ago(index * 7), author: { login: index % 2 ? "min-dev" : "sample" }, labels: [] }));
const pulls = issues.slice(0, 4).map((item, index) => ({ ...item, number: 140 - index, headRefName: `feat/${["checkout-double-click-guard-and-refund-idempotency", "order-search", "refund-mail", "cart-touch"][index]}`, baseRefName: "main" }));
const tool = (provider: string, kind: string, name: string, description: string, status = "active", extra = {}) => ({ id: `${provider}:${kind}:${name}`, provider, kind, name, label: name, description, status, scope: "user", source: `~/.${provider}/${kind}/${name}`, details: {}, ...extra });
const tools = [...["review", "commit", "release-notes", "test-changed", "explain-diff", "refactor-with-tests", "triage-issue", "update-changelog"].map((name, index) => tool("claude", "commands", `/${name}`, ["바뀐 코드를 읽고 버그와 빠진 테스트를 찾아 심각한 순서로 정리합니다.", "변경 사항을 뜻이 있는 단위로 나눠 커밋합니다."][index % 2], index === 3 ? "disabled" : "active", { template: `/${name} [대상]` })),
  tool("claude", "mcp", "github", "GitHub 이슈와 PR을 읽고 씁니다.", "needs_auth", { command: "npx -y @modelcontextprotocol/server-github" }), tool("claude", "mcp", "postgres-readonly", "주문 DB 읽기 전용 조회")];
const schedules = [["매일 아침 진행 상황 정리", 1, "success", null], ["주간 의존성 점검과 보안 알림 요약을 만들어 팀 채널에 공유하기", 1, "error", "공급자 CLI가 응답하지 않았습니다."], ["릴리즈 전 전체 테스트", 0, "idle", null]]
  .map(([name, enabled, status, error], index) => ({ id: index + 1, name, enabled, last_status: status, last_error: error, last_run_at: ago(9), project_id: 1, project_name: "shop-web", mode: index === 2 ? "existing_chat" : "new_chat", provider: "claude", account_label: "기본", chat_id: 21, chat_title: "배포 문서 정리", last_chat_id: 21, daily_time: "09:00", timezone: "Asia/Seoul", run_date: null, prompt: "어제부터 바뀐 코드와 열린 이슈를 읽고, 오늘 먼저 할 일을 세 가지로 정리해줘." }));
const usage = [{ provider: "codex", account_id: 9, account_label: "기본", data_status: "fresh", details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "5시간", usedPercent: 8, resetAt: ago(-2) }, { id: "weekly", label: "주간", usedPercent: 29, resetAt: ago(-70) }] }) }];
const nodes = [{ id: "n1", name: "사무실 데스크톱(RTX 워크스테이션)", base_url: "http://192.0.2.21:8080" }, { id: "n2", name: "home-nas", base_url: "http://192.0.2.40:8080" }];

const responses: Record<string, unknown> = {
  "/api/auth/me": { user: { id: 1, username: "sample", role: "admin", access_scope: "standard" }, csrfToken: "sample" },
  "/api/providers": { providers: [["claude", "Claude"], ["codex", "Codex"], ["grok", "Grok"], ["antigravity", "Antigravity"]].map(([id, label]) => ({ id, label, usageWindowId: "five_hour", supportsCliUpdate: true })) },
  "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }, { id: 2, name: "design-system", path: "/workspace/design-system" }] },
  "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: true }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] }, "/api/chats": { chats: [] },
  "/api/projects/1/files": { entries: files }, "/api/projects/1/files/preview": { path: "vite.config.ts", kind: "text", content: 'import { defineConfig } from "vite";\n\nexport default defineConfig({\n  server: { port: 5173 },\n});\n', size: 1_904, previewable: true, truncated: false },
  "/api/projects/1/git": { status: "## main...origin/main [ahead 2]", commits: ["결제 버튼 중복 클릭 방지와 회귀 테스트 추가", "환불 요청을 주문 번호로 한 번만 처리", "주문 목록 검색 색인 추가", "배포 문서 오탈자 정리"].map((subject, index) => ({ hash: `a1b2c3${index}`, subject, author: "sample", date: ago(index * 11) })), hasMoreCommits: true, remotes: "origin", cachedAt: ago(0.1) },
  "/api/projects/1/git/changes": { changes: [["src/checkout/PayButton.tsx", "M"], ["src/checkout/hooks/usePaymentRequestDeduplication.ts", "M"], ["src/api/payments.ts", "M"], ["src/api/refund.ts", "D"], ["tests/refund.test.ts", "?"]].map(([path, code]) => ({ path, indexStatus: code === "?" ? "?" : " ", worktreeStatus: code })) },
  "/api/projects/1/git/workspaces": { workspaces: [{ path: "/workspace/shop-web", branch: "main", main: true }, { path: "/workspace/.worktrees/checkout", branch: "feat/checkout-double-click-guard", main: false, appManaged: true }] },
  "/api/projects/1/git/workspace": { branch: "main", path: "/workspace/shop-web", mode: "shared", branches: [{ name: "main", remote: false }, { name: "feat/order-search", remote: false }] },
  "/api/projects/1/git/diff": { diff }, "/api/projects/1/git/review": { diff, files: [] },
  "/api/projects/1/github": { repository: { nameWithOwner: "sample/shop-web", url: "https://example.com", defaultBranchRef: { name: "main" } }, issues, pullRequests: pulls, runs: [["CI", "completed", "success"], ["배포", "completed", "failure"], ["CI", "in_progress", null]].map(([name, status, conclusion], index) => ({ databaseId: 9001 + index, name, displayTitle: pulls[index].title, status, conclusion, headBranch: pulls[index].headRefName, createdAt: ago(index + 1), url: "https://example.com" })), hasMore: {}, errors: {} },
  "/api/instructions/catalog": { project: ["AGENTS.md", "CLAUDE.md", "AGENTS.override.md"], global: ["AGENTS.md", "CLAUDE.md"] }, "/api/instructions": { content: "# 공통 지침\n\n- 답변은 한국어로 쓴다.\n- 커밋 전에 테스트를 돌린다.\n- 결제 코드는 서버에서도 중복을 막는다.\n" },
  "/api/tools/catalog": { items: tools }, "/api/prompt-schedules": { schedules }, "/api/provider-accounts": { accounts: [] },
  "/api/federation/nodes": { nodes }, "/api/federation/nodes/n1/api/projects": { projects: ["렌더링 파이프라인 실험용 저장소", "shop-web", "ml-notebooks", "game-assets", "home-automation"].map((name, index) => ({ id: index + 1, name, path: `/work/${name}`, chat_count: index * 4 })) },
  "/api/federation/nodes/n1/api/approvals": { approvals: [{ id: "r1", chat_id: 4, chat_title: "렌더링 옵션 비교", provider: "codex", status: "pending", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run render -- --quality high --frames 240" } }), created_at: ago(0.1) }] },
  "/api/federation/nodes/n1/api/usage": { usage }, "/api/federation/nodes/n1/api/providers": { providers: [{ id: "codex", label: "Codex" }] },
  "/api/auth/sessions": { sessions: [null, "Chrome · Windows", "SM-S918N 앱", "Firefox · Ubuntu 데스크톱 작업용 긴 이름의 브라우저"].map((deviceLabel, index) => ({ id: index + 1, current: index === 0, mobileTrusted: index === 2, deviceLabel, lastSeenAt: ago(index * 5), expiresAt: ago(-100) })), hasMore: false },
  "/api/auth/mfa": { enabled: true, recoveryCodesRemaining: 6 }, "/api/mobile/push": { enabled: true, projectConfigured: true, registeredDevices: 2 },
  "/api/admin/webhook-settings": { enabled: true, endpointConfigured: true, signingSecretConfigured: true, endpointHost: "hooks.example.com" }, "/api/admin/slack-settings": { botTokenConfigured: true, channelId: "C0123456" },
  "/api/admin/ntfy-settings": { topic: null, serverUrl: "https://ntfy.sh" }, "/api/admin/idle-chat-settings": { enabled: true, timeoutHours: 24 }, "/api/admin/full-backups": { backups: [] },
};

test.use({ actionTimeout: 5_000 });

async function open(page: Page, tab: string, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const single = pathname.match(/^\/api\/projects\/1\/github\/(issue|pr)\/(\d+)$/);
    if (single) {
      const item = (single[1] === "pr" ? pulls : issues).find((entry) => entry.number === Number(single[2]));
      const full = { ...item, body: "## 증상\n\n결제 버튼을 빠르게 두 번 누르면 주문이 두 건 생깁니다.\n\n- 재현: 상품 상세 → 바로 구매 → 결제\n- 기대: 한 건만 결제", comments: [{ id: 1, author: { login: "min-dev" }, body: "서버에서도 주문 번호로 막는 게 좋겠습니다.", createdAt: ago(3) }], checkSummary: { state: "success", passedCount: 4, pendingCount: 0, failedCount: 0 } };
      return route.fulfill({ json: { [single[1] === "pr" ? "pullRequest" : "issue"]: full } });
    }
    if (pathname.startsWith("/api/federation/nodes/n2/")) return route.fulfill({ status: 502, json: { error: "원격 WAM에 연결하지 못했습니다." } });
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto(`/?tab=${tab}&project=1`);
  await page.waitForLoadState("networkidle");
}

// 12.5px보다 작은 글자, 화면 밖으로 나간 상자, 가로 스크롤을 찾는다.
const measure = (page: Page) => page.evaluate(() => {
  const shown = (element: Element) => element.getClientRects().length > 0;
  const hasText = (element: Element) => [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim());
  const describe = (element: Element) => `${element.tagName.toLowerCase()}.${element.className}|${element.textContent?.trim().slice(0, 18)}`;
  const all = [...document.querySelectorAll("main *")].filter((element) => shown(element) && !element.closest("svg"));
  const small = all.filter((element) => hasText(element) && parseFloat(getComputedStyle(element).fontSize) < 12.5);
  const wide = all.filter((element) => element.matches("section, article, button, form, aside, input, select, textarea, label") && !element.closest(".segmented, .diff-body, .git-subtabs, .git-tabs") && element.getBoundingClientRect().right > innerWidth + 1);
  return { overflow: document.documentElement.scrollWidth - innerWidth, small: [...new Set(small.map(describe))], wide: [...new Set(wide.map(describe))] };
});

const screens: Array<[string, string, ((page: Page) => Promise<void>)?]> = [
  ["files", "files"],
  ["files-preview", "files", async (page) => { await page.getByRole("button", { name: "파일 미리보기: vite.config.ts" }).click(); await expect(page.locator(".file-preview")).toContainText("5173"); }],
  ["git", "git", async (page) => { await page.locator(".git-tabs").getByRole("button", { name: "로컬" }).click(); if ((page.viewportSize()?.width ?? 0) < 701) await page.locator(".git-sidebar-toggle").click(); await page.locator(".git-file-row", { hasText: "PayButton" }).click(); await expect(page.locator(".git-main .diff-file").first()).toBeVisible(); }],
  ["github", "git", async (page) => { await page.locator(".git-tabs").getByRole("button", { name: "깃허브" }).click(); await expect(page.locator(".github-repo")).toContainText("sample/shop-web"); }],
  ["schedules", "schedules", async (page) => { await expect(page.locator(".schedule-card")).toHaveCount(3); await expect(page.locator(".schedule-editor select").first()).toHaveValue("1"); }],
  ["github-detail", "git", async (page) => { await page.locator(".git-tabs").getByRole("button", { name: "깃허브" }).click(); await page.locator(".git-subtabs").getByRole("button", { name: "PR" }).click(); await page.locator(".github-list > button", { hasText: "#140" }).click(); await expect(page.locator(".github-detail h3").first()).toContainText("#140"); }],
  ["mcp", "tools", async (page) => { await page.locator(".segmented").getByRole("button", { name: "MCP" }).click(); await expect(page.locator(".mcp-editor")).toBeVisible(); }], ["instructions", "instructions"], ["tools", "tools"], ["computers", "computers"], ["settings", "settings"],
];

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  for (const [name, tab, prepare] of screens) {
    test(`${name} ${device}: 작은 글자와 가로 넘침이 없다`, async ({ page }) => {
      await open(page, tab, width, height);
      await prepare?.(page);
      await page.screenshot({ path: `artifacts/303-screen-${name}-${device}.png` });
      expect(await measure(page)).toEqual({ overflow: 0, small: [], wide: [] });
    });
  }
}

for (const width of [1440, 1100]) {
  test(`${width}px: 어느 메뉴로 옮겨도 메뉴 줄이 움직이지 않는다`, async ({ page }) => {
    await open(page, "overview", width, 900);
    await expect(page.getByLabel("작업 프로젝트")).toHaveValue("local:1");
    const nav = page.locator("header nav");
    const left = async () => Math.round((await nav.locator("button").first().boundingBox())!.x + await nav.evaluate((element) => element.scrollLeft));
    const before = await left();
    for (const name of ["채팅", "파일", "지침", "GitHub", "예약", "도구", "컴퓨터", "설정"]) {
      await nav.getByRole("button", { name, exact: true }).click();
      await expect(nav.locator("button.active")).toHaveText(name);
      expect(await left(), name).toBe(before);
    }
  });
}
