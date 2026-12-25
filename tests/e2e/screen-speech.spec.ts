import { expect, test } from "@playwright/test";
import { BENCHMARK_PAGE, BENCHMARK_TASKS } from "../../src/server/services/screen/benchmark-page";

// 브라우저의 가짜 마이크로 실제 소리 수집까지 확인한다(#216).
test.use({ permissions: ["microphone"], launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`음성으로 시키고 속도를 비교한다 (${name})`, async ({ page }) => {
    const info = { supported: true, reason: "", os: "windows", settings: { enabled: true, admin: false, driver: false }, driver: { supported: true, installed: false, needsRestart: false, busy: false }, session: null as null | Record<string, unknown> };
    const speech = { supported: true, installed: false, size: 159_676_349, downloading: null as null | { done: number; total: number }, error: "" };
    const benchmark = { open: null as null | Record<string, unknown>, tasks: BENCHMARK_TASKS, prompt: "앞에 열린 '화면 조작 시험' 창에서 '시작'을 누르고, 창에 나오는 과제를 차례대로 모두 끝내 줘.", results: [
      { id: 1, runner: "claude", model: "claude-opus-5-6", totalMs: 48_300, done: 6, mistakes: 0, steps: [6100, 9200, 8400, 7000, 9100, 8500], createdAt: "2026-12-25 12:00:00" },
      { id: 2, runner: "skydive", model: "", totalMs: 21_900, done: 6, mistakes: 1, steps: [2100, 4200, 3400, 3000, 5100, 4100], createdAt: "2026-12-25 12:10:00" },
    ] as Array<Record<string, unknown>> };
    const audio: number[] = []; const loudest: number[] = []; const replies: Array<Record<string, unknown>> = []; const sent: string[] = [];
    const quiet = { text: "", did: [], asks: [], error: "", stopped: false };
    const chat = { id: 41, project_id: 1, provider: "codex", provider_session_id: "s", title: "엑셀 정리", status: "running", busy: 0, model: "gpt-6.2-sol", origin: "user", created_at: "2026-12-25T00:00:00Z", updated_at: "2026-12-25T00:00:00Z" };
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url()); const method = route.request().method();
      const body = method === "GET" ? {} : route.request().postDataJSON() ?? {};
      if (pathname === "/api/system/screen-speech/model") { speech.downloading = body.install ? { done: 60_000_000, total: speech.size } : null; return route.fulfill({ json: speech }); }
      if (pathname === "/api/system/screen-speech/audio") {
        const sound = Buffer.from(body.audio, "base64"); if (!sound.length) return route.fulfill({ json: { ...quiet, state: info } });
        audio.push(sound.length); loudest.push(...Array.from({ length: sound.length / 2 }, (_, index) => Math.abs(sound.readInt16LE(index * 2))).sort((left, right) => right - left).slice(0, 1));
        const reply = replies.shift() ?? {}; if (reply.stopped) info.session = null;
        return route.fulfill({ json: { ...quiet, ...reply, state: info } });
      }
      if (pathname === "/api/system/screen-speech") return route.fulfill({ json: speech });
      if (pathname.startsWith("/api/system/screen-benchmark")) {
        if (method === "POST") benchmark.open = { runner: body.runner, url: "http://127.0.0.1:1/x" };
        if (method === "DELETE") benchmark.results = benchmark.results.filter((item) => item.id !== Number(pathname.split("/").at(-1)));
        return route.fulfill({ json: benchmark });
      }
      if (pathname.startsWith("/api/system/screen-control")) {
        if (pathname.endsWith("/driver")) { info.driver = { ...info.driver, installed: true, needsRestart: true }; return route.fulfill({ json: info }); }
        if (pathname.endsWith("/start")) info.session = { chatId: 41, expiresAt: "2026-12-25T01:00:00Z", last: "" };
        if (pathname.endsWith("/stop")) info.session = null;
        return route.fulfill({ json: info });
      }
      if (pathname === "/api/chats/41/messages" && method === "POST") { sent.push(body.text); return route.fulfill({ status: 202, json: { accepted: true, state: "sent" } }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [{ id: 1, name: "문서", path: "/work", active: 1 }] },
        "/api/chats": { chats: [chat] }, "/api/projects/1/chats": { chats: [chat] }, "/api/usage": { usage: [] }, "/api/federation/nodes": { nodes: [] },
        "/api/providers": { providers: [{ id: "codex", label: "Codex", available: true, enabled: true }] },
        "/api/projects/1/session-backups": { backups: [] }, "/api/projects/1/agent-delegations": { delegations: [], nativeWorkingByChatId: {} },
        "/api/models/codex": { options: { provider: "codex", models: [], efforts: [] } }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
        "/api/chats/41/messages": { messages: [{ id: "m1", role: "assistant", kind: "text", content: "준비됐습니다.", createdAt: "2026-12-25T00:00:00Z" }], hasMore: false },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });

    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    await page.getByRole("button", { name: /^화면 조작/ }).first().click();
    const card = page.locator(".screen-control-card");
    // 드라이버는 위험을 알리고 동의를 받은 뒤에만 설치한다.
    const asked: string[] = []; page.on("dialog", (dialog) => { asked.push(dialog.message()); void dialog.accept(); });
    await card.getByRole("button", { name: "드라이버 설치" }).click();
    await expect(card.getByText("컴퓨터를 다시 시작하면 쓸 수 있습니다")).toBeVisible();
    expect(asked[0]).toContain("제재");
    await expect(card.getByRole("switch", { name: "하드웨어 입력으로 조작" })).toBeVisible();
    await card.getByRole("button", { name: "음성 모델 내려받기 (160MB)" }).click();
    await expect(card.getByText("60MB / 160MB")).toBeVisible();
    speech.downloading = null; speech.installed = true;
    await expect(card.getByText("쓸 수 있습니다", { exact: true })).toBeVisible();
    // 빠른 결과가 위에 온다.
    await expect(card.locator(".screen-benchmark-results li").first()).toContainText("Skydive");
    await card.getByLabel("누가 하는지").selectOption("codex");
    await card.getByRole("button", { name: "시험 창 열기" }).click();
    await expect(card.getByText("Codex 채팅에서 화면 조작을 시작하고 아래 글을 보내세요.")).toBeVisible();
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await card.screenshot({ path: `artifacts/398-screen-speech-settings-${name}.png` });
    await card.getByRole("button", { name: /Claude 48.3초 결과 지우기/ }).click();
    await expect(card.locator(".screen-benchmark-results li")).toHaveCount(1);

    await page.goto("/?project=1&chat=41");
    await page.getByRole("button", { name: "채팅 메뉴" }).click();
    await page.getByRole("button", { name: "화면 조작 시작" }).click();
    const bar = page.locator(".screen-control-bar.active");
    speech.installed = false;
    await bar.getByRole("button", { name: "음성으로 시키기" }).click();
    await expect(bar.getByRole("alert")).toContainText("음성 모델을 먼저 내려받으세요");
    speech.installed = true;
    await bar.getByRole("button", { name: "음성으로 시키기" }).click();
    await expect(bar.getByText("듣고 있습니다. 시킬 일을 말하세요")).toBeVisible();
    // 0.1초 소리(3200바이트)씩 가고, 가짜 마이크의 삐 소리가 실제로 담긴다.
    await expect.poll(() => audio.length).toBeGreaterThan(5);
    expect(audio.every((size) => size % 3200 === 0)).toBe(true);
    await expect.poll(() => Math.max(...loudest)).toBeGreaterThan(1_000);
    // 말하는 도중에 실행한 명령이 바로 보이고, 바로 못 하는 말은 채팅의 AI에게 간다.
    replies.push({ text: "저장 누" }, { text: "아래로", did: ["'저장'을(를) 눌렀습니다"] }, { did: ["아래로 내렸습니다"] });
    await expect(bar.getByText("아래로 내렸습니다")).toBeVisible();
    await page.screenshot({ path: `artifacts/398-screen-speech-chat-${name}.png` });
    expect(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    replies.push({ asks: ["표에서 가장 큰 값을 찾아 줘"] });
    await expect.poll(() => sent).toEqual(["표에서 가장 큰 값을 찾아 줘"]);
    replies.push({ stopped: true });
    await expect(bar).toBeHidden();
    const count = audio.length; await page.waitForTimeout(600);
    expect(audio.length - count).toBeLessThanOrEqual(1);
  });
}

// 시험 창의 과제를 끝까지 풀 수 있고, 잘못 누른 것을 세는지 본다.
test("속도 비교 시험 창", async ({ page }) => {
  let sent: { totalMs: number; mistakes: number; steps: number[] } | null = null;
  await page.route("http://bench.test/x", (route) => { if (route.request().method() === "POST") { sent = route.request().postDataJSON(); return route.fulfill({ status: 204 }); } return route.fulfill({ contentType: "text/html; charset=utf-8", body: BENCHMARK_PAGE }); });
  await page.goto("http://bench.test/x");
  await page.getByRole("button", { name: "시작" }).click();
  await page.getByRole("button", { name: "취소" }).click();
  await page.getByRole("button", { name: "저장" }).click();
  await page.getByLabel("이름").fill("홍길동"); await page.getByRole("button", { name: "다음" }).click();
  await page.getByLabel("배송 방법").selectOption("퀵"); await page.getByRole("button", { name: "다음" }).click();
  await page.getByLabel("약관 동의").check(); await page.getByRole("button", { name: "다음" }).click();
  await page.getByRole("button", { name: "확인" }).click();
  await page.screenshot({ path: "artifacts/398-screen-benchmark-window.png" });
  const cheapest = await page.locator(".item", { hasText: "8,700원" }).getByRole("button").textContent();
  await page.getByRole("button", { name: cheapest! }).click();
  await expect(page.getByRole("status")).toContainText("끝났습니다");
  await expect.poll(() => sent?.steps.length).toBe(BENCHMARK_TASKS.length);
  expect(sent!.mistakes).toBe(1);
  expect(Math.abs(sent!.steps.reduce((sum, step) => sum + step, 0) - sent!.totalMs)).toBeLessThan(1);
});
