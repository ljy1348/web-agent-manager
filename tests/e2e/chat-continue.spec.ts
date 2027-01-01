import { expect, test, type Page } from "@playwright/test";

// 하던 채팅을 다른 계정·공급자의 새 채팅으로 이어받는 창과, 새 채팅으로 옮겨 가는 동작을 확인한다(#127).
const accounts = [
  { id: 1, provider: "claude", label: "기본 Claude 계정", is_default: 1 }, { id: 5, provider: "claude", label: "회사", is_default: 0 }, { id: 2, provider: "codex", label: "기본 Codex 계정", is_default: 1 },
];
const chat = (id: number, provider: string, accountId: number, title: string) => ({ id, project_id: 1, provider, account_id: accountId, status: "running", busy: 0, title, provider_session_id: `s-${id}`, updated_at: "2026-12-23T00:00:00.000Z" });

for (const [name, viewport] of Object.entries({ mobile: { width: 360, height: 700 }, desktop: { width: 1280, height: 800 } })) {
  test(`${name}: 다른 계정을 골라 이어받으면 새 채팅이 열린다`, async ({ page }) => {
    const chats = [chat(11, "claude", 1, "결제 화면 오류 고치기")];
    let sent: unknown = null;
    let outdated = true;
    await page.setViewportSize(viewport);
    await page.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/chats/11/continue") {
        if (outdated) return route.fulfill({ status: 404, contentType: "text/html", body: "Cannot POST" });
        sent = route.request().postDataJSON();
        const created = chat(12, "claude", 5, "결제 화면 오류 고치기 (이어서)");
        chats.unshift(created);
        return route.fulfill({ status: 201, json: { chat: created } });
      }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
        "/api/providers": { providers: [{ id: "claude", label: "Claude", enabled: true, usageWindowId: "session" }, { id: "codex", label: "Codex", enabled: true, usageWindowId: "weekly" }] },
        "/api/agent-accounts": { accounts },
        "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
        "/api/chats": { chats },
        "/api/chats/11/messages": { messages: [{ id: "u", role: "user", kind: "text", content: "결제 화면 오류 고쳐줘", createdAt: "2026-12-23T00:00:00.000Z" }], hasMore: false },
        "/api/chats/12/messages": { messages: [{ id: "c", role: "user", kind: "text", content: "[WAM 이어하기] 채팅 #11(Claude)에서 하던 작업을 이 채팅에서 이어받습니다.\n\n[첨부: .web-agent-manager-uploads/12/continued-from-11.md]\n\n이어서 할 일: 테스트까지 끝내줘", createdAt: "2026-12-23T00:01:00.000Z" }], hasMore: false },
        "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
        "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/?tab=chat");
    await expect(page.getByText("결제 화면 오류 고쳐줘")).toBeVisible();
    await page.getByRole("button", { name: "채팅 메뉴" }).click();
    await page.getByRole("button", { name: "다른 계정·공급자로 이어하기" }).click();
    const dialog = page.getByRole("dialog", { name: "채팅 이어하기" });
    // 지금 쓰는 계정이 아닌 계정이 먼저 골라져 있다.
    await expect(dialog.getByLabel("이어서 할 계정")).toHaveValue("claude:5");
    // 연결된 컴퓨터가 없으면 컴퓨터를 묻지 않는다.
    await expect(dialog.getByLabel("이어서 할 컴퓨터")).toHaveCount(0);
    await dialog.getByLabel("이어서 할 일 (선택)").fill("테스트까지 끝내줘");
    await page.screenshot({ path: test.info().outputPath(`${name}-dialog.png`) });
    await dialog.getByRole("button", { name: "이어하기", exact: true }).click();
    await expect(dialog.getByText("새 버전으로 업데이트")).toBeVisible();
    outdated = false;
    await dialog.getByRole("button", { name: "이어하기", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(sent).toEqual({ provider: "claude", accountId: 5, instruction: "테스트까지 끝내줘", idempotencyKey: expect.any(String) });
    await expect(page.getByText("채팅 #11에서 이어받음")).toBeVisible();
    await expect(page.locator(".title-text")).toHaveText("결제 화면 오류 고치기 (이어서)");
    await page.screenshot({ path: test.info().outputPath(`${name}-continued.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}

const LONG = "이름이 아주 길어서 한 줄에 다 들어가지 않는 작업실 컴퓨터";
const NODES = [["mac", "작업용 맥"], ["old", "옛 버전 노트북"], ["off", "꺼진 PC"], ["none", "저장소가 없는 서버"], ["view", "상태만 보는 서버"], ["studio", LONG]];

// 메인과 컴퓨터 여섯 대를 둔다. 번호가 같은 채팅이 여러 컴퓨터에 있고, 새 채팅 요청의 답은 release를 부를 때까지 붙잡는다(#406).
async function openComputers(
  page: Page,
  width: number,
  height: number,
  start = "/?tab=chat&chat=11",
  options: { holdNode?: string; failContinueOnce?: number; noLocalProviders?: boolean; extraLocalChat?: boolean; waitAllReady?: boolean } = {},
) {
  const posts: Array<{ node: string | null; path: string; body: any }> = [];
  const created = new Set<string | null>();
  let release = (): void => undefined; const held = new Promise<void>((resolve) => { release = resolve; });
  let releaseHold = (): void => undefined; const heldNode = new Promise<void>((resolve) => { releaseHold = resolve; });
  let failedOnce = false;
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const url = new URL(request.url());
    const node = /^\/api\/federation\/nodes\/(\w+)\/api/.exec(url.pathname)?.[1] ?? null;
    const path = node ? url.pathname.replace(`/api/federation/nodes/${node}`, "") : url.pathname;
    const headers = node ? { "x-wam-federation-upstream": "1" } : undefined;
    if (options.holdNode && node === options.holdNode && path === "/api/chats/continue/projects") await heldNode;
    if (node === "off") return route.fulfill({ status: 502, json: { error: "그 컴퓨터가 메인에 연결돼 있지 않습니다." } });
    if (request.method() === "POST") posts.push({ node, path, body: request.postDataJSON() });
    if (node === "old" && /continu/.test(path)) return route.fulfill({ status: 404, headers, contentType: "text/html", body: "Cannot POST" });
    if (path === "/api/chats/11/continuation") {
      const metaOnly = request.postDataJSON()?.metaOnly === true;
      const meta = { project: { name: "shop", remoteUrl: "github.com/team/shop" }, git: { branch: "fix/pay", commit: "0a1b2c3d4e5f", dirty: node === null, unpushed: 0 } };
      return route.fulfill({
        headers,
        json: {
          continuation: metaOnly ? meta : { chatId: 11, label: "Claude", title: "결제 화면 오류 고치기", transcript: "# 채팅 #11의 지난 대화\n\n## 사용자\n\n결제 화면 오류 고쳐줘\n", restrictions: null, ...meta },
        },
      });
    }
    if (path === "/api/chats/continue/projects") return route.fulfill({ headers, json: { projects: node === "none" ? [] : [{ id: 7, name: "shop", path: "/Users/dev/work/shop" }, ...node === "studio" ? [{ id: 8, name: "shop-second-copy-for-review", path: "/Volumes/workspace/very-long-folder-name/shop-second-copy-for-review" }] : []] } });
    const next = { ...chat(31, "claude", 1, "결제 화면 오류 고치기 (이어서)"), project_id: 7 };
    if (path === "/api/chats/continue") {
      if (options.failContinueOnce && !failedOnce) {
        failedOnce = true;
        return route.fulfill({ status: options.failContinueOnce, contentType: "text/html", body: "Gateway Timeout" });
      }
      await held; created.add(node); return route.fulfill({ status: 201, headers, json: { chat: next } });
    }
    const name = NODES.find(([id]) => id === node)?.[1] ?? "메인";
    const second = { ...chat(12, "claude", 1, "다른 작업 채팅"), project_id: 7 };
    const chats = [{ ...chat(11, "claude", 1, node ? `${name}의 채팅` : "결제 화면 오류 고치기"), project_id: 7 }, ...options.extraLocalChat && node === null ? [second] : [], ...created.has(node) ? [next] : []];
    const talk = (id: string, content: string, role = "user") => ({ messages: [{ id, role, kind: "text", content, createdAt: "2026-12-23T00:00:00.000Z" }], hasMore: false });
    const providers = options.noLocalProviders && node === null
      ? [{ id: "codex", label: "Codex", enabled: false }, { id: "claude", label: "Claude", enabled: false }]
      : [{ id: "codex", label: "Codex", enabled: true }, { id: "claude", label: "Claude", enabled: true }, { id: "grok", label: "Grok", enabled: node !== "mac" }, { id: "antigravity", label: "Antigravity", enabled: true }];
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", access_scope: "standard" }, csrfToken: "ui-test", temporary: false },
      "/api/federation/nodes": { nodes: NODES.map(([id, label]) => ({ id, name: label, base_url: "http://tunnel.invalid", tunnel: true, access: id === "view" ? "view" : "full" })) },
      "/api/providers": { providers },
      "/api/agent-accounts": { accounts: node ? [{ id: 1, provider: "claude", label: "기본 Claude 계정", is_default: 1 }, { id: 9, provider: "claude", label: "맥 전용", is_default: 0 }] : accounts },
      "/api/projects": { projects: [{ id: 7, name: "shop", path: "/work/shop" }] }, "/api/chats": { chats }, "/api/chats/11": { chat: chats[0] }, "/api/chats/12": { chat: second }, "/api/chats/31": { chat: next },
      "/api/chats/11/messages": talk("u", `${name}에서 하던 대화`), "/api/chats/12/messages": talk("u2", "다른 작업 대화"), "/api/chats/31/messages": talk("c", "[WAM 이어하기] 메인 컴퓨터의 채팅 #11(Claude)에서 하던 작업을 이 채팅에서 이어받습니다.\n\n[첨부: .web-agent-manager-uploads/31/continued-from-11.md]\n\n이어서 할 일: 시험까지 끝내줘"),
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } }, "/api/usage": { usage: [] }, "/api/approvals": { approvals: [] }, "/api/security/deployment": { issues: [] },
    };
    return route.fulfill({ headers, json: responses[path] ?? {} });
  });
  await page.goto(start);
  await expect(page.locator(".message").getByText("하던 대화")).toBeVisible();
  await page.getByRole("button", { name: "채팅 메뉴" }).click();
  await page.getByRole("button", { name: "다른 컴퓨터·계정으로 이어하기" }).click();
  const dialog = page.getByRole("dialog", { name: "채팅 이어하기" });
  const computers = dialog.getByLabel("이어서 할 컴퓨터");
  if (options.waitAllReady !== false) await expect(computers.locator("option", { hasText: "확인 중" })).toHaveCount(0);
  return {
    posts: () => posts.filter((item) => item.path === "/api/chats/continue"),
    continuations: () => posts.filter((item) => item.path.endsWith("/continuation")),
    dialog, computers, release: () => release(), releaseHold: () => releaseHold(),
  };
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`${viewport.name}: 다른 컴퓨터를 골라 이어받으면 그 컴퓨터의 새 채팅이 열린다`, async ({ page }) => {
    const { dialog, computers, posts, continuations, release } = await openComputers(page, viewport.width, viewport.height);
    // 준비 단계는 metaOnly로만 조회한다.
    expect(continuations().length).toBeGreaterThan(0);
    expect(continuations().every((item) => item.body?.metaOnly === true)).toBe(true);
    // 고를 수 없는 컴퓨터는 고르기 전에 이유가 보인다.
    await expect(computers.locator("option")).toHaveText(["메인 (지금 컴퓨터)", "작업용 맥", "옛 버전 노트북 — WAM 업데이트 필요", "꺼진 PC — 연결되지 않음", "저장소가 없는 서버 — 같은 프로젝트 없음", "상태만 보는 서버 — 상태만 볼 수 있는 연결", LONG]);
    expect(await computers.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).disabled))).toEqual([false, false, true, true, true, true, false]);
    await expect(dialog.getByLabel("이어서 할 계정")).toHaveValue("codex");
    await page.screenshot({ path: `artifacts/crosschat-here-${viewport.name}.png` });
    // 이름이 길고 프로젝트가 여럿인 컴퓨터에서도 넘치지 않는다.
    await computers.selectOption("node:studio");
    await dialog.getByLabel("이어서 할 프로젝트").selectOption("8");
    await page.screenshot({ path: `artifacts/crosschat-long-${viewport.name}.png` });
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
    await computers.selectOption("node:mac");
    await expect(dialog.getByLabel("이어서 할 프로젝트")).toHaveCount(0);
    // 계정은 고른 컴퓨터의 것이고 하던 AI가 먼저다. 그 컴퓨터에서 끈 AI는 없다.
    await expect(dialog.getByLabel("이어서 할 계정").locator("option")).toHaveText(["Claude · 기본 Claude 계정", "Claude · 맥 전용", "Codex", "Antigravity"]);
    await dialog.getByLabel("이어서 할 계정").selectOption("claude:9");
    await expect(dialog.getByText("커밋하지 않은 변경이나")).toBeVisible(); await expect(dialog.getByText("이 채팅은 그대로 남습니다")).toBeVisible();
    await dialog.getByLabel("이어서 할 일 (선택)").fill("시험까지 끝내줘");
    await page.screenshot({ path: `artifacts/crosschat-dialog-${viewport.name}.png` });
    await dialog.getByRole("button", { name: "이어하기", exact: true }).click(); release();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("메인의 채팅 #11에서 이어받음")).toBeVisible();
    await expect(page.locator(".title-text")).toHaveText("결제 화면 오류 고치기 (이어서)");
    expect(Object.fromEntries(new URL(page.url()).searchParams)).toMatchObject({ node: "mac", chat: "31" });
    expect(posts()).toMatchObject([{
      node: "mac",
      body: { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i), provider: "claude", accountId: 9, projectId: 7, computer: "메인", instruction: "시험까지 끝내줘", continuation: { chatId: 11, restrictions: null, transcript: expect.stringContaining("지난 대화") } },
    }]);
    expect(continuations().at(-1)?.body?.metaOnly).toBeUndefined();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: `artifacts/crosschat-opened-${viewport.name}.png` });
    // 뒤로 가면 원래 채팅이 그대로 있다.
    await page.goBack(); await expect(page.locator(".message").getByText("메인에서 하던 대화")).toBeVisible();
  });
}

test("연결된 컴퓨터의 채팅을 메인에서 이어받는다", async ({ page }) => {
  const { computers, dialog, posts, release } = await openComputers(page, 390, 844, "/?tab=chat&node=mac&chat=11");
  await expect(computers.locator("option").first()).toHaveText("작업용 맥 (지금 컴퓨터)");
  await computers.selectOption("main"); await expect(dialog.getByText("커밋하고 올린 코드만")).toBeVisible();
  await dialog.getByRole("button", { name: "이어하기", exact: true }).click(); release();
  await expect(page.locator(".title-text")).toHaveText("결제 화면 오류 고치기 (이어서)");
  expect(new URL(page.url()).searchParams.get("node")).toBeNull();
  expect(posts()).toMatchObject([{ node: null, body: { computer: "작업용 맥" } }]);
});

test("느린 컴퓨터가 응답을 기다리는 동안에도 커밋하지 않은 변경 경고가 즉시 보인다", async ({ page }) => {
  const { computers, dialog, releaseHold } = await openComputers(page, 1440, 900, "/?tab=chat&chat=11", { holdNode: "studio", waitAllReady: false });
  await expect(computers.locator("option[value='node:mac']")).toHaveText("작업용 맥");
  await expect(computers.locator("option[value='node:studio']")).toHaveText(`${LONG} — 확인 중…`);
  await computers.selectOption("node:mac");
  await expect(dialog.getByText("커밋하지 않은 변경이나")).toBeVisible();
  releaseHold();
});

test("메인 504 뒤 다시 누르면 확인 안내를 보이고 같은 Idempotency-Key로 재시도한다", async ({ page }) => {
  const { computers, dialog, posts, release } = await openComputers(page, 390, 844, "/?tab=chat&node=mac&chat=11", { failContinueOnce: 504 });
  await computers.selectOption("main");
  await dialog.getByRole("button", { name: "이어하기", exact: true }).click();
  await expect(dialog.getByText("메인의 답을 받지 못했습니다. 새 채팅이 생겼는지 먼저 확인")).toBeVisible();
  await dialog.getByRole("button", { name: "이어하기", exact: true }).click(); release();
  await expect(dialog).toHaveCount(0);
  expect(posts()).toHaveLength(2);
  expect(posts()[0].body.idempotencyKey).toBeTruthy();
  expect(posts()[1].body.idempotencyKey).toBe(posts()[0].body.idempotencyKey);
});

test("지금 컴퓨터의 공급자를 모두 꺼도 다른 컴퓨터로 이어갈 수 있고, 같은 컴퓨터의 다른 채팅으로 바꾸면 창이 닫힌다", async ({ page }) => {
  const { computers, dialog, continuations } = await openComputers(page, 1440, 900, "/?tab=chat&chat=11", { noLocalProviders: true, extraLocalChat: true });
  await expect(computers.locator("option[value='here']")).toHaveText("메인 (지금 컴퓨터) — 켜 둔 AI 없음");
  await expect(computers).toHaveValue(/^node:(?:mac|studio)$/);
  await page.evaluate(() => { (window as any).__webAgentManagerOpenChat__?.(12); });
  await expect(page.locator(".message").getByText("다른 작업 대화")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  // 바뀐 채팅에 창이 잠깐이라도 떴으면 그 채팅의 대화를 준비하는 요청이 나간다.
  expect(continuations().filter((item) => item.path !== "/api/chats/11/continuation")).toEqual([]);
});

test("만드는 사이 다른 화면으로 가면 처음 고른 컴퓨터에 만들고 보던 화면은 옮기지 않는다", async ({ page }) => {
  const { computers, dialog, posts, release } = await openComputers(page, 1440, 900);
  // 창을 열어 둔 채 뒤로 가기로 다른 컴퓨터의 채팅으로 옮긴다.
  await computers.selectOption("node:mac");
  await dialog.getByRole("button", { name: "이어하기", exact: true }).click();
  await expect.poll(() => posts().length).toBe(1);
  await page.evaluate(() => { history.pushState({ webAgentManager: true }, "", "/?tab=chat&node=studio&chat=11"); dispatchEvent(new PopStateEvent("popstate", { state: history.state })); });
  await expect(page.locator(".message").getByText(`${LONG}에서 하던 대화`)).toBeVisible();
  release();
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toMatchObject({ node: "studio", chat: "11" });
  expect(posts().map((item) => item.node)).toEqual(["mac"]);
});
