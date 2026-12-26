import { expect, test } from "@playwright/test";

// 첫 관리자를 만들 때 서버 화면의 설정 코드를 함께 보내는지 확인한다(#254).
for (const viewport of [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1440, height: 900 }]) {
  test(`설정 코드를 넣고 첫 관리자를 만든다 (${viewport.name})`, async ({ page }) => {
    const posted: unknown[] = [];
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/auth/setup-status") return route.fulfill({ json: { setupRequired: true } });
      if (pathname === "/api/auth/setup") { posted.push(route.request().postDataJSON()); return route.fulfill({ status: 403, json: { error: "설정 코드가 맞지 않습니다." } }); }
      return route.fulfill({ status: 401, json: { error: "로그인이 필요합니다." } });
    });
    await page.setViewportSize(viewport); await page.goto("/");
    await expect(page.getByText("docker compose logs")).toBeVisible(); await expect(page.getByLabel("설정 코드")).toBeFocused();
    await page.getByLabel("아이디").fill("admin"); await page.getByLabel("비밀번호", { exact: true }).fill("long-password-1"); await page.getByLabel("비밀번호 확인").fill("long-password-1");
    await page.getByRole("button", { name: "관리자 생성" }).click(); expect(posted).toEqual([]);
    await page.getByLabel("설정 코드").fill("ABCDE-23456"); await page.getByRole("button", { name: "관리자 생성" }).click();
    await expect(page.getByText("설정 코드가 맞지 않습니다.")).toBeVisible();
    expect(posted).toEqual([{ username: "admin", password: "long-password-1", setupCode: "ABCDE-23456" }]);
    await page.screenshot({ path: `artifacts/436-first-setup-${viewport.name}.png` });
  });
}
