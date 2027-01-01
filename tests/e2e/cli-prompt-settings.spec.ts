import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

// Codex 0.157.1 실측 업데이트 안내 화면을 카드 요약으로 쓴다(#173).
const UPDATE_SUMMARY = fs.readFileSync(path.join(process.cwd(), "tests/fixtures/update/codex-0.157.1.txt"), "utf8").trim();

// 설정·승인 API를 실제 응답 모양으로 흉내 내고, 저장·결정 요청을 기록한다.
async function mockApi(page: Page) {
  const saved: unknown[] = [];
  const decisions: unknown[] = [];
  // approvalWaitMinutes는 이전 버전의 컴퓨터가 주지 않는 값이다.
  let settings: Record<string, boolean | number | undefined> = { autoUpdate: false, autoTrust: true, autoApprove: false, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false };
  let pending = true;
  await page.routeWebSocket("**/ws", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/admin/cli-prompt-settings" && request.method() === "PUT") {
      saved.push(request.postDataJSON());
      settings = request.postDataJSON();
      return route.fulfill({ json: settings });
    }
    if (pathname === "/api/admin/cli-prompt-settings") return route.fulfill({ json: settings });
    if (pathname === "/api/approvals") {
      return route.fulfill({ json: { approvals: pending ? [{
        id: "update-approval", chat_id: 1254, chat_title: "새 Codex 채팅", chat_project_id: 1, chat_origin: "delegation",
        provider: "codex", status: "pending", request_type: "cli_update", delegation_source_chat_id: 1070,
        request_payload: JSON.stringify({ summary: UPDATE_SUMMARY }),
      }] : [] } });
    }
    if (pathname === "/api/approvals/update-approval/decision" && request.method() === "POST") {
      decisions.push(request.postDataJSON());
      pending = false;
      return route.fulfill({ json: { ok: true } });
    }
    if (pathname === "/api/auth/sessions") return route.fulfill({ json: { sessions: [], hasMore: false } });
    if (pathname === "/api/auth/mfa") return route.fulfill({ json: { enabled: false, recoveryCodesRemaining: 0 } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin", access_scope: "standard" }, csrfToken: "ui-test", temporary: false },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "weekly", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "resume", path: "/workspace/resume" }] },
      "/api/chats": { chats: [{ id: 1070, project_id: 1, provider: "codex", status: "running", title: "매일마다 사람인·잡코리아·원티드를 조회해서 이력서를 새로 만들고", busy: 0 }] },
      "/api/chats/1070/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "하위 작업을 위임했습니다." }], hasMore: false },
      "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [] },
      "/api/models/codex": { options: { provider: "codex", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      "/api/admin/slack-settings": { botTokenConfigured: false, channelId: null }, "/api/admin/ntfy-settings": { topic: null, serverUrl: "https://ntfy.sh" },
      "/api/admin/idle-chat-settings": { enabled: true, timeoutHours: 24 }, "/api/admin/full-backups": { backups: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  return { saved, decisions, elsewhere: (changed: Partial<typeof settings>): void => { settings = { ...settings, ...changed }; } };
}

// 설정 화면의 권한 요청 및 시작 화면 카드를 연다.
async function openCard(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "더보기", exact: true }).click();
  await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /설정/ }).click();
  await page.getByRole("navigation", { name: "설정 항목" }).getByRole("button", { name: /권한 요청 및 시작 화면/ }).click();
  return page.locator("article.card", { hasText: "권한 요청 및 시작 화면" });
}

test("다른 기기에서 끈 자동 허용을 오래 열어 둔 화면이 다시 켜지 않는다 (#394)", async ({ page }) => {
  const { saved, elsewhere } = await mockApi(page);
  elsewhere({ browserAuto: true, browserSites: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const card = await openCard(page);
  const pay = card.getByLabel("AI 브라우저에서 결제까지 자동 허용"); await expect(pay).toBeChecked();
  elsewhere({ browserAuto: false, browserSites: false });
  await card.getByLabel(/CLI의 새 버전 안내가 뜨면/).check();
  await card.getByRole("button", { name: "저장", exact: true }).click();
  await expect(card.getByText("저장했습니다.", { exact: true })).toBeVisible();
  expect(saved).toEqual([{ autoUpdate: true, autoTrust: true, autoApprove: false, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, changed: ["autoUpdate"] }]);
  await expect(pay).not.toBeChecked();
});

test("권한 요청의 답을 기다리는 시간을 고르고, 이 값을 주지 않는 이전 버전의 컴퓨터에는 보이지 않는다 (#432)", async ({ page }) => {
  const { saved, elsewhere } = await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect((await openCard(page)).getByLabel("권한 요청의 답을 기다리는 시간")).toHaveCount(0);
  elsewhere({ approvalWaitMinutes: 45 });
  const card = await openCard(page); const wait = card.getByLabel("권한 요청의 답을 기다리는 시간");
  await expect(wait).toHaveValue("45");
  // 옆의 입력 칸처럼 손가락으로 누를 만한 높이다.
  expect((await wait.boundingBox())!.height).toBeGreaterThanOrEqual(36);
  await wait.selectOption("180");
  await card.getByRole("button", { name: "저장", exact: true }).click();
  await expect(card.getByText("저장했습니다.", { exact: true })).toBeVisible();
  expect(saved.at(-1)).toMatchObject({ approvalWaitMinutes: 180, changed: ["approvalWaitMinutes"] });
  await card.screenshot({ path: "artifacts/432-approval-wait-setting.png" });
});

test("저장의 답을 받지 못한 뒤 자동 허용을 다시 끄고 저장하면 꺼진다 (#394)", async ({ page }) => {
  const { saved, elsewhere } = await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const card = await openCard(page); const save = card.getByRole("button", { name: "저장", exact: true });
  const pay = card.getByLabel("AI 브라우저에서 결제까지 자동 허용"); await expect(pay).not.toBeChecked();
  // 서버는 켰지만 답이 끊긴다.
  await page.route("**/api/admin/cli-prompt-settings", (route) => { if (route.request().method() !== "PUT") return route.fallback(); elsewhere({ browserAuto: true }); return route.abort(); });
  await pay.check(); await save.click(); await expect(save).toBeEnabled(); await expect(card.getByText("저장했습니다.", { exact: true })).toHaveCount(0);
  await page.unroute("**/api/admin/cli-prompt-settings"); await pay.uncheck(); await save.click();
  await expect(card.getByText("저장했습니다.", { exact: true })).toBeVisible(); expect(saved.at(-1)).toMatchObject({ browserAuto: false, changed: ["browserAuto"] }); await expect(pay).not.toBeChecked();
});

test("설정 카드가 저장된 정책을 보여주고 체크한 값을 그대로 저장한다", async ({ page }) => {
  const { saved } = await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const card = await openCard(page);
  const update = card.getByLabel(/CLI의 새 버전 안내가 뜨면/);
  const trust = card.getByLabel(/작업 폴더 신뢰 확인에 자동으로/);
  const approve = card.getByLabel("권한 요청 자동 승인");
  const outside = card.getByLabel("작업 폴더 밖의 파일도 항상 허용");
  await expect(outside).not.toBeChecked();
  await expect(approve).not.toBeChecked();
  await expect(update).not.toBeChecked();
  await expect(trust).toBeChecked();
  await approve.check();

  await trust.uncheck();
  await card.getByRole("button", { name: "저장", exact: true }).click();
  await expect(card.getByText("저장했습니다.", { exact: true })).toBeVisible();
  expect(saved).toEqual([{ autoUpdate: false, autoTrust: false, autoApprove: true, askOutside: true, browserAuto: false, browserSites: false, phoneAuto: false, changed: ["autoTrust", "autoApprove"] }]);
  await card.screenshot({ path: "artifacts/ui-cli-prompt-settings-mobile.png" });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await card.screenshot({ path: "artifacts/ui-cli-prompt-settings-desktop.png" });
  await approve.uncheck();
  await outside.check();
  const pay = card.getByLabel("AI 브라우저에서 결제까지 자동 허용");
  await expect(pay).not.toBeChecked();
  await pay.check();
  const sites = card.getByLabel("AI 브라우저에서 사이트 조작 자동 허용"); await expect(sites).not.toBeChecked(); await sites.check();
  await card.getByLabel("AI 휴대폰 조작에서 결제까지 자동 허용").check();
  await update.check();
  await trust.check();
  await card.getByRole("button", { name: "저장", exact: true }).click();
  await expect.poll(() => saved.at(-1)).toEqual({ autoUpdate: true, autoTrust: true, autoApprove: false, askOutside: false, browserAuto: true, browserSites: true, phoneAuto: true, changed: ["autoUpdate", "autoTrust", "autoApprove", "askOutside", "browserAuto", "browserSites", "phoneAuto"] });
});

test("업데이트 안내 카드는 업데이트·건너뛰기 두 버튼을 보여주고 건너뛰기를 거부로 전달한다", async ({ page }) => {
  const { decisions } = await mockApi(page);
  await page.goto("/?chat=1070");
  await expect(page.getByText("Update available · 0.157.1 → 0.158.0").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "업데이트 (백그라운드)" }).first()).toBeVisible();
  await page.screenshot({ path: "artifacts/ui-cli-update-approval.png", fullPage: true });
  await page.getByRole("button", { name: "건너뛰기", exact: true }).first().click();
  await expect.poll(() => decisions).toEqual([expect.objectContaining({ decision: "decline" })]);
});
