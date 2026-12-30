import { expect, test, type Page } from "@playwright/test";

// 채팅 상세 정보에서 연결된 컴퓨터로 시험을 돌리고 결과를 보는지 확인한다(#306).
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const step = (command: string, status: string, seconds: number | null = null) => ({ command, status, seconds });
const run = (id: string, name: string, values: Record<string, unknown>) => ({ id, place: id, name, commit: COMMIT, stopping: false, offline: false, createdAt: "2026-12-29T01:00:00Z", finishedAt: null, failures: [], tail: "", error: null, steps: [], ...values });

async function mockApi(page: Page) {
  const state = {
    posted: [] as unknown[], saved: [] as unknown[], stopped: [] as string[], fail: "",
    tests: {
      commands: { prepare: "npm ci", tests: ["npm test", "npm run test:ui"] }, agentAllowed: false, runs: [] as unknown[],
      computers: [{ id: "", name: "이 컴퓨터", online: true }, { id: "mac", name: "거실에 있는 아주 긴 이름의 맥미니 (Apple Silicon)", online: true }, { id: "win", name: "작업실 윈도우", online: true }, { id: "old", name: "회사 노트북", online: false }],
    },
  };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url()); const method = route.request().method();
    if (url.pathname.startsWith("/api/chats/1/device-tests")) {
      if (method !== "GET" && state.fail) return route.fulfill({ status: 400, json: { error: state.fail } });
      if (method === "PUT") { const body = route.request().postDataJSON(); state.saved.push(body); Object.assign(state.tests, { commands: { ...body.commands, tests: body.commands.tests.filter(Boolean) }, agentAllowed: body.agentAllowed }); }
      if (method === "POST") { state.posted.push(route.request().postDataJSON()); state.tests.runs = [run("mac", "거실에 있는 아주 긴 이름의 맥미니 (Apple Silicon)", { status: "running", steps: [step("npm ci", "passed", 42), step("npm test", "running"), step("npm run test:ui", "pending")], tail: "RUN v4\n" }), run("win", "작업실 윈도우", { status: "sending", steps: [step("npm ci", "pending"), step("npm test", "pending"), step("npm run test:ui", "pending")] })]; }
      if (method === "DELETE") { state.stopped.push(url.pathname.split("/").at(-1)!); (state.tests.runs[0] as Record<string, unknown>).stopping = true; }
      return route.fulfill({ json: { tests: state.tests } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "order-api", path: "/workspace/order-api" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "주문 API" }] },
      "/api/chats/1/messages": { messages: [] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}

for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`연결된 컴퓨터에서 시험하고 결과를 본다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.setViewportSize(viewport); await page.goto("/?chat=1");
    if (viewport.name === "mobile") await page.getByRole("button", { name: /상세 정보 열기/ }).click();
    await page.getByRole("tab", { name: "작업" }).click();
    const panel = page.getByLabel("상세 정보", { exact: true }).locator(".device-test-panel");
    // 켜져 있는 다른 컴퓨터만 처음부터 고른다.
    await expect(panel.getByLabel("이 컴퓨터")).not.toBeChecked();
    await expect(panel.getByLabel(/맥미니/)).toBeChecked(); await expect(panel.getByLabel("작업실 윈도우")).toBeChecked();
    await expect(panel.getByLabel(/회사 노트북/)).toBeDisabled();
    await panel.getByRole("button", { name: "시험 명령 바꾸기" }).click();
    await panel.getByLabel("시험 명령 (한 줄에 하나)").fill("npm test\nnpm run test:ui\n"); await panel.getByLabel("AI가 이 명령으로 시험을 시작하게 허용").check();
    await panel.scrollIntoViewIfNeeded(); await page.screenshot({ path: `artifacts/306-device-tests-edit-${viewport.name}.png` });
    await panel.getByRole("button", { name: "저장" }).click();
    expect(state.saved).toEqual([{ commands: { prepare: "npm ci", tests: ["npm test", "npm run test:ui", ""] }, agentAllowed: true }]);
    state.fail = "작업실 윈도우에서 이미 시험을 돌리고 있습니다.";
    await panel.getByRole("button", { name: "시험 시작" }).click(); await expect(panel.getByRole("alert")).toHaveText(state.fail);
    state.fail = "";
    await panel.getByRole("button", { name: "시험 시작" }).click();
    expect(state.posted).toEqual([{ computers: ["mac", "win"], commands: { prepare: "npm ci", tests: ["npm test", "npm run test:ui"] } }]);
    await expect(panel.getByText("작업실 윈도우: 코드 보내는 중")).toBeVisible(); await expect(panel.getByText("통과 · 42초")).toBeVisible();
    await panel.getByRole("button", { name: /맥미니.*시험 멈추기/ }).click();
    await expect(panel.getByText(/맥미니.*: 멈추는 중/)).toBeVisible(); await expect(panel.getByRole("button", { name: /맥미니.*시험 멈추기/ })).toHaveCount(0); expect(state.stopped).toEqual(["mac"]);
    // 화면을 새로 열지 않아도 끝난 결과가 보인다.
    state.tests.runs = [
      run("win", "작업실 윈도우", { status: "failed", finishedAt: "2026-12-29T01:20:00Z", steps: [step("npm ci", "passed", 130), step("npm test", "failed", 640), step("npm run test:ui", "passed", 905)], failures: Array.from({ length: 8 }, (_, index) => `FAIL  tests/very/long/path/to/some/feature-${index}.test.ts > 아주 긴 이름의 시험이 실패했을 때도 화면 밖으로 넘치지 않는다`), tail: `${"경로".repeat(80)}\nTests 8 failed` }),
      run("mac", "거실에 있는 아주 긴 이름의 맥미니 (Apple Silicon)", { status: "passed", commit: "", finishedAt: "2026-12-29T01:10:00Z", steps: [step("npm test", "passed", 59)] }),
    ];
    await expect(panel.getByText("작업실 윈도우: 실패")).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByText("실패한 시험 8개")).toBeVisible(); await expect(panel.getByText("실패 · 10분 40초")).toBeVisible(); await expect(panel.getByText("커밋 없이 폴더의 파일")).toBeVisible();
    await panel.getByText("마지막 출력").click();
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await panel.getByRole("list", { name: "시험 결과" }).scrollIntoViewIfNeeded(); await page.screenshot({ path: `artifacts/306-device-tests-${viewport.name}.png` });
  });
}
