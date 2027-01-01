import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// 채팅 옆 터미널(#313): 배치, 크기 맞춤, 입력 전달, 승인, 닫기 확인, 휴대폰의 뒤로가기를 가짜 출력으로 확인한다.
type Json = Record<string, any>;
const shell = (number: number, command: string | null = ""): Json => ({ id: `s${number}`, number, cwd: `/workspace/shop-admin/packages/very-long-package-name-${number}`, command, direct: false });
const EMPTY = { chatId: 1, shells: [], approval: null };
const LINES = ["$ npm test", "\x1b[32m✓\x1b[0m 주문 목록을 보여준다", "\x1b[31m✗ 결제 취소 뒤 재고를 되돌린다\x1b[0m", "  expected 5, received 4", "$ "].join("\r\n");
const APPROVAL = { id: "a1", chatId: 1, kind: "run", number: 1, command: "ssh", input: "docker compose logs --tail 200 payment-service | grep -i 'refund failed' ⏎" };

async function open(page: Page, width: number, height: number, state: Json = EMPTY) {
  const log = { sent: [] as Json[], calls: [] as string[], socket: null as WebSocketRoute | null, state };
  const push = (next: Json): void => { log.state = next; log.socket?.send(JSON.stringify({ type: "shell_state", payload: next })); };
  await page.setViewportSize({ width, height });
  await page.routeWebSocket("**/ws**", (socket) => {
    log.socket = socket;
    socket.onMessage((text) => {
      const message = JSON.parse(String(text)) as Json;
      if (!String(message.type).startsWith("shell_")) return;
      log.sent.push(message);
      if (message.type === "shell_view") socket.send(JSON.stringify({ type: "shell_output", payload: { shellId: message.shellId, data: LINES, cols: message.cols, rows: message.rows } }));
    });
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/chats/1/shells")) {
      const method = request.method();
      if (method !== "GET") log.calls.push(`${method} ${pathname.split("/").slice(4).join("/")}${request.postData() ? ` ${request.postDataJSON().decision}` : ""}`);
      if (pathname.endsWith("/approval")) log.state = { ...log.state, approval: null };
      else if (method === "POST") log.state = { ...log.state, shells: [...log.state.shells, shell(log.state.shells.length + 1)] };
      else if (method === "DELETE") log.state = { ...log.state, shells: log.state.shells.filter((item: Json) => item.id !== pathname.split("/").pop()) };
      return route.fulfill({ json: { shells: log.state } });
    }
    const responses: Json = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
      "/api/projects": { projects: [{ id: 1, name: "shop-admin", path: "/workspace/shop-admin" }] },
      "/api/chats": { chats: Array.from({ length: 24 }, (_, index) => ({ id: index + 1, project_id: 1, provider: "claude", status: "running", title: `관리자 주문 화면 고치기 ${index + 1}` })) },
      "/api/chats/1/messages": { messages: Array.from({ length: 30 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? "assistant" : "user", kind: "text", content: `주문 화면 확인 ${index + 1}`, createdAt: "2026-12-28T00:00:00.000Z" })), hasMore: false, queuedPrompts: [] },
      "/api/chats/1/browser": { browser: { projectId: 1, running: false, url: "", site: "", signedIn: false, tabs: [], paused: false, agentChatId: null, approval: null, dialog: null, notice: null } },
      "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?tab=chat&project=1&chat=1");
  await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible();
  return { log, push };
}
const toggle = (page: Page) => page.getByRole("button", { name: "명령 터미널", exact: true });
const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
// 터미널 화면이 패널 안에 모두 들어왔는지 본다.
const overflow = (page: Page): Promise<number> => page.evaluate(() => { const host = document.querySelector(".shell-screen .terminal-host")!; return Math.max(host.scrollWidth - host.clientWidth, host.scrollHeight - host.clientHeight); });

test("채팅 옆에 열어 명령을 치고, 입력창에 확인해 달라는 글을 넣는다", async ({ page }) => {
  const { log } = await open(page, 1440, 900);
  await toggle(page).click();
  const panel = page.getByRole("complementary", { name: "터미널" });
  await panel.getByRole("button", { name: "터미널 열기" }).click();
  await expect(panel.locator(".xterm-rows")).toContainText("결제 취소 뒤 재고를 되돌린다");
  const view = log.sent.find((item) => item.type === "shell_view")!;
  expect(view.cols).toBeGreaterThan(50); expect(view.cols).toBeLessThan(120); expect(view.rows).toBeGreaterThan(20);
  expect(await overflow(page)).toBeLessThanOrEqual(0); expect(await sideways(page)).toBe(0);

  await panel.locator(".xterm").click();
  await page.keyboard.type("ls"); await page.keyboard.press("Enter");
  await expect.poll(() => log.sent.filter((item) => item.type === "shell_input").map((item) => item.data).join("")).toBe("ls\r");
  expect(log.sent.some((item) => String(item.type).startsWith("terminal_"))).toBe(false);

  await page.setViewportSize({ width: 1700, height: 700 });
  await expect.poll(() => log.sent.filter((item) => item.type === "shell_resize").at(-1)?.cols ?? 0).toBeGreaterThan(view.cols);

  await panel.getByRole("button", { name: "새 터미널" }).click();
  await expect(panel.getByRole("button", { name: "터미널 2", exact: true })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: "AI에게 보여주기" }).click();
  await expect(page.locator(".composer textarea")).toHaveValue(/WAM 터미널 2번 화면을 확인해 줘/);
  await page.screenshot({ path: "artifacts/chat-shells-pc.png" });

  // 브라우저와 같은 자리를 쓰므로 하나를 열면 다른 하나는 접힌다. 접어도 터미널은 닫지 않는다.
  await page.getByRole("button", { name: "브라우저", exact: true }).click();
  await expect(panel).toBeHidden(); expect(log.sent.at(-1)!.type).toBe("shell_leave");
  expect(log.calls).toEqual(["POST ", "POST "].map((item) => `${item}shells`));
});

test("실행 중인 터미널은 물어본 뒤에만 닫는다", async ({ page }) => {
  const { log } = await open(page, 1440, 900, { ...EMPTY, shells: [shell(1), shell(2, "vite")] });
  await toggle(page).click();
  const asked: string[] = []; let accept = false;
  page.on("dialog", (dialog) => { asked.push(dialog.message()); void (accept ? dialog.accept() : dialog.dismiss()); });
  const close = page.getByRole("button", { name: "터미널 2 닫기" });
  await close.click(); await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain("vite 실행 중"); expect(log.calls).toEqual([]);
  accept = true; await expect(close).toBeEnabled(); await close.click(); await expect(close).toBeHidden();
  await page.getByRole("button", { name: "터미널 1 닫기" }).click();
  await expect(page.getByRole("button", { name: "터미널 열기" })).toBeVisible();
  expect(asked).toHaveLength(2); expect(log.calls).toEqual(["DELETE shells/s2", "DELETE shells/s1"]);
});

for (const chosen of [true, false]) test(`다른 곳에서 터미널이 생기거나 닫혀도 보던 탭을 그대로 둔다 (${chosen ? "고른 탭" : "고르지 않은 탭"}, #381)`, async ({ page }) => {
  const { log, push } = await open(page, 1440, 900, { ...EMPTY, shells: [shell(1), shell(2)] });
  await toggle(page).click();
  const seen = page.getByRole("button", { name: chosen ? "터미널 1" : "터미널 2", exact: true });
  if (chosen) await seen.click();
  await expect(seen).toHaveAttribute("aria-pressed", "true"); await expect(page.locator(".shell-screen .xterm-rows")).toContainText("expected 5");
  await expect.poll(() => log.sent.at(-1)?.type).not.toBe("shell_leave"); const before = log.sent.length;
  for (let turn = 0; turn < 3; turn += 1) {
    push({ ...EMPTY, shells: [shell(1), shell(2), shell(3)] }); await expect(page.getByRole("button", { name: "터미널 3", exact: true })).toBeVisible(); await expect(seen).toHaveAttribute("aria-pressed", "true");
    push({ ...EMPTY, shells: [shell(1), shell(2)] }); await expect(page.getByRole("button", { name: "터미널 3", exact: true })).toHaveCount(0); await expect(seen).toHaveAttribute("aria-pressed", "true");
  }
  // 화면을 떠났다가 다시 청하지도 않는다.
  expect(log.sent.slice(before).map((item) => item.type).filter((type) => type !== "shell_resize")).toEqual([]);
  // 보던 탭이 닫히면 남은 탭을 보인다.
  push({ ...EMPTY, shells: [shell(chosen ? 2 : 1)] }); await expect(page.getByRole("button", { name: chosen ? "터미널 2" : "터미널 1", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("AI가 넣으려는 글을 패널을 열지 않아도 보고 정한다", async ({ page }) => {
  const { log, push } = await open(page, 1440, 900, { ...EMPTY, shells: [shell(1, "ssh")] });
  push({ ...log.state, approval: APPROVAL });
  const card = page.locator(".browser-request");
  await expect(card).toContainText("docker compose logs --tail 200"); await expect(card).toContainText("ssh 실행 중"); await expect(card).toContainText("넣고 바로 실행");
  await card.getByRole("button", { name: "한 번 허용" }).click();
  await expect(card).toBeHidden(); expect(log.calls).toEqual(["POST shells/approval once"]);
});

test("요청이 여럿이면 답한 자리에 바로 뜬 다음 명령을 함께 눌러 허용하지 않는다 (#363)", async ({ page }) => {
  const { log, push } = await open(page, 1440, 900, { ...EMPTY, shells: [shell(1, "ssh")] });
  push({ ...log.state, approval: APPROVAL }); const card = page.locator(".browser-request"); const allow = card.getByRole("button", { name: "한 번 허용" });
  // 첫 카드는 바로 누를 수 있고, 바뀐 카드는 잠시 뒤에 누를 수 있다.
  await expect(card).toContainText("payment-service"); await expect(allow).toBeEnabled({ timeout: 300 });
  push({ ...log.state, approval: { ...APPROVAL, id: "a2", input: "rm -rf build ⏎" } }); await expect(card).toContainText("rm -rf build");
  expect(await allow.isDisabled()).toBe(true); expect(log.calls).toEqual([]);
  await expect(allow).toBeEnabled(); await allow.click(); await expect(card).toBeHidden(); expect(log.calls).toEqual(["POST shells/approval once"]);
});

test("휴대폰에서는 메뉴에서 전체 화면으로 열고 뒤로가기로 접는다", async ({ page }) => {
  const { log, push } = await open(page, 390, 844, { ...EMPTY, shells: [shell(1), shell(2), shell(3)] });
  await page.getByRole("button", { name: "채팅 메뉴" }).click();
  await page.getByRole("button", { name: "명령 터미널 열기" }).click();
  const panel = page.getByRole("dialog", { name: "터미널" });
  await expect(panel.locator(".xterm-rows")).toContainText("expected 5");
  expect(await overflow(page)).toBeLessThanOrEqual(0); expect(await sideways(page)).toBe(0);
  await panel.getByRole("button", { name: "^C" }).click();
  await expect.poll(() => log.sent.find((item) => item.type === "shell_input")?.data).toBe("\x03");
  await page.screenshot({ path: "artifacts/chat-shells-phone.png" });
  await page.goBack();
  await expect(panel).toBeHidden(); await expect(page.getByText("주문 화면 확인 30", { exact: true })).toBeVisible();
  push({ ...log.state, approval: APPROVAL });
  await expect(page.locator(".browser-request")).toBeVisible();
  await page.screenshot({ path: "artifacts/chat-shells-phone-approval.png" });
  expect(await sideways(page)).toBe(0);
});
