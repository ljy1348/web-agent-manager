import { expect, test, type Page } from "@playwright/test";

// 채팅 상세 정보에서 취약점을 검사하고, 고른 것을 고친 뒤 다시 확인한 결과가 보이는지 확인한다(#213).
const CODES = [{ id: "chore/worktree-cleanup", branch: "chore/worktree-cleanup", folder: "/workspace/order-api", committedAt: "2026-10-19T03:00:00Z", current: true }, { id: "fix/order-owner-check-and-search-injection", branch: "fix/order-owner-check-and-search-injection", folder: "/workspace/order-api-fix", committedAt: "2026-12-27T03:00:00Z", current: false }, { id: "feat/order-history", branch: "feat/order-history", folder: null, committedAt: "2026-12-26T03:00:00Z", current: false }];
const OPTIONS = { codes: CODES, finders: ["codex"], declined: ["claude"], code: { branch: "chore/worktree-cleanup", committedAt: "2026-10-19T03:00:00Z", newer: { branch: "origin/feat/order-history", committedAt: "2026-12-26T03:00:00Z", commits: 287 } }, depths: [{ id: "quick", label: "빠르게", areas: 1 }, { id: "normal", label: "보통", areas: 3 }, { id: "deep", label: "꼼꼼하게", areas: 6 }], localDocker: "missing", computers: [{ id: "node-1", name: "거실 맥미니", online: true, docker: "ready" }, { id: "node-2", name: "회사에서 쓰는 아주 긴 이름의 데스크톱 컴퓨터", online: false, docker: null }, { id: "node-old", name: "옛 버전 맥", online: true, docker: null, outdated: true }] };
const FILES = ["src/main/java/com/example/order/api/OrderQueryController.java", "docs/고객사 회의 메모와 접속 방법 정리 (2026년 12월).md", ...Array.from({ length: 12 }, (_, index) => `src/test/java/com/example/order/OrderScenario${index + 1}Test.java`)];
const FIX_FILES = ["src/main/java/com/example/order/api/OrderQueryController.java", "운영 서버 접속 정보와 임시 비밀번호 정리 (지우지 말 것).txt"];
const finding = (id: number, values: Record<string, unknown>): Record<string, unknown> => ({ id, line: 42, summary: "주문을 조회할 때 로그인한 사람의 주문인지 확인하지 않습니다.", scenario: "로그인한 사용자가 주소의 번호만 바꿔 다른 사람의 주문과 주소를 볼 수 있습니다.", fix: "조회 조건에 주문한 사람을 넣으세요.", reply: "", disputes: 0, evidence: "두 계정을 만들어 다른 계정의 주문 번호로 요청했고 200과 주소가 돌아왔습니다.", status: "confirmed", retest: null, retestNote: "", ...values });
const FINDINGS = [
  finding(2, { title: "상품 검색에서 SQL 주입", severity: "critical", file: "src/main/java/com/example/product/ProductRepository.java", line: 88 }),
  finding(1, { title: "다른 사람의 주문을 볼 수 있음", severity: "high", file: "src/main/java/com/example/order/api/OrderQueryController.java" }),
  finding(3, { title: "오류 응답에 내부 경로가 나옴", severity: "low", file: "src/main/resources/application.yml", line: null, status: "unconfirmed", evidence: "운영 설정을 확인할 수 없었습니다." }),
  finding(4, { title: "로그인 토큰 서명 확인 안 함", severity: "high", file: "src/main/java/com/example/auth/TokenFilter.java", status: "false", evidence: "앞 필터에서 이미 확인합니다." }),
];
async function mockApi(page: Page) {
  const state = { scan: null as Record<string, unknown> | null, posted: [] as unknown[], fixed: [] as unknown[], rechecked: [] as unknown[], missing: false, fail: "" };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url()); const method = route.request().method();
    if (url.pathname.startsWith("/api/chats/1/security-scan")) {
      if (state.missing) return route.fulfill({ status: 404, json: { error: "없음" } });
      if (url.pathname.endsWith("/options")) return route.fulfill({ json: OPTIONS });
      if (url.pathname.endsWith("/files")) { const code = url.searchParams.get("code"); const files = !code ? FILES : code.startsWith("fix/") ? FIX_FILES : []; return route.fulfill({ json: { files, total: files.length, ...(code ? {} : { unconverted: 2 }) } }); }
      if (url.pathname.endsWith("/dismiss")) { const { id } = route.request().postDataJSON(); state.scan!.findings = (state.scan!.findings as Array<Record<string, unknown>>).map((item) => item.id === id ? { ...item, status: "false", retest: null } : item); }
      else if (url.pathname.endsWith("/fix")) { state.fixed.push(route.request().postDataJSON()); Object.assign(state.scan!, { status: "running", phase: "fix", tasks: [] }); }
      else if (url.pathname.endsWith("/retest")) { state.rechecked.push(route.request().postDataJSON()); Object.assign(state.scan!, { status: "running", phase: "retest", repeat: false, round: 1, settings: { code: route.request().postDataJSON().code }, findings: (state.scan!.findings as Array<Record<string, unknown>>).map((item) => item.status === "false" ? item : { ...item, retest: "fixing" }) }); }
      else if (method === "POST") {
        if (state.fail) return route.fulfill({ status: 400, json: { error: state.fail } });
        state.posted.push(route.request().postDataJSON());
        state.scan = { id: "s1", status: "running", phase: "map", settings: {}, findings: [], overview: "", notes: [], detail: "", tasks: [{ name: "위험한 곳 정리", provider: "codex", state: "running", place: "node-1", chatId: 31, error: "" }], createdAt: "2026-12-25T00:00:00Z", endedAt: null };
      } else if (method === "DELETE") Object.assign(state.scan!, { status: "stopped", detail: "사용자가 멈췄습니다." });
      return route.fulfill({ json: { scan: state.scan } });
    }
    if (url.pathname === "/api/chats/1/messages") return route.fulfill({ json: { messages: [{ id: "m1", role: "user", kind: "text", content: "[WAM 취약점 검사 · 고치기] 사용자가 고른 취약점을 고치세요.\n\n## 고칠 것", createdAt: "2026-12-25T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }, { id: "codex", label: "Codex", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "order-api", path: "/workspace/order-api" }] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "주문 API" }] },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    await route.fulfill({ json: url.pathname in responses ? responses[url.pathname] : {} });
  });
  return state;
}
const fits = (target: ReturnType<Page["locator"]>): Promise<boolean> => target.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`취약점을 검사하고 고른 것을 고친다 (${viewport.name})`, async ({ page }) => {
    const state = await mockApi(page);
    await page.clock.install(); await page.setViewportSize(viewport); await page.goto("/?chat=1");
    await expect(page.getByText("WAM 자동 메시지 · 취약점 검사 · 고치기")).toBeVisible();
    if (viewport.name === "mobile") await page.getByRole("button", { name: /상세 정보 열기/ }).click();
    await page.getByRole("tab", { name: "작업" }).click();
    const panel = page.getByLabel("상세 정보", { exact: true }).locator(".security-panel");
    await panel.getByRole("button", { name: "검사 시작하기" }).click();
    const dialog = page.getByRole("dialog", { name: "취약점 검사" });
    await expect(dialog.getByText("최대 3개 분야로 나눠")).toBeVisible();
    await dialog.getByLabel("검사할 컴퓨터").selectOption({ label: "거실 맥미니 · 도커 사용 가능" });
    // 옛 코드를 모르고 검사하지 않게 날짜와 더 새 브랜치를 알린다(#255).
    await expect(dialog.getByText("검사할 코드: chore/worktree-cleanup · 마지막 커밋 2026년 10월 19일")).toBeVisible();
    await expect(dialog.getByRole("note")).toContainText("origin/feat/order-history에 287개 커밋이 더 있습니다(2026년 12월 26일)");
    // 지난 검사에서 거절한 모델을 알린다(#256).
    await expect(dialog.getByText("Claude: 지난 검사에서 취약점 찾기를 거절했습니다.")).toBeVisible(); await expect(dialog.getByText("Codex: 지난 검사에서")).toHaveCount(0);
    // 처음에는 이 채팅과 다른 모델이 골라져 있고, 여러 모델을 함께 고를 수 있다(#253).
    const finders = dialog.getByRole("group", { name: "찾을 모델 (여러 개 가능)" });
    await expect(finders.getByLabel("Codex")).toBeChecked(); await expect(finders.getByLabel("Claude")).not.toBeChecked();
    await finders.getByLabel("Codex").uncheck(); await expect(dialog.getByRole("button", { name: "검사 시작" })).toBeDisabled();
    await finders.getByLabel("Codex").check(); await finders.getByLabel("Claude").check();
    // 함께 보낼 커밋하지 않은 파일을 보고 뺄 수 있다.
    await dialog.getByText("커밋하지 않은 파일 14개도 보냅니다").click();
    await expect(dialog.getByText("암호화 같은 변환을 쓰는 파일 2개는 커밋된 내용으로 보냅니다.")).toBeVisible();
    await dialog.getByLabel(/고객사 회의 메모/).uncheck(); await expect(dialog.getByText("커밋하지 않은 파일 14개 중 1개 뺌")).toBeVisible();
    expect(await fits(dialog.locator(".scan-files"))).toBe(true); await page.screenshot({ path: `artifacts/security-files-${viewport.name}.png` });
    await dialog.getByRole("button", { name: "모두 넣기" }).click(); await dialog.getByRole("button", { name: "모두 빼기" }).click(); await expect(dialog.getByText("14개 중 14개 뺌")).toBeVisible();
    await dialog.getByRole("button", { name: "모두 넣기" }).click(); await dialog.getByLabel(/고객사 회의 메모/).uncheck();
    await dialog.getByText("커밋하지 않은 파일 14개 중 1개 뺌").click();
    await page.screenshot({ path: `artifacts/213-security-form-${viewport.name}.png` });
    // 코드를 받을 수 없는 옛 버전은 이유와 함께 고를 수 없게 한다(#241).
    await expect(dialog.getByRole("option", { name: "옛 버전 맥 (앱 업데이트 필요)" })).toHaveAttribute("disabled", "");
    expect(await fits(dialog)).toBe(true);
    state.fail = "Git 저장소가 아니어서 검사할 수 없습니다.";
    await dialog.getByRole("button", { name: "검사 시작" }).click(); await expect(dialog.getByRole("alert")).toHaveText(state.fail);
    state.fail = ""; await dialog.getByRole("button", { name: "검사 시작" }).click(); await expect(dialog).toHaveCount(0);
    expect(state.posted).toEqual([{ code: "", scope: "all", depth: "normal", place: "node-1", finders: ["codex", "claude"], files: FILES.filter((file) => file !== FILES[1]), finder: "codex", judge: "" }]);
    await expect(panel.getByRole("link", { name: "위험한 곳 정리 Codex 진행 중" })).toHaveAttribute("href", "/?node=node-1&chat=31");

    // 멈추기는 글자가 아니라 버튼으로 보이고, 작업 목록보다 위에 있다(#249).
    const stop = panel.getByRole("button", { name: "검사 멈추기" });
    await panel.scrollIntoViewIfNeeded(); await page.screenshot({ path: `artifacts/431-security-stop-${viewport.name}.png` });
    expect(await stop.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe("1px");
    expect((await stop.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    expect((await stop.boundingBox())!.y).toBeLessThan((await panel.getByRole("link", { name: /위험한 곳 정리/ }).boundingBox())!.y);

    // 확인하는 동안에는 고칠 것을 고를 수 없다.
    Object.assign(state.scan!, { phase: "confirm", findings: FINDINGS.map((item) => ({ ...item, status: "new" })) }); await page.clock.runFor(11_000);
    await expect(panel.getByRole("status")).toContainText("다른 모델이 확인하는 중"); await expect(panel.getByRole("checkbox")).toHaveCount(0);

    Object.assign(state.scan!, { status: "done", detail: "확인된 취약점 2개, 더 봐야 할 것 1개입니다.", findings: FINDINGS, tasks: [], overview: "주문 서버", notes: ["권한: 주문과 회원"] }); await page.clock.runFor(11_000);
    await expect(panel.getByRole("checkbox")).toHaveCount(3);
    await expect(panel.getByText("문제가 아니라고 본 것 1개")).toBeVisible();
    await panel.getByText("다른 사람의 주문을 볼 수 있음").click();
    await expect(panel.getByRole("listitem").filter({ hasText: "다른 사람의 주문을 볼 수 있음" }).getByText(/두 계정을 만들어/)).toBeVisible();
    // 이미 고친 코드가 다른 브랜치에 있으면 반영하지 않고도 그 코드로 확인한다(#262).
    const before = state.scan!.findings;
    await panel.getByRole("button", { name: "이미 고쳤으면 다시 확인만 하기" }).click();
    await expect(panel.getByLabel("확인할 코드").locator("option")).toHaveText(["이 채팅의 폴더 · chore/worktree-cleanup", "fix/order-owner-check-and-search-injection · 작업 폴더 · 2026년 12월 27일", "feat/order-history · 2026년 12월 26일"]);
    await panel.getByLabel("확인할 코드").selectOption("fix/order-owner-check-and-search-injection");
    // 다시 확인할 폴더에서 보낼 파일도 보고 뺄 수 있다.
    await panel.getByText("커밋하지 않은 파일 2개도 보냅니다").click(); await panel.getByLabel(/운영 서버 접속 정보/).uncheck(); await expect(panel.getByText("커밋하지 않은 파일 2개 중 1개 뺌")).toBeVisible();
    expect(await fits(panel.locator(".scan-files"))).toBe(true);
    const line = panel.locator(".scan-files .check-row").last(); const [box, name] = await Promise.all([line.locator("input").boundingBox(), line.locator("span").boundingBox()]);
    expect(box!.x + box!.width).toBeLessThanOrEqual(name!.x); expect(box!.y).toBeLessThan(name!.y + name!.height);
    await panel.getByLabel("확인할 코드").scrollIntoViewIfNeeded(); await page.screenshot({ path: `artifacts/262-recheck-${viewport.name}.png` });
    expect(await fits(page.locator("aside.chat-detail"))).toBe(true);
    await panel.getByRole("button", { name: "3개 다시 확인" }).click();
    expect(state.rechecked).toEqual([{ code: "fix/order-owner-check-and-search-injection", files: [FIX_FILES[0]] }]);
    await expect(panel.getByText("보는 코드: fix/order-owner-check-and-search-injection")).toBeVisible(); await expect(panel.getByText(/확인하는 중 ·/)).toHaveCount(3);
    await page.screenshot({ path: `artifacts/262-rechecking-${viewport.name}.png` });
    Object.assign(state.scan!, { status: "done", settings: {}, findings: before }); await page.clock.runFor(11_000);
    await panel.getByLabel("다른 사람의 주문을 볼 수 있음 고르기").check(); await panel.getByLabel("상품 검색에서 SQL 주입 고르기").check();
    await panel.scrollIntoViewIfNeeded(); await page.screenshot({ path: `artifacts/213-security-result-${viewport.name}.png` });
    expect(await fits(page.locator("aside.chat-detail"))).toBe(true);
    await expect(panel.getByRole("button", { name: "한 번만 고치고 확인하기" })).toBeVisible();
    await panel.getByRole("button", { name: "고른 2개 해결될 때까지 고치기" }).click();
    expect(state.fixed).toEqual([{ repeat: true, ids: [1, 2] }]);
    await expect(panel.getByRole("status")).toHaveText("고른 것을 이 채팅에서 고치는 중");
    Object.assign(state.scan!, { repeat: true, round: 2 }); await page.clock.runFor(11_000);
    await expect(panel.getByRole("status")).toHaveText("고른 것을 이 채팅에서 고치는 중 (2번째)");

    Object.assign(state.scan!, { status: "done", phase: "retest", detail: "막은 것을 확인한 취약점은 1개입니다. 1개는 의견이 갈려 직접 정해주세요.", findings: FINDINGS.map((item) => item.id === 1 ? { ...item, retest: "fixed", retestNote: "404가 돌아옵니다." } : item.id === 2 ? { ...item, retest: "open", disputes: 2, reply: "정렬 값은 정해진 목록에서만 고릅니다.", retestNote: "목록에 없는 값도 그대로 들어갑니다." } : item) }); await page.clock.runFor(11_000);
    await expect(panel.getByText(/막힌 것 확인 ·/)).toBeVisible(); await expect(panel.getByRole("checkbox")).toHaveCount(2);
    const split = panel.getByRole("listitem").filter({ hasText: "상품 검색에서 SQL 주입" });
    await expect(split.getByText(/의견 갈림/)).toBeVisible(); await split.getByText("상품 검색에서 SQL 주입").click();
    await expect(split.getByText(/고친 쪽의 답: 정렬 값은/)).toBeVisible();
    await expect(panel.getByRole("button", { name: "전부 해결될 때까지 고치기" })).toBeVisible();
    await panel.scrollIntoViewIfNeeded(); await page.screenshot({ path: `artifacts/213-security-retest-${viewport.name}.png` });
    await split.getByRole("button", { name: "문제 아님으로 정하기" }).click();
    await expect(panel.getByText("문제가 아니라고 본 것 2개")).toBeVisible();
  });
}
test("이 기능이 없는 이전 버전 컴퓨터에서는 취약점 검사 칸을 숨긴다", async ({ page }) => {
  const state = await mockApi(page); state.missing = true;
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto("/?chat=1");
  await page.getByRole("tab", { name: "설정" }).click();
  await expect(page.getByRole("heading", { name: "오케스트레이션" })).toBeVisible(); await expect(page.locator(".security-panel")).toHaveCount(0);
});
