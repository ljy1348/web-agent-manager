import { expect, test, type Page } from "@playwright/test";

// 새 대시보드(#130)를 실제와 비슷한 양의 데이터로 여러 폭에서 확인한다.
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const gib = 1024 ** 3;
const chat = (id: number, provider: string, title: string, extra: Record<string, unknown> = {}) => ({ id, project_id: 1, project_name: "shop-web", provider, status: "running", title, busy: 1, ...extra });
const activeChats = [
  chat(21, "claude", "결제 버튼을 두 번 누르면 결제가 중복되는 문제를 화면과 서버 양쪽에서 막고 회귀 테스트까지 추가하기"),
  chat(22, "codex", "주문 목록 검색 속도 개선"), chat(23, "antigravity", "상품 이미지 용량 줄이기"),
  chat(24, "claude", "디자인 토큰 이름 정리", { project_id: 2, project_name: "design-system", rate_limit_waiting: 1 }),
  chat(25, "grok", "설치 안내서 영어로 옮기기", { busy: 0 }), chat(26, "codex", "배포 문서 정리", { busy: 0 }),
];
const usage = (provider: string, id: number, label: string, session: number, weekly: number, extra: Record<string, unknown> = {}) => ({
  provider, account_id: id, account_label: label, account_key: `${provider}${id}`, monitor_status: "ready", data_status: "fresh", error_code: null, last_checked_at: later(-0.1), last_success_at: later(-0.1),
  details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "5시간", usedPercent: session, resetAt: later(2) }, { id: "weekly", label: "주간", usedPercent: weekly, resetAt: later(70) }], ...extra }),
});
const process = (pid: number, name: string, key: string, kind: string, label: string, chatId: number | null = null) => ({ pid, name, cpu: 4.2, memory: 380 * 1024 ** 2, chat: null, group: { key, kind, label, chatId } });
const row = (label: string, detail: string, total: number, messages: number) => ({ key: label, label, detail, totalTokens: total, inputTokens: total * 0.04, cacheReadInputTokens: total * 0.94, outputTokens: total * 0.02, messageCount: messages });
const approval = (id: string, chatId: number, title: string, command: string) => ({ id, chat_id: chatId, chat_title: title, chat_project_id: 1, provider: "codex", status: "pending", request_type: "permission",
  request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), created_at: later(-0.06).slice(0, 19).replace("T", " ") });

// 요청·작업·한도가 모두 있는 서버 하나를 흉내 낸다. 승인 결정과 사용량 재조회 요청을 모아 돌려준다.
async function open(page: Page, width: number, height: number, quiet = false, extra: unknown[] = []): Promise<{ decisions: string[]; refreshed: string[] }> {
  const decisions: string[] = []; const refreshed: string[] = [];
  let approvals = quiet ? [] : [approval("a1", 22, "주문 목록 검색 속도 개선", "npm run db:migrate -- --env staging"), approval("a2", 90, "결제 변경 코드 리뷰", "git diff main...HEAD --stat"), ...extra as Array<ReturnType<typeof approval>>];
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const decided = url.pathname.match(/^\/api\/approvals\/(\w+)\/decision$/);
    if (decided) { decisions.push(`${decided[1]}:${route.request().postDataJSON().decision}`); approvals = approvals.filter((item) => item.id !== decided[1]); return route.fulfill({ json: { ok: true } }); }
    if (/^\/api\/usage\/\w+\/refresh$/.test(url.pathname)) { refreshed.push(url.pathname); return route.fulfill({ json: { ok: true } }); }
    if (url.pathname === "/api/chats") return route.fulfill({ json: { chats: quiet ? [] : url.searchParams.get("scope") === "active" ? activeChats : activeChats.filter((item) => item.project_id === 1) } });
    const single = url.pathname.match(/^\/api\/chats\/(\d+)$/);
    if (single) return route.fulfill({ json: { chat: activeChats.find((item) => item.id === Number(single[1])) } });
    if (/^\/api\/chats\/\d+\/messages$/.test(url.pathname)) return route.fulfill({ json: { messages: [], hasMore: false } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" },
      "/api/providers": { providers: [["claude", "Claude"], ["codex", "Codex"], ["grok", "Grok"], ["antigravity", "Antigravity"]].map(([id, label]) => ({ id, label, usageWindowId: "five_hour", supportsCliUpdate: true })) },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }, { id: 2, name: "design-system", path: "/workspace/design-system" }] },
      "/api/approvals": { approvals }, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      "/api/usage": { usage: [usage("claude", 1, "기본", 21, 38, { resetCredits: { availableCount: 1, expiresAt: later(200) } }), usage("claude", 5, "회사", 87, 64), usage("codex", 2, "기본", 12, 54),
        { ...usage("antigravity", 3, "기본", 63, 46), data_status: "stale", error_code: "timeout" }] },
      "/api/federation/nodes": { nodes: [{ id: "n1", name: "사무실 PC", base_url: "http://192.0.2.1:8080" }] }, "/api/federation/nodes/n1/api/usage": { usage: [usage("codex", 9, "기본", 8, 29)] },
      "/api/system": { latest: { cpuPercent: 31.4, memory: { total: 16 * gib, available: 9.3 * gib }, disks: [{ mount: "/", used: 84 * gib, usePercent: 42 }, { mount: "/data", used: 310 * gib, usePercent: 71 }],
        processes: [process(1, "claude", "chat:21", "chat", "결제 버튼을 두 번 누르면 결제가 중복되는 문제", 21), process(2, "codex", "chat:22", "chat", "주문 목록 검색 속도 개선", 22), process(3, "node", "system", "system", "WAM 서버"), process(4, "chrome", "other", "other", "기타 프로세스")] } },
      "/api/runtime": { claude: "2.1.356 (Claude Code)", codex: "codex-cli 0.179.0", grok: "1.0.116", antigravity: "1.6.2" },
      "/api/token-usage": { summary: { ...row("", "", 71_300_000, 1_872), chatCount: 46, projectCount: 3 }, rows: [row("shop-web", "/workspace/clients/2026/shop-web", 51_250_000, 1_284), row("design-system", "/workspace/design-system", 16_900_000, 467), row("docs", "/workspace/docs", 3_200_000, 121)] },
    };
    return route.fulfill({ json: responses[url.pathname] ?? {} });
  });
  await page.goto("/?tab=overview");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  return { decisions, refreshed };
}

for (const [name, width, height] of [["mobile", 390, 844], ["tablet", 820, 1180], ["desktop", 1440, 900], ["wide", 1920, 1080]] as const) {
  test(`${name}: 기다리는 요청이 맨 위에 있고 바로 답할 수 있다`, async ({ page }) => {
    const { decisions, refreshed } = await open(page, width, height);
    const waiting = page.getByRole("region", { name: "답을 기다리는 요청" });
    await expect(waiting).toContainText("npm run db:migrate");
    await expect(waiting).toContainText("Codex · 메인 · shop-web · 3분째 기다림");
    await expect(page.locator(".usage-card")).toHaveCount(5);
    await expect(page.locator(".usage-card", { hasText: "회사" }).locator(".near-limit")).toContainText("87%");
    await expect(page.locator(".near-limit")).toHaveCount(1);
    await expect(page.locator(".dash-now-row").first()).toContainText("디자인 토큰 이름 정리");
    await expect(page.locator(".dash-now-row")).toHaveCount(3);
    await expect(page.getByText("쉬고 있는 채팅 2개")).toBeVisible();
    const layout = await page.evaluate(() => {
      const small = [...document.querySelectorAll(".dash *")].filter((element) => [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim()) && element.getClientRects().length && parseFloat(getComputedStyle(element).fontSize) < 12.5);
      const wide = [...document.querySelectorAll(".dash :is(section, article, button, dl)")].filter((element) => { const box = element.getBoundingClientRect(); return !element.closest(".table-wrap") && (box.right > innerWidth + 1 || box.left < -1); });
      return { overflow: document.documentElement.scrollWidth - innerWidth, small: small.map((element) => `${element.className}|${element.textContent?.slice(0, 20)}`), wide: wide.map((element) => element.className) };
    });
    expect(layout).toEqual({ overflow: 0, small: [], wide: [] });
    await page.screenshot({ path: `artifacts/303-dashboard-${name}.png`, fullPage: true });
    await page.getByRole("button", { name: "Claude 회사 사용량 메뉴" }).click();
    await page.getByRole("button", { name: "지금 다시 조회" }).click();
    await expect.poll(() => refreshed).toEqual(["/api/usage/claude/refresh"]);
    await waiting.getByRole("button", { name: /거부|거절/ }).first().click();
    await expect.poll(() => decisions).toEqual(["a1:decline"]);
    await expect(waiting).not.toContainText("npm run db:migrate");
    await page.locator(".dash-now-row", { hasText: "상품 이미지 용량 줄이기" }).click();
    await expect(page.locator(".title-text")).toHaveText("상품 이미지 용량 줄이기");
  });
}

for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`${name}: 기다리는 요청에 도구 이름이 보이고 긴 내용은 전부 펼쳐진다`, async ({ page }) => {
    const lines = Array.from({ length: 60 }, (_, index) => `echo ${index + 1}단계`).join("\n");
    const long = { ...approval("a3", 91, "배포 문서 정리", lines), request_payload: JSON.stringify({ tool_name: "mcp__deploy__run_script", tool_input: { command: lines } }) };
    await open(page, width, height, false, [long]);
    const card = page.locator(".dash-waiting-item", { hasText: "배포 문서 정리" });
    await expect(card.getByText("mcp__deploy__run_script")).toBeVisible();
    await expect(page.locator(".dash-waiting-item").first().getByText("Bash")).toBeVisible();
    const field = card.locator("pre"); const cut = () => field.evaluate((element) => element.scrollHeight - element.clientHeight);
    expect(await cut()).toBeGreaterThan(100);
    await card.getByRole("button", { name: "전체 펼치기 (60줄)" }).click();
    expect(await cut()).toBeLessThanOrEqual(1);
    await card.getByRole("button", { name: "접기" }).click();
    expect(await cut()).toBeGreaterThan(100);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    await page.locator(".dash-waiting").screenshot({ path: `artifacts/dashboard-approval-${name}.png` });
  });
}

test("할 일이 없으면 요청 칸을 숨기고 쉬는 상태를 알린다", async ({ page }) => {
  await open(page, 390, 844, true);
  await expect(page.getByText("지금 돌고 있는 작업이 없습니다.")).toBeVisible();
  await expect(page.locator(".dash-waiting")).toHaveCount(0);
});

test("휴대폰 채팅 목록은 새 채팅과 메뉴 두 개로 시작한다", async ({ page }) => {
  await open(page, 390, 844);
  await page.goto("/?project=1&chat=21");
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  const drawer = page.getByLabel("모바일 메뉴");
  await expect(drawer.getByRole("button", { name: "프로젝트 추가" })).toHaveCount(0);
  await page.waitForTimeout(200);
  await page.screenshot({ path: "artifacts/303-list-mobile.png" });
  await drawer.getByRole("button", { name: "목록 메뉴" }).click();
  for (const name of ["다중 선택", "프로젝트 추가", "현재 프로젝트를 목록에서 삭제"]) await expect(drawer.getByRole("button", { name })).toBeInViewport();
  await page.screenshot({ path: "artifacts/303-list-menu-mobile.png" });
});
