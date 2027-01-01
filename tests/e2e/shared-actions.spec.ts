import { expect, test, type Page, type Route, type WebSocketRoute } from "@playwright/test";

// 여러 화면이 따로 만들어 어긋났던 동작이 이제 같은 길을 쓰는지 확인한다.
type Reply = (route: Route, url: URL) => unknown;

const LONG_TITLE = "결제 화면에서 부가세 계산이 맞지 않는 문제를 찾아 고치고 시험까지 추가하기";
const chats = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, project_id: 1, provider: ["claude", "codex", "grok", "antigravity"][index % 4], status: "running", busy: index % 3 === 0 ? 1 : 0, title: index ? `${index + 1}번째 ${LONG_TITLE}` : LONG_TITLE }));

// 한 프로젝트와 채팅 여러 개가 있는 서버를 흉내 낸다. replies에 적은 주소는 그 함수가 답한다.
async function open(page: Page, url: string, width: number, height: number, replies: Record<string, Reply> = {}): Promise<{ requests: string[]; sockets: WebSocketRoute[] }> {
  const requests: string[] = [];
  const sockets: WebSocketRoute[] = [];
  await page.setViewportSize({ width, height });
  await page.routeWebSocket(/\/ws/, (socket) => { sockets.push(socket); });
  await page.route("**/api/**", async (route) => {
    const target = new URL(route.request().url());
    const path = target.pathname.replace(/^\/api/, "");
    requests.push(`${route.request().method()} ${path}${target.searchParams.get("scope") === "active" ? "?scope=active" : ""}`);
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/providers": { providers: ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), usageWindowId: "session" })) },
      "/projects": { projects: [{ id: 1, name: "부가세 신고 도우미와 결제 연동 서비스", path: "/workspace/shop-web" }] },
      "/chats": { chats }, "/chats/1/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "준비됐습니다.", createdAt: "2026-12-26T00:00:00.000Z" }], hasMore: false },
      "/approvals": { approvals: [] }, "/usage": { usage: [] }, "/system": { latest: null }, "/slack": { enabled: false }, "/ntfy": { enabled: false }, "/projects/1/session-backups": { backups: [] }, "/projects/1/agent-delegations": { delegations: [] },
      "/instructions/catalog": { project: ["AGENTS.md", "CLAUDE.md", "GEMINI.md"], global: ["codex/AGENTS.md", "claude/CLAUDE.md"] },
      "/quick-prompts": { prompts: [{ id: 1, text: "운영 반영하고 재시작해줘" }] },
    };
    if (replies[path]) { const body = await replies[path](route, target); return body === undefined ? undefined : route.fulfill({ json: body }); }
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto(url);
  return { requests, sockets };
}

const noOverflow = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const DEVICES = [["desktop", 1440, 900], ["mobile", 390, 844]] as const;

for (const [device, width, height] of DEVICES) {
  test(`지침은 고른 파일을 받은 뒤에만 저장하고, 실패와 그 사이 바뀐 것을 알린다 (${device}) #398`, async ({ page }) => {
    const text = (name: string): string => `# ${name}\n\n${Array.from({ length: 40 }, (_, index) => `${index + 1}. ${name}에 적은 규칙입니다. 화면을 고쳤으면 휴대폰과 PC에서 직접 확인합니다.`).join("\n")}`;
    const saves: Array<{ name: string; content: string; modifiedAt?: string }> = [];
    let releaseFirst: () => void = () => undefined;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let failing = false;
    let stamp = "2027-01-01T00:00:00.000Z";
    await open(page, "/?tab=instructions", width, height, {
      "/instructions": async (route, url) => {
        if (route.request().method() === "PUT") {
          const body = route.request().postDataJSON();
          saves.push(body);
          if (body.modifiedAt !== stamp) { await route.fulfill({ status: 409, json: { error: "편집하는 사이 파일이 바뀌었습니다." } }); return undefined; }
          stamp = "2027-01-01T00:00:09.000Z";
          return { saved: true, modifiedAt: stamp };
        }
        const name = url.searchParams.get("name")!;
        if (name === "AGENTS.md") await first;
        if (failing) { await route.fulfill({ status: 500, json: { error: "파일을 읽지 못했습니다." } }); return undefined; }
        return { exists: true, content: text(name), modifiedAt: stamp };
      },
    });
    const editor = page.locator("textarea.code-editor");
    const save = page.getByRole("button", { name: "저장", exact: true });
    // 받기 전에는 빈 글을 저장할 수 없다.
    await expect(editor).toBeDisabled();
    await expect(save).toBeDisabled();
    await page.screenshot({ path: `artifacts/smallfix-instructions-loading-${device}.png` });

    // 앞서 고른 파일의 답이 늦게 와도 지금 고른 파일을 덮지 않는다.
    await page.getByLabel("지침", { exact: true }).selectOption("CLAUDE.md");
    await expect(editor).toHaveValue(text("CLAUDE.md"));
    releaseFirst();
    await page.waitForTimeout(300);
    await expect(editor).toHaveValue(text("CLAUDE.md"));

    // 그 사이 에이전트가 고쳤으면 묻고, 그만두면 쓰던 글을 남긴다.
    await editor.fill("내가 고친 글");
    stamp = "2027-01-01T00:00:05.000Z";
    const asked: string[] = [];
    page.once("dialog", (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });
    await save.click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toContain("이 파일을 고쳤습니다. 내 편집으로 덮어쓸까요?\nCLAUDE.md");
    await expect(editor).toHaveValue("내가 고친 글");
    expect(saves).toHaveLength(1);
    page.once("dialog", (dialog) => void dialog.accept());
    await save.click();
    await expect(page.getByRole("status").filter({ hasText: "저장했습니다." })).toBeVisible();
    expect(saves.at(-1)).toMatchObject({ name: "CLAUDE.md", content: "내가 고친 글", modifiedAt: "2027-01-01T00:00:05.000Z" });
    // 저장한 뒤 이어서 고친 것은 묻지 않는다.
    await editor.fill("이어서 고친 글");
    await save.click();
    await expect.poll(() => saves.at(-1)?.content).toBe("이어서 고친 글");

    // 불러오지 못하면 이유를 보이고 저장을 막는다.
    failing = true;
    await page.getByLabel("지침", { exact: true }).selectOption("GEMINI.md");
    await expect(page.getByRole("alert")).toContainText("파일을 읽지 못했습니다.");
    await expect(editor).toHaveValue("");
    await expect(save).toBeDisabled();
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/smallfix-instructions-failed-${device}.png` });
    failing = false;
    await page.getByRole("button", { name: "다시 시도" }).click();
    await expect(editor).toHaveValue(text("GEMINI.md"));
    await expect(save).toBeEnabled();
    await page.screenshot({ path: `artifacts/smallfix-instructions-${device}.png` });
  });
}

test("지침을 저장하고 바로 화면을 떠나도 실패와 그 사이 바뀐 것을 알린다 (#398)", async ({ page }) => {
  const answers: Array<{ status: number; json: unknown }> = [];
  const saved: string[] = [];
  let release: () => void = () => undefined;
  await open(page, "/?tab=instructions", 1440, 900, {
    "/instructions": async (route) => {
      if (route.request().method() !== "PUT") return { exists: true, content: "처음 글", modifiedAt: "2027-01-01T00:00:00.000Z" };
      saved.push(route.request().postDataJSON().content);
      if (saved.length < 4) await new Promise<void>((resolve) => { release = resolve; });
      await route.fulfill(answers.shift() ?? { status: 200, json: { saved: true, modifiedAt: "2027-01-01T00:00:09.000Z" } });
      return undefined;
    },
  });
  const messages: string[] = [];
  page.on("dialog", (dialog) => { messages.push(dialog.message()); void dialog.accept(); });
  // 저장하는 동안에는 다른 파일을 고르지 못한다.
  const leaveWhileSaving = async (content: string): Promise<void> => {
    await page.locator("textarea.code-editor").fill(content);
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await expect(page.getByLabel("지침", { exact: true })).toBeDisabled();
    await expect(page.getByLabel("범위", { exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "도구", exact: true }).first().click();
    await expect(page.locator("textarea.code-editor")).toHaveCount(0);
    release();
  };
  answers.push({ status: 500, json: { error: "디스크가 가득 찼습니다." } });
  await leaveWhileSaving("첫 글");
  await expect.poll(() => messages).toEqual(["AGENTS.md: 저장하지 못했습니다.\n디스크가 가득 찼습니다."]);
  await page.goBack();
  await expect(page.locator("textarea.code-editor")).toHaveValue("처음 글");
  answers.push({ status: 409, json: { error: "편집하는 사이 파일이 바뀌었습니다." } });
  await leaveWhileSaving("둘째 글");
  await expect.poll(() => messages.at(-1)).toContain("내 편집으로 덮어쓸까요?\nAGENTS.md");
  await expect.poll(() => { release(); return saved; }).toEqual(["첫 글", "둘째 글", "둘째 글"]);
});

test("시각을 알려 주지 않는 이전 버전 컴퓨터의 지침도 전처럼 저장한다 (#398)", async ({ page }) => {
  let saved: Record<string, unknown> | null = null;
  await open(page, "/?tab=instructions", 1440, 900, {
    "/instructions": (route) => { if (route.request().method() !== "PUT") return { exists: true, content: "옛 글" }; saved = route.request().postDataJSON(); return { saved: true }; },
  });
  await page.locator("textarea.code-editor").fill("새 글");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "저장했습니다." })).toBeVisible();
  expect(saved).toMatchObject({ content: "새 글" });
  expect(saved).not.toHaveProperty("modifiedAt");
});

for (const [device, width, height] of DEVICES) {
  test(`채팅 화면의 터미널 종료도 먼저 묻고 실패를 알린다 (${device})`, async ({ page }) => {
    const { requests } = await open(page, "/?chat=1", width, height, { "/chats/1/stop": async (route) => { await route.fulfill({ status: 500, json: { error: "tmux가 답하지 않습니다." } }); } });
    await expect(page.getByText("준비됐습니다.")).toBeVisible();
    const press = async (): Promise<void> => { await page.getByRole("button", { name: "채팅 메뉴" }).click(); await page.getByRole("button", { name: "터미널 종료", exact: true }).click(); };
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void (dialogs.length === 1 ? dialog.dismiss() : dialog.accept()); });
    await press();
    await expect.poll(() => dialogs).toEqual([`"${LONG_TITLE}" 채팅 터미널을 종료할까요?\n\n진행 중인 작업과 리밋 재개 대기도 함께 종료됩니다.`]);
    expect(requests).not.toContain("POST /chats/1/stop");
    if (await page.getByRole("button", { name: "터미널 종료", exact: true }).isVisible()) await page.keyboard.press("Escape");
    await press();
    await expect.poll(() => dialogs.length).toBe(3);
    expect(dialogs[2]).toBe("tmux가 답하지 않습니다.");
    expect(requests).toContain("POST /chats/1/stop");
  });

  test(`바로 보낸 빠른 문구도 보내지 못하면 알리고 글을 돌려준다 (${device})`, async ({ page }) => {
    let failing = false;
    await open(page, "/?chat=2", width, height, {
      "/chats/2/messages": async (route) => {
        if (route.request().method() !== "POST") return { messages: [{ id: "m1", role: "assistant", kind: "text", content: "준비됐습니다." }], hasMore: false };
        if (failing) { await route.fulfill({ status: 500, json: { error: "서버가 바쁩니다." } }); return undefined; }
        return { command: { state: "delivery_unknown" } };
      },
    });
    await expect(page.getByText("준비됐습니다.")).toBeVisible();
    const input = page.getByPlaceholder("질문을 입력하세요");
    const send = async (): Promise<void> => { await page.getByRole("button", { name: "자주 쓰는 문구" }).click(); await page.getByRole("button", { name: "바로 보내기: 운영 반영하고 재시작해줘" }).click(); };
    await input.fill("쓰던 글");
    await send();
    await expect(page.getByText("제출 여부를 확인하지 못했습니다.")).toBeVisible();
    await expect(input).toHaveValue("쓰던 글");
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/smallfix-quick-prompt-${device}.png` });
    failing = true;
    await send();
    await expect(page.getByText("서버가 바쁩니다.")).toBeVisible();
    await expect(input).toHaveValue(/^운영 반영하고 재시작해줘\n+쓰던 글$/);
  });
}

test("실시간 연결이 다시 이어지면 놓친 목록과 승인과 사용량을 모두 다시 받는다", async ({ page }) => {
  const { requests, sockets } = await open(page, "/?chat=1", 1440, 900);
  await expect(page.getByText("준비됐습니다.")).toBeVisible();
  await page.waitForTimeout(1_500);
  requests.length = 0;
  await sockets.at(-1)!.close();
  await expect.poll(() => sockets.length, { timeout: 10_000 }).toBe(2);
  for (const path of ["GET /chats", "GET /chats?scope=active", "GET /chats/1/messages", "GET /approvals", "GET /usage"]) await expect.poll(() => requests, { message: path }).toContain(path);
  await page.waitForTimeout(1_500);
  expect(requests.filter((path) => path === "GET /chats")).toHaveLength(1);
  expect(requests).not.toContain("GET /providers");
});

test("쉬던 채팅이 오류로 꺼지거나 지워지거나 지우지 못하면 답변 필요 목록을 다시 받는다", async ({ page }) => {
  const { requests, sockets } = await open(page, "/?chat=1", 1440, 900);
  await expect(page.getByText("준비됐습니다.")).toBeVisible();
  for (const [type, payload] of [["chat_status", { chatId: 5, status: "error", error: "CLI가 꺼졌습니다." }], ["chat_deleted", { chatId: 6, reason: "delete_requested" }], ["chat_delete_failed", { chatId: 6, title: "채팅 6", message: "커밋하지 않은 변경" }]] as const) {
    await page.waitForTimeout(3_500);
    requests.length = 0;
    sockets.at(-1)!.send(JSON.stringify({ type, payload }));
    await expect.poll(() => requests, { message: type }).toContain("GET /chats?scope=active");
  }
});

test("고치지 않은 MCP 인자는 띄어쓰기가 있어도 그대로 저장한다 (#399)", async ({ page }) => {
  const args = ["--root", "C:\\Program Files\\문서", "a, b"];
  let saved: Record<string, unknown> | null = null;
  await open(page, "/?tab=tools", 1440, 900, {
    "/tools/catalog": () => ({ items: [{ id: "codex:mcp:docs", provider: "codex", kind: "mcp", name: "docs", label: "docs", description: "", status: "active", scope: "user", source: "config.toml", details: { config: { type: "stdio", command: "node", args } } }] }),
    "/tools/mcp/codex/user/docs": (route) => { saved = route.request().postDataJSON(); return { saved: true }; },
  });
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await page.getByRole("button", { name: /^MCP/ }).click();
  await page.getByLabel("CWD").fill("/work");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect.poll(() => saved).toMatchObject({ args, cwd: "/work", changed: ["cwd"] });
});
