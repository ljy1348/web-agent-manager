import { expect, test, type Page } from "@playwright/test";

type Item = Record<string, unknown> & { details: Record<string, unknown> };
interface Saved { method: string; path: string; body: Record<string, any> }

const LONG = "프로젝트 문서와 회의록을 함께 찾아 주는 사내 검색 서버";
const item = (name: string, config: Record<string, unknown>, details: Record<string, unknown> = {}, scope = "user"): Item => ({
  id: `codex:mcp:${scope}:${name}`, provider: "codex", kind: "mcp", name, label: name, description: LONG, status: "active", scope, source: "~/.codex/config.toml",
  details: { envKeys: [], headerKeys: [], ...details, config: { type: "stdio", command: "", args: [], cwd: "", url: "", enabled: true, ...config } },
});

// 도구 화면의 Codex MCP 목록을 연다. items를 바꾸면 다음 조회부터 바뀐 목록을 준다.
async function openTools(page: Page, items: Item[], reply: (saved: Saved) => { status?: number; json: unknown } = () => ({ json: { saved: true } })): Promise<Saved[]> {
  const saved: Saved[] = [];
  await page.routeWebSocket(/\/ws/, () => undefined);
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, "");
    if (path.startsWith("/tools/mcp")) {
      saved.push({ method: route.request().method(), path, body: route.request().postDataJSON() });
      return route.fulfill(reply(saved.at(-1)!));
    }
    const replies: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/providers": { providers: ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, label: id, usageWindowId: "session" })) },
      "/projects": { projects: [{ id: 1, name: "부가세 신고 도우미", path: "/workspace/shop-web" }] },
      "/chats": { chats: [] }, "/approvals": { approvals: [] }, "/usage": { usage: [] }, "/system": { latest: null }, "/tools/catalog": { items },
    };
    return route.fulfill({ json: replies[path] ?? {} });
  });
  await page.goto("/?tab=tools");
  const tools = page.locator(".tools-shell");
  await tools.getByRole("button", { name: "Codex", exact: true }).click();
  await tools.getByRole("button", { name: "MCP", exact: true }).click();
  return saved;
}

const save = (page: Page) => page.locator(".mcp-editor").getByRole("button", { name: "저장", exact: true }).click();
const refresh = (page: Page) => page.locator(".tools-shell").getByRole("button", { name: "새로고침", exact: true }).click();

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`새로고침하면 다른 곳에서 바꾼 칸이 보이고, 고친 칸만 저장한다 (${device}) (#398)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const items = [item("docs", { command: "node", cwd: "/a" })];
    const saved = await openTools(page, items);
    await expect(page.getByLabel("Command")).toHaveValue("node");
    items[0] = item("docs", { command: "deno", cwd: "/a" });
    await refresh(page);
    await expect(page.getByLabel("Command")).toHaveValue("deno");
    await page.getByLabel("CWD").fill("/b");
    await save(page);
    await expect.poll(() => saved.at(-1)?.body).toMatchObject({ command: "deno", cwd: "/b", changed: ["cwd"] });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}

test("비밀값을 저장하면 칸을 비우고, 이어서 연결 방식을 바꿔 저장할 수 있다 (#398)", async ({ page }) => {
  const items = [item("docs", { command: "node" })];
  const saved = await openTools(page, items);
  await page.getByLabel("Env JSON").fill('{"TOKEN":"s"}');
  items[0] = item("docs", { command: "node" }, { envKeys: ["TOKEN"] });
  await save(page);
  await expect(page.getByText("저장했습니다.")).toBeVisible();
  await expect(page.getByLabel("Env JSON")).toHaveValue("");
  await expect(page.getByLabel("Env JSON")).toHaveAttribute("placeholder", /TOKEN.*\{\}/);
  await page.getByLabel("URL").fill("https://example.com/mcp");
  await expect(page.getByLabel("Transport")).toHaveValue("http");
  await save(page);
  await expect.poll(() => saved.length).toBe(2);
  expect(saved[1].body).toMatchObject({ transport: "http", url: "https://example.com/mcp", changed: expect.arrayContaining(["transport", "url"]) });
  expect(saved[1].body).not.toHaveProperty("env");
});

test("새 MCP는 바꾼 칸을 보내지 않고, 같은 이름이 있으면 적은 것을 지우지 않고 알린다 (#398)", async ({ page }) => {
  const saved = await openTools(page, [item("docs", { command: "node" })], () => ({ status: 400, json: { error: "같은 이름이 이미 있습니다." } }));
  await page.getByRole("button", { name: "새 MCP" }).click();
  await page.getByLabel("이름").fill("docs");
  await page.getByLabel("Command").fill("npx");
  await page.locator(".mcp-editor").getByRole("button", { name: "추가", exact: true }).click();
  await expect(page.getByText("같은 이름이 이미 있습니다.")).toBeVisible();
  await expect(page.getByLabel("Command")).toHaveValue("npx");
  expect(saved[0]).toMatchObject({ method: "POST", path: "/tools/mcp", body: { name: "docs", command: "npx" } });
  expect(saved[0].body).not.toHaveProperty("changed");
});

test("sse 서버의 URL을 고쳐도 연결 방식이 http로 바뀌지 않는다 (#398)", async ({ page }) => {
  const saved = await openTools(page, [item("events", { type: "sse", url: "https://example.com/sse" })]);
  await page.getByLabel("URL").fill("https://example.com/v2");
  await expect(page.getByLabel("Transport")).toHaveValue("sse");
  await save(page);
  await expect.poll(() => saved.at(-1)?.body).toMatchObject({ transport: "sse", changed: ["url"] });
});

test("프로젝트 설정 파일에 적힌 Codex 서버는 고치는 칸 대신 이유를 보인다 (#398)", async ({ page }) => {
  await openTools(page, [item("docs", { command: "node" }, { readOnly: true }, "project")]);
  await expect(page.getByText("여기서 고칠 수 없는 MCP 서버입니다. 설정 파일을 직접 고쳐주세요.")).toBeVisible();
  await expect(page.locator(".mcp-editor")).toHaveCount(0);
});
