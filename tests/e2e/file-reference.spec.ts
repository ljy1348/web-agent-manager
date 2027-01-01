import { expect, test } from "@playwright/test";

const SCRATCH = "/tmp/claude-0/s/111/scratchpad/result.pdf";
const OTHER = "/tmp/claude-0/s/222/scratchpad/other.pdf";
const CONTENT = [
  "이력서를 다시 만들었습니다. `회사/이력서.pdf`를 열어 보세요.",
  "",
  "| 파일 | 바꾼 곳 |",
  "|---|---|",
  "| `마스터-이력서.md:145-150` | 경력 요약 |",
  "| `index.ts` | 이름이 같은 파일이 두 개 |",
  "| `없는파일.md` | 아직 없는 파일 |",
  "",
  `\`console.log\`는 지웠습니다. 결과는 \`${SCRATCH}\`에 있고, 다른 채팅 것은 \`${OTHER}\`입니다. 프로젝트 밖은 [설정](/etc/app.conf)입니다.`,
].join("\n");
const FOUND: Record<string, string[]> = {
  "회사/이력서.pdf": ["apply/2026/회사/이력서.pdf"],
  "마스터-이력서.md": ["career/마스터-이력서.md"],
  "index.ts": ["src/a/index.ts", "src/b/index.ts"],
};

// AI가 적은 표기가 실제 파일로 열리고, 파일이 아닌 글은 링크가 되지 않아야 한다(#131).
test("답변에 적힌 파일 표기를 실제 파일로 연다", async ({ page }) => {
  let lookups = 0;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/projects/1/files/resolve") {
      lookups += 1;
      return route.fulfill({ json: { results: url.searchParams.getAll("ref").map((ref) => ({ ref, matches: FOUND[ref] ?? [], artifact: ref === SCRATCH })) } });
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "claude", status: "running", busy: 0, title: "샘플", provider_session_id: "session-12345", updated_at: "2026-12-23T00:00:00Z" }] },
      "/api/chats/11/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: CONTENT, createdAt: "2026-12-23T00:00:00Z" }], hasMore: false },
      "/api/projects/1/files": { entries: [] },
      "/api/projects/1/files/preview": { previewable: true, kind: "text", content: "내용", size: 6 },
      "/api/models/claude": { options: { provider: "claude", models: [], efforts: [] } },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    return route.fulfill({ json: responses[url.pathname] ?? {} });
  });
  const opened = (path: string) => page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/api/projects/1/files/preview" && url.searchParams.get("path") === path;
  });
  await page.goto("/?tab=chat");
  const body = page.locator(".message .markdown-body");
  await expect(body.locator("a.project-file-link")).toHaveText(["회사/이력서.pdf", "마스터-이력서.md:145-150", "index.ts", SCRATCH]);
  expect(lookups).toBe(1);
  await expect(body.locator("a", { hasText: "설정" })).toHaveCount(0);
  await page.screenshot({ path: "artifacts/304-file-reference-mobile.png" });

  await Promise.all([opened("apply/2026/회사/이력서.pdf"), body.getByText("회사/이력서.pdf").click()]);
  await page.goBack();
  await Promise.all([opened("career/마스터-이력서.md"), body.getByText("마스터-이력서.md:145-150").click()]);
  await page.goBack();
  await body.getByText("index.ts").click();
  await expect(page.getByRole("dialog", { name: "어느 파일을 열까요?" })).toBeVisible();
  await page.screenshot({ path: "artifacts/304-file-choice-mobile.png" });
  await Promise.all([opened("src/b/index.ts"), page.getByRole("button", { name: "src/b/index.ts" }).click()]);
});

// 터미널에는 이름만 보이는 그림이 채팅에서 이유 없는 빈 상자로 남던 문제(#305).
for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) test(`프로젝트 밖의 이미지는 이유와 경로를 한 줄로 알린다 (${device})`, async ({ page }) => {
  const asked: string[] = [];
  await page.setViewportSize({ width, height });
  page.on("request", (request) => { if (request.url().includes("ssem-check")) asked.push(request.url()); });
  const content = "**예시 데이터를 다시 수정했습니다.** 오전에 완만하게 증가했다가 오후에 내려오도록 만들었습니다.\n\n![수정된 그래프](/tmp/ssem-check.aTwiQs/screens/2026-12-29/crop-dark.png)\n\n- [일반모드 전체 화면](./monitor/preview-light.png)\n\n![지워진 그림](./monitor/removed.png)";
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/preview-light.png")) return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240"><rect width="400" height="240" fill="#cfe3ff"/></svg>' });
    if (pathname.endsWith("/removed.png")) return route.fulfill({ status: 404, json: { error: "없음" } });
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex", usageWindowId: "session" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플 프로젝트", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "codex", status: "running", busy: 0, title: "샘플", provider_session_id: "session-12345", updated_at: "2026-12-23T00:00:00Z" }] },
      "/api/chats/11/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content, createdAt: "2026-12-23T00:00:00Z" }], hasMore: false },
      "/api/projects/1/files/resolve": { results: [] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    return route.fulfill({ json: responses[pathname] ?? {} });
  });
  await page.goto("/?tab=chat&project=1&chat=11");
  const body = page.locator(".message .markdown-body");
  await expect(body.locator(".attachment-unavailable")).toHaveText("프로젝트 밖의 파일이라 이미지를 열 수 없습니다: 수정된 그래프/tmp/ssem-check.aTwiQs/screens/2026-12-29/crop-dark.png");
  await expect(body.locator(".attachment-thumb-broken")).toContainText("monitor/removed.png");
  await expect(body.locator(".attachment-thumb-link img")).toHaveCount(1);
  expect(asked).toEqual([]);
  expect(await page.locator(".messages").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: `artifacts/305-outside-image-${device}.png` });
});
