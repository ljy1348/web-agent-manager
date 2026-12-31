import { expect, test } from "@playwright/test";

test("one computer keeps the usual tabs; adding a WAM reveals remote chat management", async ({ page }) => {
  const nodes: Array<{ id: string; name: string; base_url: string; created_at: string; updated_at: string }> = [];
  const sent: string[] = [];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.routeWebSocket("**/ws?node=node-1", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const method = route.request().method();
    if (pathname === "/api/federation/nodes" && method === "GET") return route.fulfill({ json: { nodes } });
    if (pathname === "/api/federation/nodes" && method === "POST") {
      const body = JSON.parse(route.request().postData() || "{}");
      nodes.push({ id: "node-1", name: body.name, base_url: body.url, created_at: "2026-09-24", updated_at: "2026-09-24" });
      return route.fulfill({ status: 201, json: { node: nodes[0] } });
    }
    if (pathname === "/api/federation/agent-tokens" && method === "GET") return route.fulfill({ json: { tokens: [] } });
    if (pathname === "/api/federation/agent-tokens" && method === "POST") return route.fulfill({ status: 201, json: { token: "test-token-012345678901234567890123456789" } });
    if (pathname.startsWith("/api/federation/nodes/node-1/api/")) {
      const remote = pathname.slice("/api/federation/nodes/node-1/api".length);
      if (remote === "/projects") return route.fulfill({ json: { projects: [{ id: 3, name: "원격 프로젝트", path: "/work", chat_count: 1 }] } });
      if (remote === "/providers") return route.fulfill({ json: { providers: [{ id: "codex", label: "Codex" }] } });
      if (remote === "/providers/capabilities") return route.fulfill({ json: { providers: [] } });
      if (remote === "/agent-accounts") return route.fulfill({ json: { accounts: [] } });
      if (remote === "/usage") return route.fulfill({ json: { usage: [{ provider: "codex", data_status: "fresh" }] } });
      if (remote === "/approvals") return route.fulfill({ json: { approvals: [] } });
      if (remote === "/projects/3/session-backups") return route.fulfill({ json: { backups: [] } });
      if (remote === "/chats" && method === "GET") return route.fulfill({ json: { chats: [{ id: 9, title: "원격 채팅", provider: "codex", project_id: 3, status: "running", busy: 0 }] } });
      if (remote === "/chats/9/messages" && method === "GET") return route.fulfill({ json: { messages: [], hasMore: false } });
      if (remote === "/chats/9/messages" && method === "POST") { sent.push(JSON.parse(route.request().postData() || "{}").text); return route.fulfill({ status: 202, json: { accepted: true } }); }
      return route.fulfill({ json: {} });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/providers": { providers: [] }, "/api/providers/capabilities": { providers: [] }, "/api/agent-accounts": { accounts: [] },
      "/api/projects": { projects: [], defaultPath: "/work" }, "/api/usage": { usage: [] },
      "/api/system": {}, "/api/runtime": {}, "/api/slack": {}, "/api/ntfy": {}, "/api/approvals": { approvals: [] },
      "/api/security/deployment": { issues: [] },
      "/api/auth/sessions": { sessions: [], hasMore: false }, "/api/auth/mfa": { enabled: false, recoveryCodesRemaining: 0 },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/");
  await expect(page.locator("header nav").getByRole("button", { name: "컴퓨터", exact: true })).toHaveCount(0);
  await page.locator("header nav").getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /컴퓨터 연결/ }).click();
  const card = page.locator(".federation-settings-card");
  await expect(card).toContainText("이 컴퓨터만 사용");
  await card.getByText("주소와 토큰으로 직접 연결").click();
  await card.getByRole("button", { name: "이 컴퓨터의 연결 토큰 만들기" }).click();
  await expect(card).toContainText("test-token-012345678901234567890123456789");
  await card.getByLabel("이름", { exact: true }).fill("작업용 PC");
  await card.getByLabel("원격 WAM 주소").fill("https://remote.example.test/");
  await card.getByLabel("원격 컴퓨터에서 만든 연결 토큰").fill("test-token-012345678901234567890123456789");
  await card.getByRole("button", { name: "연결 확인·추가" }).click();
  const computers = page.locator("header nav").getByRole("button", { name: "컴퓨터", exact: true });
  await expect(computers).toBeVisible();
  await computers.click();
  await expect(page.locator(".federation-page")).toContainText("원격 프로젝트");
  // 원격 프로젝트 칩을 누르면 통합 워크스페이스(ChatView)로 전환되어 원격 채팅에 바로 메시지를 보낸다.
  await page.locator(".federation-project-chip", { hasText: "원격 프로젝트" }).click();
  await expect(page.locator(".workspace")).toContainText("원격 채팅");
  await page.locator(".composer textarea").fill("두 번째 컴퓨터에서 실행해줘");
  await page.locator(".composer").getByRole("button", { name: "전송", exact: true }).click();
  await expect.poll(() => sent).toEqual(["두 번째 컴퓨터에서 실행해줘"]);
});

test("꺼진 컴퓨터를 기다리지 않고 답이 온 컴퓨터의 프로젝트부터 보여준다 (#188)", async ({ page }) => {
  let failOffline = (): void => undefined;
  const offlineAnswer = new Promise<void>((resolve) => { failOffline = resolve; });
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/federation/nodes/off/api/projects") { await offlineAnswer; return route.fulfill({ status: 400, json: { error: "fetch failed" } }); }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/federation/nodes": { nodes: [{ id: "off", name: "꺼진 PC", base_url: "http://10.0.0.9:4317" }, { id: "mac", name: "맥", base_url: "http://10.0.0.8:4317" }] },
      "/api/federation/nodes/mac/api/projects": { projects: [{ id: 3, name: "맥 프로젝트", path: "/work" }] },
      "/api/projects": { projects: [], defaultPath: "/work" }, "/api/providers": { providers: [] }, "/api/usage": { usage: [] }, "/api/approvals": { approvals: [] },
      "/api/security/deployment": { issues: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/");
  const projects = page.getByLabel("작업 프로젝트").locator("option");
  const computers = page.getByLabel("작업 프로젝트").locator("optgroup");
  // 꺼진 컴퓨터는 아직 답하지 않았다.
  await expect(projects.filter({ hasText: "맥 프로젝트" })).toHaveCount(1);
  await expect(computers.nth(1)).toHaveAttribute("label", "꺼진 PC");
  failOffline();
  await expect(computers.nth(1)).toHaveAttribute("label", "꺼진 PC (오프라인)");
  await expect(projects.filter({ hasText: "맥 프로젝트" })).toHaveCount(1);
});

test("재시작하는 순간에 물어 오프라인으로 적은 컴퓨터는 다시 켜지면 저절로 돌아온다", async ({ page }) => {
  let up = false; const asked = { projects: 0, chats: 0 };
  await page.clock.install();
  await page.routeWebSocket("**/ws*", () => undefined);
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith("/api/federation/nodes/mac/api/")) {
      if (pathname.endsWith("/projects")) asked.projects += 1;
      if (pathname.endsWith("/chats")) asked.chats += 1;
      if (!up) return route.fulfill({ status: 400, json: { error: "fetch failed" } });
      return route.fulfill({ json: pathname.endsWith("/projects") ? { projects: [{ id: 3, name: "맥 프로젝트", path: "/work" }] } : {} });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false },
      "/api/federation/nodes": { nodes: [{ id: "mac", name: "맥", base_url: "http://10.0.0.8:4317" }] },
      "/api/projects": { projects: [], defaultPath: "/work" }, "/api/providers": { providers: [] }, "/api/usage": { usage: [] }, "/api/approvals": { approvals: [] },
      "/api/security/deployment": { issues: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/");
  const computer = page.getByLabel("작업 프로젝트").locator("optgroup").nth(1);
  await expect(computer).toHaveAttribute("label", "맥 (오프라인)");
  await expect.poll(() => asked.chats).toBe(1);
  await page.clock.runFor(60_000);
  await expect.poll(() => asked.chats).toBeGreaterThan(1);
  await expect(computer).toHaveAttribute("label", "맥 (오프라인)");
  up = true;
  await page.clock.runFor(60_000);
  await expect(computer).toHaveAttribute("label", "맥");
  await expect(page.getByLabel("작업 프로젝트").locator("option").filter({ hasText: "맥 프로젝트" })).toHaveCount(1);
  // 돌아온 뒤에는 프로젝트를 더 묻지 않는다.
  const { projects, chats } = asked;
  await page.clock.runFor(60_000);
  await expect.poll(() => asked.chats).toBeGreaterThan(chats);
  expect(asked.projects).toBe(projects);
});
