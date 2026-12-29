import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";

interface Entry { content?: string; modifiedAt: string }

// 채팅 두 개와 작은 폴더를 가진 서버를 흉내 낸다. 파일 목록은 만들기와 옮기기에 따라 실제로 바뀐다.
async function open(page: Page, saving?: () => Promise<void>): Promise<{ files: Map<string, Entry>; writes: unknown[]; edit: (name: string, content: string) => void }> {
  let clock = 0;
  const now = (): string => new Date(Date.UTC(2026, 11, 28, 3, 0, clock++)).toISOString();
  const files = new Map<string, Entry>([["docs", { modifiedAt: now() }], ["src", { modifiedAt: now() }]]);
  const edit = (name: string, content: string): void => { files.set(name, { content, modifiedAt: now() }); };
  edit("src/app.ts", Array.from({ length: 80 }, (_, index) => `export const value${index + 1} = ${index + 1};`).join("\n"));
  edit("README.md", "# 안내\n\n처음 내용입니다.");
  const writes: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const body = request.method() === "GET" ? null : request.postDataJSON();
    const project = { id: 1, name: "shop-web", path: "/work/shop" };
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "admin", role: "admin" }, csrfToken: "x" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [project] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": {}, "/api/ntfy": {},
      "/api/approvals": { approvals: [] },
      "/api/chats": { chats: [1, 2].map((id) => ({ id, project_id: 1, provider: "claude", status: "running", title: `채팅 ${id}` })) },
      "/api/chats/1/messages": { messages: [{ id: "a1", role: "assistant", kind: "text", content: "[app.ts](/work/shop/src/app.ts:42)와 [README.md](/work/shop/README.md)를 고쳤습니다." }], hasMore: false },
      "/api/chats/2/messages": { messages: [], hasMore: false },
    };
    const name = url.searchParams.get("path") ?? "";
    if (url.pathname in responses) return route.fulfill({ json: responses[url.pathname] });
    if (url.pathname === "/api/projects/1/files") {
      const inside = [...files].filter(([key]) => key.split("/").slice(0, -1).join("/") === name);
      return route.fulfill({ json: { path: name, entries: inside.map(([key, value]) => ({ name: key.split("/").at(-1), directory: value.content === undefined, size: value.content?.length ?? 0, modifiedAt: value.modifiedAt })) } });
    }
    if (url.pathname === "/api/projects/1/files/preview") {
      const file = files.get(name);
      if (!file) return route.fulfill({ status: 400, json: { error: "파일이 없습니다." } });
      if (url.searchParams.get("known") === file.modifiedAt) return route.fulfill({ json: { unchanged: true, modifiedAt: file.modifiedAt } });
      return route.fulfill({ json: { previewable: true, kind: name.endsWith(".md") ? "markdown" : "text", content: file.content, size: file.content!.length, truncated: false, modifiedAt: file.modifiedAt } });
    }
    if (url.pathname.startsWith("/api/projects/1/files/") && body) {
      writes.push([url.pathname.split("/").at(-1), body]);
      if (url.pathname.endsWith("/content")) {
        if (body.modifiedAt && body.modifiedAt !== files.get(body.path)?.modifiedAt) return route.fulfill({ status: 409, json: { error: "편집하는 사이 파일이 바뀌었습니다." } });
        edit(body.path, body.content);
        await saving?.();
        return route.fulfill({ json: { saved: true, modifiedAt: files.get(body.path)!.modifiedAt } });
      }
      const to = body.to ?? body.path;
      if (files.has(to)) return route.fulfill({ status: 400, json: { error: "같은 이름이 이미 있습니다." } });
      if (url.pathname.endsWith("/move")) { files.set(to, files.get(body.from)!); files.delete(body.from); } else files.set(to, { content: body.directory ? undefined : "", modifiedAt: now() });
      return route.fulfill({ json: { path: to } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "채팅", exact: true }).first().click();
  return { files, writes, edit };
}

const panel = (page: Page) => page.locator(".files-panel");

test("채팅에서 누른 파일은 채팅 옆에 열리고, 에이전트가 고치면 새 내용으로 바뀐다 (#301)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { edit } = await open(page);
  await page.getByRole("link", { name: "app.ts" }).click();
  await expect(panel(page).locator(".file-preview-line.target")).toContainText("value42");
  await expect(page.getByRole("link", { name: "app.ts", exact: true })).toBeVisible();
  await expect(page.getByLabel("질문을 입력하세요").or(page.getByPlaceholder("질문을 입력하세요"))).toBeVisible();
  const box = (await panel(page).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(1440);
  expect(box.width).toBeGreaterThan(400);
  const code = (await panel(page).locator(".file-preview-lines").boundingBox())!;
  expect(code.width).toBeGreaterThan(box.width - 40);
  fs.mkdirSync("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/301-chat-files-desktop.png" });

  await page.getByRole("link", { name: "README.md" }).click();
  await expect(panel(page)).toContainText("처음 내용입니다.");
  edit("README.md", "# 안내\n\n에이전트가 고친 내용입니다.");
  await expect(panel(page)).toContainText("에이전트가 고친 내용입니다.", { timeout: 9_000 });

  // 입력창에서 누른 Esc는 채팅의 것이고, 그 밖에서는 칸이 닫힌다.
  await page.getByPlaceholder("질문을 입력하세요").click();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeVisible();
  await page.locator(".files-panel-bar h2").click();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
});

test("저장하는 동안 더 쓴 글은 남고, 다시 저장하면 덮어쓸지 묻지 않는다 (#308)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let answer = (): void => undefined;
  const { files } = await open(page, () => new Promise((resolve) => { answer = resolve; }));
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.accept(); });
  await page.getByRole("link", { name: "README.md" }).click();
  await panel(page).getByRole("button", { name: "README.md 편집" }).click();
  const editor = panel(page).getByLabel("README.md 내용 편집");
  await editor.fill("첫 글");
  await panel(page).getByRole("button", { name: "저장", exact: true }).click();
  await expect.poll(() => files.get("README.md")!.content).toBe("첫 글");
  await editor.fill("첫 글\n더 쓴 글");
  answer();
  await expect(panel(page)).toContainText("그 뒤에 쓴 글은 아직 저장하지 않았습니다.");
  await expect(editor).toHaveValue("첫 글\n더 쓴 글");
  await panel(page).getByRole("button", { name: "저장", exact: true }).click();
  await expect.poll(() => files.get("README.md")!.content).toBe("첫 글\n더 쓴 글");
  answer();
  await expect(editor).toHaveCount(0);
  await expect(panel(page)).toContainText("더 쓴 글");
  expect(dialogs).toEqual([]);
});

test("저장이 늦게 충돌해도 다른 파일로 옮겼으면 묻지 않고, 쓰던 글을 남긴다 (#308)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { files, edit } = await open(page);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.accept(); });
  let answer = (): void => undefined;
  await page.route("**/api/projects/1/files/content**", async (route) => { await new Promise<void>((resolve) => { answer = resolve; }); await route.fallback(); });
  await page.getByRole("link", { name: "README.md" }).click();
  await panel(page).getByRole("button", { name: "README.md 편집" }).click();
  await panel(page).getByRole("textbox").fill("내 편집");
  edit("README.md", "에이전트 내용");
  const request = page.waitForRequest("**/files/content**");
  await panel(page).getByRole("button", { name: "저장", exact: true }).click();
  await request;
  await page.locator(".chat-item, .chat-row").filter({ hasText: "채팅 2" }).first().click();
  const conflict = page.waitForResponse("**/files/content**");
  answer();
  expect((await conflict).status()).toBe(409);
  await page.locator(".chat-item, .chat-row").filter({ hasText: "채팅 1" }).first().click();
  await expect(panel(page).getByRole("textbox")).toHaveValue("내 편집");
  await expect(panel(page).locator(".file-changed")).toBeVisible();
  expect(dialogs).toEqual([]);
  expect(files.get("README.md")!.content).toBe("에이전트 내용");
});

test("편집하는 사이 파일이 바뀌면 알리고, 저장하지 않은 편집은 채팅을 옮겨도 남는다 (#301)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { files, edit } = await open(page);
  const dialogs: string[] = [];
  let accept = false;
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void (accept ? dialog.accept() : dialog.dismiss()); });
  await page.getByRole("link", { name: "README.md" }).click();
  await panel(page).getByRole("button", { name: "README.md 편집" }).click();
  const editor = panel(page).getByRole("textbox");
  await editor.fill("내 편집");
  await page.locator(".files-panel-bar h2").click();
  await page.keyboard.press("Escape");
  await expect(editor).toHaveValue("내 편집");
  expect(dialogs).toHaveLength(1);

  await page.locator(".chat-item, .chat-row").filter({ hasText: "채팅 2" }).first().click();
  await expect(panel(page)).toHaveCount(0);
  await page.locator(".chat-item, .chat-row").filter({ hasText: "채팅 1" }).first().click();
  await expect(editor).toHaveValue("내 편집");

  edit("README.md", "에이전트 내용");
  await expect(panel(page).locator(".file-changed")).toBeVisible({ timeout: 9_000 });
  await expect(editor).toHaveValue("내 편집");
  await panel(page).getByRole("button", { name: "저장", exact: true }).click();
  await expect.poll(() => dialogs.length).toBe(2);
  expect(files.get("README.md")?.content).toBe("에이전트 내용");
  accept = true;
  await panel(page).getByRole("button", { name: "저장", exact: true }).click();
  await expect(panel(page)).toContainText("저장했습니다.");
  expect(files.get("README.md")?.content).toBe("내 편집");
});

test("파일과 폴더를 만들고 이름을 바꾸거나 옮긴다 (#301)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { files, writes } = await open(page);
  await page.getByRole("button", { name: "채팅 옆 파일" }).click();
  await expect(panel(page).locator(".file-row")).toHaveCount(3);
  // 새 폴더
  await panel(page).getByRole("button", { name: "새로 만들기" }).click();
  await page.getByRole("button", { name: "새 폴더" }).click();
  await page.getByRole("dialog", { name: "새 폴더" }).getByRole("textbox").fill("docs");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("같은 이름이 이미 있습니다.");
  await page.getByRole("dialog", { name: "새 폴더" }).getByRole("textbox").fill("시안");
  await page.keyboard.press("Enter");
  await expect(panel(page).locator(".file-row")).toHaveCount(4);
  // 새 파일은 바로 편집 상태로 열린다.
  await panel(page).getByRole("button", { name: "새로 만들기" }).click();
  await page.getByRole("button", { name: "새 파일" }).click();
  await page.getByRole("dialog", { name: "새 파일" }).getByRole("textbox").fill("시안/메모.txt");
  await page.keyboard.press("Enter");
  await panel(page).getByRole("textbox").fill("첫 줄");
  await panel(page).getByRole("button", { name: "저장", exact: true }).click();
  await expect.poll(() => files.get("시안/메모.txt")?.content).toBe("첫 줄");
  // 이름을 바꾸면 보던 파일이 새 이름으로 이어진다.
  await panel(page).getByRole("button", { name: "시안/메모.txt 이름 바꾸기" }).click();
  const move = page.getByRole("dialog", { name: "이름 바꾸기·옮기기" });
  await page.screenshot({ path: "artifacts/301-rename-desktop.png" });
  await page.keyboard.type("정리");
  await expect(move.getByRole("textbox")).toHaveValue("시안/정리.txt");
  await move.getByRole("textbox").fill("docs/정리.txt");
  await move.getByRole("button", { name: "바꾸기" }).click();
  await expect(panel(page).locator(".file-preview strong")).toHaveText("docs/정리.txt");
  await expect(panel(page)).toContainText("첫 줄");
  expect(writes.at(-1)).toEqual(["move", { from: "시안/메모.txt", to: "docs/정리.txt" }]);
});

test("이름 창에서 취소하면 쓰던 글이 남고, 파일 칸을 닫아도 새로고침 전에 묻는다 (#303)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const asked: string[] = [];
  page.on("dialog", (dialog) => { asked.push(dialog.type()); void dialog.accept(); });
  await page.getByRole("link", { name: "README.md" }).click();
  await panel(page).getByRole("button", { name: "README.md 편집" }).click();
  await panel(page).getByRole("textbox").fill("쓰던 글");
  for (const press of [
    async () => { await panel(page).getByRole("button", { name: "새로 만들기" }).click(); await page.getByRole("button", { name: "새 파일" }).click(); },
    async () => { await panel(page).getByRole("button", { name: "README.md 이름 바꾸기" }).click(); },
  ]) {
    await press();
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(panel(page).getByRole("textbox")).toHaveValue("쓰던 글");
  }
  await page.getByRole("button", { name: "채팅 옆 파일" }).click();
  await expect(panel(page)).toHaveCount(0);
  await page.reload();
  expect(asked.at(-1)).toBe("beforeunload");
});

test("파일 탭에서 Esc를 누르면 전체 화면, 미리보기, 채팅 순서로 돌아간다 (#301)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await page.getByRole("link", { name: "README.md" }).click();
  await panel(page).getByRole("button", { name: "파일 탭에서 열기" }).click();
  const preview = page.locator(".panel .file-preview");
  await expect(preview).toContainText("처음 내용입니다.");
  await expect(page.getByRole("button", { name: "채팅으로 돌아가기" })).toBeVisible();
  await page.screenshot({ path: "artifacts/301-files-tab-desktop.png" });
  await page.getByRole("button", { name: "전체화면 보기" }).click();
  await expect(preview).toHaveClass(/is-fullscreen/);
  await page.keyboard.press("Escape");
  await expect(preview).not.toHaveClass(/is-fullscreen/);
  // 위에 뜬 창이 먼저 닫히고 미리보기는 남는다.
  await preview.getByRole("button", { name: "README.md 이름 바꾸기" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "이름 바꾸기·옮기기" })).toHaveCount(0);
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("link", { name: "README.md" })).toBeVisible();
  await expect(page.getByRole("button", { name: "채팅", exact: true }).first()).toHaveClass(/active/);
});

test("휴대폰에서는 채팅 위에 덮어 열고 뒤로가기로 한 단계씩 돌아온다 (#301)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await page.getByRole("link", { name: "README.md" }).click();
  await expect(panel(page)).toHaveClass(/floating/);
  await expect(panel(page)).toContainText("처음 내용입니다.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const actions = (await panel(page).locator(".file-preview-head-actions").boundingBox())!;
  expect(actions.x + actions.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: "artifacts/301-chat-files-mobile.png" });
  await page.getByRole("button", { name: "전체화면 보기" }).click();
  await expect(panel(page).locator(".file-preview")).toHaveClass(/is-fullscreen/);
  await page.goBack();
  await expect(panel(page).locator(".file-preview")).not.toHaveClass(/is-fullscreen/);
  await page.getByRole("button", { name: "맨 위 폴더" }).click();
  await expect(panel(page).locator(".file-row")).toHaveCount(3);
  await page.screenshot({ path: "artifacts/301-chat-files-list-mobile.png" });
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "README.md" })).toBeVisible();
});
