import { expect, test } from "@playwright/test";

// 컴퓨터 사양에 맞는 화면 조작 모델을 고르고 켜고 시험한다(#216).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`화면 조작 모델 설정 (${name})`, async ({ page }) => {
    const GB = 1000 ** 3; const saved: unknown[] = [];
    const ids = ["jevk5-4b-q8", "jevk5-4b-q4", "jevk5-2b-q8", "qwen35-4b-q8", "qwen35-4b-q4", "jevk5-9b-q5"];
    const machine = { os: "linux", cpuModel: "x", cpuCores: 2, cpuUsage: 0.4, totalMemory: 16 * GB, availableMemory: 3 * GB, diskFree: 1e11, gpu: null, docker: "missing", busyChats: 2 };
    const small = { settings: { choice: "auto", url: "", enabled: false }, machine, models: ids.map((id) => ({ id, fit: "impossible", gpu: false, reason: "메모리 부족(6.0GB 필요, 3.0GB 남음)" })), recommended: null, runtime: false, install: "https://github.com/ggml-org/llama.cpp/blob/master/docs/install.md", status: "off", active: null, detail: "", trial: null };
    const gaming = { ...small, machine: { ...machine, os: "windows", cpuCores: 16, availableMemory: 20 * GB, gpu: "NVIDIA GeForce RTX 4070", gpuMemory: 12 * GB }, models: ids.map((id) => ({ id, fit: "fast", gpu: true, reason: "그래픽카드로 실행(메모리 12.0GB)" })), recommended: "jevk5-4b-q8", runtime: true } as Record<string, unknown>;
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url()); const method = route.request().method();
      if (pathname === "/api/system/decision-model") return route.fulfill({ json: small });
      if (pathname === "/api/federation/nodes/pc/api/system/decision-model") {
        if (method === "PUT") { const body = route.request().postDataJSON(); saved.push(body); Object.assign(gaming, { settings: body, status: "loading", active: body.choice }); return route.fulfill({ json: gaming }); }
        const reply = { ...gaming }; if (gaming.status === "loading") gaming.status = "ready"; return route.fulfill({ json: reply });
      }
      if (pathname.endsWith("/decision-model/trial")) { gaming.trial = { running: false, done: 32, total: 32, correct: 29, medianMs: 180, misses: ["환불 되는지 보여줘 → 고객센터 링크 (정답: 배송·반품 안내 탭)", "섞어서 틀어 → 반복 재생 버튼 (정답: 무작위 재생 버튼)", "이 곡 내 목록에 넣어 → 좋아요 버튼 (정답: 재생목록에 추가 버튼)"], error: null }; return route.fulfill({ json: gaming }); }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] },
        "/api/providers": { providers: [] }, "/api/federation/nodes": { nodes: [{ id: "pc", name: "게임용 데스크탑", baseUrl: "http://192.0.2.10:14003", status: "online" }] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    await page.getByRole("button", { name: /화면 조작 모델/ }).first().click();
    const card = page.locator(".decision-model-card");
    await expect(card.getByText("에이전트가 직접 고릅니다")).toBeVisible();
    await expect(card.getByRole("radio", { name: /^JevK5 4B · / })).toBeDisabled();
    await expect(card.getByRole("button", { name: "켜기" })).toBeDisabled();
    await page.screenshot({ path: `artifacts/398-decision-small-${name}.png`, fullPage: true });

    await card.getByLabel("컴퓨터").selectOption("pc");
    await expect(card.getByText("지금 추천: JevK5 4B")).toBeVisible();
    await card.getByRole("radio", { name: /^Qwen3.5 4B · / }).check();
    await card.getByRole("button", { name: "켜기" }).click();
    expect(saved).toEqual([{ choice: "qwen35-4b-q8", url: "", enabled: true }]);
    await card.getByRole("button", { name: "한국어 시험" }).click();
    await expect(card.getByText("32개 중 29개 맞힘 · 한 번에 0.18초")).toBeVisible();
    await card.getByText("틀린 것 3개").click();
    await page.screenshot({ path: `artifacts/398-decision-trial-${name}.png`, fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
}
