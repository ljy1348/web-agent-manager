import { expect, test, type Page } from "@playwright/test";

const local = { id: 1, project_id: 1, project_name: "shop-web", provider: "claude", status: "running", title: "메인 작업", busy: 1 };
// 메인 채팅과 번호가 같은 원격 채팅도 따로 보여야 한다.
const remoteChats = [
  { id: 1, project_id: 5, project_name: "ios-app", provider: "codex", status: "running", title: "맥에서 빌드 고치기", busy: 1 },
  { id: 2, project_id: 5, project_name: "ios-app", provider: "claude", status: "running", title: "권한을 기다리는 채팅", busy: 1 },
  { id: 3, project_id: 5, project_name: "ios-app", provider: "claude", status: "running", title: "열려만 있는 채팅", busy: 0 },
];

// 메인 한 대, 켜진 맥, 꺼진 PC가 연결된 화면을 연다.
async function open(page: Page, width: number, height: number, options: { slowProjects?: boolean; localApproval?: boolean; failApprovals?: () => boolean; chats?: Array<Record<string, unknown>> } = {}): Promise<{ offline: number }> {
  const calls = { offline: 0 };
  const slow = options.slowProjects;
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname.startsWith("/api/federation/nodes/off/")) { if (searchParams.get("scope") === "active") calls.offline += 1; return route.fulfill({ status: 400, json: { error: "fetch failed" } }); }
    const mac = pathname.startsWith("/api/federation/nodes/mac/api/");
    const path = mac ? pathname.replace("/api/federation/nodes/mac", "") : pathname;
    if (mac && path === "/api/approvals" && options.failApprovals?.()) return route.fulfill({ status: 400, json: { error: "fetch failed" } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/federation/nodes": { nodes: [{ id: "mac", name: "작업용 맥", base_url: "http://tunnel.invalid", tunnel: true }, { id: "off", name: "꺼진 PC", base_url: "http://10.0.0.9:4317" }] },
      "/api/projects": { projects: mac ? [{ id: 5, name: "ios-app", path: "/work/ios" }] : [{ id: 1, name: "shop-web", path: "/work/shop" }] },
      "/api/providers": { providers: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }] },
      "/api/chats": { chats: mac ? remoteChats : options.chats ?? [local] },
      "/api/chats/1": { chat: mac ? remoteChats[0] : local }, "/api/chats/2": { chat: remoteChats[1] },
      // 메인이 맥에 맡긴 채팅은 맥의 채팅 목록에 나오지 않는다(#251).
      ...(mac ? { "/api/chats/9": { chat: { id: 9, project_id: 5, provider: "claude", status: "running", title: "맡긴 검사", busy: 1, origin: "delegation" } }, "/api/chats/9/messages": { messages: [{ id: "m9", role: "assistant", kind: "text", content: "맡긴 일을 하는 중" }], hasMore: false } }
        : { "/api/chats/1/subagents": { delegations: [], remoteDelegations: [{ id: "r1", node_id: "mac", node_name: "작업용 맥", provider: "claude", title: "맡긴 검사", prompt: "검사해 주세요", status: "running", source_chat_id: 1, remote_chat_id: 9, created_at: "2026-12-26T00:00:00Z", updated_at: "2026-12-26T00:00:00Z" }] } }),
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: mac ? "맥에서 온 답변" : "메인에서 온 답변" }], hasMore: false },
      "/api/approvals": { approvals: mac ? [{ id: "a1", chat_id: 2, status: "pending", project_id: 5, provider: "claude", tool: "Bash", request: "{}" }] : options.localApproval ? [{ id: "main-1", chat_id: 1, status: "pending", project_id: 1, provider: "claude", tool: "Bash", request: "{}" }] : [] },
      "/api/usage": { usage: [] }, "/api/security/deployment": { issues: [] },
    };
    if (slow && mac && path === "/api/projects") await new Promise((resolve) => setTimeout(resolve, 1500));
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto("/?chat=1");
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  return calls;
}

test("다른 컴퓨터에서 작업 중인 채팅을 보여주고 누르면 그 컴퓨터의 채팅을 연다 (#193)", async ({ page }) => {
  const calls = await open(page, 1440, 900);
  const group = page.locator(".active-chats-group:visible");
  const remote = group.getByRole("button", { name: /맥에서 빌드 고치기/ });
  await expect(remote).toContainText("작업용 맥");
  await expect(remote).toContainText("ios-app");
  await expect(remote).toContainText("작업중");
  // 번호가 같은 메인 채팅만 선택된 것으로 보인다.
  await expect(group.locator(".active-chat-row.active")).toHaveCount(1);
  await expect(group.locator(".active-chat-row.active")).toContainText("메인 작업");
  await expect(group.getByRole("button", { name: /권한을 기다리는 채팅/ })).toContainText("권한 요청");
  // 대기 중인 채팅은 '열려 있음'에 나오고 상단 숫자에는 들어가지 않는다(#196).
  const idle = group.locator(".active-chats-section", { hasText: "열려 있음" }).getByRole("button", { name: /열려만 있는 채팅/ });
  await expect(idle).toContainText("작업용 맥");
  await expect(idle).toContainText("대기중");
  await expect(page.locator("header .live")).toHaveText("작업 중 2");
  await expect(page.locator("header .header-attention")).toHaveText("답변 필요 1");
  await page.screenshot({ path: "artifacts/196-other-computers-desktop.png" });
  expect(calls.offline).toBeLessThanOrEqual(2);

  // 대시보드의 진행 중 목록에도 나온다.
  await page.locator("header nav").getByRole("button", { name: "대시보드", exact: true }).click();
  await expect(page.locator(".dash-now-row", { hasText: "맥에서 빌드 고치기" })).toContainText("작업용 맥");
  await expect(page.locator(".dash-now-row", { hasText: "열려만 있는 채팅" })).toHaveCount(0);
  await expect(page.getByText("쉬고 있는 채팅 1개")).toBeVisible();
  await page.locator(".dash-now-row", { hasText: "맥에서 빌드 고치기" }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("node")).toBe("mac");
  // 이제는 메인에서 작업 중인 채팅이 다른 컴퓨터의 것으로 보인다.
  await expect(group.getByRole("button", { name: /메인 작업/ })).toContainText("메인 · ");
  await expect(group.getByRole("button", { name: /맥에서 빌드 고치기/ })).toHaveCount(1);
});

test("컴퓨터를 바꿔도 쓰던 글과 권한 요청이 번호가 같은 채팅에 섞이지 않는다 (#308)", async ({ page }) => {
  await open(page, 1440, 900, { localApproval: true });
  const composer = page.getByPlaceholder("질문을 입력하세요");
  await expect(page.locator(".inline-approvals")).toBeVisible();
  await composer.fill("메인에만 보낼 글");
  // 맥의 권한 요청을 아직 받지 못한 동안에도 메인의 요청을 맥의 것으로 보여주지 않는다.
  await page.route("**/api/federation/nodes/mac/api/approvals", () => undefined);
  const group = page.locator(".active-chats-group:visible");
  await group.getByRole("button", { name: /맥에서 빌드 고치기/ }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  await expect(composer).toHaveValue("");
  await expect(page.locator(".inline-approvals")).toHaveCount(0);
  await composer.fill("맥에 보낼 글");
  await group.getByRole("button", { name: /메인 작업/ }).click();
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  await expect(composer).toHaveValue("메인에만 보낼 글");
});

test("보내거나 새 채팅을 만드는 사이 컴퓨터를 바꿔도 처음 컴퓨터에서 끝나고, 옮겨 간 화면은 그대로다 (#308)", async ({ page }) => {
  await open(page, 1440, 900);
  const sent: string[] = [];
  const waiting: Array<() => void> = [];
  await page.route("**/api/**/messages", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(new URL(route.request().url()).pathname);
    if (sent.length > 1) return route.fulfill({ json: { command: { id: "c1", state: "accepted" } } });
    await new Promise<void>((resolve) => { waiting.push(resolve); });
    return route.abort("connectionreset");
  });
  await page.route("**/api/chats", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await new Promise<void>((resolve) => { waiting.push(resolve); });
    return route.fulfill({ json: { chat: { ...local, id: 2, title: "늦게 만든 채팅" } } });
  });
  await page.getByPlaceholder("질문을 입력하세요").fill("메인에 보낼 글");
  await page.getByPlaceholder("질문을 입력하세요").press("Control+Enter");
  await expect.poll(() => sent.length).toBe(1);
  await page.locator(".new-chat-menu:visible > button, .new-chat-menu:visible > summary").first().click();
  await page.getByTitle(/^새 Claude 채팅/).first().click();
  await expect.poll(() => waiting.length).toBe(2);
  await page.locator(".active-chats-group:visible").getByRole("button", { name: /맥에서 빌드 고치기/ }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  const created = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/chats");
  waiting.forEach((resolve) => resolve());
  await created;
  await expect.poll(() => sent).toEqual(["/api/chats/1/messages", "/api/chats/1/messages"]);
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  await expect(page.getByText("메인에 보낼 글")).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("chat")).toBe("1");
});

test("대시보드와 설정은 늘 메인을 보여주고, 채팅으로 돌아오면 보던 다른 컴퓨터의 채팅이 그대로 열린다 (#311)", async ({ page }) => {
  // 화면을 네 번 새로 여는 긴 흐름이라 느린 서버에서는 기본 30초가 빠듯하다.
  test.setTimeout(60_000);
  await open(page, 1440, 900);
  const node = (): string | null => new URL(page.url()).searchParams.get("node");
  const tab = (name: string) => page.locator("header nav").getByRole("button", { name, exact: true });
  const group = page.locator(".active-chats-group:visible");
  await expect(page.getByLabel("작업 컴퓨터")).toHaveCount(0);
  await group.getByRole("button", { name: /맥에서 빌드 고치기/ }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  await expect(page.locator(".computer-name")).toHaveText("작업용 맥");
  await expect(page.getByRole("button", { name: "이 컴퓨터로" })).toHaveCount(0);
  await page.screenshot({ path: "artifacts/311-remote-chat-desktop.png" });

  for (const name of ["대시보드", "설정", "컴퓨터"]) {
    await tab(name).click();
    await expect(page.locator(".computer-name")).toHaveText("메인");
    expect(node()).toBeNull();
    await tab("채팅").click();
    await expect(page.getByText("맥에서 온 답변")).toBeVisible();
    expect([node(), new URL(page.url()).searchParams.get("chat")]).toEqual(["mac", "1"]);
  }
  // 그 사이 메인의 채팅을 열었으면 메인에 머문다.
  await tab("대시보드").click();
  await page.locator(".dash-now-row", { hasText: "메인 작업" }).click();
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  await tab("설정").click();
  await tab("채팅").click();
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  expect(node()).toBeNull();
  // 대시보드에서 새로고침하거나 뒤로 갔다 와도 보던 채팅을 잊지 않는다(#308).
  await group.getByRole("button", { name: /맥에서 빌드 고치기/ }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  await tab("대시보드").click();
  // 크롬은 방문 기록에 넣은 값을 조금 늦게 저장한다. 누르자마자 새로고침하면 값이 사라진다.
  await page.waitForTimeout(1_000);
  await page.reload();
  await expect(page.locator(".computer-name")).toHaveText("메인");
  await tab("설정").click();
  await page.goBack();
  await expect(tab("대시보드")).toHaveClass(/active/);
  await tab("채팅").click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  expect(node()).toBe("mac");
  // 예전 주소로 들어와도 대시보드는 메인이다.
  await page.goto("/?node=mac&tab=overview");
  await expect(page.locator(".computer-name")).toHaveText("메인");
});

test("보던 컴퓨터의 연결이 지워졌으면 채팅 탭은 메인을 열고, 뒤로 가기가 맴돌지 않는다 (#308)", async ({ page }) => {
  await open(page, 1440, 900);
  const tab = (name: string) => page.locator("header nav").getByRole("button", { name, exact: true });
  await page.locator(".active-chats-group:visible").getByRole("button", { name: /맥에서 빌드 고치기/ }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  await tab("대시보드").click();
  await page.route("**/api/federation/nodes", (route) => route.fulfill({ json: { nodes: [] } }));
  await page.waitForTimeout(1_000);
  await page.reload();
  await expect(page.locator(".active-chats-group:visible, .dash-now-row").first()).toBeVisible();
  await tab("채팅").click();
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("node")).toBeNull();
  await page.goBack();
  await expect(tab("대시보드")).toHaveClass(/active/);
  // 지워진 컴퓨터의 옛 주소는 메인으로 바뀌고 기록에 남지 않는다.
  await page.goBack();
  await expect.poll(() => new URL(page.url()).searchParams.get("node")).toBeNull();
  await page.goBack();
  await expect.poll(() => new URL(page.url()).searchParams.get("node")).toBeNull();
  await expect(page.getByText("메인에서 온 답변")).toBeVisible();
});

test("컴퓨터 목록을 한 번 받지 못해도 보던 컴퓨터의 채팅으로 돌아간다 (#308)", async ({ page }) => {
  await open(page, 1440, 900);
  const tab = (name: string) => page.locator("header nav").getByRole("button", { name, exact: true });
  await page.locator(".active-chats-group:visible").getByRole("button", { name: /맥에서 빌드 고치기/ }).click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  await tab("대시보드").click();
  await page.waitForTimeout(1_000);
  await page.route("**/api/federation/nodes", (route) => route.fulfill({ status: 503, json: { error: "잠시 뒤 다시" } }));
  await page.reload();
  await expect(tab("대시보드")).toHaveClass(/active/);
  await tab("채팅").click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("node")).toBe("mac");
});

test("컴퓨터를 바꾸면 앞 채팅의 대기 글을 바로 치운다 (#308)", async ({ page }) => {
  await open(page, 1440, 900);
  let release = (): void => undefined;
  await page.route("**/api/chats/1/messages*", async (route) => {
    if (new URL(route.request().url()).pathname.startsWith("/api/federation/")) await new Promise<void>((resolve) => { release = resolve; });
    else return route.fulfill({ json: { messages: [{ id: "m1", role: "assistant", kind: "text", content: "메인에서 온 답변" }], hasMore: false, queuedPrompts: [{ id: "q1", text: "메인에서 기다리는 글", status: "queued" }] } });
    return route.fallback();
  });
  await page.reload();
  await expect(page.getByText("메인에서 기다리는 글")).toBeVisible();
  await page.locator(".active-chats-group:visible").getByRole("button", { name: /맥에서 빌드 고치기/ }).click();
  await expect(page.locator(".computer-name")).toHaveText("작업용 맥");
  await expect(page.getByText("메인에서 기다리는 글")).toHaveCount(0);
  release();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
});

test("이슈로 작업공간을 만드는 사이 컴퓨터를 바꾸면 다른 컴퓨터에 만들지 않는다 (#308)", async ({ page }) => {
  await open(page, 1440, 900);
  const issue = { number: 7, title: "결제 고치기", state: "OPEN", url: "https://example.invalid/7", body: "", updatedAt: "2026-12-29T00:00:00Z", comments: [] };
  let release = (): void => undefined;
  let asked = 0; let made = 0; let prompts = 0;
  page.on("dialog", (dialog) => { prompts += 1; void dialog.accept("issue-7"); });
  await page.route("**/api/projects/1/git*", (route) => route.fulfill({ json: { isRepository: true, branches: [], files: [], commits: [] } }));
  await page.route("**/api/projects/1/github*", (route) => route.fulfill({ json: { repository: { nameWithOwner: "a/b", url: "https://example.invalid" }, issues: [issue], pullRequests: [] } }));
  await page.route("**/api/projects/1/github/issue/7*", (route) => route.fulfill({ json: { issue } }));
  await page.route("**/api/projects/1/github/issue/7/branches*", async (route) => { asked += 1; await new Promise<void>((resolve) => { release = resolve; }); return route.fulfill({ json: { suggested: "issue-7", linked: [] } }); });
  await page.route("**/api/chats/worktree", (route) => { made += 1; return route.fulfill({ json: { chat: { ...local, id: 3 } } }); });
  await page.goto("/?chat=1&tab=git");
  await page.getByRole("button", { name: "깃허브", exact: true }).click();
  await page.locator(".github-list").getByText("결제 고치기").click();
  await page.getByRole("button", { name: "새 작업공간에서 시작" }).click();
  await expect.poll(() => asked).toBe(1);
  // Git 화면에는 채팅 목록이 없어 위의 프로젝트 선택으로 옮긴다.
  const projects = page.getByLabel("작업 프로젝트");
  await projects.selectOption((await projects.locator('option[value^="mac:"]').first().getAttribute("value"))!);
  await expect(page.locator(".computer-name")).toHaveText("작업용 맥");
  const answered = page.waitForResponse("**/issue/7/branches*");
  release();
  await answered;
  await page.waitForTimeout(300);
  expect([made, prompts]).toEqual([0, 0]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("승인 요청 조회가 실패해도 다른 컴퓨터의 채팅은 보이고, 승인 요청은 다시 불러온다", async ({ page }) => {
  let failed = 0;
  await page.clock.install();
  await open(page, 1440, 900, { failApprovals: () => failed++ === 0 });
  const remote = page.locator(".active-chats-group:visible").getByRole("button", { name: /맥에서 빌드 고치기/ });
  await expect.poll(() => failed).toBe(1);
  await expect(remote).toContainText("작업용 맥");
  await page.clock.runFor(80_000);
  await expect.poll(() => failed).toBeGreaterThan(1);
  await expect(remote).toContainText("작업용 맥");
});

test("한 번 본 권한 요청과 채팅은 다음 조회가 실패해도 그대로 보인다 (#388)", async ({ page }) => {
  let broken = ""; let failed = 0;
  await page.clock.install(); await open(page, 1440, 900, { failApprovals: () => broken === "approvals" && ++failed > 0 });
  await page.route("**/api/federation/nodes/mac/api/chats?scope=active*", (route) => { if (broken !== "chats") return route.fallback(); failed += 1; return route.fulfill({ status: 400, json: { error: "fetch failed" } }); });
  const waiting = page.locator(".active-chats-group:visible").getByRole("button", { name: /권한을 기다리는 채팅/ }); await expect(waiting).toContainText("권한 요청");
  for (broken of ["approvals", "chats"]) {
    failed = 0; await page.clock.runFor(50_000); await expect.poll(() => failed).toBeGreaterThan(0); await page.clock.runFor(1_000);
    await expect(waiting).toContainText("권한 요청"); await page.waitForTimeout(300); await expect(waiting).toContainText("권한 요청");
  }
  // 다시 받으면 새 목록을 따른다.
  broken = ""; await page.route("**/api/federation/nodes/mac/api/approvals*", (route) => route.fulfill({ json: { approvals: [] } }));
  await page.clock.runFor(80_000); await expect(waiting).toContainText("작업중");
});

test("휴대폰의 채팅 목록에서도 다른 컴퓨터의 채팅을 연다 (#193)", async ({ page }) => {
  await open(page, 390, 844);
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  const remote = page.locator(".active-chat-row:visible", { hasText: "맥에서 빌드 고치기" });
  await expect(remote).toContainText("작업용 맥");
  await page.screenshot({ path: "artifacts/196-other-computers-mobile.png" });
  await expect(page.locator(".active-chat-row:visible", { hasText: "열려만 있는 채팅" })).toContainText("대기중");
  await remote.click();
  await expect(page.getByText("맥에서 온 답변")).toBeVisible();
});

for (const [name, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`프로젝트 정보가 늦게 와도 다른 컴퓨터의 채팅이 흰 화면이 되지 않는다 (#239, ${name})`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await open(page, width, height, { slowProjects: true });
    if (name === "mobile") await page.getByRole("button", { name: "메뉴 열기" }).click();
    await page.locator(".active-chat-row:visible", { hasText: "맥에서 빌드 고치기" }).click();
    await expect(page.getByText("맥에서 온 답변")).toBeVisible();
    await expect(page.locator(".composer")).toBeVisible();
    await page.waitForTimeout(1800);
    await expect(page.getByText("맥에서 온 답변")).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("화면 한 곳에서 오류가 나도 메뉴가 남고 다시 열 수 있다 (#239)", async ({ page }) => {
  await open(page, 390, 844);
  // 화면이 다루지 못하는 응답을 한 번만 보내 그리기 오류를 일으킨다.
  let broken = true;
  await page.route("**/api/usage", (route) => route.fulfill({ json: { usage: broken ? [null] : [] } }));
  await page.goto("/?tab=overview");
  await expect(page.getByText("이 화면을 표시하지 못했습니다")).toBeVisible();
  await expect(page.locator("header")).toBeVisible();
  await page.screenshot({ path: "artifacts/239-screen-error-mobile.png" });
  broken = false;
  await page.getByRole("button", { name: "새로고침" }).click();
  await expect(page.locator("header")).toBeVisible();
  await expect(page.getByText("이 화면을 표시하지 못했습니다")).toHaveCount(0);
});

test("목록에 없는 맡긴 채팅도 주소로 정확히 연다 (#251)", async ({ page }) => {
  await open(page, 390, 844);
  await page.goto("/?node=mac&chat=9");
  await expect(page.getByText("맡긴 일을 하는 중")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("chat")).toBe("9");
});

test("다른 컴퓨터에 맡긴 채팅을 페이지를 새로 불러오지 않고 연다 (#251)", async ({ page }) => {
  await open(page, 390, 844);
  await page.evaluate(() => { (window as unknown as Record<string, unknown>).keptPage = true; });
  await page.getByRole("button", { name: /서브 에이전트/ }).first().click();
  const link = page.getByRole("link", { name: "채팅 열기" });
  await expect(link).toBeVisible(); await page.screenshot({ path: "artifacts/433-open-delegated-mobile.png" });
  await link.click();
  await expect(page.getByText("맡긴 일을 하는 중")).toBeVisible();
  await expect(page.getByRole("link", { name: "채팅 열기" })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).keptPage)).toBe(true);
  expect(new URL(page.url()).searchParams.get("node")).toBe("mac");
  // 뒤로 가면 맡긴 채팅으로 돌아온다.
  await page.goBack(); await expect(page.getByText("메인에서 온 답변")).toBeVisible();
});

test("열려 있는 채팅은 컴퓨터와 상관없이 최근에 대화한 순서로 보인다 (#329)", async ({ page }) => {
  await open(page, 1440, 900);
  const idle = (id: number, title: string, times: object) => ({ id, project_id: 1, project_name: "shop-web", provider: "claude", status: "running", title, busy: 0, ...times });
  // 꺼진 컴퓨터의 주소까지 잡지 않게 메인의 주소만 고른다.
  await page.route(/^https?:\/\/[^/]+\/api\/chats\?scope=active$/, (route) => route.fulfill({ json: { chats: [
    idle(1, "메인 어제", { recent_at: "2026-12-28T03:00:00.000Z", updated_at: "2026-12-29T09:00:00.000Z" }), idle(4, "메인 방금", { recent_at: "2026-12-29T06:00:00.000Z" }),
  ] } }));
  // 옛 버전 컴퓨터는 recent_at 없이 두 가지 형식의 시각을 준다.
  await page.route("**/api/federation/nodes/mac/api/chats?scope=active", (route) => route.fulfill({ json: { chats: [
    idle(5, "맥 아침", { updated_at: "2026-12-29T01:00:00.000Z" }), idle(1, "맥 점심", { updated_at: "2026-12-29 04:00:00" }),
  ] } }));
  await page.reload();
  const titles = page.locator(".active-chats-group:visible .active-chat-title");
  await expect(titles).toHaveText(["메인 방금", "맥 점심", "맥 아침", "메인 어제"]);
  await page.screenshot({ path: "artifacts/329-recent-order.png" });
  // 컴퓨터를 옮겨도 순서가 같다.
  await page.locator(".active-chats-group:visible").getByRole("button", { name: /맥 점심/ }).click();
  await expect(page).toHaveURL(/node=mac/);
  await expect(titles).toHaveText(["메인 방금", "맥 점심", "맥 아침", "메인 어제"]);
});

for (const [device, width, height] of [["wide", 1920, 1000], ["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`오류로 멈춘 채팅도 '답변 필요'에 보이고 상태 원의 크기는 모두 같다 (${device}, #365)`, async ({ page }) => {
  const states = [{ status: "running", busy: 1 }, { status: "error", busy: 0, last_error: "CLI가 꺼졌습니다." }, { status: "running", busy: 0 }];
  await open(page, width, height, { chats: [local, ...Array.from({ length: 24 }, (_, index) => ({ ...local, id: index + 10, title: `${index + 1}번째 관리자 주문 화면에서 지난달 결제 내역을 정리하는 아주 긴 제목`, ...states[index % 3] }))] });
  if (width < 760) await page.getByRole("button", { name: "메뉴 열기" }).click();
  const section = page.locator(".active-chats-section:visible", { hasText: "답변 필요" }).first(); await expect(section.getByText(/^2번째 관리자/)).toBeVisible();
  const dots = page.locator(".active-chat-dot:visible"); await expect(page.locator(".active-chat-dot.error:visible").first()).toBeVisible();
  expect([...new Set(await dots.evaluateAll((items) => items.map((item) => { const { width: w, height: h } = item.getBoundingClientRect(); return `${w}x${h}`; })))]).toEqual(["8x8"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  if (process.env.BROWSER_SHOTS) await page.screenshot({ path: `${process.env.BROWSER_SHOTS}/549-${device}.png` });
});
