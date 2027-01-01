import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

// 채팅 상세 정보 창을 상태·작업·설정 탭으로 나눠 보여주는지 확인한다(#360).
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const later = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
const FILES = Array.from({ length: 14 }, (_, index) => ({ path: `src/checkout/components/payment/PayButtonWithVeryLongComponentName${index}.tsx`, indexStatus: " ", worktreeStatus: index % 5 === 4 ? "?" : "M", ...(index % 5 === 4 ? {} : { additions: 12 * index + 3, deletions: index }) }));
const delegation = (id: number, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id: `d${id}`, source_chat_id: 21, target_chat_id: 90 + id, target_title: title, target_provider: "codex", status: "sent", target_busy: 1, target_status: "running", ...extra });
const GOAL = { id: "g1", goal: "주문 버튼을 연달아 눌러도 결제가 한 번만 되게 한다. 모바일 앱과 웹, 관리자 화면에서 만드는 주문을 모두 포함한다.", criteria: "같은 주문 번호로 두 번 요청해도 결제가 하나만 생긴다", judgeProvider: "codex", maxRounds: 5, round: 2, status: "running", phase: "judging", judgeChatId: 95, verdict: "2. 테스트: 부족", detail: "", createdAt: ago(80), endedAt: null };
const SCAN = { id: "s1", status: "running", phase: "find", round: 1, settings: { code: "main" }, findings: [], overview: "", notes: [], detail: "", createdAt: ago(20), endedAt: null, tasks: [{ name: "확인 1", state: "running", provider: "codex", chatId: 96, attention: "approval" }, { name: "확인 2", state: "running", provider: "claude", chatId: 97 }] };

interface MockState { role: string; missing: boolean; chats: Record<string, unknown>[]; goal: unknown; scan: unknown; asked: string[]; added?: boolean }

// 뒤에서 도는 일, 긴 제목, 바뀐 파일이 많은 채팅 하나와 조용한 채팅 하나를 흉내 낸다.
async function mockApi(page: Page): Promise<MockState> {
  const chat = (id: number, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, project_id: 1, project_name: "shop-web", provider: "claude", account_id: 1, status: "running", title, origin: "user", busy: 0, git_branch: "main", model: "Opus 5.6", effort: "high", permission_mode: "auto mode on", ...extra });
  const state: MockState = { role: "admin", missing: false, goal: GOAL, scan: SCAN, asked: [], chats: [
    chat(21, "결제 버튼을 두 번 누르면 결제가 중복되는 문제를 화면과 서버 양쪽에서 막기", { busy: 1, allow_outside: 1, browser_auto: 1, orchestration_enabled: 1 }), chat(22, "주문 목록 검색 속도 개선")] };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const busy = pathname.startsWith("/api/chats/21/");
    if (route.request().method() === "GET") state.asked.push(pathname);
    if (state.missing && /\/(goal|assignment|security-scan|device-tests|pr-watch|limit-handover)$/.test(pathname)) return route.fulfill({ status: 404, json: { error: "없음" } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "sample", role: state.role }, csrfToken: "sample" },
      "/api/providers": { providers: [["claude", "Claude"], ["codex", "Codex"], ["grok", "Grok"], ["antigravity", "Antigravity (agy)"]].map(([id, label]) => ({ id, label, usageWindowId: "five_hour", supportsPermissionMode: true })) },
      "/api/agent-accounts": { accounts: [{ id: 1, provider: "claude", label: "기본", is_default: 1 }, { id: 2, provider: "claude", label: "회사", is_default: 0 }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web" }] }, "/api/chats": { chats: state.chats },
      "/api/chats/21/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "결제가 두 번 됩니다", createdAt: "2026-12-30T01:00:00.000Z" }], hasMore: false }, "/api/chats/22/messages": { messages: [{ id: "m2", role: "user", kind: "text", content: "검색이 느립니다", createdAt: "2026-12-30T01:00:00.000Z" }], hasMore: false },
      "/api/projects/1/agent-delegations": { delegations: [delegation(1, "결제 변경 코드 리뷰와 회귀 시험 추가"), delegation(2, "환불 화면에서 같은 문제가 있는지 확인하고 고치기", { target_attention: "approval" }), delegation(3, "안내서 영어로 옮기기")],
        backgroundCommandsByChatId: { 21: [{ id: "b1", label: "결제 화면 전체 시험과 빌드를 차례로 실행하고 결과를 정리", startedAt: ago(12) }, { id: "b2", label: "npm run dev", startedAt: ago(134) }] }, nativeWorkingByChatId: { 21: 4 } },
      "/api/models/claude": { options: { provider: "claude", models: [{ index: 1, id: "opus", label: "Opus 5.6" }, { index: 2, id: "sonnet", label: "Sonnet 5.6" }], efforts: [{ index: 1, id: "medium", label: "Medium" }, { index: 2, id: "high", label: "High" }] } },
      "/api/usage": { usage: [{ provider: "claude", data_status: "fresh", details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "5시간", usedPercent: 48, resetAt: later(0.6) }, { id: "weekly", label: "주간", usedPercent: 84, resetAt: later(74) }] }) }] },
      "/api/projects/1/git/workspaces": { workspaces: [] }, "/api/projects/1/git/workspace": { chatId: 21, isRepository: true, branch: "feat/prevent-duplicate-payment", path: "/workspace/shop-web", mode: "shared", dirty: true, canSwitch: true, branches: [{ name: "main", remote: false }] },
      "/api/projects/1/git/changes": { changes: FILES }, "/api/projects/1/session-backups": { backups: [] }, "/api/approvals": { approvals: [] }, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/system": { latest: null }, "/api/runtime": {},
    };
    const panels: Record<string, unknown> = {
      goal: { goal: busy ? state.goal : null }, assignment: { assignment: null }, "security-scan": { scan: busy ? state.scan : null },
      "device-tests": { tests: { commands: { prepare: "npm ci", tests: ["npm test", "npm run test:ui"] }, agentAllowed: false, computers: [{ id: "", name: "이 컴퓨터", online: true }, { id: "mac", name: "거실에 있는 아주 긴 이름의 맥미니", online: true }],
        runs: busy ? [{ id: "r1", place: "mac", name: "거실에 있는 아주 긴 이름의 맥미니", commit: "0123456789abcdef", stopping: false, offline: false, status: "running", createdAt: ago(3), finishedAt: null, failures: [], tail: "", error: null, steps: [{ command: "npm ci", status: "passed", seconds: 42 }, { command: "npm test", status: "running", seconds: null }] }] : [] } },
      "pr-watch": { watch: { enabled: busy, prNumber: busy ? 128 : null, manual: false, url: "https://github.com/o/r/pull/128", title: "주문 버튼을 연달아 눌러도 결제가 한 번만 되도록 합니다", maxRounds: 5, rounds: 2, state: "watching", detail: "", bots: ["chatgpt-codex-connector"], checkedAt: null } },
      grants: { grants: busy ? [{ kind: "computer", target: "mac", name: "거실에 있는 아주 긴 이름의 맥미니" }, { kind: "folder", target: "/workspace/shared", name: "/workspace/아주/긴/폴더/이름/shared-components-for-checkout" }, { kind: "site", target: "example.com", name: "example.com" }] : [] },
      "limit-handover": { handover: { enabled: false, provider: null, accountId: null, waiting: false, detail: "", next: null } },
      "review-models": { chat: null, defaults: [{ provider: "codex", model: "gpt-6.2-sol", effort: null }], providers: [{ provider: "codex", label: "Codex", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }], efforts: [] }] },
    };
    if (pathname.startsWith("/api/chats/21/orchestration/computers")) {
      if (route.request().method() === "POST") { state.added = true; return route.fulfill({ status: 201, json: { computer: "맥", project: { name: "shop-web", path: "/x" } } }); }
      return route.fulfill({ json: { computers: [
        { id: "mac", name: "거실에 있는 아주 긴 이름의 맥미니", problem: state.added ? null : "이 컴퓨터에 \"shop-web\" 프로젝트가 없습니다. 같은 저장소를 프로젝트로 등록한 뒤 다시 맡기세요.", addable: !state.added },
        { id: "win", name: "home-desktop", problem: null, addable: false }, { id: "old", name: "사무실 PC", problem: "연결되지 않습니다", addable: false },
      ] } });
    }
    const panel = /^\/api\/chats\/\d+\/([\w-]+)$/.exec(pathname)?.[1] ?? "";
    await route.fulfill({ json: responses[pathname] ?? panels[panel] ?? {} });
  });
  return state;
}

// 채팅을 열고 상세 정보 창이 보이게 한다.
async function openChat(page: Page, width: number, height: number, query = "?project=1&chat=21"): Promise<Locator> {
  await page.setViewportSize({ width, height });
  await page.goto(`/${query}`);
  await expect(page.getByText("결제가 두 번 됩니다")).toBeVisible();
  const detail = page.locator("aside.chat-detail");
  if (width < 1280) await page.locator(".workspace-status").click();
  await expect(detail).toBeVisible();
  return detail;
}

// 전과 후를 견주는 캡처. DETAIL_SHOTS에 폴더를 주었을 때만 찍는다.
const shots = process.env.DETAIL_SHOTS;
for (const width of [390, 1100, 1440, 1990]) test(`상세 정보 창 캡처 (${width}px)`, async ({ page }) => {
  test.skip(!shots, "캡처할 때만 돌린다");
  await mockApi(page);
  const height = width === 390 ? 844 : 1000;
  const detail = await openChat(page, width, height);
  await page.waitForTimeout(1_000);
  const tabs = await detail.getByRole("tab").count();
  for (let index = 0; index < Math.max(tabs, 1); index += 1) {
    if (tabs) await detail.getByRole("tab").nth(index).click();
    await page.setViewportSize({ width, height }); await page.waitForTimeout(200);
    await page.screenshot({ path: `${shots}/${width}-${index + 1}.png` });
    await page.setViewportSize({ width, height: 3_600 }); await page.waitForTimeout(200);
    await detail.screenshot({ path: `${shots}/${width}-${index + 1}-long.png` });
  }
});

const tab = (detail: Locator, name: string): Locator => detail.getByRole("tab", { name });

for (const width of [390, 1440]) test(`항목을 상태·작업·설정 탭으로 나누고 다른 탭의 일을 상태 탭에서 알린다 (${width}px)`, async ({ page }) => {
  await mockApi(page);
  const detail = await openChat(page, width, width === 390 ? 844 : 900);
  await expect(detail.getByRole("tab")).toHaveText(["상태", "작업 확인 필요", "설정 주의할 설정이 켜짐"].map((text) => new RegExp(text)));
  // 상태 탭: 지금 상태와 바뀐 것만 보이고, 다른 탭에서 볼 것은 급한 것부터 한 줄씩 나온다.
  await expect(detail.getByRole("tabpanel", { name: "상태" })).toBeVisible();
  for (const name of ["브랜치", "뒤에서 실행 중", "바뀐 파일", "Claude 한도"]) await expect(detail.getByRole("heading", { name })).toBeVisible();
  for (const name of ["목표까지 반복", "오케스트레이션"]) await expect(detail.getByRole("heading", { name })).toBeHidden();
  const notices = detail.getByRole("list", { name: "다른 탭에서 확인할 것" }).getByRole("button");
  await expect(notices).toHaveText([/확인 필요 취약점 검사 승인 필요/, /진행 중 목표까지 반복 5번 중 2번째 · 다른 에이전트가 평가하는 중/, /진행 중 연결된 컴퓨터에서 시험 거실에 있는/, /켜짐 AI 브라우저 결제까지 자동 허용/, /켜짐 작업 폴더 밖 접근 모든 폴더 허용/]);
  // 한 줄을 누르면 그 탭의 그 항목으로 간다.
  await notices.filter({ hasText: "목표까지 반복" }).click();
  await expect(tab(detail, "작업")).toHaveAttribute("aria-selected", "true");
  const goal = detail.locator("section").filter({ has: page.getByRole("heading", { name: "목표까지 반복" }) });
  await expect(goal).toBeFocused(); await expect(goal.getByRole("heading")).toBeInViewport();
  for (const name of ["과제 모드", "취약점 검사", "연결된 컴퓨터에서 시험"]) await expect(detail.getByRole("heading", { name })).toBeVisible();
  await tab(detail, "설정").click();
  for (const name of ["한도에 걸리면", "작업 폴더 밖 접근", "AI 브라우저", "오케스트레이션", "코드 리뷰", "PR 리뷰 받기"]) await expect(detail.getByRole("heading", { name, exact: true })).toBeVisible();
  // 스위치는 모두 이름과 같은 줄의 오른쪽 끝에 맞춰 놓인다.
  const right = await detail.getByRole("switch").evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().right)));
  expect(right).toHaveLength(7); expect(new Set(right).size).toBe(1);
  for (const name of ["상태", "작업", "설정"]) { await tab(detail, name).click(); expect(await detail.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true); }
});

test("화살표로 탭을 옮기고, 탭과 채팅을 바꿔도 고른 탭과 쓰던 글이 남는다", async ({ page }) => {
  const state = await mockApi(page); state.goal = null;
  const detail = await openChat(page, 1440, 900);
  await tab(detail, "상태").press("ArrowRight"); await expect(tab(detail, "작업")).toBeFocused();
  await expect(detail.getByRole("tabpanel", { name: "작업" })).toBeVisible();
  await page.keyboard.press("End"); await expect(tab(detail, "설정")).toBeFocused();
  await page.keyboard.press("ArrowRight"); await expect(tab(detail, "상태")).toBeFocused();
  await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowLeft"); await expect(tab(detail, "작업")).toHaveAttribute("aria-selected", "true");
  await detail.getByRole("button", { name: "목표 정하기" }).click();
  await detail.getByRole("textbox", { name: "목표", exact: true }).fill("쓰다 만 목표");
  await tab(detail, "설정").click(); await tab(detail, "작업").click();
  await expect(detail.getByRole("textbox", { name: "목표", exact: true })).toHaveValue("쓰다 만 목표");
  // 다른 채팅으로 가도 작업 탭이 그대로 열려 있고, 앞 채팅의 알림은 남지 않는다.
  await page.locator(".chat-item").filter({ hasText: "주문 목록 검색 속도 개선" }).first().click();
  await expect(page.getByText("검색이 느립니다")).toBeVisible();
  await expect(tab(detail, "작업")).toHaveAttribute("aria-selected", "true");
  await expect(detail.locator(".chat-detail-mark")).toHaveCount(0);
  // 모델 이름을 누르면 어느 탭을 보고 있든 상태 탭의 모델 선택으로 간다.
  await page.locator(".model-chip").click();
  await expect(tab(detail, "상태")).toHaveAttribute("aria-selected", "true"); await expect(detail.locator(".model-bar select").first()).toBeFocused();
});

for (const width of [390, 1440]) test(`계속 허용한 것을 보여 주고 하나씩 거둔다 (${width}px)`, async ({ page }) => {
  await mockApi(page); const sent: unknown[] = [];
  let grants = [{ kind: "computer", target: "mac", name: "거실에 있는 아주 긴 이름의 맥미니" }, { kind: "computer", target: "pc", name: "작업용 윈도우" }, { kind: "shell", target: "s1", name: "1" }, { kind: "site", target: "example.com", name: "example.com" }, { kind: "site", target: "old.example", name: "old.example", brief: true },
    { kind: "attached-site", target: "example.com", name: "example.com" }, { kind: "folder", target: "/w", name: "/workspace/아주/긴/폴더/이름/shared-components-for-checkout" }];
  await page.route("**/api/chats/21/grants", (route) => route.fulfill({ json: { grants } }));
  await page.route("**/api/chats/21/grants/revoke", (route) => { const { kind, target } = route.request().postDataJSON(); sent.push({ kind, target }); grants = grants.filter((item) => item.kind !== kind || item.target !== target); return route.fulfill({ json: { grants } }); });
  const detail = await openChat(page, width, 900); await tab(detail, "설정").click(); const list = detail.locator(".chat-detail-grants"); await expect(list.getByRole("listitem")).toHaveCount(7);
  await list.scrollIntoViewIfNeeded(); expect(await detail.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true); await page.screenshot({ path: `artifacts/chat-grants-${width}.png` });
  // 고른 하나만 거두고 나머지는 둔다.
  await list.getByRole("button", { name: /맥미니.* 거두기/ }).click(); await expect(list.getByRole("listitem")).toHaveCount(6); await expect(list).not.toContainText("맥미니"); expect(sent).toEqual([{ kind: "computer", target: "mac" }]);
  await list.getByRole("button", { name: "사이트 example.com 거두기", exact: true }).click(); await expect(list.getByRole("listitem")).toHaveCount(5); await expect(list).toContainText("쓰던 브라우저의 사이트 example.com (연결을 끊을 때까지)"); await expect(list).toContainText("사이트 old.example (브라우저를 끌 때까지)");
});

test("설정 탭을 열 때마다 계속 허용한 것을 새로 읽고, 읽지 못하면 알린다", async ({ page }) => {
  await mockApi(page); let answer: { status?: number; json: unknown } = { json: { grants: [] } }; let asked = 0;
  await page.route("**/api/chats/21/grants", (route) => { asked += 1; return route.fulfill(answer); });
  const detail = await openChat(page, 1440, 900); await tab(detail, "설정").click(); await expect.poll(() => asked).toBeGreaterThan(0); await expect(detail.locator(".chat-detail-grants")).toHaveCount(0);
  // 다른 탭을 보는 사이 승인 카드에서 계속 허용했다.
  await tab(detail, "상태").click(); answer = { json: { grants: [{ kind: "computer", target: "mac", name: "맥미니" }] } }; const before = asked; await page.waitForTimeout(500); expect(asked).toBe(before);
  await tab(detail, "설정").click(); await expect(detail.locator(".chat-detail-grants")).toContainText("맥미니에서 명령 실행");
  // 읽지 못했을 때 허용한 것이 없는 것처럼 보이지 않게 한다. 이 목록이 없는 옛 버전의 컴퓨터에서는 숨긴다.
  await tab(detail, "상태").click(); answer = { status: 500, json: { error: "오류" } }; await tab(detail, "설정").click(); await expect(detail.getByText("허용한 것을 읽지 못했습니다.")).toBeVisible({ timeout: 30_000 }); await expect(detail.locator(".chat-detail-grants")).toContainText("맥미니");
  await tab(detail, "상태").click(); answer = { status: 404, json: { error: "없음" } }; await tab(detail, "설정").click(); await expect(detail.getByText("계속 허용한 것", { exact: true })).toHaveCount(0);
});

test("느린 연결에서도 앞 조회를 버리지 않고 계속 허용한 것을 보인다 (#387)", async ({ page }) => {
  await mockApi(page); await page.clock.install(); const waiting: Route[] = [];
  await page.route("**/api/chats/21/grants", (route) => { waiting.push(route); });
  const detail = await openChat(page, 1440, 900); await tab(detail, "설정").click(); await expect.poll(() => waiting.length).toBe(1);
  // 3초와 5초에 끊고 세 번째로 물은 답이, 다음 조회를 할 10초를 넘겨서 온다.
  await page.clock.runFor(3_100); await expect.poll(() => waiting.length).toBe(2); await page.clock.runFor(5_100); await expect.poll(() => waiting.length).toBe(3);
  await page.clock.runFor(4_000); expect(waiting).toHaveLength(3);
  await waiting[2].fulfill({ json: { grants: [{ kind: "computer", target: "mac", name: "맥미니" }] } }); await expect(detail.locator(".chat-detail-grants")).toContainText("맥미니에서 명령 실행");
  await page.clock.runFor(10_100); await expect.poll(() => waiting.length).toBe(4);
});

test("보이지 않는 상태 탭은 바뀐 파일을 되풀이해 읽지 않는다", async ({ page }) => {
  const state = await mockApi(page); await page.clock.install();
  const detail = await openChat(page, 1440, 900);
  const count = (): number => state.asked.filter((path) => path === "/api/projects/1/git/changes").length;
  await expect(detail.getByText("PayButtonWithVeryLongComponentName0.tsx")).toBeVisible();
  await tab(detail, "설정").click(); const before = count();
  await page.clock.runFor(65_000); expect(count()).toBe(before);
  await tab(detail, "상태").click(); await expect.poll(count).toBe(before + 1);
});

test("보일 항목이 없는 탭은 숨긴다", async ({ page }) => {
  const state = await mockApi(page); state.missing = true;
  let detail = await openChat(page, 1440, 900);
  // 옛 버전 컴퓨터에는 작업 기능이 하나도 없다.
  await expect(detail.getByRole("tab")).toHaveText([/상태/, /설정/]);
  // 보기만 하는 사람에게는 상태뿐이라 탭 줄도 두지 않는다.
  state.role = "viewer"; detail = await openChat(page, 1440, 900);
  await expect(detail.getByRole("heading", { name: "상태" })).toBeVisible();
  await expect(detail.getByRole("tablist")).toHaveCount(0); await expect(detail.getByRole("switch")).toHaveCount(0);
  // 위임받은 채팅에는 한도 때 이어가기와 코드 리뷰가 없다.
  state.role = "admin"; state.missing = false; Object.assign(state.chats[0], { origin: "delegation" }); detail = await openChat(page, 1440, 900);
  await tab(detail, "설정").click(); await expect(detail.getByRole("heading", { name: "오케스트레이션" })).toBeVisible();
  for (const name of ["한도에 걸리면", "코드 리뷰"]) await expect(detail.getByRole("heading", { name })).toHaveCount(0);
});

// #417: 같은 저장소가 없는 컴퓨터가 말없이 빠졌다.
test("나눠 받지 못하는 컴퓨터와 이유를 보이고 바로 저장소를 받는다", async ({ page }) => {
  await mockApi(page);
  const detail = await openChat(page, 390, 844);
  await detail.getByRole("tab", { name: "설정" }).click();
  const places = detail.getByRole("list", { name: "일을 나눠 받을 다른 컴퓨터" });
  await expect(places.getByRole("listitem")).toHaveCount(3);
  await expect(places).toContainText("연결되지 않습니다");
  const add = places.getByRole("button", { name: /맥미니에 저장소 받기/ });
  await expect(places.getByRole("button")).toHaveCount(1);
  await places.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "artifacts/orch-places-390.png" });
  expect(await detail.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await add.click();
  await expect(places.getByRole("button")).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(places).toBeVisible();
  await places.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "artifacts/orch-places-1440.png" });
});
