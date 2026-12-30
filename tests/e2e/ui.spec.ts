import fs from "node:fs";
import { expect, test } from "@playwright/test";

test("비밀번호로 로그인하면 대시보드와 프로젝트를 바로 보여주고, 틀리면 이유를 알린다", async ({ page }) => {
  const logins: Array<Record<string, unknown>> = [];
  const session = { user: { id: 1, username: "ui-test", role: "admin", access_scope: "standard" }, csrfToken: "csrf", temporary: false };
  let loggedIn = false;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/auth/me" && loggedIn) { await route.fulfill({ json: session }); return; }
    if (pathname === "/api/auth/me") { await route.fulfill({ status: 401, json: { error: "로그인이 필요합니다." } }); return; }
    if (pathname === "/api/auth/setup-status") { await route.fulfill({ json: { setupRequired: false } }); return; }
    if (pathname === "/api/auth/login" && route.request().method() === "POST") {
      const body = JSON.parse(route.request().postData() || "{}") as Record<string, unknown>;
      logins.push(body);
      if (body.password !== "correct-password") { await route.fulfill({ status: 401, json: { error: "아이디 또는 비밀번호가 올바르지 않습니다." } }); return; }
      loggedIn = true;
      await route.fulfill({ json: session }); return;
    }
    const responses: Record<string, unknown> = {
      "/api/providers": { providers: [] }, "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] },
      "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  await page.goto("/");
  await page.getByLabel("아이디", { exact: true }).fill("ui-test");
  await page.getByLabel("비밀번호", { exact: true }).fill("wrong-password");
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page.getByText("아이디 또는 비밀번호가 올바르지 않습니다.")).toBeVisible();
  await expect(page.locator(".app-shell")).toHaveCount(0);
  await page.getByLabel("비밀번호", { exact: true }).fill("correct-password");
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect(page.locator(".project-bar select")).toHaveValue("1");
  expect(logins.map((body) => body.username)).toEqual(["ui-test", "ui-test"]);
});

test("MFA 계정은 비밀번호만으로 앱에 들어가지 못하고 두 번째 단계 진행을 즉시 표시한다", async ({ page }) => {
  const mfaRequests: Array<Record<string, unknown>> = [];
  const session = { user: { id: 1, username: "mfa-user", role: "admin", access_scope: "standard" }, csrfToken: "mfa-csrf", temporary: false };
  // 로그인한 뒤에는 실제 서버처럼 세션을 인정해야 한다. 계속 401이면 실시간 연결을 확인하다 로그인 화면으로 돌아간다.
  let loggedIn = false;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/auth/me" && loggedIn) { await route.fulfill({ json: session }); return; }
    if (pathname === "/api/auth/me") { await route.fulfill({ status: 401, json: { error: "로그인이 필요합니다." } }); return; }
    if (pathname === "/api/auth/setup-status") { await route.fulfill({ json: { setupRequired: false } }); return; }
    if (pathname === "/api/auth/login" && route.request().method() === "POST") {
      await route.fulfill({ status: 202, json: { mfaRequired: true, challengeToken: "mfa-challenge", challengeExpiresAt: "2026-09-12 21:00:00" } }); return;
    }
    if (pathname === "/api/auth/login/mfa" && route.request().method() === "POST") {
      mfaRequests.push(JSON.parse(route.request().postData() || "{}"));
      await new Promise((resolve) => setTimeout(resolve, 350));
      loggedIn = true;
      await route.fulfill({ json: session }); return;
    }
    const responses: Record<string, unknown> = {
      "/api/providers": { providers: [] }, "/api/projects": { projects: [], defaultPath: "/workspace" }, "/api/usage": { usage: [] },
      "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/");
  await page.getByLabel("아이디", { exact: true }).fill("mfa-user");
  await page.getByLabel("비밀번호", { exact: true }).fill("correct-password");
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page.getByLabel("인증 앱 코드 또는 복구 코드", { exact: true })).toBeVisible();
  await expect(page.locator(".app-shell")).toHaveCount(0);
  await page.getByLabel("인증 앱 코드 또는 복구 코드", { exact: true }).fill("123456");
  const button = page.getByRole("button", { name: "2단계 인증", exact: true });
  const feedbackMs = await button.evaluate((element) => new Promise<number>((resolve) => {
    const startedAt = performance.now();
    const observer = new MutationObserver(() => {
      if ((element as HTMLButtonElement).disabled && element.textContent?.includes("확인 중")) { observer.disconnect(); resolve(performance.now() - startedAt); }
    });
    observer.observe(element, { attributes: true, childList: true, subtree: true });
    (element as HTMLButtonElement).click();
  }));
  expect(feedbackMs).toBeLessThan(500);
  await expect(page.locator(".app-shell")).toBeVisible();
  expect(mfaRequests).toEqual([{ challengeToken: "mfa-challenge", code: "123456" }]);
});

test("외부 접속 보안 진단 경고를 관리자 대시보드와 모바일 폭에 표시한다", async ({ page }) => {
  let dismissed: string[] = [];
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/security/deployment/dismiss") { dismissed = route.request().postDataJSON().codes; await route.fulfill({ status: 204 }); return; }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin", access_scope: "standard" }, csrfToken: "csrf" },
      "/api/providers": { providers: [] }, "/api/providers/capabilities": { providers: [] }, "/api/projects": { projects: [], defaultPath: "/workspace" },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
      "/api/security/deployment": { status: "warning", issues: dismissed.length ? [] : [{ code: "https_proxy_untrusted", severity: "warning", message: "HTTPS PUBLIC_URL이지만 trusted proxy가 설정되지 않았습니다.", remediation: "TLS proxy의 정확한 주소만 등록하세요." }] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?tab=overview");
  const warning = page.getByRole("alert");
  await expect(warning).toContainText("외부 접속 보안 설정을 확인하세요");
  await expect(warning).toContainText("trusted proxy가 설정되지 않았습니다");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "다시 보지 않기" }).click();
  await expect(warning).toHaveCount(0);
  expect(dismissed).toEqual(["https_proxy_untrusted"]);
});

test("설정에서 세션 폐기와 비밀번호 변경을 즉시 피드백과 함께 처리한다", async ({ page }) => {
  const revokeRequests: Array<{ csrf: string | null }> = [];
  const passwordRequests: Array<{ body: Record<string, unknown>; csrf: string | null }> = [];
  const mfaSetupRequests: Record<string, unknown>[] = [];
  const reauthRequests: Record<string, unknown>[] = [];
  let releaseSessions!: () => void;
  const sessionGate = new Promise<void>((resolve) => { releaseSessions = resolve; });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/auth/sessions") {
      await sessionGate;
      await route.fulfill({ json: { sessions: [
        { id: 2, current: true, mobileTrusted: false, lastSeenAt: "2026-09-12 20:00:00", expiresAt: "2026-09-13 20:00:00" },
        { id: 1, current: false, mobileTrusted: true, deviceLabel: "Pixel 테스트", lastSeenAt: "2026-09-12 19:00:00", expiresAt: "2026-09-13 19:00:00" },
      ], hasMore: false } });
      return;
    }
    if (pathname === "/api/auth/sessions/revoke-others" && route.request().method() === "POST") {
      revokeRequests.push({ csrf: route.request().headers()["x-csrf-token"] ?? null });
      await new Promise((resolve) => setTimeout(resolve, 350));
      await route.fulfill({ json: { revokedCount: 1 } });
      return;
    }
    if (pathname === "/api/auth/password" && route.request().method() === "POST") {
      passwordRequests.push({ body: JSON.parse(route.request().postData() || "{}"), csrf: route.request().headers()["x-csrf-token"] ?? null });
      await new Promise((resolve) => setTimeout(resolve, 350));
      await route.fulfill({ json: { changed: true, revokedCount: 1, loginRequired: true } });
      return;
    }
    if (pathname === "/api/auth/mfa" && route.request().method() === "GET") { await route.fulfill({ json: { enabled: false, recoveryCodesRemaining: 0 } }); return; }
    if (pathname === "/api/auth/mfa/setup" && route.request().method() === "POST") {
      mfaSetupRequests.push(JSON.parse(route.request().postData() || "{}"));
      await route.fulfill({ json: { secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/WAM" } }); return;
    }
    if (pathname === "/api/auth/mfa/confirm" && route.request().method() === "POST") {
      await route.fulfill({ json: { enabled: true, recoveryCodes: ["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF"] } }); return;
    }
    if (pathname === "/api/auth/reauth" && route.request().method() === "POST") {
      reauthRequests.push(JSON.parse(route.request().postData() || "{}"));
      await new Promise((resolve) => setTimeout(resolve, 350));
      await route.fulfill({ json: { reauthenticatedAt: "2026-09-12 20:00:00", validUntil: "2026-09-12 20:15:00" } }); return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "security-admin", role: "admin", access_scope: "standard" }, csrfToken: "security-csrf", temporary: false },
      "/api/providers": { providers: [] },
      "/api/projects": { projects: [], defaultPath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/admin/slack-settings": { botTokenConfigured: false, channelId: null },
      "/api/admin/ntfy-settings": { topic: null, serverUrl: "https://ntfy.sh" },
      "/api/admin/idle-chat-settings": { enabled: true, timeoutHours: 24 },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(page.getByText("세션을 확인하는 중…", { exact: true })).toBeVisible();
  releaseSessions();
  await expect(page.getByText("현재 세션", { exact: true })).toBeVisible();
  await expect(page.getByText("Pixel 테스트", { exact: true })).toBeVisible();

  const revokeButton = page.getByRole("button", { name: "다른 세션 로그아웃 (1)" });
  const revokeFeedbackMs = await revokeButton.evaluate((button) => new Promise<number>((resolve) => {
    const startedAt = performance.now();
    const observer = new MutationObserver(() => {
      if ((button as HTMLButtonElement).disabled && button.textContent?.includes("로그아웃 중")) {
        observer.disconnect(); resolve(performance.now() - startedAt);
      }
    });
    observer.observe(button, { attributes: true, childList: true, subtree: true });
    (button as HTMLButtonElement).click();
  }));
  expect(revokeFeedbackMs).toBeLessThan(500);
  await expect(page.getByText("다른 세션 1개를 로그아웃했습니다.", { exact: true })).toBeVisible();
  await expect(page.getByText("Pixel 테스트", { exact: true })).toHaveCount(0);
  expect(revokeRequests).toEqual([{ csrf: "security-csrf" }]);

  await page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /2단계 인증/ }).click();
  await page.getByLabel("MFA 현재 비밀번호", { exact: true }).fill("current-password");
  await page.getByRole("button", { name: "TOTP 등록 시작", exact: true }).click();
  await expect(page.getByText("JBSWY3DPEHPK3PXP", { exact: true })).toBeVisible();
  await page.getByLabel("MFA 6자리 확인 코드", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "MFA 활성화", exact: true }).click();
  await expect(page.getByText("AAAA-BBBB-CCCC", { exact: false })).toBeVisible();
  expect(mfaSetupRequests).toEqual([{ currentPassword: "current-password" }]);

  await page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /로그인 보안/ }).click();
  // 부가 폼은 접혀 있어 제목을 눌러 펼친다(#131).
  await page.locator(".settings-disclosure summary strong", { hasText: "중요 작업 본인 확인" }).click();
  await page.getByLabel("재인증 비밀번호", { exact: true }).fill("current-password");
  await page.getByLabel("재인증 MFA 코드 (사용 중인 경우)", { exact: true }).fill("654321");
  await page.getByRole("button", { name: "중요 작업 본인 확인", exact: true }).click();
  await expect(page.getByText("본인 확인을 완료했습니다.", { exact: false })).toBeVisible();
  expect(reauthRequests).toEqual([{ currentPassword: "current-password", code: "654321" }]);

  await page.locator(".settings-disclosure summary strong", { hasText: "비밀번호 변경" }).click();
  await page.getByLabel("현재 비밀번호", { exact: true }).fill("current-password");
  await page.getByLabel("새 비밀번호", { exact: true }).fill("new-password-123");
  await page.getByLabel("새 비밀번호 확인", { exact: true }).fill("different-password");
  await page.getByRole("button", { name: "비밀번호 변경·전체 로그아웃" }).click();
  await expect(page.getByText("새 비밀번호 확인이 일치하지 않습니다.", { exact: true })).toBeVisible();
  expect(passwordRequests).toHaveLength(0);

  await page.getByLabel("새 비밀번호 확인", { exact: true }).fill("new-password-123");
  const passwordButton = page.getByRole("button", { name: "비밀번호 변경·전체 로그아웃" });
  const passwordFeedbackMs = await passwordButton.evaluate((button) => new Promise<number>((resolve) => {
    const startedAt = performance.now();
    const observer = new MutationObserver(() => {
      if ((button as HTMLButtonElement).disabled && button.textContent?.includes("변경 중")) {
        observer.disconnect(); resolve(performance.now() - startedAt);
      }
    });
    observer.observe(button, { attributes: true, childList: true, subtree: true });
    (button as HTMLButtonElement).click();
  }));
  expect(passwordFeedbackMs).toBeLessThan(500);
  await expect(page.getByRole("button", { name: "로그인", exact: true })).toBeVisible();
  expect(passwordRequests).toEqual([{ body: { currentPassword: "current-password", newPassword: "new-password-123" }, csrf: "security-csrf" }]);
});

test("전체 백업은 지연 중 즉시 진행 상태를 보이고 중복 요청 없이 모바일 폭에 맞는다", async ({ page }) => {
  const createRequests: Array<{ body: Record<string, unknown>; csrf: string | null }> = [];
  const backup = {
    id: "2026-09-12T12-00-00-000Z-backup",
    createdAt: "2026-09-12T12:00:00.000Z",
    sizeBytes: 2_621_440,
    counts: { projects: 8, chats: 5_000 },
    externalRequirements: [],
  };
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/admin/full-backups" && route.request().method() === "GET") {
      await route.fulfill({ json: { backups: [] } }); return;
    }
    if (pathname === "/api/admin/full-backups" && route.request().method() === "POST") {
      createRequests.push({ body: JSON.parse(route.request().postData() || "{}"), csrf: route.request().headers()["x-csrf-token"] ?? null });
      await new Promise((resolve) => setTimeout(resolve, 350));
      await route.fulfill({ status: 201, json: { backup } }); return;
    }
    if (pathname === "/api/auth/sessions") { await route.fulfill({ json: { sessions: [], hasMore: false } }); return; }
    if (pathname === "/api/auth/mfa") { await route.fulfill({ json: { enabled: false, recoveryCodesRemaining: 0 } }); return; }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "backup-admin", role: "admin", access_scope: "standard" }, csrfToken: "backup-csrf", temporary: false },
      "/api/providers": { providers: [] }, "/api/projects": { projects: [], defaultPath: "/workspace" }, "/api/usage": { usage: [] },
      "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
      "/api/admin/slack-settings": { botTokenConfigured: false, channelId: null }, "/api/admin/ntfy-settings": { topic: null, serverUrl: "https://ntfy.sh" },
      "/api/admin/idle-chat-settings": { enabled: true, timeoutHours: 24 },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "더보기", exact: true }).click();
  await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /설정/ }).click();
  await page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /전체 암호화 백업/ }).click();
  await expect(page.getByText("전체 암호화 백업", { exact: true })).toBeVisible();
  await page.getByLabel("백업 passphrase", { exact: true }).fill("ui backup passphrase 123");
  await page.getByLabel("passphrase 확인", { exact: true }).fill("ui backup passphrase 123");
  const createButton = page.getByRole("button", { name: "새 전체 백업", exact: true });
  const feedbackMs = await createButton.evaluate((button) => new Promise<number>((resolve) => {
    const startedAt = performance.now();
    const observer = new MutationObserver(() => {
      if ((button as HTMLButtonElement).disabled && button.textContent?.includes("암호화 중")) {
        observer.disconnect(); resolve(performance.now() - startedAt);
      }
    });
    observer.observe(button, { attributes: true, childList: true, subtree: true });
    (button as HTMLButtonElement).click();
  }));
  expect(feedbackMs).toBeLessThan(500);
  await expect(page.getByRole("button", { name: "암호화 중…", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "암호화 중…", exact: true }).click({ force: true });
  await expect(page.getByText("암호화 백업을 만들었습니다.", { exact: false })).toBeVisible();
  await expect(page.getByText("프로젝트 8 · 채팅 5000", { exact: false })).toBeVisible();
  expect(createRequests).toEqual([{ body: { passphrase: "ui backup passphrase 123" }, csrf: "backup-csrf" }]);
  await expect(page.getByLabel("백업 passphrase", { exact: true })).toHaveValue("");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  // 삭제된 작업 탭 주소에서도 메뉴와 기본 화면이 정상 동작하는지 확인한다.
  test(`작업 탭 제거 후 이전 주소와 메뉴를 복원한다 (${viewport.width}px)`, async ({ page }) => {
    const boardRequests: string[] = [];
    await page.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/task-board") boardRequests.push(pathname);
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "test-admin", role: "admin", access_scope: "standard" }, csrfToken: "test-csrf" },
        "/api/providers": { providers: [] }, "/api/projects": { projects: [], defaultPath: "/workspace" }, "/api/usage": { usage: [] },
        "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
      };
      await route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.setViewportSize(viewport);
    await page.goto("/?tab=tasks");
    await expect(page.locator(".app-shell")).toBeVisible();
    await expect(page.locator(".app-shell")).toHaveClass(new RegExp(`tab-${viewport.width > 700 ? "overview" : "chat"}`));
    await expect(page.locator(".app-shell > header nav").getByRole("button", { name: "작업", exact: true })).toHaveCount(0);
    if (viewport.width > 700) {
      await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
    } else {
      await expect(page.locator(".workspace")).toBeVisible();
      await page.getByRole("button", { name: "더보기", exact: true }).click();
      const more = page.getByRole("dialog", { name: "더보기" });
      await expect(more.getByRole("button", { name: /작업/ })).toHaveCount(0);
      await expect(more.getByRole("button", { name: /예약/ })).toBeVisible();
      await expect(more.getByRole("button", { name: /지침/ })).toBeVisible();
    }
    await expect(page.getByRole("heading", { name: "작업 보드", exact: true })).toHaveCount(0);
    expect(boardRequests).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    fs.mkdirSync("artifacts", { recursive: true });
    await page.screenshot({ path: `artifacts/ui-without-task-tab-${viewport.width}.png`, fullPage: true });
  });
}

test("채팅·터미널 모드 전환과 모바일 채팅 메뉴를 렌더링한다", async ({ page }) => {
  test.setTimeout(120_000);
  const terminalInputs: string[] = [];
  const terminalScrolls: number[] = [];
  const terminalRowRequests: number[] = [];
  const projectImageRequests: string[] = [];
  const pastedTextUploadBodies: string[] = [];
  const terminalSnapshotRequests: string[] = [];
  const terminalSnapshotFilename = "chat-1-20260901123456789-abcdef12.json";
  let terminalSubscriptions = 0;
  let pushTerminalOutput: (data: string) => void = () => undefined;
  await page.routeWebSocket("**/ws", (webSocket) => {
    pushTerminalOutput = (data) => webSocket.send(JSON.stringify({ type: "terminal_output", payload: { chatId: 1, data } }));
    // 실제 서버처럼 구독·리사이즈 뒤 현재 tmux 화면을 다시 보내는 목 스냅샷이다.
    const sendTerminalSnapshot = (chatId: number): void => {
      const scrollback = Array.from({ length: 72 }, (_item, index) => `터미널 기록 ${String(index + 1).padStart(2, "0")}\r\n`).join("");
      webSocket.send(JSON.stringify({ type: "terminal_output", payload: { chatId, data: `\u001b[2J\u001b[H${scrollback}원본 터미널 출력` } }));
    };
    webSocket.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === "terminal_scroll") terminalScrolls.push(message.lines);
      if ((message.type === "terminal_resize" || message.type === "subscribe_terminal") && Number.isInteger(message.rows)) terminalRowRequests.push(message.rows);
      if (message.type === "subscribe_terminal") terminalSubscriptions += 1;
      if (message.type === "subscribe_terminal" || message.type === "terminal_resize") sendTerminalSnapshot(message.chatId);
      if (message.type === "terminal_input") terminalInputs.push(message.data);
    });
  });
  const renameRequests: Record<string, unknown>[] = [];
  const deleteBackupRequests: string[] = [];
  const chatViewModeRequests: string[] = [];
  let backupDeleted = false;
  let chatViewMode = "chat";
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/auth/chat-view-mode" && route.request().method() === "PUT") {
      chatViewMode = JSON.parse(route.request().postData() || "{}").chatViewMode;
      chatViewModeRequests.push(chatViewMode);
      await route.fulfill({ json: { chatViewMode } });
      return;
    }
    if (pathname === "/api/chats/1/terminal-snapshots" && route.request().method() === "POST") {
      terminalSnapshotRequests.push(pathname);
      await route.fulfill({ status: 201, json: { snapshot: {
        filename: terminalSnapshotFilename,
        storedPath: `data/terminal-snapshots/chat-1/${terminalSnapshotFilename}`,
        capturedAt: "2026-09-01T12:34:56.789Z",
        downloadUrl: `/chats/1/terminal-snapshots/${terminalSnapshotFilename}`,
        classification: { isBusy: false, isReady: false, approvalRequestType: "terminal_approval", permissionMode: "default" },
      } } });
      return;
    }
    if (pathname === `/api/chats/1/terminal-snapshots/${terminalSnapshotFilename}`) {
      await route.fulfill({
        contentType: "application/json",
        headers: { "content-disposition": `attachment; filename="${terminalSnapshotFilename}"` },
        body: JSON.stringify({ schemaVersion: 1, screen: "원본 터미널 출력" }),
      });
      return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: chatViewMode }, csrfToken: "ui-test" },
      // 서버는 5시간 창을 선호하지만, 이 응답처럼 창이 다시 사라지면 주간 상세로 폴백해야 한다.
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "five_hour", supportsSessionRename: true, supportsPermissionMode: false }, { id: "claude", label: "Claude", usageWindowId: "session", supportsSessionRename: true, supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      // 접힌 상태에서도 사용량·초기화 시각이 남는지 보려면 실제 사용량 구간이 있어야 한다.
      "/api/usage": { usage: [{ provider: "codex", monitor_status: "ready", data_status: "fresh", used_percent: 12, remaining_percent: 88, reset_at: "2026-09-23T04:40:00.000Z", details_json: JSON.stringify({ windows: [{ id: "weekly", label: "Current week", usedPercent: 12, remainingPercent: 88, resetAt: "2026-09-23T04:40:00.000Z" }] }) }] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/prompt-schedules": { schedules: [{ id: 91, name: "야간 점검", enabled: 1, daily_time: "23:30", timezone: "Asia/Seoul", last_status: "error", last_error: "대상 채팅이 종료됨", last_run_at: "2026-08-30T14:30:00.000Z" }] },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/chats") {
      await route.fulfill({ json: { chats: [
        { id: 1, provider: "codex", status: "running", title: "모바일 UI 확인" },
        { id: 2, provider: "claude", status: "stopped", title: "다중 선택 확인 2" },
        { id: 3, provider: "codex", status: "stopped", title: "다중 선택 확인 3" },
      ] } });
      return;
    }
    if (pathname === "/api/projects/1/session-backups") {
      await route.fulfill({ json: { backups: backupDeleted ? [] : [{ id: "codex-backup-1", provider: "codex", title: "백업된 세션", backedUpAt: "2026-07-11T00:00:00.000Z", chatExists: false }] } });
      return;
    }
    if (pathname === "/api/session-backups/codex-backup-1" && route.request().method() === "DELETE") {
      deleteBackupRequests.push(pathname);
      backupDeleted = true;
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    if (pathname === "/api/chats/1/messages") {
      await route.fulfill({ json: { messages: [{ id: "u1", role: "user", kind: "text", content: "모바일에서도 채팅에 집중하고 싶어." }, { id: "a1", role: "assistant", kind: "text", content: "프로젝트와 새 채팅은 햄버거 메뉴에서 관리할 수 있습니다. very_long_unbroken_response_text_that_must_wrap_without_horizontal_scrolling\n```diff\n-old line\n+new line\n```" }, { id: "t1", role: "tool", kind: "function_call_output", content: "diff --git a/file b/file\n도구 실행 결과" }, { id: "a2", role: "assistant", kind: "text", content: "화면 확인: [첨부: artifacts/missing.png]" }, { id: "a3", role: "assistant", kind: "text", content: "상대 경로: [첨부: artifacts/relative.png]\n절대 경로: [첨부: /home/testuser/myagent/artifacts/absolute.png]" }] } });
      return;
    }
    if (pathname === "/api/chats/1/attachments" && route.request().method() === "POST") {
      pastedTextUploadBodies.push(route.request().postDataBuffer()?.toString("utf8") ?? "");
      await route.fulfill({ status: 201, json: { uploads: [{ name: "pasted-text.txt", path: ".web-agent-manager-uploads/1/pasted-text.txt", size: 5000 }] } });
      return;
    }
    if (pathname.startsWith("/api/projects/1/files/content/artifacts/")) {
      projectImageRequests.push(route.request().url());
      if (pathname.endsWith("/missing.png")) {
        await route.fulfill({ status: 404, json: { error: "ENOENT: no such file or directory" } });
        return;
      }
      await route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") });
      return;
    }
    if (pathname.startsWith("/api/projects/1/files/download/")) {
      await route.fulfill({ status: 404, json: { error: "ENOENT: no such file or directory" } });
      return;
    }
    if (pathname === "/api/chats/1/rename" && route.request().method() === "POST") {
      renameRequests.push(JSON.parse(route.request().postData() || "{}"));
      await route.fulfill({ json: { accepted: true } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await expect(page.locator(".brand b")).toHaveText("web-agent-manager");
  expect(await page.locator("header").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "운영 요약" })).toHaveCount(0);
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  await expect(page.getByRole("button", { name: "채팅 모드" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".terminal-panel-full")).toHaveCount(0);
  await expect(page.getByText("프로젝트와 새 채팅은 햄버거 메뉴에서 관리할 수 있습니다.", { exact: false })).toBeVisible();
  // 삭제·백업 후 삭제는 같은 선택 모드에서 여러 채팅을 체크할 수 있어야 하며, 취소하면 기존
  // 단건 채팅 탐색 화면으로 깨끗하게 돌아가야 한다.
  await page.getByRole("button", { name: "다중 선택", exact: true }).click();
  await page.getByLabel("채팅 #1 선택").check();
  await page.getByLabel("채팅 #2 선택").check();
  await expect(page.locator(".chat-bulk-actions strong")).toHaveText("2개 선택");
  await expect(page.getByRole("button", { name: "선택 삭제" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "선택 백업 후 삭제" })).toBeEnabled();
  await expect(page.locator(".chat-list .session-actions")).toHaveCount(0);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-chat-bulk-selection.png" });
  await page.getByRole("button", { name: "취소" }).click();
  await expect(page.locator(".chat-select-checkbox")).toHaveCount(0);
  // Claude·Codex 둘 다 CLI 자체 /rename 명령을 지원하므로, 제목의 편집 버튼으로 그 명령을 실제로
  // 보낼 수 있어야 한다. Esc로는 아무 요청도 안 나가고 편집 상태만 닫혀야 한다.
  await page.getByRole("button", { name: "채팅 이름 변경" }).click();
  const titleInput = page.getByLabel("채팅 이름", { exact: true });
  await expect(titleInput).toHaveValue("모바일 UI 확인");
  await titleInput.press("Escape");
  await expect(titleInput).toHaveCount(0);
  expect(renameRequests).toHaveLength(0);
  await page.getByRole("button", { name: "채팅 이름 변경" }).click();
  await titleInput.fill("리네임 테스트");
  await page.getByRole("button", { name: "저장" }).click();
  await expect(titleInput).toHaveCount(0);
  expect(renameRequests).toEqual([{ name: "리네임 테스트" }]);
  // 도구·diff 상세는 기본적으로 꺼져 있어 채팅창에 아예 나타나지 않는다.
  await expect(page.locator(".tool-steps")).toHaveCount(0);
  expect(await page.locator(".messages").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  // 백업 목록에서 삭제 버튼으로 백업 사본만 지울 수 있어야 한다(원본 채팅과는 별개 — 확인 대화상자를 거침).
  // 화면이 갱신돼도 답변 속 그림을 새로 만들거나 다시 요청하지 않아야 한다(#244).
  const keptThumb = await page.locator(".attachment-thumb-broken").elementHandle();
  const imageRequestsBefore = projectImageRequests.length;
  await page.getByRole("button", { name: "백업 목록 보기 (1)" }).click();
  await expect(page.getByText("백업된 세션")).toBeVisible();
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-backup-delete.png" });
  page.once("dialog", (dialog) => void dialog.accept());
  await page.locator(".backup-item").getByRole("button", { name: "삭제", exact: true }).click();
  await expect(page.getByText("백업된 세션")).toHaveCount(0);
  expect(deleteBackupRequests).toEqual(["/api/session-backups/codex-backup-1"]);
  expect(await keptThumb!.evaluate((element) => element.isConnected)).toBe(true);
  expect(projectImageRequests.length).toBe(imageRequestsBefore);
  // 원본 파일이 삭제되는 등으로 첨부 이미지 로딩이 실패해도(404) 깨진 이미지 대신 고정 크기 안내
  // 박스로 바뀌어야 한다 — 크기 없는 img가 로딩 실패 순간 크기 변하며 채팅창이 들썩이던 문제 재현·검증.
  const brokenThumb = page.locator(".attachment-thumb-broken");
  await expect(brokenThumb).toBeVisible();
  await expect(page.locator(".attachment-thumb-link img")).toHaveCount(2);
  await expect.poll(() => page.locator(".attachment-thumb-link img").evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
  expect(projectImageRequests.some((url) => url.includes("/files/content/artifacts/relative.png?chatId=1"))).toBe(true);
  expect(projectImageRequests.some((url) => url.includes("/files/content/artifacts/absolute.png?chatId=1"))).toBe(true);
  const brokenHeight1 = await brokenThumb.evaluate((element) => element.getBoundingClientRect().height);
  await page.waitForTimeout(300);
  const brokenHeight2 = await brokenThumb.evaluate((element) => element.getBoundingClientRect().height);
  expect(brokenHeight2).toBe(brokenHeight1);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-broken-attachment.png" });
  await page.getByLabel("도구·diff 상세 보기").check();
  const changeContent = page.locator(".message-details pre").filter({ hasText: "+new line" });
  await expect(changeContent).toBeHidden();
  // 켜면 "명령 1개 실행" 같은 한 줄이 나오고, 누르면 그 안의 내용이 나온다.
  const steps = page.locator(".tool-steps > button").first();
  await expect(steps).toHaveAttribute("aria-expanded", "false");
  await steps.click();
  const changeDetails = page.locator(".tool-steps-list summary").filter({ hasText: "변경 내용" }).first();
  await expect(changeDetails).toBeVisible();
  await changeDetails.click();
  await expect(changeContent).toBeVisible();
  await changeDetails.click();
  // 1,000자를 넘는 텍스트 붙여넣기는 textarea에 직접 넣지 않고 기존 채팅 첨부 API로 파일화한다.
  const longPaste = "긴붙여넣기".repeat(201);
  await page.getByPlaceholder("질문을 입력하세요").evaluate((element, pastedText) => {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", pastedText);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, longPaste);
  await expect.poll(() => pastedTextUploadBodies.length).toBe(1);
  expect(pastedTextUploadBodies[0]).toContain(longPaste.slice(0, 30));
  expect(pastedTextUploadBodies[0]).toContain("pasted-text-");
  await expect(page.locator(".attachment-card")).toContainText("pasted-text.txt");
  await expect(page.getByPlaceholder("질문을 입력하세요")).toHaveValue("");
  await page.getByRole("button", { name: "터미널 모드" }).click();
  await expect(page.getByLabel("채팅 터미널")).toBeVisible();
  await expect(page.locator(".terminal-host .xterm-rows")).toContainText("원본 터미널 출력");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("pwd");
  await expect.poll(() => terminalInputs.join("")).toContain("pwd");
  const snapshotDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "채팅 메뉴" }).click();
  await page.getByRole("button", { name: "현재 터미널 스냅샷 저장" }).click();
  expect((await snapshotDownload).suggestedFilename()).toBe(terminalSnapshotFilename);
  expect(terminalSnapshotRequests).toEqual(["/api/chats/1/terminal-snapshots"]);
  await expect(page.locator(".workspace .session-action-status")).toContainText("저장했습니다");
  await expect(page.locator(".conversation")).toHaveCount(0);
  await expect(page.locator(".terminal-panel-full")).toHaveCSS("flex-grow", "1");
  expect(chatViewModeRequests).toEqual(["terminal"]);
  // 글자 크기와 줄 간격은 유지하고, 실제 논리 행 수를 tmux와 함께 늘려 패널 세로 공간을 채운다.
  await expect.poll(() => terminalRowRequests.at(-1) ?? 0).toBeGreaterThan(36);
  const rowFit = await page.locator(".terminal-host").evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      available: element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
      rendered: element.querySelector(".xterm-rows")!.getBoundingClientRect().height,
      visible: element.querySelectorAll(".xterm-rows > div").length,
      overflow: element.scrollHeight - element.clientHeight,
      lineHeight: element.querySelector(".xterm-rows")!.getBoundingClientRect().height / element.querySelectorAll(".xterm-rows > div").length,
    };
  });
  expect(rowFit.visible).toBe(terminalRowRequests.at(-1));
  expect(rowFit.rendered).toBeLessThanOrEqual(rowFit.available + 2);
  expect(rowFit.available - rowFit.rendered).toBeLessThan(20);
  expect(rowFit.lineHeight).toBeLessThan(20);
  expect(rowFit.overflow).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
  // 실제 사용자 첨부 화면과 같은 큰 뷰포트에서는 행 수가 더 늘고 같은 정상 줄 간격으로 하단까지 찬다.
  const rowsBeforeLargeViewport = terminalRowRequests.at(-1)!;
  await page.setViewportSize({ width: 2048, height: 1114 });
  await expect.poll(() => terminalRowRequests.at(-1) ?? 0).toBeGreaterThan(rowsBeforeLargeViewport);
  await expect.poll(() => page.locator(".terminal-host").evaluate((element) => {
    const style = getComputedStyle(element);
    const available = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    const rendered = element.querySelector(".xterm-rows")!.getBoundingClientRect().height;
    return available - rendered;
  })).toBeLessThan(40);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-chat-terminal.png", fullPage: true });
  // 실제 tmux attach 화면은 대체 버퍼라 xterm 자체 스크롤백이 없다. 이때 휠은 페이지나 상자를
  // 움직이는 대신 tmux 기록(copy-mode) 이동 요청이 되어야 한다 — 실제 CLI에서 위로 스크롤한 것과 같다.
  pushTerminalOutput("\u001b[?1049h\u001b[2J\u001b[H대체 화면 출력");
  await page.waitForTimeout(50);
  terminalScrolls.length = 0;
  await page.locator(".terminal-host").hover();
  await page.mouse.wheel(0, -300);
  await expect.poll(() => terminalScrolls.reduce((sum, lines) => sum + lines, 0)).toBeGreaterThan(0);
  await page.mouse.wheel(0, 300);
  await expect.poll(() => terminalScrolls.some((lines) => lines < 0)).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await page.locator(".terminal-host").evaluate((element) => element.scrollTop)).toBe(0);
  // CLI가 마우스를 쓰면 한 줄 움직일 때마다 신호를 하나씩, 한 번에 모아 보낸다. 트랙패드의 작은 움직임도 같다(#286).
  pushTerminalOutput("\u001b[?1003h\u001b[?1006h");
  await page.waitForTimeout(50);
  const rowHeight = await page.locator(".xterm-rows").evaluate((element) => element.getBoundingClientRect().height / element.childElementCount);
  for (const [step, times] of [[rowHeight / 2, 8], [rowHeight * 5, 1]]) {
    terminalInputs.length = 0;
    for (let index = 0; index < times; index += 1) await page.mouse.wheel(0, -step);
    const reports = () => terminalInputs.join("").match(/\u001b\[<64;\d+;\d+M/g)?.length ?? 0;
    await expect.poll(reports).toBeGreaterThanOrEqual(Math.round(step * times / rowHeight) - 1);
    expect(reports()).toBeLessThanOrEqual(Math.round(step * times / rowHeight));
    expect(terminalInputs.length).toBeLessThanOrEqual(times);
  }
  pushTerminalOutput("\u001b[?1003l\u001b[?1006l");
  pushTerminalOutput("\u001b[?1049l");
  await page.reload();
  await expect(page.getByLabel("채팅 터미널")).toBeVisible();
  await page.getByRole("button", { name: "채팅 모드" }).click();
  await expect(page.locator(".conversation")).toBeVisible();
  expect(chatViewModeRequests).toEqual(["terminal", "chat"]);

  // 노트북(세로 ≤900px)에서는 뷰포트가 100px 더 짧아지는데도 헤더·여백·model-bar를 압축하므로
  // 대화 영역은 오히려 넓어져야 한다. 문서 스크롤이 생기지 않는 것도 함께 본다.
  const messagesHeight = async (): Promise<number> => page.locator(".conversation .messages").evaluate((element) => element.clientHeight);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const desktopMessages = await messagesHeight();
  await page.setViewportSize({ width: 1440, height: 900 });
  // 모델·사용량·남은 시간은 제목 옆 상태 줄에 늘 보이고, 초기화 시각은 상세 정보 칸에 있다(#130).
  await expect(page.locator(".workspace-meta .summary-usage")).toContainText("주간 12%");
  await expect(page.locator(".chat-detail")).toContainText("09월 23일 13:40 초기화");
  expect(Math.abs(await messagesHeight() - desktopMessages)).toBeLessThanOrEqual(100);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
  await page.screenshot({ path: "artifacts/ui-chat-laptop.png", fullPage: true });
  await expect(page.getByLabel("도구·diff 상세 보기")).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const mobileTabbar = page.getByRole("navigation", { name: "주요 탭" });
  await expect(mobileTabbar.getByRole("button")).toHaveCount(5);
  expect(await mobileTabbar.getByRole("button").allTextContents()).toEqual(["대시보드", "채팅", "파일", "GitHub", "더보기"]);
  await mobileTabbar.getByRole("button", { name: "더보기", exact: true }).click();
  const mobileMore = page.getByRole("dialog", { name: "더보기" });
  await expect(mobileMore).toBeVisible();
  // 닫기 + 지침·예약·도구·설정의 4개 관리 탭.
  await expect(mobileMore.getByRole("button")).toHaveCount(5);
  await expect(mobileMore.getByRole("button", { name: /실험실/ })).toHaveCount(0);
  await expect(mobileMore.getByRole("button", { name: /작업/ })).toHaveCount(0);
  await expect(mobileMore.getByRole("button", { name: /예약/ })).toContainText("매일·매주·간격 자동 입력");
  await page.screenshot({ path: "artifacts/ui-mobile-more.png", fullPage: true });
  await page.evaluate(() => window.history.back());
  await expect(mobileMore).toHaveCount(0);
  await expect(page.locator(".workspace")).toBeVisible();
  await expect(page.locator(".chat-list")).toBeHidden();
  // placeholder를 길게 두고 min-height로 여러 줄 자리를 미리 잡아뒀더니 빈 입력창이 항상 크게 차지하고
  // (실기기 스크린샷으로 확인) 있었다 — 이제 안내문은 한 줄로 짧게 두고, 실제 입력 길이에 맞춰서만
  // 커지므로 빈 상태는 한 줄 높이 정도로 작아야 한다.
  const composerTextarea = page.locator(".composer textarea");
  const emptyHeight = await composerTextarea.evaluate((element) => element.clientHeight);
  expect(emptyHeight).toBeLessThan(60);
  // 여러 줄을 입력하면 그 내용에 맞춰(최대 높이까지) 실제로 늘어나야 한다.
  await composerTextarea.fill("첫째 줄\n둘째 줄\n셋째 줄\n넷째 줄\n다섯째 줄");
  const grownHeight = await composerTextarea.evaluate((element) => element.clientHeight);
  expect(grownHeight).toBeGreaterThan(emptyHeight);
  await composerTextarea.fill("탭을 왕복해도 남아야 하는 채팅 초안");
  await mobileTabbar.getByRole("button", { name: "대시보드", exact: true }).click();
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await mobileTabbar.getByRole("button", { name: "채팅", exact: true }).click();
  await expect(page.locator(".composer textarea")).toHaveValue("탭을 왕복해도 남아야 하는 채팅 초안");
  await composerTextarea.fill("");
  // 휴대폰에서는 모델 설정이 대화 자리를 차지하지 않고, 입력창의 모델 이름을 눌러야 열린다(#130).
  await expect(page.locator(".model-bar")).toHaveCount(0);
  await expect(page.locator(".workspace-meta .summary-usage")).toContainText("주간 12%");
  await page.locator(".model-chip").click();
  await expect(page.locator(".model-bar")).toBeVisible();
  await page.getByRole("dialog", { name: "상세 정보" }).getByRole("button", { name: "닫기" }).click();
  await expect(page.locator(".model-bar")).toHaveCount(0);
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  await expect(page.getByLabel("모바일 메뉴")).toBeVisible();
  await expect(page.locator(".mobile-menu-head strong")).toHaveText("web-agent-manager");
  await expect(page.locator(".mobile-project-select select")).toBeVisible();
  const mobileMenu = page.getByLabel("모바일 메뉴");
  await mobileMenu.getByRole("button", { name: "새 채팅", exact: true }).click();
  for (const name of ["Codex", "Claude"]) await expect(mobileMenu.getByRole("button", { name, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await mobileMenu.getByRole("button", { name: "목록 메뉴" }).click();
  await mobileMenu.getByRole("button", { name: "다중 선택", exact: true }).click();
  await mobileMenu.getByLabel("채팅 #1 선택").check();
  await mobileMenu.getByLabel("채팅 #3 선택").check();
  await expect(mobileMenu.locator(".chat-bulk-actions strong")).toHaveText("2개 선택");
  await expect(mobileMenu.getByRole("button", { name: "선택 백업 후 삭제" })).toBeEnabled();
  await mobileMenu.getByRole("button", { name: "취소", exact: true }).click();
  await page.screenshot({ path: "artifacts/ui-mobile-menu.png", fullPage: true });
  await page.locator(".mobile-menu-head").getByRole("button", { name: "메뉴 닫기" }).click();
  await page.getByRole("button", { name: "채팅 메뉴" }).click();
  await page.getByRole("button", { name: "터미널 모드" }).click();
  await expect(page.locator(".mobile-chat-menu")).toHaveCount(0);
  await expect(page.getByLabel("채팅 터미널")).toBeVisible();
  await expect(page.locator(".conversation")).toHaveCount(0);
  const terminalStage = page.locator(".terminal-stage");
  const terminalHost = page.locator(".terminal-host");
  const visibleTerminalRows = page.locator(".terminal-host .xterm-rows");
  await expect(page.getByRole("toolbar", { name: "모바일 터미널 키" })).toBeVisible();
  expect((await terminalStage.boundingBox())!.height).toBeGreaterThan(300);
  // 세로 터치 제스처는 바깥 문서를 절대 움직이지 않는다. 클라이언트는 스크롤백을 쌓지 않으므로
  // (기록의 정본은 tmux copy-mode다) 잘린 행이 남아 있으면 상자를 옮기고, 없으면 tmux 기록을 요청한다.
  await expect(visibleTerminalRows).toContainText("터미널 기록");
  // Android 앱이 백그라운드에서 돌아오면 native onResume 훅이 소켓을 새로 만들고 터미널을
  // 다시 구독해야 한다. HTTP 채팅만 정상이고 터미널이 빈 상태로 남아 앱을 종료해야 했던 회귀다.
  const subscriptionsBeforeResume = terminalSubscriptions;
  await page.evaluate(() => (window as any).__webAgentManagerResume__?.());
  await expect.poll(() => terminalSubscriptions).toBeGreaterThan(subscriptionsBeforeResume);
  await expect(visibleTerminalRows).toContainText("원본 터미널 출력");
  const documentScrollBefore = await page.evaluate(() => window.scrollY);
  const hostScrollBefore = await terminalHost.evaluate((element) => element.scrollTop);
  terminalScrolls.length = 0;
  await terminalHost.dispatchEvent("pointerdown", { pointerType: "touch", pointerId: 7, clientX: 180, clientY: 280, bubbles: true });
  await terminalHost.dispatchEvent("pointermove", { pointerType: "touch", pointerId: 7, clientX: 180, clientY: 390, bubbles: true });
  await terminalHost.dispatchEvent("pointerup", { pointerType: "touch", pointerId: 7, clientX: 180, clientY: 390, bubbles: true });
  await expect.poll(async () => terminalScrolls.some((lines) => lines > 0) || await terminalHost.evaluate((element) => element.scrollTop) !== hostScrollBefore).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(documentScrollBefore);
  // Codex·Claude TUI가 mouse mode를 켠 상태에서는 같은 스와이프가 xterm 스크롤백이 아니라
  // 실제 PTY mouse-wheel 시퀀스로 전달되어 TUI 자체 기록을 움직여야 한다.
  pushTerminalOutput("\u001b[?1000h\u001b[?1006h");
  await page.waitForTimeout(50);
  terminalInputs.length = 0;
  await terminalHost.dispatchEvent("pointerdown", { pointerType: "touch", pointerId: 9, clientX: 180, clientY: 390, bubbles: true });
  await terminalHost.dispatchEvent("pointermove", { pointerType: "touch", pointerId: 9, clientX: 180, clientY: 280, bubbles: true });
  await terminalHost.dispatchEvent("pointerup", { pointerType: "touch", pointerId: 9, clientX: 180, clientY: 280, bubbles: true });
  await expect.poll(() => terminalInputs.join("")).toMatch(/\u001b\[<6[45];/);
  pushTerminalOutput("\u001b[?1000l\u001b[?1006l");
  // 256열 화면은 좌우 제스처로 터미널 안에서만 이동하고 페이지 폭은 늘리지 않는다.
  expect(await terminalHost.evaluate((element) => element.scrollWidth)).toBeGreaterThan(await terminalHost.evaluate((element) => element.clientWidth));
  await terminalHost.dispatchEvent("pointerdown", { pointerType: "touch", pointerId: 8, clientX: 310, clientY: 280, bubbles: true });
  await terminalHost.dispatchEvent("pointermove", { pointerType: "touch", pointerId: 8, clientX: 100, clientY: 280, bubbles: true });
  await terminalHost.dispatchEvent("pointerup", { pointerType: "touch", pointerId: 8, clientX: 100, clientY: 280, bubbles: true });
  expect(await terminalHost.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  // 모바일 키보드에서 만들기 어려운 조합은 Ctrl/Alt 잠금과 전용 키 버튼으로 원시 PTY 바이트를 보낸다.
  terminalInputs.length = 0;
  await page.getByRole("button", { name: "⌨ 키보드", exact: true }).click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.getByRole("button", { name: "Ctrl", exact: true }).click();
  await expect(page.getByRole("button", { name: "Ctrl", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("c");
  await expect.poll(() => terminalInputs.join("")).toBe("\u0003");
  terminalInputs.length = 0;
  await page.getByRole("button", { name: "Alt", exact: true }).click();
  await page.keyboard.type("x");
  await expect.poll(() => terminalInputs.join("")).toBe("\u001bx");
  terminalInputs.length = 0;
  await page.getByRole("button", { name: "PgUp", exact: true }).click();
  await page.getByRole("button", { name: "⇧Tab", exact: true }).click();
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  expect(terminalInputs.join("")).toBe("\u001b[5~\u001b[Z\r");
  await page.getByRole("toolbar", { name: "모바일 터미널 키" }).evaluate((element) => { element.scrollLeft = 0; });
  await terminalHost.evaluate((element) => { element.scrollLeft = 0; });
  expect(await page.locator(".terminal-panel-full").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-mobile-chat.png", fullPage: true });
  // 소프트 키보드가 열린 것처럼 visual viewport 높이가 줄어도 터미널과 키 바가 사라지지 않아야 한다.
  await page.setViewportSize({ width: 390, height: 390 });
  await expect(page.getByRole("toolbar", { name: "모바일 터미널 키" })).toBeVisible();
  expect((await terminalStage.boundingBox())!.height).toBeGreaterThan(130);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= document.documentElement.clientHeight)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-mobile-terminal-compact.png" });
  await page.setViewportSize({ width: 390, height: 844 });

  // 대시보드도 모바일 폭에서 가로 스크롤이 생기면 안 된다(에이전트 프로세스 표의 nowrap 헤더가
  // content-grid 트랙을 밀어올려 페이지 전체가 가로로 밀렸던 문제 재현·검증).
  await mobileTabbar.getByRole("button", { name: "대시보드", exact: true }).click();
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "운영 요약" })).toHaveCount(0);
  await expect(page.getByText("Slack 알림", { exact: true })).toHaveCount(0);
  await expect(page.getByText("유휴 채팅 자동 종료", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-mobile-dashboard.png", fullPage: true });
  await mobileTabbar.getByRole("button", { name: "더보기", exact: true }).click();
  await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /설정/ }).click();
  await expect(page.getByRole("heading", { name: "설정", exact: true })).toBeVisible();
  await expect(page.getByText("브라우저 알림", { exact: true })).toBeVisible();
  await expect(page.getByText("Slack 알림", { exact: true })).toBeVisible();
  await expect(page.getByText("ntfy 알림", { exact: true })).toBeVisible();
  await expect(page.getByText("유휴 채팅 자동 종료", { exact: true })).toBeVisible();
  await expect(page.getByText("일회용 임시 로그인", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-settings-mobile.png", fullPage: true });
});

test("지연된 갱신이 사용자가 선택한 다른 채팅을 되돌리지 않는다", async ({ page }) => {
  let delayChatRefresh = false;
  const savedChats: number[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/models/codex": { options: { provider: "codex", models: [], efforts: [] } },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/chats") {
      if (delayChatRefresh) await new Promise((resolve) => setTimeout(resolve, 350));
      await route.fulfill({ json: { chats: [
        { id: 1, project_id: 1, provider: "codex", status: "running", title: "채팅 1" },
        { id: 2, project_id: 1, provider: "codex", status: "running", title: "채팅 2" },
      ] } });
      return;
    }
    if (pathname === "/api/chats/1/messages") {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.fulfill({ json: { messages: [{ id: "chat-1", role: "assistant", kind: "text", content: "첫 번째 채팅 응답" }], hasMore: false } });
      return;
    }
    if (pathname === "/api/chats/2/messages") {
      await route.fulfill({ json: { messages: [{ id: "chat-2", role: "assistant", kind: "text", content: "두 번째 채팅 응답" }], hasMore: false } });
      return;
    }
    if (pathname === "/api/auth/last-session" && route.request().method() === "POST") {
      const body = JSON.parse(route.request().postData() || "{}");
      savedChats.push(body.chatId);
      await route.fulfill({ json: { lastProjectId: body.projectId, lastChatId: body.chatId } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  await expect(page.locator(".title-text")).toHaveText("채팅 1");
  delayChatRefresh = true;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(50);
  await page.locator(".chat-item").filter({ hasText: "채팅 2" }).click();
  await expect(page.locator(".title-text")).toHaveText("채팅 2");
  await expect(page.getByText("두 번째 채팅 응답", { exact: true })).toBeVisible();
  await page.waitForTimeout(700);
  await expect(page.locator(".title-text")).toHaveText("채팅 2");
  await expect(page.getByText("두 번째 채팅 응답", { exact: true })).toBeVisible();
  await expect(page.getByText("첫 번째 채팅 응답", { exact: true })).toHaveCount(0);
  expect(savedChats.at(-1)).toBe(2);
  await page.goBack();
  await expect(page.locator(".title-text")).toHaveText("채팅 1");
  await expect(page).toHaveURL(/tab=chat/);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/tab=overview/);
});

test("하단을 보고 있으면 새 답변을 따라가고 과거를 읽는 중이면 위치를 보존한다", async ({ page }) => {
  let responseVersion = 0;
  let messageRequests = 0;
  const baseMessages = Array.from({ length: 36 }, (_, index) => ({
    id: `message-${index}`,
    role: index % 2 ? "assistant" : "user",
    kind: "text",
    content: `${index}번째 메시지 ${"긴 내용 ".repeat(24)}`,
  }));
  await page.addInitScript(() => {
    const sockets: Array<{ onopen?: () => void; onmessage?: (event: { data: string }) => void }> = [];
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      constructor() {
        sockets.push(this);
        setTimeout(() => this.onopen?.(), 0);
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      send(): void {}
      close(): void { this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeWebSocket });
    (window as any).__emitWebAgentManagerSocket = (message: unknown) => {
      for (const socket of sockets) socket.onmessage?.({ data: JSON.stringify(message) });
    };
  });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "codex", status: "running", title: "스크롤 확인" }] },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/chats/1/messages") {
      messageRequests += 1;
      const appended = [
        ...(responseVersion >= 1 ? [{ id: "new-answer-1", role: "assistant", kind: "text", content: "첫 번째 새 답변" }] : []),
        ...(responseVersion >= 2 ? [{ id: "new-answer-2", role: "assistant", kind: "text", content: "두 번째 새 답변" }] : []),
      ];
      await route.fulfill({ json: { messages: [...baseMessages, ...appended], hasMore: false } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  const messageList = page.locator(".messages");
  await expect(messageList).toBeVisible();
  await expect.poll(() => messageList.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(30);

  responseVersion = 1;
  await page.evaluate(() => (window as any).__emitWebAgentManagerSocket({ type: "history_updated", payload: { chatId: 1 } }));
  await expect(page.getByText("첫 번째 새 답변", { exact: true })).toBeVisible();
  await expect.poll(() => messageList.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(30);

  await messageList.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2);
    element.dispatchEvent(new Event("scroll"));
  });
  // 가상 목록이 현재 보이는 행의 새 높이를 반영한 뒤 안정된 읽기 위치를 기준으로 비교한다.
  await page.waitForTimeout(120);
  const readingPosition = await messageList.evaluate((element) => element.scrollTop);
  responseVersion = 2;
  const requestsBeforeSecondAnswer = messageRequests;
  await page.evaluate(() => (window as any).__emitWebAgentManagerSocket({ type: "history_updated", payload: { chatId: 1 } }));
  await expect.poll(() => messageRequests).toBeGreaterThan(requestsBeforeSecondAnswer);
  const preservedPosition = await messageList.evaluate((element) => element.scrollTop);
  expect(Math.abs(preservedPosition - readingPosition)).toBeLessThan(20);
});

test("작업 중인 Codex·Claude 채팅에도 후속 명령을 전송한다", async ({ page }) => {
  const sent: string[] = [];
  let messageVersion = 0;
  await page.addInitScript(() => {
    const sockets: Array<{ onopen?: () => void; onmessage?: (event: { data: string }) => void }> = [];
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      constructor() {
        sockets.push(this);
        setTimeout(() => this.onopen?.(), 0);
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      send(): void {}
      close(): void { this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeWebSocket });
    (window as any).__emitWebAgentManagerSocket = (message: unknown) => {
      for (const socket of sockets) socket.onmessage?.({ data: JSON.stringify(message) });
    };
  });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }, { id: "claude", label: "Claude", usageWindowId: "session", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "codex", status: "running", title: "작업 중 입력", busy: 1 }] },
    };
    if (pathname === "/api/chats/1/messages" && route.request().method() === "POST") {
      sent.push(JSON.parse(route.request().postData() || "{}").text);
      await route.fulfill({ status: 202, json: { accepted: true } });
      return;
    }
    if (pathname === "/api/chats/1/messages") {
      const messages = [
        { id: "assistant-running", role: "assistant", kind: "text", content: "현재 작업을 진행 중입니다.", createdAt: "2026-07-31T00:00:00.000Z" },
        ...(messageVersion >= 1 ? [{ id: "assistant-progress", role: "assistant", kind: "text", content: "중간 진행 내용", createdAt: "2026-07-31T00:00:01.000Z" }] : []),
        ...(messageVersion >= 2 ? [{ id: "queued-user", role: "user", kind: "text", content: "/review 현재 변경을 확인해", createdAt: "2026-07-31T00:00:02.000Z" }] : []),
      ];
      await route.fulfill({ json: { messages, hasMore: false } });
      return;
    }
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  await expect(page.getByText("작업중…", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "중지", exact: true })).toBeVisible();
  const composer = page.locator(".composer textarea");
  await composer.fill("/review 현재 변경을 확인해");
  await page.getByRole("button", { name: "전송", exact: true }).click();
  await expect.poll(() => sent).toEqual(["/review 현재 변경을 확인해"]);
  await expect(page.getByText("/review 현재 변경을 확인해", { exact: true })).toBeVisible();

  messageVersion = 1;
  await page.evaluate(() => (window as any).__emitWebAgentManagerSocket({ type: "history_updated", payload: { chatId: 1 } }));
  await expect(page.getByText("중간 진행 내용", { exact: true })).toBeVisible();
  await expect(page.getByText("/review 현재 변경을 확인해", { exact: true })).toBeVisible();

  messageVersion = 2;
  await page.evaluate(() => (window as any).__emitWebAgentManagerSocket({ type: "history_updated", payload: { chatId: 1 } }));
  await expect(page.getByText("/review 현재 변경을 확인해", { exact: true })).toHaveCount(1);
});

test("새 서브 에이전트를 만들고 대상 채팅을 중단·종료·열기 할 수 있다", async ({ page }) => {
  test.setTimeout(45_000);
  const delegationRequests: Record<string, unknown>[] = [];
  const approvalDecisions: Record<string, unknown>[] = [];
  const interruptedChats: number[] = [];
  const stoppedChats: number[] = [];
  let childCreated = false;
  let approvalPending = false;
  let existingStatus = "running";
  let existingBusy = 1;
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }, { id: "claude", label: "Claude", usageWindowId: "session", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/chats/1/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "부모 작업을 진행합니다." }], hasMore: false },
      "/api/chats/2/messages": { messages: [], hasMore: false },
      "/api/chats/3/messages": { messages: [], hasMore: false },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/approvals") {
      await route.fulfill({ json: { approvals: approvalPending ? [{
        id: "approval-test",
        chat_id: 2,
        chat_title: "검증 에이전트",
        provider: "claude",
        status: "pending",
        request_type: "permission",
        delegation_source_chat_id: 1,
        request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" } }),
      }] : [] } });
      return;
    }
    if (pathname === "/api/approvals/approval-test/decision" && route.request().method() === "POST") {
      approvalDecisions.push(route.request().postDataJSON());
      approvalPending = false;
      await route.fulfill({ json: { ok: true } });
      return;
    }
    if (pathname === "/api/chats") {
      await route.fulfill({ json: { chats: [
        { id: 1, project_id: 1, provider: "codex", status: "running", title: "부모 채팅", busy: 0 },
        { id: 2, project_id: 1, provider: "claude", status: existingStatus, title: "검증 에이전트", busy: existingBusy },
        ...(childCreated ? [{ id: 3, project_id: 1, provider: "claude", status: "running", title: "새 Claude 채팅", busy: 1 }] : []),
      ] } });
      return;
    }
    // 창은 채팅별 주소에서 자동 서브에이전트·위임·토론을 한 번에 받는다.
    if (pathname === "/api/chats/1/subagents" || pathname === "/api/projects/1/agent-delegations") {
      await route.fulfill({ json: { delegations: [
        ...(childCreated ? [{
          id: "delegation-new", source_chat_id: 1, target_chat_id: 3, prompt: "테스트를 병렬로 수행하세요.",
          status: "sent", target_provider: "claude", target_title: "새 Claude 채팅", target_status: "running",
          target_busy: 1, updated_at: "2026-07-31 01:00:00",
        }] : []),
        {
          id: "delegation-existing", source_chat_id: 1, target_chat_id: 2, prompt: "기존 검증 작업",
          status: "sent", target_provider: "claude", target_title: "검증 에이전트", target_status: existingStatus,
          target_busy: existingBusy, updated_at: "2026-07-31 00:00:00",
        },
      ] } });
      return;
    }
    if (pathname === "/api/agent-delegations" && route.request().method() === "POST") {
      delegationRequests.push(JSON.parse(route.request().postData() || "{}"));
      childCreated = true;
      await route.fulfill({ status: 201, json: { delegation: { id: "delegation-new", target_chat_id: 3, status: "sent" } } });
      return;
    }
    if (pathname === "/api/chats/2/interrupt" && route.request().method() === "POST") {
      interruptedChats.push(2);
      existingBusy = 0;
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    if (pathname === "/api/chats/2/stop" && route.request().method() === "POST") {
      stoppedChats.push(2);
      existingStatus = "stopped";
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  await page.getByRole("button", { name: "서브 에이전트 관리" }).click();
  const manager = page.getByRole("dialog", { name: "서브 에이전트" });
  await expect(manager).toBeVisible();
  await expect(page.locator(".approval-list")).toHaveCount(0);
  await expect(manager).toContainText("검증 에이전트");
  await expect(manager).toContainText("1개 작업 중");
  await manager.getByRole("button", { name: "새 위임" }).click();
  await manager.getByRole("button", { name: "Claude", exact: true }).click();
  await manager.getByLabel("서브 에이전트 작업").fill("테스트를 병렬로 수행하세요.");
  await manager.getByRole("button", { name: "작업 시작" }).click();
  await expect(manager).toContainText("새 Claude 채팅");
  expect(delegationRequests).toHaveLength(1);
  expect(delegationRequests[0]).toMatchObject({ sourceChatId: 1, projectId: 1, provider: "claude", createNew: true });
  expect(typeof delegationRequests[0].idempotencyKey).toBe("string");

  // 클릭은 요청 전송을 기다려 주지 않는다. 배열을 곧바로 단언하면 핸들러가 아직 안 돌아 비어 있을
  // 수 있어(실제로 CI에서 stoppedChats가 빈 배열로 실패했다) 도착할 때까지 폴링한다.
  await manager.getByRole("button", { name: "채팅 #2 응답 중단" }).click();
  await expect.poll(() => interruptedChats).toEqual([2]);
  // 종료는 window.confirm으로 한 번 더 묻는다. Playwright는 dialog를 자동으로 취소하므로
  // 수락 핸들러를 걸어 두지 않으면 클릭해도 stop 요청이 나가지 않는다.
  page.once("dialog", (dialog) => void dialog.accept());
  await manager.getByRole("button", { name: "채팅 #2 터미널 종료" }).click();
  await expect.poll(() => stoppedChats).toEqual([2]);
  await expect(manager.getByRole("button", { name: "채팅 #2 터미널 시작" })).toBeVisible();
  await expect(manager.getByRole("button", { name: "채팅 #3 열기" })).toContainText("채팅 열기");
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-subagent-manager.png", fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileBox = await manager.boundingBox();
  expect(mobileBox?.width).toBe(390);
  expect(mobileBox?.height).toBeLessThan(844);
  await page.screenshot({ path: "artifacts/ui-subagent-manager-mobile.png", fullPage: true });
  approvalPending = true;
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  // 맡긴 작업의 요청은 부모 대화 안에만 보이고 목록에 겹쳐 나오지 않는다.
  await expect(page.locator(".approval-list")).toHaveCount(0);
  const delegatedApproval = page.locator(".delegated-approvals");
  await expect(delegatedApproval).toContainText("서브 에이전트 권한 요청");
  await expect(delegatedApproval).toContainText("검증 에이전트");
  await expect(delegatedApproval).toContainText("npm test");
  // 모바일에서는 프로젝트 전체 승인 사이드바가 숨겨져도 부모 대화 안의 전달 카드로 결정할 수 있다.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".approval-list")).toBeHidden();
  await expect(delegatedApproval).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "서브 에이전트 관리" }).click();
  await expect(manager).toBeVisible();
  const delegatedItem = manager.locator(".subagent-item", { hasText: "검증 에이전트" });
  await expect(delegatedItem).toContainText("권한 요청");
  await expect(delegatedItem).toContainText("이 서브 에이전트가 권한 결정을 기다리고 있습니다.");
  await expect(delegatedItem).toContainText("npm test");
  await manager.getByRole("button", { name: "서브 에이전트 관리 닫기" }).click();
  await delegatedApproval.getByRole("button", { name: "거부" }).click();
  await expect.poll(() => approvalDecisions).toEqual([{ decision: "decline" }]);
  await expect(delegatedApproval).toHaveCount(0);
  await page.getByRole("button", { name: "서브 에이전트 관리" }).click();
  await expect(manager).toBeVisible();
  await manager.getByRole("button", { name: "채팅 #3 열기" }).click();
  await expect(manager).toHaveCount(0);
  await expect(page.locator(".title-text")).toHaveText("새 Claude 채팅");
});

test("나중에 설치된 Codex를 감지해 스킬과 MCP 연동 버튼을 제공한다", async ({ page }) => {
  let linked = false;
  const installRequests: string[] = [];
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects: [] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/agent-integrations" && route.request().method() === "GET") {
      await route.fulfill({ json: { integrations: [
        { provider: "codex", cliInstalled: true, version: "codex 1.0.0", skillsInstalled: linked, mcpInstalled: linked, ready: linked },
        { provider: "claude", cliInstalled: false, version: null, skillsInstalled: false, mcpInstalled: false, ready: false },
      ] } });
      return;
    }
    if (pathname === "/api/agent-integrations/codex/install" && route.request().method() === "POST") {
      installRequests.push(pathname);
      linked = true;
      await route.fulfill({ json: { integration: { provider: "codex", ready: true }, skills: { installed: [], skipped: [], errors: [] } } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  const notice = page.locator(".agent-integration-notice");
  await expect(notice).toContainText("에이전트 연동 필요");
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-agent-integration.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-agent-integration-mobile.png", fullPage: true });
  await notice.getByRole("button", { name: "Codex 연결" }).click();
  await expect(notice).toHaveCount(0);
  expect(installRequests).toEqual(["/api/agent-integrations/codex/install"]);
});

test("도구와 GitHub는 응답 전 로딩을 표시하고 응답 후에만 빈 상태를 표시한다", async ({ page }) => {
  let releaseTools = (): void => undefined;
  let releaseGithub = (): void => undefined;
  const toolsGate = new Promise<void>((resolve) => { releaseTools = resolve; });
  const githubGate = new Promise<void>((resolve) => { releaseGithub = resolve; });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
      "/api/projects/1/git": { status: "", log: "", commits: [], remotes: "" },
      "/api/projects/1/git/changes": { changes: [] },
      "/api/projects/1/git/diff": { diff: "" },
    };
    if (pathname === "/api/tools/catalog") {
      await toolsGate;
      await route.fulfill({ json: { items: [] } });
      return;
    }
    if (pathname === "/api/projects/1/github") {
      await githubGate;
      await route.fulfill({ status: 400, json: { error: "gh 인증이 필요합니다." } });
      return;
    }
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "도구", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("도구 목록 불러오는 중");
  await expect(page.getByText("이 provider에서 표시할 항목이 없습니다.")).toHaveCount(0);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-tools-loading.png", fullPage: true });
  releaseTools();
  await expect(page.getByText("이 provider에서 표시할 항목이 없습니다.")).toBeVisible();

  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.locator(".git-tabs").getByRole("button", { name: "깃허브", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("GitHub 정보 불러오는 중");
  await expect(page.getByText("gh 인증 또는 원격 저장소가 필요합니다.")).toHaveCount(0);
  await page.screenshot({ path: "artifacts/ui-github-loading.png", fullPage: true });
  releaseGithub();
  await expect(page.getByText("gh 인증 또는 원격 저장소가 필요합니다.")).toBeVisible();
});

test("GitHub 저장소 목록에서 연결 프로젝트를 열고 미연결 저장소를 생성한다", async ({ page }) => {
  const cloneRequests: Record<string, unknown>[] = [];
  let secondProjectCreated = false;
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const projects = [
      { id: 1, name: "연결 프로젝트", path: "/workspace/connected", active: 1 },
      ...(secondProjectCreated ? [{ id: 2, name: "new-repo", path: "/workspace/example-org/new-repo", active: 1 }] : []),
    ];
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects, defaultPath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
      "/api/github/repositories": { owners: [{ login: "owner", type: "user" }, { login: "example-org", type: "organization" }], repositories: [
        { name: "connected", nameWithOwner: "owner/connected", description: "이미 연결된 저장소", isPrivate: true, projectId: 1, localPath: "/workspace/connected" },
        { name: "new-repo", nameWithOwner: "example-org/new-repo", description: "조직의 새 프로젝트", isPrivate: false, projectId: secondProjectCreated ? 2 : null, localPath: "/workspace/example-org/new-repo" },
      ] },
    };
    if (pathname === "/api/github/projects" && route.request().method() === "POST") {
      cloneRequests.push(JSON.parse(route.request().postData() || "{}"));
      secondProjectCreated = true;
      await route.fulfill({ status: 201, json: { project: { id: 2, name: "new-repo", path: "/workspace/example-org/new-repo", active: 1 }, reused: false } });
      return;
    }
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.locator(".git-tabs").getByRole("button", { name: "저장소", exact: true }).click();
  const connected = page.locator(".repository-row").filter({ hasText: "owner/connected" });
  await expect(connected).toContainText("연결됨");
  await connected.getByRole("button", { name: "채팅 열기" }).click();
  await expect(page).toHaveURL(/tab=chat/);
  await expect(page).toHaveURL(/project=1/);
  await expect(page.getByRole("heading", { name: "채팅", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.locator(".git-tabs").getByRole("button", { name: "저장소", exact: true }).click();
  await page.getByLabel("GitHub 소유자 필터").selectOption("example-org");
  await expect(page.locator(".repository-row").filter({ hasText: "owner/connected" })).toHaveCount(0);
  const unconnected = page.locator(".repository-row").filter({ hasText: "example-org/new-repo" });
  await unconnected.getByRole("button", { name: "프로젝트 생성" }).click();
  const createDialog = page.getByRole("dialog", { name: "GitHub 프로젝트 생성" });
  await expect(createDialog).toBeVisible();
  await expect(createDialog.getByLabel("프로젝트 경로")).toHaveValue("/workspace/example-org/new-repo");
  expect(await createDialog.evaluate((element) => element.parentElement?.parentElement?.tagName)).toBe("BODY");
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-github-project-popup.png", fullPage: true });
  await createDialog.getByRole("button", { name: "프로젝트 생성", exact: true }).click();
  await expect(page).toHaveURL(/tab=chat/);
  await expect(page).toHaveURL(/project=2/);
  expect(cloneRequests).toEqual([{ repository: "example-org/new-repo", destination: "/workspace/example-org/new-repo" }]);
  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.screenshot({ path: "artifacts/ui-github-repositories.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-github-repositories-mobile.png", fullPage: true });
});

test("CLI 인증은 페이지 레이아웃 밖의 독립 팝업으로 열린다", async ({ page }) => {
  let allAuthenticated = false;
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects: [], defaultPath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/cli-auth": { providers: [
        { key: "codex", provider: "codex", installed: true, authenticated: allAuthenticated, running: false, exitCode: allAuthenticated ? 0 : null },
        { key: "claude", provider: "claude", installed: true, authenticated: true, running: false, exitCode: 0 },
        { key: "github", provider: "github", installed: true, authenticated: true, running: false, exitCode: 0 },
      ] },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "CLI 인증 관리" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((element) => element.parentElement?.parentElement?.tagName)).toBe("BODY");
  await expect(dialog).toContainText("Codex");
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-cli-auth-popup.png", fullPage: true });
  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(dialog).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "닫기" })).toBeVisible();
  await page.screenshot({ path: "artifacts/ui-cli-auth-popup-mobile.png", fullPage: true });
  await page.evaluate(() => window.history.back());
  await expect(dialog).toHaveCount(0);
  const moreTrigger = page.getByRole("navigation", { name: "주요 탭" }).getByRole("button", { name: "더보기", exact: true });
  await expect(moreTrigger).toHaveAttribute("title", "CLI 인증 필요");
  await moreTrigger.click();
  const mobileMore = page.getByRole("dialog", { name: "더보기" });
  const settingsEntry = mobileMore.getByRole("button", { name: /설정/ });
  await expect(settingsEntry).toContainText("CLI 로그인 필요");
  await settingsEntry.click();
  await expect(page.getByRole("heading", { name: "설정", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /CLI 계정·인증/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  allAuthenticated = true;
  await page.reload();
  await expect(dialog).toHaveCount(0);
  await expect(moreTrigger).toHaveAttribute("title", "관리 화면 더보기");
  await moreTrigger.click();
  await expect(page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /설정/ })).toContainText("알림·계정·운영");
});

test("기존 폴더 등록에서 GitHub 저장소 생성 옵션을 함께 전송한다", async ({ page }) => {
  const projectRequests: Record<string, unknown>[] = [];
  let created = false;
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const projects = [
      { id: 1, name: "기존 프로젝트", path: "/workspace/existing", active: 1 },
      ...(created ? [{ id: 2, name: "로컬 앱", path: "/workspace/local-app", active: 1 }] : []),
    ];
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects, defaultPath: "/workspace", defaultWorkspacePath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
    };
    if (pathname === "/api/projects" && route.request().method() === "POST") {
      projectRequests.push(JSON.parse(route.request().postData() || "{}"));
      created = true;
      await route.fulfill({ status: 201, json: { project: { id: 2, name: "로컬 앱", path: "/workspace/local-app", active: 1 }, repository: { nameWithOwner: "owner/local-app" } } });
      return;
    }
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.locator(".project-bar").getByRole("button", { name: "프로젝트", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "프로젝트 생성" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((element) => element.parentElement?.parentElement?.tagName)).toBe("BODY");
  await page.evaluate(() => window.history.back());
  await expect(dialog).toHaveCount(0);
  await page.locator(".project-bar").getByRole("button", { name: "프로젝트", exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "기존 폴더", exact: true }).click();
  await dialog.getByLabel("서버의 프로젝트 절대 경로").fill("/workspace/local-app");
  await dialog.getByLabel("표시 이름").fill("로컬 앱");
  await dialog.getByLabel("GitHub 저장소 생성 및 origin 연결").check();
  await dialog.getByLabel("저장소 이름").fill("owner/local-app");
  await dialog.getByLabel("공개 범위").selectOption("private");
  await dialog.getByLabel("설명").fill("로컬에서 시작한 앱");
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-project-create.png", fullPage: true });
  await dialog.getByRole("button", { name: "기존 폴더 등록", exact: true }).click();

  expect(projectRequests).toEqual([{
    mode: "register",
    path: "/workspace/local-app",
    name: "로컬 앱",
    createGithub: true,
    repository: "owner/local-app",
    visibility: "private",
    description: "로컬에서 시작한 앱",
  }]);
  await expect(page).toHaveURL(/tab=chat/);
  await expect(page).toHaveURL(/project=2/);
});

test("워크스페이스에 새 Git 프로젝트를 만들고 공개 GitHub 원격 옵션을 전송한다", async ({ page }) => {
  const projectRequests: Record<string, unknown>[] = [];
  let created = false;
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const projects = created ? [{ id: 3, name: "스터디", path: "/workspace/study", active: 1 }] : [];
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects, defaultPath: "/home/testuser", defaultWorkspacePath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled", grok: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
    };
    if (pathname === "/api/projects" && route.request().method() === "POST") {
      projectRequests.push(JSON.parse(route.request().postData() || "{}"));
      created = true;
      await route.fulfill({ status: 201, json: { project: { id: 3, name: "스터디", path: "/workspace/study", active: 1 }, repository: { nameWithOwner: "owner/study" } } });
      return;
    }
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.locator(".project-bar").getByRole("button", { name: "프로젝트", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "프로젝트 생성" });
  await expect(dialog.getByRole("button", { name: "새 프로젝트", exact: true })).toHaveClass(/active/);
  await expect(dialog.getByLabel("워크스페이스 경로")).toHaveValue("/workspace");
  await dialog.getByLabel("프로젝트 폴더명").fill("study");
  await dialog.getByLabel("표시 이름").fill("스터디");
  await expect(dialog.getByText("생성 위치: /workspace/study")).toBeVisible();
  await dialog.getByLabel("GitHub 저장소 생성 및 origin 연결").check();
  await dialog.getByLabel("저장소 이름").fill("owner/study");
  await dialog.getByLabel("공개 범위").selectOption("public");
  await dialog.getByRole("button", { name: "새 프로젝트 생성", exact: true }).click();

  expect(projectRequests).toEqual([{
    mode: "create",
    workspacePath: "/workspace",
    directoryName: "study",
    name: "스터디",
    createGithub: true,
    repository: "owner/study",
    visibility: "public",
    description: "",
  }]);
  await expect(page).toHaveURL(/project=3/);
});

test("예약 탭에서 새 채팅과 기존 채팅의 매일 입력 일정을 만든다", async ({ page }) => {
  const requests: Record<string, unknown>[] = [];
  const schedules: Record<string, unknown>[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }, { id: "grok", label: "Grok" }] },
      "/api/projects": { projects: [{ id: 1, name: "스터디", path: "/workspace/study" }], defaultPath: "/home/testuser", defaultWorkspacePath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": {},
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/agent-accounts": { accounts: [{ id: 1, provider: "codex", label: "기본 Codex", is_default: 1 }] },
      "/api/chats": { chats: [{ id: 7, project_id: 1, provider: "claude", title: "기존 스터디 채팅", status: "stopped" }] },
    };
    if (pathname === "/api/prompt-schedules" && route.request().method() === "GET") {
      await route.fulfill({ json: { schedules } });
      return;
    }
    if (pathname === "/api/prompt-schedules" && route.request().method() === "POST") {
      const body = JSON.parse(route.request().postData() || "{}");
      requests.push(body);
      const schedule = {
        id: schedules.length + 1,
        name: body.name,
        project_id: body.projectId,
        project_name: "스터디",
        mode: body.mode,
        provider: body.provider,
        chat_id: body.chatId,
        chat_title: body.chatId ? "기존 스터디 채팅" : null,
        prompt: body.prompt,
        daily_time: body.dailyTime,
        timezone: body.timezone,
        run_date: body.runDate ?? null,
        enabled: body.enabled ? 1 : 0,
      };
      schedules.push(schedule);
      await route.fulfill({ status: 201, json: { schedule } });
      return;
    }
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "예약", exact: true }).first().click();
  await page.getByLabel("일정 이름").fill("매일 새 스터디");
  await page.getByLabel("공급자").selectOption("codex");
  await page.getByLabel("매일 시각").fill("08:30");
  await page.getByLabel("시간대").fill("Asia/Seoul");
  await page.getByLabel("입력할 문구").fill("오늘 학습 계획을 작성해줘");
  await page.getByRole("button", { name: "일정 추가", exact: true }).click();
  await expect(page.getByText("매일 새 스터디")).toBeVisible();

  await page.getByLabel("일정 이름").fill("기존 채팅 회고");
  await page.getByLabel("실행 방식").selectOption("existing_chat");
  await page.getByLabel("대상 채팅").selectOption("7");
  await page.getByLabel("매일 시각").fill("21:10");
  await page.getByLabel("시간대").fill("Asia/Seoul");
  await page.getByLabel("입력할 문구").fill("오늘 진행 상황을 회고해줘");
  await page.getByRole("button", { name: "일정 추가", exact: true }).click();

  expect(requests).toEqual([
    { name: "매일 새 스터디", projectId: 1, mode: "new_chat", provider: "codex", accountId: null, chatId: null, dailyTime: "08:30", timezone: "Asia/Seoul", runDate: null, weekdays: null, intervalMinutes: null, prompt: "오늘 학습 계획을 작성해줘", enabled: true },
    { name: "기존 채팅 회고", projectId: 1, mode: "existing_chat", provider: null, accountId: null, chatId: 7, dailyTime: "21:10", timezone: "Asia/Seoul", runDate: null, weekdays: null, intervalMinutes: null, prompt: "오늘 진행 상황을 회고해줘", enabled: true },
  ]);
  await expect(page.getByText("기존 채팅 #7 기존 스터디 채팅")).toBeVisible();

  // #99: 실행 날짜를 넣으면 그날 한 번만 실행하는 1회 예약이 되고, 목록에 날짜·1회로 표시된다.
  await page.getByLabel("일정 이름").fill("전송 확인 재점검");
  await page.getByLabel("실행 방식").selectOption("new_chat");
  await page.getByLabel("공급자").selectOption("claude");
  await page.getByLabel("반복").selectOption("once");
  await page.getByLabel("실행 날짜").fill("2026-09-18");
  await expect(page.getByText("지정한 날짜·시각에 한 번만 실행하고 자동으로 꺼집니다.", { exact: false })).toBeVisible();
  await page.getByLabel("실행 시각").fill("10:30");
  await page.getByLabel("시간대").fill("Asia/Seoul");
  await page.getByLabel("입력할 문구").fill("일주일간 전송 확인 결과를 점검해줘");
  await page.getByRole("button", { name: "일정 추가", exact: true }).click();
  expect(requests[2]).toMatchObject({ name: "전송 확인 재점검", mode: "new_chat", provider: "claude", runDate: "2026-09-18", dailyTime: "10:30" });
  await expect(page.getByText("스터디 · 2026-09-18 10:30 1회 · Asia/Seoul")).toBeVisible();
  await expect(page.getByText("스터디 · 매일 08:30 · Asia/Seoul")).toBeVisible();
  fs.mkdirSync("artifacts", { recursive: true });
  await page.locator(".schedule-layout").screenshot({ path: "artifacts/ui-schedule-run-once.png" });
});

test("채팅의 프로젝트 파일 링크는 파일 탭 미리보기로 이동하고 폴더는 한 번 클릭으로 열린다", async ({ page }) => {
  const fileRequests: string[] = [];
  const rootEntries = [
    { name: "docs", directory: true, size: 0, modifiedAt: "2026-07-31T00:00:00.000Z" },
    { name: "README.md", directory: false, size: 30, modifiedAt: "2026-07-31T00:00:00.000Z" },
    { name: "diagram.html", directory: false, size: 120, modifiedAt: "2026-07-31T00:00:00.000Z" },
    { name: "archive.zip", directory: false, size: 1024, modifiedAt: "2026-07-31T00:00:00.000Z" },
    ...["approval-service.test.ts", "attachments.test.ts", "auth-routes.test.ts", "chat-attachments.test.ts", "claude-history.test.ts", "codex-history.test.ts", "file-routes.test.ts", "history-sync-title.test.ts", "rate-limit-resume-tick.test.ts"].map((name, index) => ({
      name, directory: false, size: 1400 + index * 731, modifiedAt: "2026-07-30T12:34:00.000Z",
    })),
  ];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "codex", status: "running", title: "파일 링크 확인" }] },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/chats/1/messages": { messages: [{ id: "a1", role: "assistant", kind: "text", content: "현재 구현은 [README.md](/home/testuser/myagent/README.md:12)를 참고하세요." }], hasMore: false },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/projects/1/files") {
      const directory = url.searchParams.get("path") || "";
      fileRequests.push(directory);
      await route.fulfill({ json: directory === "docs"
        ? { path: "docs", entries: [{ name: "guide.md", directory: false, size: 20, modifiedAt: "2026-07-31T00:00:00.000Z" }] }
        : { path: "", entries: rootEntries } });
      return;
    }
    if (pathname === "/api/projects/1/files/preview") {
      const requestedPath = url.searchParams.get("path");
      await route.fulfill({ json: requestedPath === "archive.zip"
        ? { previewable: true, kind: "archive", size: 1024 }
        : requestedPath === "diagram.html"
          ? { previewable: true, kind: "html", size: 120 }
          : { previewable: true, kind: "markdown", content: "# 프로젝트 안내\n\n파일 링크로 연 미리보기입니다.", size: 30, truncated: false } });
      return;
    }
    if (pathname === "/api/projects/1/files/content/diagram.html") {
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: "<h1>구조도 미리보기</h1>" });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  await page.getByRole("link", { name: "README.md" }).click();
  // 링크는 채팅 옆에 열리고, 거기서 파일 탭으로 넓혀 본다(#301).
  await page.locator(".files-panel").getByRole("button", { name: "파일 탭에서 열기" }).click();
  await expect(page.getByRole("button", { name: "파일", exact: true }).first()).toHaveClass(/active/);
  await expect(page.locator(".file-list-head")).toBeVisible();
  await expect(page.locator(".file-row")).toHaveCount(rootEntries.length);
  await expect(page.locator(".file-preview strong")).toHaveText("README.md");
  await expect(page.locator(".file-preview-markdown h1")).toHaveText("프로젝트 안내");
  await expect(page.locator(".file-preview").getByRole("link", { name: "README.md 다운로드" })).toHaveAttribute("href", "/api/projects/1/files/download/README.md?path=README.md&chatId=1");
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-file-markdown-preview.png", fullPage: true });
  await page.getByRole("button", { name: "전체화면 보기" }).click();
  await expect(page.locator(".file-preview")).toHaveClass(/is-fullscreen/);
  const desktopFullScreen = await page.locator(".file-preview").boundingBox();
  expect(desktopFullScreen?.width).toBeGreaterThanOrEqual(1439);
  expect(desktopFullScreen?.height).toBeGreaterThanOrEqual(999);
  await page.keyboard.press("Escape");
  await expect(page.locator(".file-preview")).not.toHaveClass(/is-fullscreen/);
  await page.getByRole("button", { name: "파일 미리보기: diagram.html" }).click();
  await expect(page.locator(".file-preview-frame")).toHaveAttribute("sandbox", "");
  await expect(page.frameLocator(".file-preview-frame").getByRole("heading", { name: "구조도 미리보기" })).toBeVisible();
  await page.getByRole("button", { name: "전체화면 보기" }).click();
  await expect(page.locator(".file-preview")).toHaveClass(/is-fullscreen/);
  const htmlFullScreen = await page.locator(".file-preview-frame").boundingBox();
  expect(htmlFullScreen?.width).toBeGreaterThan(1300);
  expect(htmlFullScreen?.height).toBeGreaterThan(850);
  await page.getByRole("button", { name: "전체화면 종료" }).click();
  await expect(page.locator(".file-preview")).not.toHaveClass(/is-fullscreen/);
  await page.getByRole("button", { name: "파일 미리보기: archive.zip" }).click();
  await expect(page.locator(".file-preview")).toContainText("압축파일입니다.");
  await page.getByRole("button", { name: "폴더 열기: docs" }).click();
  await expect(page.getByRole("button", { name: "/ docs" })).toBeVisible();
  await expect(page.getByText("guide.md", { exact: true })).toBeVisible();
  expect(fileRequests).toContain("");
  expect(fileRequests).toContain("docs");
  await page.getByRole("button", { name: "맨 위 폴더", exact: true }).click();
  await expect(page.locator(".file-preview")).toHaveCount(0);
  await expect(page.locator(".file-row")).toHaveCount(rootEntries.length);
  await page.goBack();
  await expect(page.getByRole("button", { name: "/ docs" })).toBeVisible();
  await expect(page.getByText("guide.md", { exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.locator(".file-preview")).toContainText("압축파일입니다.");
  await page.goForward();
  await expect(page.getByRole("button", { name: "/ docs" })).toBeVisible();
  await page.goForward();
  await expect(page.locator(".file-preview")).toHaveCount(0);
  await expect(page.locator(".file-row")).toHaveCount(rootEntries.length);
  await page.screenshot({ path: "artifacts/ui-file-preview.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "파일 미리보기: README.md" }).click();
  const mobilePreview = page.locator(".file-preview");
  await expect(mobilePreview).toBeVisible();
  const previewBox = await mobilePreview.boundingBox();
  expect(previewBox?.y).toBeLessThanOrEqual(1);
  expect(previewBox?.height).toBeGreaterThan(700);
  await page.screenshot({ path: "artifacts/ui-file-preview-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "전체화면 보기" }).click();
  await expect(mobilePreview).toHaveClass(/is-fullscreen/);
  const mobileFullScreen = await mobilePreview.boundingBox();
  expect(mobileFullScreen?.y).toBeLessThanOrEqual(1);
  expect(mobileFullScreen?.height).toBeGreaterThanOrEqual(843);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "미리보기 닫기" }).click();
});

test("PR diff는 상세 진입 시 자동으로 불러오고 파일별로 나눠 보여준다", async ({ page }) => {
  const diffRequests: string[] = [];
  const prDiff = [
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1 +1 @@",
    "-const oldValue: string = \"".concat("very-long-content-".repeat(30), "\";"),
    "+const newValue: string = \"".concat("very-long-content-".repeat(30), "\";"),
    "diff --git a/b.ts b/b.ts",
    "index 333..444 100644",
    "--- a/b.ts",
    "+++ b/b.ts",
    "@@ -1 +1 @@",
    "-old b",
    "+new b",
  ].join("\n");
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
      "/api/projects/1/git": { status: "", log: "", commits: [], remotes: "" },
      "/api/projects/1/git/changes": { changes: [] },
      "/api/projects/1/github": { repository: { url: "https://github.com/x/y", nameWithOwner: "x/y" }, issues: [], pullRequests: [{ number: 1, title: "테스트 PR", state: "OPEN", headRefName: "feat", baseRefName: "main", updatedAt: "2026-07-11T00:00:00.000Z" }], runs: [] },
      "/api/projects/1/github/pr/1": { pullRequest: { number: 1, title: "테스트 PR", state: "OPEN", headRefName: "feat", baseRefName: "main", body: "설명" } },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/projects/1/github/pr/1/diff") {
      diffRequests.push(pathname);
      await route.fulfill({ json: { diff: prDiff, hiddenFiles: 2 } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.locator(".git-tabs").getByRole("button", { name: "깃허브", exact: true }).click();
  await expect(page.getByText("이슈 기록 없음", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "PR", exact: true }).click();
  await page.getByText("#1 테스트 PR").click();
  await expect(page.getByRole("heading", { name: "#1 테스트 PR" })).toBeVisible();
  // PR 상세를 열면 별도 버튼 없이 diff를 한 번 자동으로 읽는다.
  await expect(page.locator(".github-pr-diff .diff-file")).toHaveCount(2);
  await expect(page.locator(".github-pr-diff").getByText("민감한 파일 2개의 변경은 표시하지 않습니다.")).toBeVisible();
  expect(diffRequests).toHaveLength(1);
  // 두 파일이 섞인 diff가 로컬 Diff 탭·커밋 상세와 같은 방식으로 파일별 접이식 섹션으로 나뉘어야 한다.
  await expect(page.locator(".github-pr-diff .diff-file")).toHaveCount(2);
  await expect(page.locator(".github-pr-diff .diff-file-path").nth(0)).toHaveText("a.ts");
  await expect(page.locator(".github-pr-diff .diff-file-path").nth(1)).toHaveText("b.ts");
  await expect(page.getByText("2개 파일", { exact: true })).toBeVisible();
  // 대형 PR의 모든 줄을 동시에 만들지 않고, 펼친 파일의 diff만 지연 렌더링한다.
  await expect(page.locator(".github-pr-diff .diff-body")).toHaveCount(0);
  await page.locator(".github-pr-diff .diff-file-toggle").first().click();
  await expect(page.locator(".github-pr-diff .diff-body")).toHaveCount(1);
  await expect(page.locator(".github-pr-diff .diff-token").first()).toBeVisible();
  expect(await page.locator(".github-pr-diff .diff-row-add .diff-token").evaluateAll((tokens) => new Set(tokens.map((token) => getComputedStyle(token).color)).size)).toBeGreaterThan(1);
  await page.locator(".github-pr-diff").getByRole("button", { name: "분할", exact: true }).click();
  await expect(page.locator(".github-pr-diff .diff-body-split")).toHaveCount(1);
  await expect(page.locator(".github-pr-diff .diff-body-split .diff-token").first()).toBeVisible();
  await expect(page.locator(".github-pr-diff .diff-num.remove").first()).toHaveText("1");
  await expect(page.locator(".github-pr-diff .diff-num.add").first()).toHaveText("1");
  expect(await page.locator(".github-pr-diff .diff-body-split .diff-code").evaluateAll((cells) => cells.every((cell) => cell.scrollWidth <= cell.clientWidth + 1))).toBe(true);
  expect(await page.locator(".github-pr-diff .diff-body-split .diff-text").evaluateAll((texts) => texts.every((text) => {
    const cell = text.parentElement;
    if (!cell) return false;
    const boundary = cell.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(text);
    return [...range.getClientRects()].every((rect) => rect.left >= boundary.left - 1 && rect.right <= boundary.right + 1);
  }))).toBe(true);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-pr-diff-split.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await page.locator(".github-pr-diff .diff-body-split").first().evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-pr-diff-split-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator(".github-pr-diff").getByRole("button", { name: "통합", exact: true }).click();
  await expect(page.locator(".github-pr-diff .diff-body-unified")).toHaveCount(1);
  await page.locator(".github-pr-diff .diff-file-toggle").first().click();
  await expect(page.locator(".github-pr-diff .diff-body")).toHaveCount(0);
  await page.screenshot({ path: "artifacts/ui-pr-diff.png", fullPage: true });
});

test("PR 병합 실패 시 버튼이 '처리 중…'을 거쳐 오류 메시지를 보여주고 다시 눌러진다", async ({ page }) => {
  // 실사용 재현: gh pr merge가 충돌로 실패해도 예전엔 콘솔에만 조용히 남고 화면엔 아무 표시가 없었다.
  const mergeErrorMessage = "Command failed: gh pr merge 1 --squash --delete-branch\nX Pull request #1 is not mergeable: the merge commit cannot be cleanly created.";
  let releaseMergeResponse: () => void = () => undefined;
  const holdMergeResponse = new Promise<void>((resolve) => { releaseMergeResponse = resolve; });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
      "/api/projects/1/git": { status: "", log: "", commits: [], remotes: "" },
      "/api/projects/1/git/changes": { changes: [] },
      "/api/projects/1/github": { repository: { url: "https://github.com/x/y", nameWithOwner: "x/y" }, issues: [], pullRequests: [{ number: 1, title: "테스트 PR", state: "OPEN", headRefName: "feat", baseRefName: "main", updatedAt: "2026-07-11T00:00:00.000Z" }], runs: [] },
      "/api/projects/1/github/pr/1": { pullRequest: { number: 1, title: "테스트 PR", state: "OPEN", headRefName: "feat", baseRefName: "main", body: "설명" } },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/projects/1/github/pr/1/merge" && route.request().method() === "POST") {
      // 시간 지연에 기대면 느린 CI에서 pending 상태 관찰과 오류 응답이 경쟁한다. 테스트가 확인을
      // 마칠 때까지 응답을 명시적으로 보류해 중복 클릭 방지 상태를 결정적으로 검증한다.
      await holdMergeResponse;
      await route.fulfill({ status: 400, json: { error: mergeErrorMessage } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.locator(".git-tabs").getByRole("button", { name: "깃허브", exact: true }).click();
  await page.getByRole("button", { name: "PR", exact: true }).click();
  await page.getByText("#1 테스트 PR").click();
  await expect(page.getByRole("heading", { name: "#1 테스트 PR" })).toBeVisible();

  page.once("dialog", (dialog) => void dialog.accept());
  const mergeButton = page.getByRole("button", { name: "PR 병합" });
  await mergeButton.click();
  await expect(page.getByRole("button", { name: "처리 중…" })).toBeDisabled();
  releaseMergeResponse();
  // 실패해도 화면에 원인이 그대로 보여야 하고(예전엔 콘솔에만 조용히 남았음), 버튼도 다시 눌러져야 한다.
  await expect(page.getByText(mergeErrorMessage, { exact: false })).toBeVisible();
  await expect(mergeButton).toBeVisible();
  await expect(mergeButton).toBeEnabled();
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-pr-merge-error.png" });
});

test("대시보드에서 사용량 카드마다 조회 원본을 볼 수 있다", async ({ page }) => {
  // direct 조회와 PTY 폴백 중 실제 수집에 쓰인 원본을 카드에서 확인할 수 있어야 한다.
  const snapshotRequests: string[] = [];
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }, { id: "claude", label: "Claude", usageWindowId: "session", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
      "/api/usage": { usage: [{ provider: "claude", account_id: 5, account_label: "회사", monitor_status: "ready", data_status: "fresh", used_percent: 3, remaining_percent: 97, reset_at: "Jul 18", details_json: null }, { provider: "claude", account_id: 2, monitor_status: "ready", data_status: "fresh", used_percent: 29, remaining_percent: 71, reset_at: "Jul 18", keepalive_sent_at: "2026-08-11T03:40:00.000Z", keepalive_reason: "claude_session_missing", details_json: JSON.stringify({ windows: [{ id: "weekly_all", label: "Current week (all models)", usedPercent: 29, remainingPercent: 71, resetAt: "Jul 18" }] }) }] },
      "/api/usage/claude/snapshot": { snapshot: { text: "Current week (all models): 29% used\n(세션 창 없음 — 실제 CLI 화면)", capturedAt: "2026-07-12T03:00:29.697Z" } },
    };
    if (pathname in responses) {
      if (pathname === "/api/usage/claude/snapshot") snapshotRequests.push(new URL(route.request().url()).search);
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect(page.getByText("세션 유지 단답", { exact: false })).toContainText("Claude 세션 창 없음");
  await expect(page.getByText("세션 유지 단답", { exact: false })).toContainText("마지막 전송");
  await expect(page.getByText("사용량 조회 원본")).toHaveCount(0);
  await page.getByRole("button", { name: /사용량 메뉴/ }).nth(1).click();
  await page.getByRole("button", { name: "조회 원본" }).click();
  // 계정이 여러 개여도 누른 계정의 카드에만 그 계정의 원본이 열린다(#221).
  expect(snapshotRequests).toEqual(["?accountId=2"]);
  await expect(page.getByText("사용량 조회 원본")).toHaveCount(1);
  await expect(page.locator(".usage-snapshot-text")).toContainText("세션 창 없음");
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-usage-snapshot.png" });
  await page.getByRole("button", { name: "닫기" }).click();
  await expect(page.getByText("사용량 조회 원본")).toHaveCount(0);
});

test("대시보드에서 Codex 초기화권을 확인 후 사용하고 채팅은 터미널 종료 경로를 사용한다", async ({ page }) => {
  const terminalStops: string[] = [];
  const processKills: string[] = [];
  const providerUpdates: string[] = [];
  const resetCreditRedemptions: Array<{ path: string; accountId: number }> = [];
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => { dialogs.push(dialog.message()); await dialog.accept(); });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false, supportsCliUpdate: true }] },
      "/api/providers/capabilities": { providers: [] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/chats": { chats: [] },
      "/api/usage": { usage: [{ provider: "codex", account_id: 1, monitor_status: "ready", data_status: "fresh", last_checked_at: "2026-08-11T01:30:00.000Z", details_json: JSON.stringify({ windows: [{ id: "weekly", label: "Weekly limit", usedPercent: 1, remainingPercent: 99, resetAt: "17:37 on 18 Aug" }], rateLimitResetCredits: { availableCount: 1, expiresAt: "2026-08-12T17:28:18.000Z" } }) }] },
      "/api/system": { latest: { cpuPercent: 1, memory: { total: 100, available: 50 }, disks: [], processes: [{ pid: 1234, name: "codex", cpu: 2, memory: 1024, chat: { chatId: 9, provider: "codex", title: "초기화권 표시", projectId: 1, projectName: "샘플 프로젝트" }, group: { kind: "chat", key: "chat:9", label: "샘플 프로젝트 · 초기화권 표시" } }] } },
      "/api/runtime": { codex: "0.146.0", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    if (pathname === "/api/chats/9/stop" && route.request().method() === "POST") {
      terminalStops.push(pathname);
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    if (pathname === "/api/usage/codex/reset-credit/redeem" && route.request().method() === "POST") {
      resetCreditRedemptions.push({ path: pathname, accountId: route.request().postDataJSON().accountId });
      await route.fulfill({ json: { outcome: "reset", credits: { availableCount: 0, expiresAt: null } } });
      return;
    }
    if (pathname === "/api/providers/codex/update" && route.request().method() === "POST") {
      providerUpdates.push(pathname);
      await route.fulfill({ json: { status: "completed", provider: "codex", previousVersion: "0.146.0", currentVersion: "0.153.4", restartedMonitorCount: 1, warnings: [] } });
      return;
    }
    if (pathname.includes("/system/processes/") && route.request().method() === "POST") {
      processKills.push(pathname);
      await route.fulfill({ json: { accepted: true } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await expect(page.getByText("초기화권", { exact: true })).toBeVisible();
  await expect(page.locator(".usage-reset-credits")).toContainText("1개");
  await expect(page.locator(".usage-reset-credits span")).toHaveText("기한 08월 13일 02:28");
  await page.getByRole("button", { name: "사용하기" }).click();
  await expect.poll(() => resetCreditRedemptions).toEqual([{ path: "/api/usage/codex/reset-credit/redeem", accountId: 1 }]);
  expect(dialogs.some((message) => message.includes("초기화권 1개를 사용해 현재 Codex 사용량을 초기화할까요?") && message.includes("되돌릴 수 없습니다"))).toBe(true);
  await page.getByRole("button", { name: "업데이트" }).click();
  await expect.poll(() => providerUpdates).toEqual(["/api/providers/codex/update"]);
  // 카나리 없이 바로 실행되며(#199), 확인창은 실행 중인 채팅을 끊지 않는다고 알리고 결과에 버전 변화를 보여 준다.
  expect(dialogs.some((message) => message.includes("실행 중인 채팅은 끊지 않습니다"))).toBe(true);
  await expect.poll(() => dialogs.some((message) => message.includes("0.146.0 → 0.153.4"))).toBe(true);
  await expect(page.getByRole("button", { name: "묶음 종료" })).toHaveCount(0);
  await page.getByRole("button", { name: "터미널 종료" }).click();
  await expect.poll(() => terminalStops).toEqual(["/api/chats/9/stop"]);
  expect(processKills).toHaveLength(0);
});

test("채팅과 GitHub 탭에서 채팅별 브랜치와 worktree를 전환한다", async ({ page }) => {
  const branchRequests: Record<string, unknown>[] = [];
  const worktreeChatRequests: Record<string, unknown>[] = [];
  const diffRequests: string[] = [];
  let workspace = {
    chatId: 11,
    branch: "main",
    path: "/workspace/sample",
    mode: "shared",
    dirty: false,
    canSwitch: true,
    branches: [
      { name: "main", remote: false, checkedOutPath: "/workspace/sample" },
      { name: "feature/existing", remote: false, checkedOutPath: null },
    ],
    worktrees: [{ path: "/workspace/agent-worktree", branch: "feature/agent", main: false, appManaged: false, assignedChatId: null }],
  };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "codex", status: "stopped", title: "브랜치 작업", git_branch: workspace.branch, worktree_path: workspace.mode === "worktree" ? workspace.path : null }] },
      "/api/chats/11/messages": { messages: [], hasMore: false },
      "/api/chats/12/messages": { messages: [], hasMore: false },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/models/codex": { options: { provider: "codex", models: [], efforts: [] } },
      "/api/projects/1/git": { status: `## ${workspace.branch}`, commits: [], remotes: "" },
      "/api/projects/1/git/changes": { changes: [{ path: "src/selected.ts", indexStatus: " ", worktreeStatus: "M" }, { path: "src/deleted.ts", indexStatus: " ", worktreeStatus: "D" }] },
      "/api/projects/1/git/workspaces": { workspaces: [{ path: "/workspace/sample", branch: "main", main: true, appManaged: false, assignedChatId: null }, ...workspace.worktrees] },
      "/api/projects/1/github/repositories": { repositories: [], organizations: [] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
    };
    if (pathname === "/api/projects/1/git/workspace") {
      await route.fulfill({ json: workspace });
      return;
    }
    if (pathname === "/api/chats/worktree" && route.request().method() === "POST") {
      worktreeChatRequests.push(JSON.parse(route.request().postData() || "{}"));
      await route.fulfill({ status: 201, json: { chat: { id: 12, project_id: 1, provider: "codex", status: "stopped", title: "feature/agent 작업", git_branch: "feature/agent", worktree_path: "/workspace/agent-worktree", workspace_validation_status: "needs_review", workspace_validation_json: JSON.stringify({ issues: ["profile_not_pinned"], files: [{ name: "AGENTS.md", sourcePresent: true, workspacePresent: false }] }) } } });
      return;
    }
    if (pathname === "/api/projects/1/git/branch" && route.request().method() === "POST") {
      const body = JSON.parse(route.request().postData() || "{}");
      branchRequests.push(body);
      workspace = { ...workspace, branch: String(body.branch), mode: body.mode, path: body.mode === "worktree" ? "/data/git-worktrees/1/11" : "/workspace/sample" };
      await route.fulfill({ json: workspace });
      return;
    }
    if (pathname === "/api/projects/1/git/diff") {
      diffRequests.push(url.search);
      const deletedDiff = url.searchParams.getAll("file").includes("src/deleted.ts") ? "\ndiff --git a/src/deleted.ts b/src/deleted.ts\n--- a/src/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-deleted change" : "";
      await route.fulfill({ json: { diff: `diff --git a/src/selected.ts b/src/selected.ts\n--- a/src/selected.ts\n+++ b/src/selected.ts\n@@ -1 +1 @@\n-old\n+selected change${deletedDiff}` } });
      return;
    }
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  // 채팅이 하나도 없는 worktree도 묶음으로 남아야 한다. 채팅 목록만으로 묶음을 만들면 워크트리가
  // 지워진 것인지 채팅만 없는 것인지 화면에서 구분할 수 없다.
  const emptyGroup = page.locator(".chat-list .chat-group").filter({ hasText: "feature/agent 워크트리" });
  await expect(emptyGroup.locator(".chat-group-count")).toHaveText("0");
  await expect(emptyGroup.locator(".chat-group-empty")).toBeVisible();
  await emptyGroup.getByRole("button", { name: "+ Codex" }).click();
  // 브랜치만 넘기면 앱 관리 경로에 새 worktree를 만들려 하므로, 기존 폴더 경로를 함께 보내야 한다.
  expect(worktreeChatRequests).toEqual([{ projectId: 1, provider: "codex", accountId: null, branch: "feature/agent", worktreePath: "/workspace/agent-worktree", create: false, title: "feature/agent 작업" }]);
  await expect(page.getByText(/AGENTS\.md 파일이 이 작업공간에 없어/)).toBeVisible();
  await page.locator(".chat-list .chat-item").filter({ hasText: "브랜치 작업" }).click();
  const chatControl = page.locator(".chat-detail .git-branch-control");
  await expect(page.locator(".workspace .git-branch-control")).toHaveCount(0);
  await expect(chatControl.locator(".git-branch-trigger code")).toHaveText("main");
  expect(await chatControl.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThan(45);
  await chatControl.getByRole("button", { name: "Git 작업공간 변경" }).click();
  const desktopEditor = chatControl.locator(".git-branch-editor");
  await expect(desktopEditor).toBeVisible();
  const desktopEditorBox = await desktopEditor.boundingBox();
  expect(desktopEditorBox).not.toBeNull();
  expect(desktopEditorBox!.x).toBeGreaterThanOrEqual(0);
  expect(desktopEditorBox!.x + desktopEditorBox!.width).toBeLessThanOrEqual(1440);
  await chatControl.getByLabel("Git 브랜치 선택").selectOption("feature/existing");
  await chatControl.getByRole("button", { name: "전용", exact: true }).click();
  await chatControl.getByRole("button", { name: "전환", exact: true }).click();
  await expect.poll(() => branchRequests).toEqual([{ chatId: 11, branch: "feature/existing", create: false, mode: "worktree" }]);
  await expect(chatControl.getByText("전용", { exact: true })).toBeVisible();
  // 전환이 끝나 편집 창이 닫힌 뒤의 높이를 잰다.
  await expect(desktopEditor).toHaveCount(0);
  expect(await chatControl.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThan(45);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/ui-chat-branch-compact.png", fullPage: true });

  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.locator(".git-tabs").getByRole("button", { name: "로컬", exact: true }).click();
  const gitControl = page.locator(".git-page > .git-branch-control");
  await expect(gitControl.locator(".git-branch-trigger code")).toHaveText("feature/existing");
  await expect(page.getByRole("heading", { name: "최근 커밋" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "파일 diff" })).toBeVisible();
  await expect(page.getByText("변경 파일을 선택하면", { exact: false })).toBeVisible();
  expect(diffRequests).toHaveLength(0);
  await page.getByRole("checkbox", { name: /^selected\.ts/ }).check();
  await expect(page.getByRole("heading", { name: "선택 파일 diff (1)" })).toBeVisible();
  await expect(page.getByText("selected change", { exact: false })).toBeVisible();
  expect(diffRequests).toHaveLength(1);
  expect(new URLSearchParams(diffRequests[0]).getAll("file")).toEqual(["src/selected.ts"]);
  await page.getByRole("checkbox", { name: /^deleted\.ts/ }).check();
  await expect(page.getByRole("heading", { name: "선택 파일 diff (2)" })).toBeVisible();
  await expect(page.getByText("deleted change", { exact: false })).toBeVisible();
  expect(diffRequests).toHaveLength(2);
  expect(new URLSearchParams(diffRequests[1]).getAll("file")).toEqual(["src/selected.ts", "src/deleted.ts"]);
  await expect(page.getByRole("button", { name: "브랜치 변경" })).toHaveCount(0);
  expect(await gitControl.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await gitControl.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await page.locator(".git-main").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  // GitHub 화면은 확인 전용이라 실제 브랜치 변경 메뉴를 열지 않고 현재 작업공간만 표시한다.
  await expect(gitControl.getByRole("button", { name: "Git 작업공간 변경" })).toHaveCount(0);
  await page.screenshot({ path: "artifacts/ui-chat-git-worktree.png", fullPage: true });
});

test("지침 편집기와 도구 상세를 데스크톱·모바일에서 렌더링한다", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }], defaultPath: "/workspace" },
      "/api/chats": { chats: [] },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "0.2.0", claude: "1.0.0" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/agent-accounts": { accounts: [], usageScope: "default" },
      "/api/instructions/catalog": { project: ["AGENTS.md", "CLAUDE.md"], global: ["codex/AGENTS.md"] },
      "/api/instructions": { content: "# 프로젝트 지침\n\n- 변경 전 화면을 직접 확인합니다.\n- 검증 후 작업 기록을 남깁니다.\n" },
      "/api/tools/catalog": { items: [
        { id: "claude:skills:ui-review", provider: "claude", kind: "skills", label: "UI Review", name: "ui-review", description: "화면의 정보 위계와 반응형 동작을 검토합니다.", source: "project", scope: "project", status: "active", details: { path: "skills/ui-review/SKILL.md" } },
      ] },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "지침", exact: true }).click();
  await expect(page.getByRole("heading", { name: "지침", exact: true })).toBeVisible();
  await expect(page.locator(".code-editor")).toContainText("변경 전 화면을 직접 확인합니다.");
  await page.screenshot({ path: "artifacts/ui-instructions.png", fullPage: true });

  await page.getByRole("button", { name: "도구", exact: true }).click();
  await page.locator(".segmented").getByRole("button", { name: "Skills", exact: true }).click();
  await expect(page.getByRole("heading", { name: "UI Review" })).toBeVisible();
  await page.screenshot({ path: "artifacts/ui-tools-detail.png", fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "UI Review" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-tools-detail-mobile.png", fullPage: true });
  await page.getByRole("navigation", { name: "주요 탭" }).getByRole("button", { name: "더보기", exact: true }).click();
  await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /지침/ }).click();
  await expect(page.locator(".code-editor")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-instructions-mobile.png", fullPage: true });
});

test("로그인 화면을 데스크톱·모바일에서 렌더링한다", async ({ page }) => {
  await page.route("**/api/auth/me", (route) => route.fulfill({ status: 401, json: { error: "로그인이 필요합니다." } }));
  await page.route("**/api/auth/setup-status", (route) => route.fulfill({ json: { setupRequired: false } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "web-agent-manager" })).toBeVisible();
  await expect(page.getByLabel("아이디")).toBeVisible();
  await page.screenshot({ path: "artifacts/ui-login.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/ui-login-mobile.png", fullPage: true });
});

test("사용 중 API가 401이면 새로고침 없이 로그인 화면으로 전환한다", async ({ page }) => {
  let failureStatus: number | null = null;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (failureStatus && pathname === "/api/system") {
      await route.fulfill({ status: failureStatus, json: { error: failureStatus === 401 ? "로그인이 필요합니다." : "권한이 없습니다." } });
      return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "expired-user", role: "admin", access_scope: "standard" }, csrfToken: "expired-csrf" },
      "/api/auth/setup-status": { setupRequired: false },
      "/api/providers": { providers: [] },
      "/api/providers/capabilities": { providers: [] },
      "/api/projects": { projects: [], defaultPath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": {},
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/security/deployment": { issues: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();

  failureStatus = 403;
  const forbiddenResponse = page.waitForResponse((response) => response.url().includes("/api/system") && response.status() === 403);
  await page.getByRole("button", { name: "새로고침", exact: true }).click();
  await forbiddenResponse;
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();

  failureStatus = 401;
  const unauthorizedResponse = page.waitForResponse((response) => response.url().includes("/api/system") && response.status() === 401);
  await page.getByRole("button", { name: "새로고침", exact: true }).click();
  await unauthorizedResponse;
  await expect(page.getByLabel("아이디", { exact: true })).toBeVisible();
  await expect(page.locator(".app-shell")).toHaveCount(0);
});

test("실시간 연결이 끊기고 세션이 만료됐으면 즉시 로그인 화면으로 전환한다", async ({ page }) => {
  let authenticated = true;
  let disconnectSocket = (): void => {};
  await page.routeWebSocket("**/ws", (socket) => {
    disconnectSocket = () => socket.close({ code: 1001, reason: "test disconnect" });
  });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/auth/me" && !authenticated) {
      await route.fulfill({ status: 401, json: { error: "로그인이 필요합니다." } });
      return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "expired-user", role: "admin", access_scope: "standard" }, csrfToken: "expired-csrf" },
      "/api/auth/setup-status": { setupRequired: false },
      "/api/providers": { providers: [] },
      "/api/providers/capabilities": { providers: [] },
      "/api/projects": { projects: [], defaultPath: "/workspace" },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": {},
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/security/deployment": { issues: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  authenticated = false;
  disconnectSocket();
  await expect(page.getByLabel("아이디", { exact: true })).toBeVisible();
  await expect(page.locator(".app-shell")).toHaveCount(0);
});

test("연속 기록 갱신은 채팅 요청 하나로 합치고 전체 대시보드를 다시 읽지 않는다", async ({ page }) => {
  let sendSocket: ((message: string) => void) | null = null;
  let chatListRequests = 0;
  let systemRequests = 0;
  await page.routeWebSocket("**/ws", (socket) => { sendSocket = (message) => socket.send(message); });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    if (pathname === "/api/chats" && url.searchParams.has("projectId")) chatListRequests += 1;
    if (pathname === "/api/system") systemRequests += 1;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "cpu-test", role: "admin", access_scope: "standard" }, csrfToken: "cpu-csrf" },
      "/api/providers": { providers: [] },
      "/api/providers/capabilities": { providers: [] },
      "/api/projects": { projects: [{ id: 1, name: "CPU 테스트", path: "/workspace" }], defaultPath: "/workspace" },
      "/api/chats": { chats: [] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": {},
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/security/deployment": { issues: [] },
      "/api/projects/1/session-backups": { backups: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  await expect.poll(() => sendSocket !== null).toBe(true);
  await page.waitForTimeout(400);
  chatListRequests = 0;
  systemRequests = 0;
  for (let index = 0; index < 12; index += 1) {
    sendSocket!(JSON.stringify({ type: "history_updated", payload: { chatId: 999 } }));
  }
  await page.waitForTimeout(700);

  expect(chatListRequests).toBe(1);
  expect(systemRequests).toBe(0);
});

test("사용량 카드의 수집기 재시작 버튼이 direct 수집 재시작을 요청한다", async ({ page }) => {
  const restartRequests: string[] = [];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/usage/codex/restart" && route.request().method() === "POST") {
      restartRequests.push(pathname);
      await route.fulfill({ status: 202, json: { accepted: true, restartedMonitorCount: 1 } });
      return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "five_hour", supportsSessionRename: true, supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [{ provider: "codex", account_id: 1, monitor_status: "ready", data_status: "fresh", used_percent: 0, remaining_percent: 100, reset_at: "20:00", last_checked_at: "2026-09-10T06:00:59.146Z", details_json: JSON.stringify({ windows: [
        { id: "weekly", label: "Weekly limit", usedPercent: 0, remainingPercent: 100, resetAt: "15:00 on 17 Sep" },
        { id: "five_hour", label: "5h limit", usedPercent: 0, remainingPercent: 100, resetAt: "20:00" },
      ] }) }] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled" },
      "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [] },
      "/api/prompt-schedules": { schedules: [] },
    };
    if (pathname in responses) {
      await route.fulfill({ json: responses[pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "대시보드", exact: true })).toBeVisible();
  const card = page.locator(".usage-card").first();
  // 다시 조회와 별개로 있어야 한다 — 캐시·폴백까지 함께 초기화하는 동작과 구분된다.
  await card.getByRole("button", { name: /사용량 메뉴/ }).click();
  await expect(card.getByRole("button", { name: "지금 다시 조회" })).toBeVisible();
  const restartButton = card.getByRole("button", { name: "수집기 재시작" });
  await restartButton.click();
  await expect.poll(() => restartRequests).toEqual(["/api/usage/codex/restart"]);
});

test("Codex 훅 승인 카드는 세션 허용 없이 1회 허용·거부만 보여준다", async ({ page }) => {
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }, { id: "claude", label: "Claude", usageWindowId: "session", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/chats": { chats: [
        { id: 5, project_id: 1, provider: "codex", status: "running", title: "Codex 승인 채팅", busy: 1 },
        { id: 6, project_id: 1, provider: "claude", status: "running", title: "Claude 승인 채팅", busy: 1 },
      ] },
      "/api/approvals": { approvals: [
        { id: "codex-hook", chat_id: 5, provider: "codex", status: "pending", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "touch /tmp/wam-perm-test.txt", description: null } }) },
        { id: "claude-hook", chat_id: 6, provider: "claude", status: "pending", request_type: "permission", request_payload: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" } }) },
      ] },
      "/api/chats/5/messages": { messages: [], hasMore: false },
      "/api/chats/6/messages": { messages: [], hasMore: false },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/?chat=5");
  // 지금 보는 채팅의 요청은 대화 안에, 다른 채팅의 요청은 '답변 필요' 창에 보인다(#297).
  await expect(page.locator(".inline-approvals")).toBeVisible();
  await page.locator(".header-attention").click();
  const list = page.locator(".attention-panel");
  await expect(list).toBeVisible();
  const codexCard = page.locator(".inline-approvals").locator(".approval-card, article, li, div").filter({ hasText: "touch /tmp/wam-perm-test.txt" }).last();
  const claudeCard = list.locator(".approval-card, article, li, div").filter({ hasText: "npm test" }).last();
  await expect(codexCard.getByRole("button", { name: "1회 허용" })).toBeVisible();
  await expect(codexCard.getByRole("button", { name: "거부" })).toBeVisible();
  await expect(codexCard.getByRole("button", { name: "세션 허용" })).toHaveCount(0);
  await expect(claudeCard.getByRole("button", { name: "세션 허용" })).toBeVisible();
  fs.mkdirSync("artifacts", { recursive: true });
  await list.screenshot({ path: "artifacts/ui-codex-permission-card.png" });
});

test("채팅 목록 맨 위에서 프로젝트와 상관없이 실행 중인 채팅을 보고 다른 프로젝트 채팅으로 바로 이동한다", async ({ page }) => {
  const openedMessages: number[] = [];
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const chatA = { id: 11, project_id: 1, provider: "claude", status: "running", busy: 1, title: "알파 작업", git_branch: null };
    const chatB = { id: 22, project_id: 2, provider: "codex", status: "running", busy: 0, title: "베타 배포", git_branch: null };
    if (pathname === "/api/chats" && url.searchParams.get("scope") === "active") {
      await route.fulfill({ json: { chats: [{ ...chatB, project_name: "베타 프로젝트" }, { ...chatA, project_name: "알파 프로젝트" }] } });
      return;
    }
    if (pathname === "/api/chats") {
      await route.fulfill({ json: { chats: url.searchParams.get("projectId") === "2" ? [chatB] : [chatA] } });
      return;
    }
    if (pathname === "/api/chats/22") { await route.fulfill({ json: { chat: chatB } }); return; }
    const messages = /^\/api\/chats\/(\d+)\/messages$/.exec(pathname);
    if (messages) { openedMessages.push(Number(messages[1])); await route.fulfill({ json: { messages: [], hasMore: false } }); return; }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat", last_project_id: 1, last_chat_id: 11 }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly" }, { id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "알파 프로젝트", path: "/work/alpha" }, { id: 2, name: "베타 프로젝트", path: "/work/beta" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": {},
      "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [{ id: "beta-approval", chat_id: 22, provider: "codex", status: "pending", request_type: "permission", request_payload: "{}" }] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/?chat=11");
  const group = page.locator(".chat-list .active-chats-group");
  // 급한 순서로 묶고, 행마다 프로젝트 이름과 상태를 보여준다(#130).
  const attention = group.getByRole("button", { name: /^.?\s*답변 필요\s*1$/ });
  const betaItem = group.locator(".active-chats-section", { hasText: "답변 필요" }).getByRole("button", { name: /베타 배포/ });
  // 승인 요청은 현재 프로젝트가 아니어도 전역 승인 목록으로 표시한다.
  await expect(betaItem).toContainText("베타 프로젝트 · 권한 요청");
  await expect(group.locator(".active-chats-section", { hasText: "작업 중" }).getByRole("button", { name: /알파 작업.*작업중/ })).toBeVisible();
  fs.mkdirSync("artifacts", { recursive: true });
  await page.locator(".chat-list").screenshot({ path: "artifacts/ui-active-chats-desktop.png" });
  // 접어도 확인이 필요한 채팅 수는 헤더에 남는다.
  await attention.click();
  await expect(attention).toContainText("1");
  await expect(betaItem).toHaveCount(0);
  await attention.click();

  await betaItem.click();
  await expect(page).toHaveURL(/chat=22/);
  await expect.poll(() => openedMessages).toContain(22);
  await expect(page.locator(".workspace-head h2")).toContainText("베타 배포");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  const mobileGroup = page.locator(".mobile-chat-menu .active-chats-group");
  await expect(mobileGroup.locator(".active-chats-section", { hasText: "작업 중" }).getByRole("button", { name: /알파 작업/ })).toBeVisible();
  await page.locator(".mobile-chat-menu").screenshot({ path: "artifacts/ui-active-chats-mobile.png" });
});

test("다른 프로젝트 채팅을 연 뒤 채팅이 갱신돼도 옛 프로젝트의 갱신된 채팅으로 화면이 이동하지 않는다", async ({ page }) => {
  let socket: { send: (message: string) => void } | null = null;
  await page.routeWebSocket("**/ws", (ws) => { socket = ws; });
  let loadCoreCount = 0;
  let projectChatRequests = 0;
  const savedSessions: Record<string, unknown>[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const chatA = { id: 11, project_id: 1, provider: "claude", status: "running", busy: 0, title: "알파 작업", git_branch: null };
    const chatB = { id: 22, project_id: 2, provider: "codex", status: "running", busy: 1, title: "베타 배포", git_branch: null };
    if (pathname === "/api/chats" && url.searchParams.get("scope") === "active") {
      await route.fulfill({ json: { chats: [{ ...chatB, project_name: "베타 프로젝트" }, { ...chatA, project_name: "알파 프로젝트" }] } });
      return;
    }
    if (pathname === "/api/chats") {
      if (url.searchParams.get("projectId") === "2") projectChatRequests += 1;
      await route.fulfill({ json: { chats: url.searchParams.get("projectId") === "2" ? [chatB] : [chatA] } });
      return;
    }
    if (pathname === "/api/chats/22") { await route.fulfill({ json: { chat: chatB } }); return; }
    if (pathname === "/api/chats/11") { await route.fulfill({ json: { chat: chatA } }); return; }
    if (/^\/api\/chats\/\d+\/messages$/.test(pathname)) { await route.fulfill({ json: { messages: [], hasMore: false } }); return; }
    if (pathname === "/api/auth/last-session") {
      const body = JSON.parse(route.request().postData() || "{}");
      savedSessions.push(body);
      await route.fulfill({ json: { lastProjectId: body.projectId, lastChatId: body.chatId } });
      return;
    }
    if (pathname === "/api/approvals") loadCoreCount += 1;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat", last_project_id: 1, last_chat_id: 11 }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly" }, { id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "알파 프로젝트", path: "/work/alpha" }, { id: 2, name: "베타 프로젝트", path: "/work/beta" }] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/?chat=11");
  await page.locator(".chat-list .active-chats-group").getByRole("button", { name: /베타 배포/ }).click();
  await expect(page.locator(".workspace-head h2")).toContainText("베타 배포");
  await expect(page).toHaveURL(/chat=22/);

  // 옛 프로젝트(알파) 채팅의 기록 갱신은 현재 프로젝트 목록만 다시 읽고 선택은 유지한다.
  const before = projectChatRequests;
  const beforeCore = loadCoreCount;
  socket!.send(JSON.stringify({ type: "history_updated", payload: { chatId: 11 } }));
  await expect.poll(() => projectChatRequests).toBeGreaterThan(before);
  expect(loadCoreCount).toBe(beforeCore);
  await page.waitForTimeout(800);
  await expect(page.locator(".workspace-head h2")).toContainText("베타 배포");
  await expect(page).toHaveURL(/chat=22/);
  await expect(page.locator(".chat-list .chat-group .chat-item.active")).toContainText("베타 배포");
  // 실행 중 패널로 연 채팅도 새로고침 시 돌아오도록 마지막 세션으로 저장한다.
  await expect.poll(() => savedSessions.at(-1)).toEqual({ projectId: 2, chatId: 22 });
});

test("응답의 코드 블록 복사 버튼은 명령을 끝 줄바꿈 없이 그대로 복사한다", async ({ page }) => {
  // 실제 클립보드 권한 대신 writeText를 가로채 무엇이 복사됐는지 확인한다.
  await page.addInitScript(() => {
    (window as any).__copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as any).__copied.push(text); } } });
  });
  await page.routeWebSocket("**/ws", () => undefined);
  const content = "아래 명령으로 배포하세요.\n\n```bash\n! cd /home/ubuntu/myagent && npm run build\n! kill $(cat /home/ubuntu/myagent/data/supervisor/server.pid)\n```\n\n인라인 `npm test`에는 버튼이 없습니다.";
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat", last_project_id: 1, last_chat_id: 5 }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "myagent", path: "/work/myagent" }] },
      "/api/chats": { chats: [{ id: 5, project_id: 1, provider: "claude", status: "running", busy: 0, title: "배포 안내" }] },
      "/api/chats/5/messages": { messages: [{ id: "a1", role: "assistant", kind: "text", content }], hasMore: false },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.goto("/?chat=5");
  const block = page.locator(".message .code-block");
  await expect(block).toHaveCount(1);
  const copyButton = block.getByRole("button", { name: "코드 복사" });
  await copyButton.click();
  await expect(block.getByRole("button", { name: "복사됨" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__copied)).toEqual(["! cd /home/ubuntu/myagent && npm run build\n! kill $(cat /home/ubuntu/myagent/data/supervisor/server.pid)"]);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.locator(".message.assistant").screenshot({ path: "artifacts/ui-code-copy-desktop.png" });
  // 잠시 뒤 원래 라벨로 돌아온다.
  await expect(copyButton).toBeVisible({ timeout: 3000 });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(copyButton).toBeVisible();
  await page.locator(".message.assistant").screenshot({ path: "artifacts/ui-code-copy-mobile.png" });
});

test("대시보드 런타임 카드에 Hook·JSONL 진단 경로를 표시하지 않고, 사용량 보조 동작은 ⋯ 메뉴에 모은다", async ({ page }) => {
  await page.routeWebSocket("**/ws", () => undefined);
  let restartCount = 0;
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/usage/antigravity/restart" && route.request().method() === "POST") {
      restartCount += 1;
      await route.fulfill({ json: { ok: true } });
      return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat", last_project_id: 1 }, csrfToken: "ui-test" },
      "/api/providers": {
        providers: [{ id: "antigravity", label: "Antigravity", usageWindowId: "session", supportsCliUpdate: true }],
        capabilities: [{ provider: "codex", structuredSession: false, evidencePriority: ["hook", "jsonl"] }],
      },
      "/api/projects": { projects: [{ id: 1, name: "myagent", path: "/work/myagent" }] },
      "/api/chats": { chats: [] },
      "/api/usage": {
        usage: [{
          provider: "antigravity",
          account_id: 1,
          data_status: "fresh",
          monitor_status: "ready",
          last_checked_at: "2026-12-21T01:00:00.000Z",
          windows: [{ id: "session", label: "5시간", usedPercent: 54, resetAt: "2026-12-21T04:00:00.000Z" }],
        }],
      },
      "/api/system": { latest: { cpuPercent: 12.3, memory: { total: 100, available: 60 }, disks: [], processes: [] } },
      "/api/runtime": { codex: "codex-cli 0.179.0", antigravity: "1.6.1" },
      "/api/token-usage": { summary: {}, rows: [] },
      "/api/slack": { enabled: false },
      "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  await page.getByRole("button", { name: "대시보드" }).first().click();
  await expect(page.locator(".usage-card")).toHaveCount(1);
  await expect(page.getByText(/Hook·JSONL|TUI 폴백/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "수집기 재시작" })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  await page.getByRole("button", { name: "Antigravity 사용량 메뉴" }).click();
  await expect(page.getByRole("button", { name: "조회 원본" })).toBeVisible();
  await page.getByRole("button", { name: "수집기 재시작" }).click();
  await expect.poll(() => restartCount).toBe(1);
});

test("상세 정보의 브랜치는 접두어까지 1줄로 보이고, 세로 태블릿(768px)에서는 좌측 채팅 목록을 접고 펼칠 수 있다", async ({ page }) => {
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", chat_view_mode: "chat", last_project_id: 1, last_chat_id: 5 }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "antigravity", label: "Antigravity", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "myagent", path: "/work/myagent" }] },
      "/api/chats": { chats: [{ id: 5, project_id: 1, provider: "antigravity", status: "running", busy: 0, title: "브랜치 테스트", git_branch: "chore/worktree-cleanup" }] },
      "/api/chats/5/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "안녕하세요." }], hasMore: false },
      "/api/projects/1/git/workspace": { path: "/work/myagent", branch: "chore/worktree-cleanup", mode: "shared", canSwitch: true, branches: [{ name: "chore/worktree-cleanup", remote: false }], worktrees: [] },
      "/api/projects/1/git/workspaces": { workspaces: [] },
      "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {} },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/?chat=5");
  await expect(page.locator(".chat-list .chat-item .provider.antigravity")).toHaveText("AGY");
  await expect(page.locator(".chat-list .chat-item .provider.antigravity")).toHaveAttribute("title", "Antigravity");
  await page.getByRole("button", { name: "새 채팅", exact: true }).click();
  await expect(page.locator(".new-chat-menu").getByRole("button", { name: "Antigravity" })).toHaveAttribute("title", "새 Antigravity 채팅");
  await page.keyboard.press("Escape");
  await expect(page.locator(".git-branch-trigger")).toBeVisible();
  const desktopBranch = await page.evaluate(() => {
    const trigger = document.querySelector(".git-branch-trigger")!;
    const prefix = trigger.querySelector(".git-branch-prefix")!;
    return {
      height: Math.round(trigger.getBoundingClientRect().height),
      prefixDisplay: getComputedStyle(prefix).display,
    };
  });
  expect(desktopBranch.prefixDisplay).toBe("inline");
  expect(desktopBranch.height).toBeLessThanOrEqual(40);

  await page.setViewportSize({ width: 768, height: 1024 });
  const toggle = page.locator(".tablet-sidebar-toggle");
  await expect(toggle).toBeVisible();
  const before = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    sidebarVisible: getComputedStyle(document.querySelector(".chat-list")!).display !== "none",
    workspaceWidth: Math.round(document.querySelector(".workspace")!.getBoundingClientRect().width),
  }));
  expect(before.overflowX).toBe(0);
  expect(before.sidebarVisible).toBe(true);
  expect(before.workspaceWidth).toBeLessThan(560);

  await toggle.click();
  const after = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    sidebarVisible: getComputedStyle(document.querySelector(".chat-list")!).display !== "none",
    workspaceWidth: Math.round(document.querySelector(".workspace")!.getBoundingClientRect().width),
  }));
  expect(after.overflowX).toBe(0);
  expect(after.sidebarVisible).toBe(false);
  expect(after.workspaceWidth).toBeGreaterThanOrEqual(700);

  // 모바일에서는 태블릿 토글을 숨긴다.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileState = await page.evaluate(() => ({
    tabletToggleDisplay: getComputedStyle(document.querySelector(".tablet-sidebar-toggle")!).display,
  }));
  expect(mobileState.tabletToggleDisplay).toBe("none");
});
