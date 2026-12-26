import { expect, test } from "@playwright/test";

// 작업 종류·난이도마다 쓸 모델을 정하고, 비워 둔 칸은 지금 자동으로 뽑힐 모델을 보여 준다(#169).
for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`작업 자동 배정 설정 (${name})`, async ({ page }) => {
    const gib = 1024 ** 3;
    const kinds = ["implement", "debug", "ui", "review", "research", "docs"];
    const auto = { easy: ["GPT-6-Luna", "low"], medium: ["GPT-6.3-Astra", "high"], hard: ["GPT-6.3-Astra", "xhigh"] } as const;
    const preview = {
      settings: { preference: "balanced", computer: "auto", reservePercent: 10, rules: { "docs:easy": { provider: "claude", model: "alias:haiku", effort: null } } as Record<string, unknown> },
      automatic: Object.fromEntries(kinds.flatMap((kind) => (["easy", "medium", "hard"] as const).map((difficulty) => [`${kind}:${difficulty}`, { providerLabel: "Codex", modelLabel: auto[difficulty][0], effort: auto[difficulty][1] }]))),
      providers: [
        { provider: "codex", label: "Codex", models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra" }, { id: "gpt-6.1-terra", label: "GPT-6.1-Terra" }, { id: "gpt-6-luna", label: "GPT-6-Luna" }], efforts: ["low", "medium", "high", "extra-high"] },
        { provider: "claude", label: "Claude", models: [{ id: "alias:opus", label: "Opus" }, { id: "alias:haiku", label: "Haiku" }], efforts: ["low", "medium", "high", "xhigh", "max"] },
        { provider: "antigravity", label: "Antigravity", models: [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)" }], efforts: [] },
      ],
      computers: [
        { id: null, name: "이 컴퓨터", machine: { os: "linux", cpuModel: "x", cpuCores: 2, cpuUsage: 0.42, totalMemory: 16 * gib, availableMemory: 6.2 * gib, diskFree: 1e11, gpu: null, docker: "missing", busyChats: 3 } },
        { id: "n1", name: "맥미니", machine: { os: "macos", cpuModel: "x", cpuCores: 10, cpuUsage: 0.08, totalMemory: 24 * gib, availableMemory: 15 * gib, diskFree: 1e11, gpu: "Apple M4", docker: "ready", busyChats: 0 } },
      ],
      unavailable: [{ id: "n2", name: "회사 데스크탑", reason: "연결되지 않습니다" }],
      benchmarks: { fetchedAt: "2026-12-23T03:00:00.000Z", error: null, source: { name: "Epoch AI, Capabilities & benchmarking", url: "https://epoch.ai/benchmarks", license: "CC BY 4.0" } },
    };
    const saved: Array<Record<string, any>> = [];
    await page.setViewportSize({ width, height });
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/admin/work-routing") {
        if (route.request().method() === "PUT") { const body = route.request().postDataJSON(); saved.push(body); preview.settings = body; }
        return route.fulfill({ json: preview });
      }
      const responses: Record<string, unknown> = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] },
        "/api/providers": { providers: [] }, "/api/federation/nodes": { nodes: [] },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (name === "mobile") await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    await page.getByRole("button", { name: /작업 자동 배정/ }).first().click();
    const card = page.locator(".work-routing-card");
    await expect(card.getByText("지금은 GPT-6-Luna · 낮음")).toHaveCount(5);
    await expect(card.getByLabel("문서·글쓰기 쉬움 모델")).toHaveValue("claude|alias:haiku");
    await expect(card.getByText("macOS · CPU 10코어 8% 사용 · 메모리 15GB 여유 · Apple M4")).toBeVisible();

    await card.getByLabel("코드 구현 쉬움 모델").selectOption({ label: "GPT-6.1-Terra" });
    await card.getByLabel("코드 구현 쉬움 추론 강도").selectOption({ label: "낮음" });
    // 추론 강도가 이름에 붙은 모델은 따로 고르지 않는다.
    await card.getByLabel("화면 개발 보통 모델").selectOption({ label: "Gemini Neon (High)" });
    await expect(card.getByLabel("화면 개발 보통 추론 강도")).toHaveCount(0);
    await card.getByLabel("문서·글쓰기 쉬움 모델").selectOption({ label: "자동" });
    await card.getByRole("button", { name: "저장" }).click();
    await expect(card.getByText("저장했습니다.")).toBeVisible();
    expect(saved[0]!.rules).toEqual({ "implement:easy": { provider: "codex", model: "gpt-6.1-terra", effort: "low" }, "ui:medium": { provider: "antigravity", model: "gemini-4-neon-high", effort: null } });
    await page.screenshot({ path: `artifacts/351-work-routing-${name}.png`, fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
}
