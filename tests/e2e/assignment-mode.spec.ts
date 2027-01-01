import { expect, test, type Page } from "@playwright/test";

// 채팅 상세 정보에서 과제를 시작하고, 단계·확인 결과·이어서 하기에 맞는 안내와 버튼이 나오는지 확인한다(#211).
const CHECKS = ["새로 받은 폴더에서 README만 보고 실행된다", "DB와 초기 데이터가 명령 한 번으로 준비된다", "요구한 API가 정상 요청과 잘못된 요청에 모두 맞게 응답한다", "같은 요청이 겹치거나 동시에 들어와도 데이터가 어긋나지 않는다", "자동 테스트가 모두 통과한다", "비밀번호나 키가 커밋에 들어 있지 않다"];
const OPTIONS = {
  types: [{ id: "backend", label: "백엔드", docker: true, checks: CHECKS, deliverables: ["readme", "tests"] }, { id: "algorithm", label: "알고리즘", checks: ["예제 입력과 출력이 모두 맞는다"], deliverables: ["readme"] }],
  deliverables: [{ id: "readme", label: "README (실행 방법)" }, { id: "tests", label: "자동 테스트" }, { id: "decisions", label: "설계 결정과 이유" }, { id: "limits", label: "시간 때문에 못한 것" }, { id: "transcript", label: "AI 대화 기록" }],
  aiPolicies: [{ id: "allowed", label: "써도 됨" }, { id: "disclose", label: "써도 되고 사용 내역 제출" }, { id: "unknown", label: "안내에 없음" }, { id: "banned", label: "쓰면 안 됨" }],
  localDocker: "missing",
  computers: [{ id: "node-1", name: "거실 맥미니", online: true, docker: "ready" }, { id: "node-2", name: "회사에서 쓰는 아주 긴 이름의 데스크톱 컴퓨터", online: false }],
};
const PLAN = "1. (필수) POST /orders: 주문을 만든다. 같은 요청 번호면 처음 결과를 돌려준다. 통합 테스트로 확인.\n2. (필수) GET /orders/{id}: 없는 번호면 404.\n3. (선택) 주문 목록 페이지 나누기.\n\n가정: 재고는 0보다 작아질 수 없다.\n시간이 모자라면 3번을 뺀다.\n\n상태: 질문";
async function mockApi(page: Page) {
  const state = { assignment: null as Record<string, unknown> | null, posted: [] as Record<string, unknown>[], resumed: [] as unknown[], stopped: 0, missing: false, fail: "" };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url()); const method = route.request().method();
    if (url.pathname.startsWith("/api/chats/1/assignment")) {
      if (state.missing) return route.fulfill({ status: 404, json: { error: "없음" } });
      if (url.pathname.endsWith("/options")) return route.fulfill({ json: OPTIONS });
      if (url.pathname.endsWith("/transcript")) return route.fulfill({ json: { filename: "ai-transcript.md", content: "# AI 대화 기록" } });
      if (url.pathname.endsWith("/resume")) { state.resumed.push(route.request().postDataJSON()); Object.assign(state.assignment!, { status: "running", phase: "build", step: "working" }); }
      else if (method === "POST") {
        const input = route.request().postDataJSON(); state.posted.push(input);
        if (state.fail) return route.fulfill({ status: 400, json: { error: state.fail } });
        state.assignment = { id: "a1", task: input.task, settings: input, startedAt: "2026-12-25T00:00:00Z", deadlineAt: new Date(Date.now() + 3 * 3_600_000).toISOString(), phase: "plan", step: "working", status: "running", round: 1, plan: "", checks: [], report: "", summary: "", detail: "", endedAt: null };
      } else if (method === "DELETE") { state.stopped += 1; Object.assign(state.assignment!, { status: "stopped", detail: "사용자가 멈췄습니다." }); }
      return route.fulfill({ json: { assignment: state.assignment } });
    }
    if (url.pathname === "/api/chats/1/attachments") return route.fulfill({ status: 201, json: { uploads: [{ path: ".web-agent-manager-uploads/1/1_a_과제 안내.pdf" }] } });
    if (url.pathname === "/api/chats/1/messages") return route.fulfill({ json: { messages: [{ id: "m1", role: "user", kind: "text", content: "[WAM 과제 · 계획] 제한시간이 있는 과제입니다. 아직 구현하지 말고 읽으세요.\n\n## 과제\n주문 API", createdAt: "2026-12-25T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }, { id: "codex", label: "Codex", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "order-api", path: "/workspace/order-api" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "주문 API 과제" }] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}

const TASK = "주문 API를 만드세요.\n- 같은 요청이 두 번 와도 주문은 하나만 생겨야 합니다.\n- 제출: GitHub 저장소 주소";
const fits = (target: ReturnType<Page["locator"]>): Promise<boolean> => target.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`과제를 시작해 계획을 확인하고 결과까지 본다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.clock.install();
    await page.setViewportSize(viewport);
    await page.goto("/?chat=1");
    await expect(page.getByText("WAM 자동 메시지 · 과제 · 계획")).toBeVisible();
    if (viewport.name === "mobile") await page.getByRole("button", { name: /상세 정보 열기/ }).click();
    await page.getByRole("tab", { name: "작업" }).click();
    const panel = page.getByLabel("상세 정보", { exact: true }).locator(".assignment-panel");
    await panel.getByRole("button", { name: "과제 시작하기" }).click();
    const dialog = page.getByRole("dialog", { name: "과제 시작" });
    await dialog.getByRole("textbox", { name: "과제 내용" }).fill(TASK);
    await dialog.locator('input[type="file"]').setInputFiles({ name: "과제 안내.pdf", mimeType: "application/pdf", buffer: Buffer.from("x") });
    await expect(dialog.getByRole("textbox", { name: "과제 내용" })).toHaveValue(TASK);
    await expect(dialog.locator(".attachment-card")).toContainText("과제 안내.pdf");
    await expect(dialog.getByRole("textbox", { name: "확인 항목" })).toHaveValue(CHECKS.join("\n"));
    // AI를 쓰면 안 되는 과제는 시작할 수 없다.
    await dialog.getByLabel("AI 사용 규칙").selectOption("banned");
    await expect(dialog.getByRole("button", { name: "시작", exact: true })).toBeDisabled();
    await dialog.getByLabel("AI 사용 규칙").selectOption("disclose");
    // 이 컴퓨터에 도커가 없으면 도커가 있는 컴퓨터를 먼저 골라 둔다(#214).
    await expect(dialog.getByLabel("거실 맥미니 · 도커 사용 가능")).toBeChecked();
    await expect(dialog.getByLabel("이 컴퓨터 · 도커 없음")).not.toBeChecked();
    await dialog.getByLabel("거실 맥미니").uncheck(); await dialog.getByLabel("이 컴퓨터").check();
    await expect(dialog.getByText("고른 컴퓨터에서 지금 도커를 쓸 수 없습니다.")).toBeVisible();
    await dialog.getByLabel("도커로 실행하고 확인").uncheck();
    await expect(dialog.getByText("고른 컴퓨터에서 지금 도커를 쓸 수 없습니다.")).toHaveCount(0);
    await dialog.getByLabel("도커로 실행하고 확인").check();
    await dialog.getByLabel("거실 맥미니").check();
    await page.screenshot({ path: `artifacts/211-assignment-form-${viewport.name}.png` });
    await dialog.getByText("세부 설정").click();
    await dialog.getByLabel("AI 대화 기록").check();
    await dialog.getByRole("button", { name: "시작", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/211-assignment-more-${viewport.name}.png` });
    expect(await fits(dialog)).toBe(true);
    state.fail = "정리 시간은 5분 이상으로 정해주세요.";
    await dialog.getByRole("button", { name: "시작", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText(state.fail);
    state.fail = "";
    await dialog.getByRole("button", { name: "시작", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(state.posted.at(-1)).toMatchObject({ type: "backend", minutes: 180, aiPolicy: "disclose", places: ["", "node-1"], docker: true, checks: CHECKS, deliverables: ["readme", "tests", "transcript"], reviewPlan: false });
    expect(state.posted.at(-1)).not.toHaveProperty("judgeProvider");
    await expect(panel.getByRole("status")).toHaveText("요구사항을 정리하고 계획을 세우는 중");
    await expect(panel.getByRole("heading")).toContainText("2시간 59분 남음");

    // 질문이 생기면 계획을 펼쳐 보여 주고 진행 버튼을 낸다.
    Object.assign(state.assignment!, { step: "waiting", plan: PLAN });
    await page.clock.runFor(11_000);
    await expect(panel.getByText("시간이 모자라면 3번을 뺀다.")).toBeVisible();
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/211-assignment-plan-${viewport.name}.png` });
    await panel.getByRole("button", { name: "이대로 진행" }).click();
    await expect(panel.getByRole("status")).toHaveText("계획대로 만드는 중");
    expect(state.resumed).toEqual([{}]);

    Object.assign(state.assignment!, { phase: "verify", round: 2, report: "### 이 컴퓨터: 문제 있음\n같은 요청 번호로 동시에 10번 보내면 주문이 2개 생깁니다.", checks: [{ place: "", name: "이 컴퓨터", state: "done", chatId: 2, verdict: "unmet" }, { place: "node-1", name: "거실 맥미니", state: "running", chatId: 31, verdict: null }] });
    await page.clock.runFor(11_000);
    await expect(panel.getByRole("button", { name: "이 컴퓨터 문제 있음" })).toBeVisible();
    await expect(panel.getByRole("link", { name: "거실 맥미니 확인 중" })).toHaveAttribute("href", "/?node=node-1&chat=31");
    await panel.getByText("마지막 확인 결과").click();
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/211-assignment-verify-${viewport.name}.png` });
    expect(await fits(page.locator("aside.chat-detail"))).toBe(true);
    await panel.getByRole("button", { name: "과제 진행 멈추기" }).click();
    await expect(panel.getByRole("status")).toHaveText("사용자가 멈췄습니다.");
    await panel.getByRole("button", { name: "이어서 하기", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText(/고치는 중/);
    expect(state.resumed.at(-1)).toEqual({});

    // 마감이 지나 멈추면 시간을 늘려 이어 갈 수 있다.
    Object.assign(state.assignment!, { status: "expired", detail: "마감 시각이 지났습니다. 채팅이 하던 일은 끊지 않았습니다.", deadlineAt: "2020-01-01T00:00:00Z" });
    await page.clock.runFor(11_000);
    await panel.getByRole("button", { name: "30분 늘려 이어서 하기" }).click();
    await expect.poll(() => state.resumed.at(-1)).toEqual({ addMinutes: 30 });

    Object.assign(state.assignment!, { status: "done", phase: "package", detail: "이 컴퓨터, 거실 맥미니에서 확인을 통과했습니다. 제출은 직접 해주세요.", summary: "직접 해 볼 것: docker compose up 뒤 주문을 두 번 만들어 보세요.\n\n예상 질문 1. 동시 요청은 어떻게 막았나요?", report: "### 이 컴퓨터: 통과\nREADME대로 실행했고 테스트 24개가 통과했습니다.\n\n### 거실 맥미니: 통과\n동시 요청 10번에 주문이 하나만 생겼습니다.", checks: [{ place: "", name: "이 컴퓨터", state: "done", chatId: 2, verdict: "met" }, { place: "node-1", name: "거실 맥미니", state: "done", chatId: 31, verdict: "met" }] });
    await page.clock.runFor(11_000);
    await expect(panel.getByText("예상 질문 1.")).toBeVisible();
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/211-assignment-done-${viewport.name}.png` });
    const download = page.waitForEvent("download");
    await panel.getByRole("button", { name: "AI 대화 기록 내려받기" }).click();
    expect((await download).suggestedFilename()).toBe("ai-transcript.md");
    await expect(panel.getByRole("button", { name: "새 과제 시작" })).toBeVisible();
  });
}

test("이 기능이 없는 이전 버전 컴퓨터에서는 과제 칸을 숨긴다", async ({ page }) => {
  const state = await mockApi(page);
  state.missing = true;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?chat=1");
  await expect(page.getByRole("heading", { name: "목표까지 반복" })).toHaveCount(0);
  await page.getByRole("tab", { name: "설정" }).click();
  await expect(page.getByRole("heading", { name: "오케스트레이션" })).toBeVisible();
  await expect(page.locator(".assignment-panel")).toHaveCount(0);
});
