import { expect, test } from "@playwright/test";

// 골라서 커밋한 결과를 화면이 어떻게 알리는지 본다(#431).
test("커밋이 취소되면 이유를 알리고 메시지를 남기며, 색인을 맞추지 못한 커밋은 성공으로 두고 할 일을 알린다", async ({ page }) => {
  const commits: string[] = []; const seen: unknown[] = []; const dialogs: string[] = []; let changed = 0; let finish = (): void => undefined;
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.accept(); });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/projects/1/git/commit" && route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { message: string; seen: unknown }; commits.push(body.message); seen.push(body.seen);
      if (commits.length === 2) await new Promise<void>((resolve) => { finish = resolve; });
      if (commits.length === 1) { changed = 1; await route.fulfill({ status: 409, json: { error: "커밋을 취소했습니다." } }); }
      else await route.fulfill({ json: { output: "", left: [], stale: ["src/app.ts"] } });
      return;
    }
    const responses: Record<string, unknown> = {
      "/api/auth/me": { user: { id: 1, username: "review-admin", role: "admin", access_scope: "standard", last_project_id: 1, last_chat_id: 11 }, csrfToken: "review-csrf" },
      "/api/providers": { providers: [{ id: "codex", label: "Codex" }] },
      "/api/projects": { projects: [{ id: 1, name: "샘플", path: "/workspace/sample" }] },
      "/api/chats": { chats: [{ id: 11, project_id: 1, provider: "codex", status: "stopped", title: "리뷰 채팅" }] },
      "/api/chats/11/messages": { messages: [], hasMore: false },
      "/api/projects/1/git": { status: "## feature/review", commits: [], remotes: "" },
      "/api/projects/1/git/changes": { changes: [{ path: "src/app.ts", indexStatus: " ", worktreeStatus: "M", state: `본 상태 ${changed}` }] },
      "/api/projects/1/git/workspace": { branch: "feature/review", path: "/workspace/sample", mode: "shared", branches: [] },
      "/api/projects/1/git/workspaces": { workspaces: [{ path: "/workspace/sample", branch: "feature/review", main: true }] },
      "/api/projects/1/git/diff": { diff: "" }, "/api/projects/1/git/review": { diff: "", files: [] },
      "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/approvals": { approvals: [] },
    };
    await route.fulfill({ json: pathname in responses ? responses[pathname] : {} });
  });

  // 변경 파일을 펼치는 단추는 좁은 화면에만 있다.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "GitHub", exact: true }).click();
  await page.getByRole("button", { name: /변경 파일 · 커밋/ }).click();
  await page.getByRole("checkbox", { name: /^app\.ts/ }).check();
  const message = page.getByPlaceholder("커밋 메시지"); const commit = page.getByRole("button", { name: "선택 파일 커밋", exact: true });
  await message.fill("하나만"); await commit.click();
  await expect.poll(() => dialogs).toEqual(["커밋을 취소했습니다."]);
  await expect(message).toHaveValue("하나만");

  // 그사이 바뀌었다고 거절하면 목록을 다시 읽어, 다음에는 새로 본 상태를 보낸다.
  await expect(commit).toBeEnabled();
  await commit.click();
  // 커밋하는 동안에는 다시 누를 수 없다.
  await expect(commit).toBeDisabled(); await expect(page.getByRole("button", { name: "선택 파일 롤백", exact: true })).toBeDisabled(); await expect.poll(() => commits.length).toBe(2); finish();
  await expect.poll(() => dialogs.length).toBe(2);
  expect(dialogs[1]).toContain("커밋은 됐지만"); expect(dialogs[1]).toContain("src/app.ts"); expect(commits).toEqual(["하나만", "하나만"]);
  expect(seen).toEqual([{ "src/app.ts": "본 상태 0" }, { "src/app.ts": "본 상태 1" }]);
  // 남은 변경이 다음 커밋에 딸려 가지 않게 선택도 비운다.
  await expect(message).toHaveValue(""); await expect(page.getByRole("checkbox", { name: /^app\.ts/ })).not.toBeChecked();
});
