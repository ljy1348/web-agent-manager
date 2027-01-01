import { expect, test, type Page } from "@playwright/test";

const names = ["맥미니", "사무실 작업용 데스크톱 (Windows 11, 2층 회의실 옆)", "오래된 노트북", "꺼진 컴퓨터"];
const nodes = names.map((name, index) => ({ id: `n${index}`, name, base_url: "http://tunnel.invalid", tunnel: 1 }));
const LOCAL = "1.0.0-preview.70.local.261230031500";
const base = { enabled: true, canInstall: true, installKind: "desktop", restartStopsChats: true, busy: false, choices: [], progress: null, installError: null, checkError: null, lastResult: null };
const REPORT = `## 현상\n(어떤 문제가 있었는지 적어 주세요)\n\n## 환경\n- WAM: v0.9.0\n\n## 최근 오류\n### 앱 기록\n\`\`\`text\n${Array.from({ length: 30 }, (_, index) => `2026-12-24T00:00:${String(index).padStart(2, "0")}.000Z ERROR [start] 시작 실패: 포트가 이미 사용 중입니다 <경로>/dist/server/index.js`).join("\n")}\n\`\`\``;

// 연결된 컴퓨터 네 대(업데이트 가능, 최신, 이전 버전, 꺼짐)를 흉내 낸다.
async function open(page: Page): Promise<{ sent: string[]; state: { current: string; down: boolean } }> {
  const sent: string[] = []; const state = { current: "0.9.0", down: false };
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url()); const method = route.request().method(); const { pathname } = url;
    const remote = /^\/api\/federation\/nodes\/(n\d)\/api(\/.*)$/.exec(pathname);
    if (method !== "GET") sent.push(`${method} ${pathname} ${route.request().postData()?.slice(0, 60) ?? ""}`.trim());
    if (remote) {
      const [, id, path] = remote;
      if (id === "n3" || (id === "n0" && state.down)) return route.fulfill({ status: 502, json: { error: "연결되지 않았습니다." } });
      if (path.startsWith("/admin/updates")) {
        if (id === "n2") return route.fulfill({ status: 401, json: { error: "로그인이 필요합니다." }, headers: { "x-wam-federation-upstream": "1" } });
        if (path.endsWith("/install")) { state.down = true; return route.fulfill({ status: 202, json: { ...base, current: state.current, progress: { version: "0.9.1", step: "download" } } }); }
        return route.fulfill({ json: id === "n0" ? { ...base, current: state.current, choices: state.current === "0.9.0" ? [{ kind: "patch", version: "0.9.1" }] : [] } : { ...base, current: id === "n1" ? "1.0.0-preview.59.local.261229120000" : "0.9.1", ...(id === "n1" ? { preview: { version: "1.0.0-preview.60" }, localBuilds: { mode: "manual", version: LOCAL, builtAt: "2026-12-30T03:15:00.000Z", error: null } } : {}) } });
      }
      if (path === "/logs/server") {
        const kind = url.searchParams.get("kind");
        // 이전 버전은 모르는 종류에 서버 로그를 돌려준다.
        if (id === "n2") return route.fulfill({ json: { kind: "server", date: "2026-12-24", dates: ["2026-12-24"], lines: ["서버 로그"], matched: 1, truncated: false } });
        return route.fulfill({ json: { kind, date: "", dates: [], lines: ["2026-12-24T00:00:00.000Z ERROR [start] 시작 실패: tmux를 찾지 못했습니다"], matched: 1, truncated: false } });
      }
      if (path === "/admin/problem-report") return route.fulfill({ json: { report: REPORT.replace("앱 기록", "맥미니의 앱 기록") } });
    }
    if (pathname === "/api/admin/problem-report/issue-url") return route.fulfill({ json: { url: `https://github.com/ljy1348/web-agent-manager/issues/new?body=${encodeURIComponent(route.request().postDataJSON().report.slice(0, 40))}` } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "t" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] }, "/api/providers": { providers: [] },
      "/api/federation/nodes": { nodes }, "/api/federation/agent-tokens": { tokens: [] }, "/api/admin/problem-report": { report: REPORT },
      "/api/federation/uplinks": { uplinks: [{ id: "u1", main_url: "https://wam.example.com", state: "connecting", error: "메인이 HTTP 503로 응답했습니다." }] },
      "/api/logs/server": { kind: "server", date: "2026-12-24", dates: ["2026-12-24"], lines: [], matched: 0, truncated: false },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/");
  return { sent, state };
}

// 설정에서 원하는 카드를 연다.
async function openCard(page: Page, title: RegExp): Promise<void> {
  if (page.viewportSize()!.width < 700) await page.getByRole("button", { name: "더보기" }).click();
  await page.getByRole("button", { name: /설정/ }).first().click();
  await page.getByRole("button", { name: title }).first().click();
}

for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`메인에서 연결된 컴퓨터를 업데이트한다 (${name}) #182`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const { sent, state } = await open(page);
    await openCard(page, /컴퓨터 연결/);
    const card = page.locator(".federation-settings-card");
    const row = (text: string) => card.locator(".session-security-row").filter({ hasText: text });
    await expect(row("맥미니")).toContainText("WAM v0.9.0");
    await expect(row("오래된 노트북")).toContainText("그 컴퓨터에서 한 번 업데이트해 주세요");
    await expect(row("꺼진 컴퓨터")).toContainText("지금 연결되지 않아");
    await expect(row("메인 https://wam.example.com")).toContainText("메인이 HTTP 503로 응답했습니다.");
    await row("사무실").getByRole("button", { name: "새 버전 확인" }).click();
    await expect(row("사무실").getByRole("button", { name: "직접 만든 앱으로 업데이트" })).toBeVisible();
    // 바꿀 앱이 있으면 최신이라고 하지 않는다(#357).
    await expect(row("사무실").getByRole("button", { name: "새 버전 확인" })).toBeEnabled();
    await expect(row("사무실")).not.toContainText("최신 버전입니다.");
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await card.screenshot({ path: `${process.env.UPDATE_SHOTS ?? "artifacts"}/364-remote-update-${name}.png` });

    // 프리뷰는 시험용임을 먼저 알린다(#319).
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("정식 버전이 아닌 시험용 프리뷰입니다"); void dialog.dismiss(); });
    await row("사무실").getByRole("button", { name: "프리뷰 v1.0.0-preview.60 받기" }).click();
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("그 컴퓨터에서 직접 만든 앱입니다"); expect(dialog.message()).toContain(`v${LOCAL}`); void dialog.dismiss(); });
    await row("사무실").getByRole("button", { name: "직접 만든 앱으로 업데이트" }).click();
    // 취소하면 아무것도 보내지 않는다.
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("실행 중인 채팅이 꺼지며"); void dialog.dismiss(); });
    await row("맥미니").getByRole("button", { name: "v0.9.1로 업데이트" }).click();
    expect(sent.some((item) => item.includes("/install"))).toBe(false);
    page.once("dialog", (dialog) => void dialog.accept());
    await row("맥미니").getByRole("button", { name: "v0.9.1로 업데이트" }).click();
    // 다시 시작하는 동안의 연결 실패는 오류로 보지 않는다.
    await expect(row("맥미니")).toContainText("v0.9.1 다시 시작하는 중", { timeout: 8_000 });
    state.current = "0.9.1"; state.down = false;
    await expect(row("맥미니")).toContainText("v0.9.1(으)로 업데이트했습니다.", { timeout: 8_000 });
    expect(sent).toContain('POST /api/federation/nodes/n0/api/admin/updates/install {"version":"0.9.1"}');
  });

  test(`문제 신고는 내용을 보여주고 스스로 보내지 않는다 (${name}) #181`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const outside: string[] = [];
    page.on("request", (request) => { if (/^https?:/.test(request.url()) && new URL(request.url()).hostname !== "127.0.0.1") outside.push(request.url()); });
    const { sent } = await open(page);
    await openCard(page, /문제 신고/);
    const card = page.locator(".problem-report-card");
    await card.getByRole("button", { name: "신고 내용 만들기" }).click();
    const text = card.getByRole("textbox", { name: "신고 내용" });
    await expect(text).toHaveValue(/시작 실패: 포트가 이미 사용 중입니다/);
    const link = card.getByRole("link", { name: "GitHub 신고 화면 열기" });
    await expect(link).toHaveAttribute("href", /issues\/new\?body=/);
    expect(await link.getAttribute("target")).toBe("_blank");
    await text.fill("내가 고친 내용");
    await expect(link).toHaveAttribute("href", new RegExp(encodeURIComponent("내가 고친 내용")));
    await card.getByLabel("컴퓨터").selectOption("n0");
    await expect(text).toBeHidden();
    await card.getByRole("button", { name: "신고 내용 만들기" }).click();
    await expect(text).toHaveValue(/맥미니의 앱 기록/);
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await card.screenshot({ path: `artifacts/363-problem-report-${name}.png` });
    // 주소 만들기 말고는 아무것도 보내지 않는다. logs/client는 화면 로그를 자기 서버에 남기는 원래 기능이다.
    expect(sent.filter((item) => !/^POST \/api\/(?:admin\/problem-report\/issue-url|logs\/client)/.test(item))).toEqual([]);
    expect(outside).toEqual([]);
  });
}

test("연결된 컴퓨터의 앱 기록을 보고, 이전 버전이면 다른 로그를 보여주지 않는다 #182", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await openCard(page, /서버 로그/);
  const card = page.locator(".server-log-card");
  await card.getByLabel("컴퓨터").selectOption("n0");
  await card.getByLabel("종류").selectOption("app");
  await expect(card.getByText("tmux를 찾지 못했습니다")).toBeVisible();
  await expect(card.getByLabel("날짜")).toHaveCount(0);
  await card.screenshot({ path: "artifacts/364-app-log-mobile.png" });
  await card.getByLabel("컴퓨터").selectOption("n2");
  await expect(card.getByText("지원하지 않는 이전 버전")).toBeVisible();
  await expect(card.getByText("서버 로그", { exact: true }).nth(1)).toHaveCount(0);
});
