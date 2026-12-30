import { expect, test, type Page } from "@playwright/test";

const FATAL = "fatal: not a git repository (or any of the parent directories): .git";
const LONG = "이름이 아주 길어서 좁은 화면에서는 줄여야 하는 기획 문서와 회의록 정리 프로젝트";
const capture = process.env.WAM_CAPTURE_DIR;

// Git 저장소가 아닌 프로젝트를 흉내 낸다. old면 예전 버전의 컴퓨터처럼 Git 오류 글을 그대로 준다(#160).
async function open(page: Page, old: boolean) {
  const calls: Record<string, number> = {}; let send: (message: object) => void = () => undefined;
  await page.routeWebSocket("**/ws", (socket) => { send = (message) => socket.send(JSON.stringify(message)); });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const git = /^\/api\/projects\/1\/(git(?:\/\w+)?)$/.exec(pathname)?.[1];
    if (git) {
      calls[git] = (calls[git] ?? 0) + 1;
      return void await (old ? route.fulfill({ status: 400, json: { error: FATAL } }) : route.fulfill({ json: { repository: false, ...(git === "git/workspaces" ? { workspaces: [] } : {}) } }));
    }
    const chats = Array.from({ length: 24 }, (_item, index) => ({ id: 11 + index, project_id: 1, provider: ["codex", "claude", "grok", "antigravity"][index % 4], status: "running", busy: 0, title: `${index + 1}번째 회의록을 읽고 다음 분기 계획을 정리하는 긴 제목의 채팅` }));
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: ["codex", "claude", "grok", "antigravity"].map((id) => ({ id, label: id, usageWindowId: "weekly", supportsPermissionMode: false })) },
      "/api/projects": { projects: [{ id: 1, name: LONG, path: "/workspace/documents" }] },
      "/api/chats": { chats },
      "/api/chats/11": { chat: chats[0] },
      "/api/chats/11/messages": { messages: Array.from({ length: 12 }, (_item, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", content: `${index + 1}번째 글입니다. 회의에서 나온 이야기를 순서대로 정리했습니다.`, createdAt: "2026-12-30T00:00:00Z" })), hasMore: false },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/github": { errors: {} },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.clock.install(); await page.goto("/?chat=11");
  await expect(page.getByText("12번째 글입니다.")).toBeVisible();
  await expect.poll(() => calls["git/workspaces"] ?? 0).toBeGreaterThan(0);
  return { calls, setBusy: (busy: boolean) => send({ type: "chat_busy", payload: { chatId: 11, busy } }) };
}

for (const old of [false, true]) for (const [name, viewport] of [["휴대폰", { width: 390, height: 844 }], ["PC", { width: 1440, height: 900 }]] as const) {
  test(`${name}: Git 저장소가 아니면 Git 영역을 숨기고 되풀이해 묻지 않는다${old ? " (예전 버전 컴퓨터)" : ""}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const { calls } = await open(page, old);
    if (name === "휴대폰") await page.locator(".workspace-status").click();
    await expect.poll(() => calls["git/workspace"] ?? 0).toBeGreaterThan(0);
    await page.clock.runFor(1_000);
    const before = { ...calls };
    await page.clock.runFor(5 * 60_000);
    expect(calls).toEqual(before);
    await expect(page.locator(".git-branch-control")).toHaveCount(0);
    await expect(page.getByText(/fatal|not a git/i)).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    if (capture) await page.screenshot({ path: `${capture}/chat-${viewport.width}${old ? "-old" : ""}.png` });
    if (name === "휴대폰") await page.keyboard.press("Escape");

    await page.goto("/?view=git");
    if (!await page.getByRole("heading", { name: "GitHub" }).isVisible().catch(() => false)) await page.getByRole("navigation").getByRole("button", { name: "GitHub", exact: true }).click();
    await page.getByRole("button", { name: "로컬", exact: true }).click();
    await expect(page.getByText("Git 저장소가 아닌 프로젝트입니다.")).toBeVisible();
    await expect(page.getByText(/fatal|not a git/i)).toHaveCount(0);
    if (capture) await page.screenshot({ path: `${capture}/github-${viewport.width}${old ? "-old" : ""}.png` });
    const shown = calls.git; await page.clock.runFor(5 * 60_000); expect(calls.git).toBe(shown);
    await page.getByRole("button", { name: "새로고침" }).click();
    await expect.poll(() => calls.git).toBe(shown + 1);
  });
}

test("AI가 저장소를 만들었을 수 있으므로 답변이 끝나면 한 번 다시 확인한다", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { calls, setBusy } = await open(page, false);
  await page.clock.runFor(60_000); const before = calls["git/workspaces"];
  setBusy(true); await expect(page.locator(".chat-detail")).toContainText("작업중"); await page.clock.runFor(60_000);
  expect(calls["git/workspaces"]).toBe(before);
  setBusy(false); await expect.poll(() => calls["git/workspaces"]).toBe(before + 1);
  await page.clock.runFor(60_000); expect(calls["git/workspaces"]).toBe(before + 1);
});
