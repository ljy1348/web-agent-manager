import { expect, test, type Locator, type Page } from "@playwright/test";
import en from "../../src/shared/locales/en";
import ja from "../../src/shared/locales/ja";
import zhCN from "../../src/shared/locales/zh-CN";

// 채팅 화면과 큰 창을 세 언어로 열어, 한국어가 남거나 글이 휴대폰 폭을 넘지 않는지 본다(#280). 서버가 이름을 한국어로 보내는 곳은 실제와 같이 한국어로 둔다.
const provider = (id: string, label: string): Record<string, unknown> => ({ id, label, usageWindowId: "five_hour", usageWindowLabels: { five_hour: "5시간", weekly: "주간" }, supportsPermissionMode: true, supportsSessionRename: true, supportsFork: true, supportsCliUpdate: true });
const chat = { id: 21, project_id: 1, project_name: "shop-web", provider: "claude", status: "running", title: "Fix the checkout error when the network is slow", busy: 1, model: "Opus 5.6", provider_session_id: "s1", orchestration_enabled: 1, permission_mode: "default", git_branch: "fix/checkout-double-payment" };
const others = Array.from({ length: 6 }, (_, index) => ({ ...chat, id: 30 + index, provider: index % 2 ? "codex" : "grok", title: `Speed up the order list search ${index}`, busy: index % 3 ? 0 : 1, status: index === 4 ? "stopped" : "running", git_branch: index > 2 ? "feat/order-search-index" : null }));
const task = (key: string, status: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ key, title: `Order ${key} with a rather long title`, status, dependsOn: [], attempt: 1, note: null, error: null, branch: `wam/1/${key}`, chatId: 200, question: null, result: null, provider: "codex", providerLabel: "Codex", model: "GPT-6.3-Astra", account: "Work", reasons: ["best score"], computer: "이 컴퓨터", nodeId: null, ...extra });
const discussion = { id: "t1", source_chat_id: 21, topic: "Block double payments on the server too?", max_rounds: 5, current_round: 2, status: "completed", end_reason: "converged", end_reason_label: "남은 쟁점이 없어 종료", open_issues: 0, created_at: "2026-12-20T04:10:00.000Z", completed_at: "2026-12-20T04:16:00.000Z",
  participants: ["claude", "codex"].map((id, seat) => ({ seat, name: "AB"[seat], provider: id, chat_id: 40 + seat, title: `Seat ${seat}`, model: "Opus 5.6", chat_status: "running", busy: 0, turn_status: "done", dropped_reason: null })) };
const phrases = (...labels: Array<[string, string]>): Array<Record<string, unknown>> => labels.map(([id, label]) => ({ id, label }));
const computers = [{ id: "node-1", name: "Mac mini in the living room", online: true, docker: "ready" }, { id: "node-2", name: "A desktop with a very long name at work", online: false, docker: null }];
const finding = (id: number, severity: string, status: string, retest: string | null): Record<string, unknown> => ({ id, severity, status, retest, retestNote: "", title: `Order lookup skips the owner check ${id}`, file: "src/main/java/com/example/order/api/OrderQueryController.java", line: 42, summary: "Anyone can read it.", scenario: "Change the number.", fix: "Check the owner.", reply: "", disputes: 0, evidence: "Got 200.", by: ["codex"] });
const approval = (id: string, tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, chat_id: 21, chat_title: chat.title, chat_project_id: 1, provider: "claude", status: "pending", request_type: "permission", created_at: "2026-12-30 01:00:00", request_payload: JSON.stringify({ tool_name: tool, tool_input: input, ...extra }) });
const message = (id: string, role: string, content: string): Record<string, unknown> => ({ id, role, kind: role === "assistant" ? "turn_end" : "text", content, createdAt: "2026-12-20T04:00:00.000Z", tokenUsage: role === "assistant" ? { totalTokens: 123_000, inputTokens: 1_000, cacheReadInputTokens: 120_000, outputTokens: 2_000 } : undefined });

// 고른 언어와 화면 크기로 채팅을 연다.
async function open(page: Page, language: string, width: number): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem("web-agent-manager-language", value), language);
  await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
  await page.routeWebSocket("**/ws", () => undefined);
  const phraseLists = {
    types: [{ id: "backend", label: "백엔드", docker: true, checks: ["새로 받은 폴더에서 README만 보고 실행된다", "자동 테스트가 모두 통과한다"], deliverables: ["readme", "tests"] }],
    deliverables: phrases(["readme", "README (실행 방법)"], ["tests", "자동 테스트"], ["decisions", "설계 결정과 이유"], ["limits", "시간 때문에 못한 것"], ["transcript", "AI 대화 기록"], ["demo", "시연 순서"]),
    aiPolicies: phrases(["allowed", "써도 됨"], ["disclose", "써도 되고 사용 내역 제출"], ["unknown", "안내에 없음"], ["banned", "쓰면 안 됨"]), localDocker: "missing", computers,
  };
  const code = { id: "main", branch: "main", folder: "/workspace/shop-web", committedAt: "2026-12-19T03:00:00Z", current: true };
  const responses: Record<string, unknown> = {
    "/api/auth/me": { user: { id: 1, username: "sample", role: "admin" }, csrfToken: "sample" },
    "/api/providers": { providers: [provider("claude", "Claude"), provider("codex", "Codex"), provider("grok", "Grok"), provider("antigravity", "Antigravity")] },
    "/api/projects": { projects: [{ id: 1, name: "shop-web", path: "/workspace/shop-web", chat_count: 7 }] }, "/api/chats": { chats: [chat, ...others] }, "/api/chats/21": { chat },
    "/api/approvals": { approvals: [approval("a1", "Bash", { command: "npm test -- checkout" }, { permission_suggestions: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }, { toolName: "WebFetch" }] }, { type: "setMode", mode: "acceptEdits" }] })] },
    "/api/chats/21/messages": { messages: [
      message("m1", "user", "[WAM 토론 결과] 남은 쟁점이 없어 종료 (2라운드, discussionId: 0e101a2a-5a6d-4095-ba76-95b22a529010)\n\nA"),
      message("m2", "user", "[WAM 취약점 검사 · 고치기 2번째] Fix these."), message("m3", "user", "[WAM 과제 · 계획] Plan first."),
      message("m4", "user", "Payments run twice when I tap quickly."), message("m5", "assistant", "Fixed and tested.\n[도구: Bash]\n{\"command\":\"git diff\"}")], hasMore: false,
      queuedPrompts: [{ id: "q1", chatId: 21, text: "Fix the refund page the same way.", status: "queued", error: null }, { id: "q2", chatId: 21, text: "Then update the docs.", status: "failed", error: "Not sent" }] },
    "/api/chats/21/git/workspace": { isRepository: true, branch: "main", branches: [{ name: "main" }, { name: "origin/dev", remote: true }], path: "/workspace/shop-web", mode: "worktree", dirty: false, canSwitch: true },
    "/api/projects/1/git/changes": { changes: Array.from({ length: 12 }, (_, index) => ({ path: `src/checkout/components/PayButton${index}.tsx`, status: " M", additions: 3, deletions: 1 })) },
    "/api/chats/21/goal": { goal: { status: "running", phase: "working", round: 2, maxRounds: 5, goal: "Fix double payments", criteria: "Tests pass", detail: "" } },
    "/api/chats/21/pr-watch": { watch: { enabled: true, prNumber: 42, manual: false, url: "", title: "", maxRounds: 5, rounds: 2, state: "watching", detail: "", bots: [], checkedAt: null } },
    "/api/chats/21/limit-handover": { handover: { enabled: true, provider: null, accountId: null, waiting: false, detail: "", next: { provider: "codex", accountId: null, label: "Codex", chatId: 30 } } },
    "/api/chats/21/device-tests": { tests: { commands: { prepare: "npm ci", tests: ["npm test"] }, agentAllowed: false, runs: [], computers: [{ id: "", name: "이 컴퓨터", online: true }, computers[1]] } },
    "/api/chats/21/assignment": { assignment: null }, "/api/chats/21/assignment/options": phraseLists,
    "/api/chats/21/security-scan": { scan: { id: "s1", status: "done", phase: "confirm", round: 1, settings: { code: "main" }, overview: "", notes: [], detail: "", tasks: [], createdAt: "2026-12-25T00:00:00Z", endedAt: null, findings: [finding(1, "critical", "confirmed", null), finding(2, "high", "confirmed", "open"), finding(3, "medium", "unconfirmed", null), finding(4, "low", "false", null)] } },
    "/api/chats/21/security-scan/options": { codes: [code], finders: ["codex"], declined: ["grok"], code: { branch: "main", committedAt: "2026-10-19T03:00:00Z", newer: { branch: "origin/dev", committedAt: "2026-12-26T03:00:00Z", commits: 287 } }, depths: [{ id: "quick", label: "빠르게", areas: 1 }, { id: "normal", label: "보통", areas: 3 }, { id: "deep", label: "꼼꼼하게", areas: 6 }], localDocker: "stopped", computers },
    "/api/chats/21/security-scan/files": { files: ["src/a.ts", "docs/notes.md"], total: 2, unconverted: 2 },
    "/api/chats/21/subagents": { chatId: 21, nativeSubagents: [], swarm: null, remoteDelegations: [], discussions: [discussion],
      delegations: [{ id: "d1", source_chat_id: 21, target_chat_id: 34, target_title: "Write the tests", target_provider: "codex", target_status: "running", target_busy: 1, status: "sent", prompt: "Write the tests", updated_at: "2026-12-24 00:00:00" }],
      orchestrations: [{ id: "o1", title: "Order feature", status: "running", sourceChatId: 21, enabled: true, branch: "wam/1/main", tasks: [task("types", "completed"), task("screen", "running", { question: { id: "q", question: "Show cancelled orders?" } }), task("docs", "failed", { attempt: 3 }), task("flow", "waiting", { dependsOn: ["screen"], provider: null })] }] },
    "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: { 21: 2 } }, "/api/projects/1/session-backups": { backups: [{ id: "b1", title: "Old checkout fix", provider: "claude", backedUpAt: "2026-12-20T04:10:00.000Z", auto: true }] },
    "/api/models/claude": { options: { provider: "claude", models: [{ index: 1, id: "opus", label: "Opus 5.6" }], efforts: [{ id: "high", label: "High" }] } },
    "/api/usage": { usage: [{ provider: "claude", monitor_status: "ready", data_status: "fresh", last_checked_at: "2026-12-30T01:00:00.000Z", details_json: JSON.stringify({ windows: [{ id: "five_hour", label: "5시간", usedPercent: 41, resetAt: new Date(Date.now() + 9_000_000).toISOString() }, { id: "weekly", label: "주간", usedPercent: 63, resetAt: new Date(Date.now() + 300_000_000).toISOString() }] }) }] },
    "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false }, "/api/federation/nodes": { nodes: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/quick-prompts": { prompts: [{ id: 1, text: "Commit and push" }] },
  };
  await page.route("**/api/**", (route) => route.fulfill({ json: responses[new URL(route.request().url()).pathname] ?? {} }));
  await page.goto("/?project=1&chat=21");
}

// 보이는 글과 이름(aria-label, title, placeholder)에 남은 한국어를 모은다.
const hangul = (scope: Locator): Promise<string[]> => scope.evaluate((root) => {
  const found: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  // 접어 둔 자동 메시지의 본문은 AI에게 보낸 원문이라 옮기지 않는다.
  const original = (node: Node): boolean => Boolean(node.parentElement?.closest(".message-automatic > :not(summary)"));
  while (walker.nextNode()) if (!original(walker.currentNode)) found.push(walker.currentNode.textContent ?? "");
  for (const element of [root, ...root.querySelectorAll("*")]) for (const name of ["aria-label", "title", "placeholder"]) found.push(element.getAttribute(name) ?? "");
  return [...new Set(found.map((text) => text.trim()).filter((text) => /[가-힣]/.test(text)))];
});
// 안의 글이 옆으로 넘친 단추·제목·칸을 찾는다. 줄임표로 자르는 칸과 옆으로 미는 칸은 뺀다.
const overflows = (scope: Locator): Promise<string[]> => scope.evaluate((root) => [root, ...root.querySelectorAll("*")].filter((element) => {
  const style = getComputedStyle(element);
  if (style.display === "inline" || style.textOverflow === "ellipsis" || /auto|scroll/.test(style.overflowX) || element.closest(".sr-only, pre, svg, select, .xterm") || !element.clientWidth) return false;
  // 상세 창 목록의 단추는 누르는 자리를 좌우 8px씩 일부러 넓혀 두었다.
  const widened = element.matches(".chat-detail :is(section, ul, li, .chat-detail-panel)") && element.querySelector("li > button") || element.matches(".chat-detail li:has(> button)");
  return element.scrollWidth > element.clientWidth + (widened ? 8 : 1);
}).map((element) => `${element.tagName}.${element.className} ${element.scrollWidth}>${element.clientWidth} ${(element.textContent ?? "").slice(0, 60)}`));

const CATALOGS = { en, ja, "zh-CN": zhCN };
for (const [language, width] of [["en", 390], ["ja", 390], ["zh-CN", 390], ["en", 1440]] as const) {
  test(`${language} ${width}px: 채팅 화면과 큰 창에 한국어와 넘친 글이 없다`, async ({ page }, info) => {
    const name = (text: string): string => { const entry = (CATALOGS[language] as Record<string, unknown>)[text]; if (typeof entry !== "string") throw new Error(text); return entry; };
    const shot = async (label: string, scope: Locator): Promise<void> => {
      await page.waitForTimeout(350);
      await page.screenshot({ path: info.outputPath(`${label}.png`) });
      expect.soft(await hangul(scope), `${label}: 남은 한국어`).toEqual([]);
      expect.soft(await overflows(scope), `${label}: 넘친 글`).toEqual([]);
    };
    const button = (scope: Page | Locator, text: string): Locator => scope.getByRole("button", { name: name(text), exact: true }).first();
    const mobile = width < 700;
    await open(page, language, width);
    await expect(page.getByText("Fixed and tested.")).toBeVisible();
    await shot("chat", page.locator("body"));

    if (mobile) { await button(page, "메뉴 열기").click(); await shot("menu", page.locator("body")); await page.locator(".mobile-menu-head button").click(); }
    const detail = page.locator(".chat-detail");
    if (!await detail.isVisible()) await page.locator(".workspace-status").click();
    await expect(detail).toBeVisible();
    // 탭마다 남은 한국어와 넘친 글을 보고, 탭 이름도 좁은 창에 모두 들어가는지 본다(#360).
    const tab = (text: string): Locator => detail.getByRole("tab", { name: name(text) });
    for (const text of ["상태", "작업||상세 정보 탭", "설정"]) { await tab(text).click(); await shot(`detail-${name(text)}`, detail); }
    expect(await detail.getByRole("tablist").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await tab("작업||상세 정보 탭").click();
    for (const [index, selector] of [".goal-panel", ".security-panel"].entries()) { await detail.locator(selector).last().scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`detail-${index}.png`) }); }

    await button(detail, "과제 시작하기").click();
    let dialog = page.getByRole("dialog", { name: name("과제 시작") });
    await dialog.locator("summary").filter({ hasText: name("세부 설정") }).click();
    await shot("assignment", dialog);
    await dialog.getByRole("button").last().scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath("assignment-more.png") });
    await button(dialog, "닫기").click();

    await button(detail, "다시 검사하기").click();
    dialog = page.getByRole("dialog", { name: name("취약점 검사") });
    await dialog.locator("summary").filter({ hasText: name("세부 설정") }).click();
    await shot("scan", dialog);
    await button(dialog, "닫기").click();

    await tab("설정").click();
    await button(detail, "진행 상황 보기").click();
    dialog = page.getByRole("dialog", { name: name("서브 에이전트") });
    await expect(dialog.locator("article.orchestration")).toBeVisible();
    await shot("subagents", dialog);
    await button(dialog, "새 위임").click();
    await shot("delegate", dialog);
  });
}
