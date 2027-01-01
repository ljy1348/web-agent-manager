import { expect, test, type Page } from "@playwright/test";

const summary = (name: string) => ({ measuredAt: "2026-12-28T03:00:00.000Z", version: name === "main" ? "1.0.0" : "1.0.1", platform: name === "main" ? "linux" : "darwin", container: false, uptimeSeconds: 90_000, cpu: { percent: 37, cores: 8, scope: "computer" }, memory: { total: 16e9, available: 6e9, scope: "computer" }, disks: [{ mount: "/", size: 5e11, used: 2e11, usePercent: 40 }] });

// 메인과 맥, 이전 버전 컴퓨터를 흉내 낸다. 어느 컴퓨터로 갔는지 요청 주소로 기록한다.
async function open(page: Page, width: number, height: number): Promise<{ sent: string[] }> {
  await page.setViewportSize({ width, height });
  const sent: string[] = [];
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const remote = /^\/api\/federation\/nodes\/(mac|old)\/api(\/.*)$/.exec(url.pathname);
    const where = remote?.[1] ?? "main";
    const path = remote?.[2] ?? url.pathname.replace(/^\/api/, "");
    if (request.method() !== "GET") sent.push(`${where} ${request.method()} ${path} ${request.postData() ?? ""}`.trim());
    if (where === "old" && (path.startsWith("/admin/") || path === "/system/summary")) return route.fulfill({ status: 401, headers: { "x-wam-federation-upstream": "1" }, json: { error: "로그인이 필요합니다." } });
    const label = where === "main" ? "메인" : "맥";
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, username: "admin", role: "admin" }, csrfToken: "x" },
      "/federation/nodes": { nodes: [{ id: "mac", name: "작업용 맥", base_url: "http://tunnel.invalid", tunnel: 1 }, { id: "old", name: "오래된 노트북", base_url: "http://tunnel.invalid", tunnel: 1 }] },
      "/federation/computers": { computers: [], channelReady: true }, "/federation/computers/refresh": { computers: [], channelReady: true },
      "/providers": { providers: [{ id: "claude", label: "Claude", enabled: true, supportsCliUpdate: true }, { id: "codex", label: "Codex", enabled: where === "main" }] },
      "/projects": { projects: [{ id: 1, name: `${label} 프로젝트`, path: "/work/shop", chat_count: 3 }] },
      "/usage": { usage: where === "mac" ? [{ provider: "claude", account_id: 1, account_name: "기본", data_status: "fresh", monitor_status: "idle", last_checked_at: "2026-12-28T03:00:00Z", details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "5시간", usedPercent: 91, resetAt: "2026-12-28T05:00:00Z" }], rateLimitResetCredits: { availableCount: 1, expiresAt: "2027-01-05T00:00:00Z" } }) }] : [] },
      "/usage/claude/snapshot": { snapshot: { text: "맥에서 읽은 원본", capturedAt: "2026-12-28T03:00:00Z" } }, "/token-usage": { rows: [], summary: {}, projects: [] }, "/approvals": { approvals: [] }, "/runtime": { claude: "2.1.358", codex: "0.180.0" },
      "/system": { latest: { processes: [{ pid: 321, name: "claude", cpu: 12.5, memory: 3e8, group: { kind: "chat", key: "chat:9", label: `${label} 프로젝트 / 결제 고치기` }, chat: { chatId: 9 } }] }, recent: [] },
      "/system/summary": summary(where),
      "/chats": { chats: where === "main" ? [] : [{ id: 9, project_id: 1, provider: "claude", status: "running", busy: 1, title: "맥에서 결제 화면 고치기", project_name: "shop-web" }, { id: 10, project_id: 1, provider: "codex", status: "stopped", title: "끝난 채팅" }] },
      "/chats/9/terminal-screen": { capturedAt: "", busy: true, screen: "● 결제 화면을 고치고 있습니다\n\n✻ Working… (12s)\n\n\n" },
      "/logs/server": { kind: "server", date: "2026-12-28", dates: ["2026-12-28"], lines: [`2026-12-28T03:00:00.000Z INFO [start] ${label} 시작`], matched: 1, truncated: false },
      "/admin/cli-prompt-settings": { autoUpdate: false, autoTrust: false, autoApprove: where === "mac", askOutside: true },
      "/admin/idle-chat-settings": { enabled: true, timeoutHours: where === "mac" ? 72 : 24 },
      "/admin/data-summary": { counts: { projects: 1, chats: 1234, auditLogs: 2 }, databaseBytes: 5e7, folders: [{ name: "logs", bytes: 2e6, partial: false }] },
      "/admin/audit-logs": { logs: [{ id: 2, action: "file.move", target_type: "project", target_id: "1", username: "admin", created_at: "2026-12-28 03:00:00", details: JSON.stringify({ path: "a.ts", to: "b.ts" }) }], hasMore: false },
      "/admin/full-backups": { backups: [] },
    };
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto("/");
  if (width < 700) {
    await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /^컴퓨터/ }).click();
  } else await page.getByRole("button", { name: "컴퓨터", exact: true }).first().click();
  return { sent };
}

const noOverflow = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`메인에서 연결된 컴퓨터의 상태·터미널·로그·설정·데이터를 다룬다 (${device}) #299`, async ({ page }) => {
    const { sent } = await open(page, width, height);
    await page.locator(".federation-computer-card", { hasText: "작업용 맥" }).getByRole("button", { name: "관리", exact: true }).click();
    const view = page.getByRole("region", { name: "작업용 맥 관리" });
    await expect(view).toContainText("v1.0.1 · darwin");
    await expect(view).toContainText("맥 프로젝트 / 결제 고치기");
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/299-status-${device}.png` });

    await view.getByRole("tab", { name: "터미널" }).click();
    await expect(view.getByText("끝난 채팅")).toHaveCount(0);
    await view.getByRole("button", { name: "화면 보기" }).click();
    await expect(view.getByLabel("터미널 화면")).toContainText("결제 화면을 고치고 있습니다");
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/299-terminals-${device}.png` });
    page.once("dialog", (dialog) => void dialog.accept());
    await view.getByRole("button", { name: "종료", exact: true }).click();
    await expect.poll(() => sent).toContain("mac POST /chats/9/stop");

    await view.getByRole("tab", { name: "로그" }).click();
    await expect(view.getByRole("log")).toContainText("맥 시작");
    await expect(view.getByLabel("컴퓨터", { exact: true })).toHaveCount(0);

    // 관리자 설정도 메인이 아니라 그 컴퓨터의 것을 읽고 고친다.
    await view.getByRole("tab", { name: "설정" }).click();
    await expect(view.getByLabel("권한 요청 자동 승인")).toBeChecked();
    await view.getByLabel("설정 항목").selectOption({ label: "유휴 채팅 자동 종료" });
    await expect(view.getByLabel("기준 시간(시간)")).toHaveValue("72");
    await view.getByLabel("기준 시간(시간)").fill("48");
    await view.getByRole("button", { name: "저장" }).click();
    await expect.poll(() => sent.at(-1)).toBe('mac PUT /admin/idle-chat-settings {"enabled":true,"timeoutHours":48}');
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/299-settings-${device}.png` });

    await view.getByRole("tab", { name: "데이터" }).click();
    await expect(view).toContainText("1,234개");
    await expect(view).toContainText("path: a.ts · to: b.ts");
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/299-data-${device}.png`, fullPage: true });

    // 뒤로가기로 목록에 돌아오고, 보고 있던 컴퓨터는 메인 그대로다.
    await page.goBack();
    await expect(view).toHaveCount(0);
    await expect(page.locator(".federation-computer-card").first()).toBeVisible();
    expect(sent.filter((line) => line.startsWith("main PUT"))).toEqual([]);
  });
}

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`다른 컴퓨터의 사용량과 CLI 버전도 메인에서 관리한다 (${device}) #311`, async ({ page }) => {
    const { sent } = await open(page, width, height);
    page.on("dialog", (dialog) => void dialog.accept());
    await page.locator(".federation-computer-card", { hasText: "작업용 맥" }).getByRole("button", { name: "관리", exact: true }).click();
    const view = page.getByRole("region", { name: "작업용 맥 관리" });
    await view.getByRole("button", { name: "업데이트", exact: true }).click();
    await expect.poll(() => sent).toContain("mac POST /providers/claude/update");
    await view.getByRole("tab", { name: "사용량" }).click();
    await expect(view.locator(".usage-card")).toContainText("91%");
    for (const [name, path] of [["지금 다시 조회", "refresh"], ["수집기 재시작", "restart"]]) {
      await view.getByRole("button", { name: /사용량 메뉴/ }).click();
      await page.getByRole("button", { name }).click();
      await expect.poll(() => sent).toContain(`mac POST /usage/claude/${path}`);
    }
    await view.getByRole("button", { name: /사용량 메뉴/ }).click();
    await page.getByRole("button", { name: "조회 원본" }).click();
    await expect(view).toContainText("맥에서 읽은 원본");
    await view.getByRole("button", { name: "사용하기" }).click();
    await expect.poll(() => sent.at(-1)).toBe('mac POST /usage/claude/reset-credit/redeem {"accountId":1,"confirmed":{"expiresAt":"2027-01-05T00:00:00Z"}}');
    expect(sent.filter((line) => line.startsWith("main POST /usage") || line.startsWith("main POST /providers"))).toEqual([]);
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/311-usage-${device}.png`, fullPage: true });
  });
}

test("이전 버전 컴퓨터는 업데이트하라고 알리고, 메인도 같은 화면에서 관리한다 (#299)", async ({ page }) => {
  await open(page, 1440, 900);
  await page.locator(".federation-computer-card", { hasText: "오래된 노트북" }).getByRole("button", { name: "관리", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("이전 버전이거나 연결이 해제됐습니다.");
  await page.getByRole("button", { name: "모든 컴퓨터" }).click();
  await page.getByRole("button", { name: "메인 관리" }).click();
  await expect(page.getByRole("region", { name: "메인 관리" })).toContainText("v1.0.0 · linux");
});

test("다른 컴퓨터를 보는 중에도 메인의 로그는 메인에서 읽는다 (#303)", async ({ page }) => {
  await open(page, 1440, 900);
  const projects = page.getByLabel("작업 프로젝트");
  await projects.selectOption((await projects.locator('option[value^="mac:"]').first().getAttribute("value"))!);
  await expect(page.locator(".computer-name")).toHaveText("작업용 맥");
  await page.getByRole("button", { name: "컴퓨터", exact: true }).first().click();
  await page.getByRole("button", { name: "메인 관리" }).click();
  await page.getByRole("tab", { name: "로그" }).click();
  await expect(page.getByRole("log")).toContainText("메인 시작");
});

test("설정 화면에서도 어느 컴퓨터의 설정인지 고른다 (#299)", async ({ page }) => {
  const { sent } = await open(page, 1440, 900);
  await page.getByRole("button", { name: "설정", exact: true }).first().click();
  await page.locator(".settings-menu").getByRole("button", { name: /유휴 채팅 자동 종료/ }).click();
  await expect(page.getByLabel("기준 시간(시간)")).toHaveValue("24");
  await page.getByLabel("설정할 컴퓨터").selectOption({ label: "작업용 맥" });
  await expect(page.getByLabel("기준 시간(시간)")).toHaveValue("72");
  await page.getByRole("button", { name: "저장" }).click();
  await expect.poll(() => sent.at(-1)).toBe('mac PUT /admin/idle-chat-settings {"enabled":true,"timeoutHours":72}');
  // 메인에만 있는 설정에는 고르기가 없다.
  await page.locator(".settings-menu").getByRole("button", { name: /브라우저 알림/ }).click();
  await expect(page.getByLabel("설정할 컴퓨터")).toHaveCount(0);
});

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`관리 화면의 채팅 상태와 검색 결과는 다른 화면과 같게 보이고 고른 글로 간다 (${device})`, async ({ page }) => {
    await open(page, width, height);
    const around: string[] = [];
    const chats = Array.from({ length: 14 }, (_, index) => ({ id: 9 + index, project_id: 1, provider: ["claude", "codex", "grok", "antigravity"][index % 4], status: "running", busy: index === 1 ? 1 : 0, title: `${index + 1}번째 맥에서 결제 화면의 부가세 계산이 맞지 않는 문제를 찾아 고치기`, project_name: "부가세 신고 도우미와 결제 연동 서비스" }));
    const messages = [{ id: "m7", role: "assistant", kind: "text", content: "멱등 키로 막았습니다.", createdAt: "2026-12-01T05:00:00.000Z" }];
    await page.route(/\/nodes\/mac\/api\/(?:chats(?:\/search|\/9|\/9\/messages)?|approvals)(?:\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("around")) around.push(url.searchParams.get("around")!);
      if (url.pathname.endsWith("/approvals")) return route.fulfill({ json: { approvals: [{ id: "a", chat_id: 9, status: "pending", request_type: "permission", request_payload: "{}" }, ...[10, 11, 12].map((id) => ({ id: `done${id}`, chat_id: id, status: "accepted", request_type: "permission", request_payload: "{}" }))] } });
      if (url.pathname.endsWith("/search")) return route.fulfill({ json: { terms: ["결제"], truncated: false, indexing: false, results: [{ chatId: 9, title: "결제 고치기", provider: "antigravity", projectId: 1, projectName: "shop-web", updatedAt: "2026-12-20 01:00:00", titleMatch: false, count: 1, hits: [{ messageId: "m7", role: "assistant", createdAt: "2026-12-01T05:00:00.000Z", snippet: "결제는 멱등 키로 막았습니다." }] }] } });
      if (url.pathname.endsWith("/messages")) return route.fulfill({ json: { messages, hasMore: false, hasNewer: false } });
      return route.fulfill({ json: url.pathname.endsWith("/9") ? { chat: chats[0] } : { chats } });
    });
    await page.locator(".federation-computer-card", { hasText: "작업용 맥" }).getByRole("button", { name: "관리", exact: true }).click();
    const view = page.getByRole("region", { name: "작업용 맥 관리" });
    await view.getByRole("tab", { name: "터미널" }).click();
    for (const line of ["Claude · 부가세 신고 도우미와 결제 연동 서비스 · 권한 요청", "Codex · 부가세 신고 도우미와 결제 연동 서비스 · 작업중", "Antigravity · 부가세 신고 도우미와 결제 연동 서비스 · 대기중"]) await expect(view.getByText(line, { exact: true }).first()).toBeVisible();
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/smallfix-manage-terminals-${device}.png` });

    await view.getByRole("tab", { name: "데이터" }).click();
    await view.getByRole("button", { name: "대화 내용에서 찾기" }).click();
    const dialog = page.getByRole("dialog", { name: "대화 검색" });
    await dialog.getByRole("textbox").or(dialog.getByRole("searchbox")).first().fill("결제");
    await expect(dialog.getByText("Antigravity", { exact: true })).toBeVisible();
    await page.screenshot({ path: `artifacts/smallfix-manage-search-${device}.png` });
    await dialog.getByRole("button", { name: /멱등 키로 막았습니다/ }).click();
    await expect(page.locator(".message-focused")).toContainText("멱등 키로 막았습니다.");
    expect(around).toContain("m7");
  });
}

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`관리 화면은 승인 목록을 받지 못하면 이유를 알린다 (${device})`, async ({ page }) => {
  await open(page, width, height);
  await page.route(/\/nodes\/mac\/api\/approvals/, (route) => route.fulfill({ status: 500, json: { error: "승인 목록을 읽지 못했습니다." } }));
  await page.locator(".federation-computer-card", { hasText: "작업용 맥" }).getByRole("button", { name: "관리", exact: true }).click();
  const view = page.getByRole("region", { name: "작업용 맥 관리" });
  await view.getByRole("tab", { name: "터미널" }).click();
  await expect(view.getByRole("alert")).toContainText("승인 목록을 읽지 못했습니다.");
  await expect(view).toContainText("맥에서 결제 화면 고치기");
  await page.screenshot({ path: `artifacts/smallfix-manage-approvals-failed-${device}.png` });
});
