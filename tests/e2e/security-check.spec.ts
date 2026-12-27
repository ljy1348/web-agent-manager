import { expect, test } from "@playwright/test";

const packages = Array.from({ length: 12 }, (_, index) => `libexample-runtime-${index}`).join("\n");
const item = (id: string, group: string, level: string, title: string, detail?: string, fix?: string) => ({ id, group, level, title, detail, fix });
const here = { checkedAt: "2026-12-27T00:00:00.000Z", platform: "linux", container: true, items: [
  item("risky-ports", "network", "danger", "같은 네트워크에서 접속할 수 있는 위험한 서비스 2개", "3306 MySQL · mysqld\n6379 Redis · redis-server\n컨테이너 안에서 본 것이라, 밖에서도 접속되는지는 도커의 포트 설정에 달려 있습니다.", "쓰지 않으면 끄고, 이 컴퓨터에서만 쓰면 127.0.0.1에서만 접속을 받게 바꾸세요."),
  item("connections", "network", "info", "지금 내부망의 주소 2곳에서 들어와 있습니다", "192.168.0.9 → 14003번 포트\n192.168.0.23 → 22, 14003번 포트", "모르는 주소면 그 기기를 확인하세요."),
  item("logins", "network", "warn", "지난 7일 동안 내부망에서 WAM 로그인 실패 17번", "192.168.0.23 · 17번 · 마지막 2026-12-26 03:12:40 UTC", "본인이 틀린 것이 아니면 그 기기를 확인하고 WAM 비밀번호를 바꾸세요."),
  item("trust", "network", "warn", "2단계 인증이 없는 관리자 2명은 내부망에서 비밀번호만으로 모든 설정을 바꿀 수 있습니다", "내부망으로 믿는 주소: 사설 주소 전체(공유기, 회사망, 테일스케일)", "설정의 2단계 인증을 켜세요."),
  item("firewall", "computer", "unknown", "컨테이너 안이라 실제 서버의 방화벽은 볼 수 없습니다", undefined, "서버에서 직접 확인하세요."),
  item("updates", "computer", "warn", "설치하지 않은 보안 업데이트 156개", `${packages}\n외 144개`, "sudo apt update && sudo apt upgrade로 설치하세요."),
  item("files", "computer", "ok", "비밀 파일을 다른 계정이 읽을 수 없습니다"),
] };
const nodes = ["맥미니", "사무실 작업용 데스크톱 (Windows 11, 2층 회의실 옆)", "꺼진 컴퓨터"].map((name, index) => ({ id: `n${index}`, name, base_url: "http://tunnel.invalid", tunnel: 1 }));

for (const [name, width, height] of [["mobile", 390, 844], ["desktop", 1440, 900]] as const) {
  test(`이 WAM과 연결된 컴퓨터를 한 번에 보안 점검한다 (${name}) #269`, async ({ page }) => {
    await page.setViewportSize({ width, height }); const checked: string[] = [];
    await page.routeWebSocket("**/ws", () => undefined);
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/system/security-check")) {
        checked.push(pathname);
        if (pathname.includes("/n1/")) return route.fulfill({ status: 404, json: { error: "없습니다." } });
        if (pathname.includes("/n2/")) return route.fulfill({ status: 502, json: { error: "연결되지 않았습니다." } });
        return route.fulfill({ json: pathname.includes("/n0/") ? { ...here, platform: "darwin", container: false, items: [item("firewall", "computer", "ok", "방화벽이 켜져 있습니다")] } : here });
      }
      const responses: Record<string, unknown> = { "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "t" }, "/api/approvals": { approvals: [] }, "/api/projects": { projects: [] }, "/api/chats": { chats: [] }, "/api/usage": { usage: [] }, "/api/federation/nodes": { nodes } };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    await page.goto("/");
    if (width < 700) await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("button", { name: /설정/ }).first().click();
    await page.getByRole("button", { name: /보안 점검/ }).first().click();
    const card = page.locator(".security-check-card");
    // 열기만 해서는 점검하지 않는다.
    expect(checked).toEqual([]);
    await card.getByRole("button", { name: "점검하기" }).click();
    const local = card.getByRole("region", { name: "이 WAM 점검 결과" });
    await expect(local).toContainText("위험 1 · 주의 3 · 참고 1 · 확인 못 함 1 · 괜찮음 1");
    await expect(card.getByRole("region", { name: "맥미니 점검 결과" })).toContainText("방화벽이 켜져 있습니다");
    await expect(card.getByRole("region", { name: /사무실/ })).toContainText("지원하지 않는 이전 버전");
    await expect(card.getByRole("region", { name: "꺼진 컴퓨터 점검 결과" })).toContainText("연결되지 않았습니다.");
    await expect(card.getByRole("button", { name: "다시 점검" })).toBeEnabled();
    expect(checked).toHaveLength(4);
    // 자세한 내용은 눌러야 보인다.
    const risky = local.getByText("같은 네트워크에서 접속할 수 있는 위험한 서비스 2개");
    await expect(local.getByText("6379 Redis")).toBeHidden(); await risky.click(); await expect(local.getByText("6379 Redis")).toBeVisible();
    await local.getByText("설치하지 않은 보안 업데이트 156개").click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `artifacts/269-security-check-${name}.png`, fullPage: true });
  });
}
