import { expect, test, type CDPSession, type Page } from "@playwright/test";

// 채팅 하나가 열린 화면을 띄우고, 입력창에서 전송된 메시지 본문을 모아 돌려준다.
async function openChatComposer(page: Page): Promise<string[]> {
  const sent: string[] = [];
  await page.addInitScript(() => {
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onclose?: () => void;
      constructor() { setTimeout(() => this.onopen?.(), 0); }
      addEventListener(): void {}
      removeEventListener(): void {}
      send(): void {}
      close(): void { this.onclose?.(); }
    }
    Object.defineProperty(window, "WebSocket", { value: FakeWebSocket });
  });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session", supportsPermissionMode: true }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/home/testuser/myagent" }] },
      "/api/usage": { usage: [] },
      "/api/system": { latest: null },
      "/api/runtime": { codex: "disabled", claude: "disabled" },
      "/api/slack": { enabled: false },
      "/api/ntfy": { enabled: false },
      "/api/approvals": { approvals: [] },
      "/api/projects/1/session-backups": { backups: [] },
      "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "한글 입력", busy: 0 }] },
      "/api/chats/1/messages": { messages: [], hasMore: false },
    };
    if (pathname === "/api/chats/1/messages" && route.request().method() === "POST") {
      sent.push(JSON.parse(route.request().postData() || "{}").text);
      await route.fulfill({ status: 202, json: { accepted: true } });
      return;
    }
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });
  await page.goto("/");
  await page.getByRole("navigation").getByRole("button", { name: "채팅", exact: true }).click();
  await expect(page.locator(".composer textarea")).toBeVisible();
  return sent;
}

const CTRL_ENTER = { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 2 } as const;

// 크롬 한글 IME처럼 마지막 글자를 조합 중인 상태에서 Ctrl+Enter keydown이 조합 확정보다 먼저 오게 한다.
// repeatAfterCommit은 크롬이 확정 직후 같은 키의 keydown을 한 번 더 보내는 경우를 흉내 낸다.
async function ctrlEnterWhileComposing(cdp: CDPSession, composing: string, repeatAfterCommit: boolean): Promise<void> {
  await cdp.send("Input.imeSetComposition", { text: composing, selectionStart: composing.length, selectionEnd: composing.length });
  await cdp.send("Input.dispatchKeyEvent", CTRL_ENTER);
  await cdp.send("Input.insertText", { text: composing });
  if (repeatAfterCommit) await cdp.send("Input.dispatchKeyEvent", CTRL_ENTER);
  await cdp.send("Input.dispatchKeyEvent", { ...CTRL_ENTER, type: "keyUp" });
}

test("한글 조합 중 Ctrl+Enter는 마지막 글자를 포함해 한 번만 전송하고 입력창에 글자를 남기지 않는다 (#191)", async ({ page }) => {
  const sent = await openChatComposer(page);
  const composer = page.locator(".composer textarea");
  const cdp = await page.context().newCDPSession(page);
  // 시뮬레이션이 실제 IME 순서(조합 중 keydown → compositionend)를 따르는지 함께 기록해 검증한다.
  await composer.evaluate((element) => {
    const log: string[] = [];
    (window as any).__imeLog = log;
    element.addEventListener("keydown", (event) => {
      const keyboard = event as KeyboardEvent;
      log.push(`keydown:${keyboard.key}:${keyboard.isComposing}`);
    });
    element.addEventListener("compositionend", () => log.push("compositionend"));
  });

  // 확정 뒤 keydown이 한 번 더 오는 경우
  await composer.fill("확인좀 해봐");
  await ctrlEnterWhileComposing(cdp, "라", true);
  await expect.poll(() => sent).toEqual(["확인좀 해봐라"]);
  await expect(composer).toHaveValue("");
  expect(await page.evaluate(() => (window as any).__imeLog.slice(0, 2))).toEqual(["keydown:Enter:true", "compositionend"]);

  // 확정 뒤 keydown이 다시 오지 않는 경우에도 한 번 눌러 전송된다.
  await composer.fill("다시 보내");
  await ctrlEnterWhileComposing(cdp, "기", false);
  await expect.poll(() => sent).toEqual(["확인좀 해봐라", "다시 보내기"]);
  await expect(composer).toHaveValue("");

  // 조합 없는 일반 Ctrl+Enter 전송은 그대로 동작한다.
  await composer.fill("일반 전송");
  await composer.press("Control+Enter");
  await expect.poll(() => sent).toEqual(["확인좀 해봐라", "다시 보내기", "일반 전송"]);
  await page.waitForTimeout(300);
  expect(sent).toHaveLength(3);
  await expect(composer).toHaveValue("");
});

test("조합 중 Ctrl+Enter 뒤 확정 전에 다른 키가 오면 예약된 전송을 취소한다 (#191)", async ({ page }) => {
  const sent = await openChatComposer(page);
  const composer = page.locator(".composer textarea");
  const cdp = await page.context().newCDPSession(page);
  await composer.fill("보내지 않을 ");
  await cdp.send("Input.imeSetComposition", { text: "글", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.dispatchKeyEvent", CTRL_ENTER);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
  await cdp.send("Input.insertText", { text: "글" });
  await page.waitForTimeout(300);
  expect(sent).toEqual([]);
  await expect(composer).toHaveValue("보내지 않을 글");
});
