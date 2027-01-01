import { expect, test, type Page } from "@playwright/test";

const STEP = 5 * 60_000;
const LONG = "customer-notification-dispatcher-with-a-very-long-compose-service-name-1";
const container = (name: string, project: string | null, extra: object = {}) => ({ kind: "container", name, title: name, state: "running", detail: "Up 3 days (healthy)", image: `registry.example.com/team/platform/${name}:2026.12.30-build.1843`, ports: [], project, ...extra });
const service = (name: string, title: string, extra: object = {}) => ({ kind: "service", name, title, state: "running", detail: "active (running)", ...extra });
const summary = { measuredAt: new Date().toISOString(), version: "1.0.0", platform: "linux", container: false, uptimeSeconds: 90_000, cpu: { percent: 37, cores: 8, scope: "computer" }, memory: { total: 16e9, available: 6e9, scope: "computer" }, disks: [] };

// 항목이 많고 이름이 긴 컴퓨터를 흉내 낸다. 보기만 되는 컴퓨터(view)와 허용하지 않은 컴퓨터(off)도 있다.
// restarts는 재시작 요청마다 돌려줄 결과다. lost는 실행은 됐지만 답이 끊긴 것, dropped는 요청이 닿지 않은 것이다.
async function open(page: Page, width: number, height: number, restarts: string[] = []): Promise<{ sent: string[]; settle(state: string, error?: string): void }> {
  await page.setViewportSize({ width, height });
  const sent: string[] = []; let enabled = false; let watched = ["nginx.service", "backup.service", "old.service"];
  const allowed = new Set<string>(); const records = new Map<string, { id: string; state: string; error: string; startedAt: string; finishedAt: string | null }>();
  const blocked: Record<string, string> = { "shop-worker-0": "wam", "nginx.service": "connection", "standalone-redis": "unsure" };
  const restart = <T extends { name: string }>(item: T): T => ({ ...item, restart: { allowed: allowed.has(item.name), blocked: blocked[item.name] ?? null, last: records.get(item.name) ?? null } });
  const services = [service("nginx.service", "A high performance web server and a reverse proxy server"), service("backup.service", "매일 새벽 외부 저장소로 데이터베이스를 백업하는 작업", { state: "failed", detail: "failed (failed)" }), service("old.service", "예전 수집기", { state: "missing", detail: "" }),
    ...Array.from({ length: 45 }, (_, index) => service(`worker-${index}.service`, `작업 처리기 ${index}`, { state: index % 2 ? "running" : "stopped" }))];
  const data = (on: boolean, broken: boolean) => ({ enabled: on, container: false, checkedAt: new Date().toISOString(),
    docker: broken ? { state: "denied", error: "", items: [] } : { state: "ok", error: "", items: [container("standalone-redis", null, { image: "redis:7", ports: ["127.0.0.1:6379->6379/tcp"] }), container("shop-web-1", "shop", { ports: ["0.0.0.0:8080->80/tcp", "[::]:8080->80/tcp", "0.0.0.0:8443->443/tcp"] }), container(LONG, "shop", { state: "failed", detail: "Exited (1) 3 minutes ago" }), ...Array.from({ length: 6 }, (_, index) => container(`shop-worker-${index}`, "shop", index === 5 ? { state: "stopped", detail: "Exited (0) 2 days ago" } : {}))].map(restart) },
    services: { manager: "systemd", state: broken ? "off" : "ok", error: "", items: broken ? [] : services.filter((item) => watched.includes(item.name)).map(restart) },
    ports: [...Array.from({ length: 5 }, (_, index) => ({ port: 8080 + index, process: index ? null : "docker-proxy", outside: true })), ...Array.from({ length: 30 }, (_, index) => ({ port: 30_000 + index, process: "customer-notification-dispatcher", outside: false }))] });
  const now = Math.floor(Date.now() / STEP) * STEP;
  const points = Array.from({ length: 288 }, (_, index) => ({ at: now - (288 - index) * STEP, cpu: 30 + 25 * Math.sin(index / 14) + (index % 7), memory: 55 + index / 20, disk: 71 })).filter((_, index) => index < 120 || index > 150);
  await page.routeWebSocket("**/ws**", () => undefined);
  await page.route("**/api/**", async (route) => {
    const request = route.request(); const url = new URL(request.url());
    const remote = /^\/api\/federation\/nodes\/(view|old)\/api(\/.*)$/.exec(url.pathname);
    const where = remote?.[1] ?? "main"; const path = remote?.[2] ?? url.pathname.replace(/^\/api/, "");
    if (request.method() !== "GET") sent.push(`${where} ${request.method()} ${path} ${request.postData() ?? ""}`.trim());
    if (where === "old" && path.startsWith("/system/services")) return route.fulfill({ status: 404, json: {} });
    if (path === "/system/services/settings") { enabled = JSON.parse(request.postData()!).enabled; return route.fulfill({ json: data(enabled, false) }); }
    if (path === "/system/services/watched") { const body = JSON.parse(request.postData()!); watched = body.watched ? [...watched, body.name] : watched.filter((name) => name !== body.name); return route.fulfill({ json: data(true, false) }); }
    if (path === "/system/services/restart-targets") { const body = JSON.parse(request.postData()!); if (body.allowed) allowed.add(body.name); else allowed.delete(body.name); return route.fulfill({ json: data(true, false) }); }
    if (path === "/system/services/restart") {
      const body = JSON.parse(request.postData()!); const outcome = restarts.shift();
      if (outcome === "refused") return route.fulfill({ status: 403, json: { error: "재시작하도록 등록한 대상이 아닙니다." } });
      if (outcome !== "dropped" && records.get(body.name)?.id !== body.id) records.set(body.name, { id: body.id, state: "running", error: "", startedAt: new Date().toISOString(), finishedAt: null });
      return outcome === "dropped" || outcome === "lost" ? route.abort("connectionreset") : route.fulfill({ status: 202, json: data(true, false) });
    }
    const computer = (id: string, name: string, access: string) => ({ id, name, access, mode: "always", state: "online", checkedAt: summary.measuredAt, lastResponseAt: summary.measuredAt, summary, mutedUntil: null, limits: { memory: true, disks: [] }, alerts: [] });
    const computers = { computers: [computer("local", "", "full"), computer("view", "보기만 하는 서버", "view"), computer("old", "오래된 노트북", "full")], channelReady: true };
    const responses: Record<string, unknown> = {
      "/auth/me": { user: { id: 1, username: "admin", role: "admin" }, csrfToken: "x" },
      "/federation/nodes": { nodes: [{ id: "view", name: "보기만 하는 서버", access: "view", base_url: "http://tunnel.invalid", tunnel: 1 }, { id: "old", name: "오래된 노트북", access: "full", base_url: "http://tunnel.invalid", tunnel: 1 }] },
      "/federation/computers": computers, "/federation/computers/refresh": computers,
      "/providers": { providers: [{ id: "claude", label: "Claude", enabled: true }] }, "/projects": { projects: [] }, "/usage": { usage: [] }, "/approvals": { approvals: [] }, "/chats": { chats: [] }, "/runtime": {},
      "/system": { latest: { processes: [] }, recent: [] }, "/system/summary": summary,
      "/system/services": data(where === "view" || enabled, where === "view"), "/system/services/history": { points }, "/system/services/available": { state: "ok", error: "", items: services },
      "/system/services/logs": { readAt: summary.measuredAt, note: null, lines: Array.from({ length: 100 }, (_, index) => `2026-12-30T01:00:${String(index % 60).padStart(2, "0")}Z ${index === 99 ? "마지막 줄 token=[가림]" : `GET /api/orders/${index}?include=customer,items,shipping&expand=true 200 in ${index}ms`}`) },
    };
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto("/");
  if (width < 700) {
    await page.getByRole("button", { name: "더보기" }).click();
    await page.getByRole("dialog", { name: "더보기" }).getByRole("button", { name: /^컴퓨터/ }).click();
  } else await page.getByRole("button", { name: "컴퓨터", exact: true }).first().click();
  return { sent, settle: (state, error = "") => { for (const record of records.values()) if (record.state === "running") Object.assign(record, { state, error, finishedAt: new Date().toISOString() }); } };
}

const noOverflow = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const [device, width, height] of [["desktop", 1440, 900], ["mobile", 390, 844]] as const) {
  test(`허용한 뒤 컨테이너·서비스·포트·로그·24시간 흐름을 본다 (${device}) #276`, async ({ page }) => {
    const logged: string[] = []; page.on("console", (message) => logged.push(message.text()));
    const { sent } = await open(page, width, height);
    await page.getByRole("button", { name: "메인 관리" }).click();
    const view = page.getByRole("region", { name: "이 컴퓨터 관리" }).or(page.locator(".computer-manage"));
    await view.getByRole("tab", { name: "도커·서비스" }).click();
    await expect(view.getByText("24시간 흐름")).toHaveCount(0);
    await view.getByRole("button", { name: "이 컴퓨터에서 허용" }).click();
    expect(sent).toEqual(['main PUT /system/services/settings {"enabled":true}']);
    await expect(view.getByRole("heading", { name: "Compose 묶음 shop" })).toContainText("8개 중 6개 실행 중");
    await expect(view.getByRole("button", { name: `${LONG} 로그 보기` })).toBeVisible();
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/276-services-${device}.png`, fullPage: true });

    // 그래프를 짚으면 세 값이 함께 그 시각으로 바뀐다.
    const plot = view.getByRole("img", { name: /^CPU 24시간/ });
    await plot.scrollIntoViewIfNeeded();
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + box.width / 4, box.y + 20);
    await expect(view.getByText(/의 값$/)).toBeVisible();
    await expect(view.locator(".host-trend-plot > i")).toHaveCount(3);

    await view.getByRole("button", { name: "shop-web-1 로그 보기" }).click();
    const log = view.getByRole("log", { name: "shop-web-1 로그" });
    await expect(log).toContainText("마지막 줄 token=[가림]");
    expect(await log.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 2)).toBe(true);
    expect(await noOverflow(page)).toBe(true);
    await log.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/276-log-${device}.png` });
    // 콘솔 기록은 서버의 로그 파일로도 가므로 로그 내용이 섞이면 저장하는 것이 된다.
    expect(logged.some((line) => line.includes("/system/services/logs"))).toBe(true);
    expect(logged.filter((line) => line.includes("/api/orders/"))).toEqual([]);

    await view.getByRole("button", { name: "서비스 등록" }).click();
    await view.getByRole("searchbox", { name: "등록할 서비스 찾기" }).fill("처리기 41");
    await view.getByRole("button", { name: "작업 처리기 41 등록" }).click();
    await expect(view.getByRole("button", { name: "작업 처리기 41 목록에서 빼기" })).toBeVisible();
    await view.getByRole("button", { name: "예전 수집기 목록에서 빼기" }).click();
    await expect(view.getByText("예전 수집기", { exact: true })).toHaveCount(0);
    await view.getByRole("searchbox", { name: "등록할 서비스 찾기" }).fill("");
    expect(await noOverflow(page)).toBe(true);
    await view.getByRole("searchbox", { name: "등록할 서비스 찾기" }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/276-picker-${device}.png` });
  });

  test(`보기만 되는 컴퓨터는 조회만 하고, 옛 버전은 업데이트를 안내한다 (${device}) #276`, async ({ page }) => {
    const { sent } = await open(page, width, height);
    await page.locator(".computer-status-card", { hasText: "보기만 하는 서버" }).click();
    const dialog = page.getByRole("dialog", { name: "보기만 하는 서버" });
    await expect(dialog).toContainText("도커: WAM을 실행하는 계정에 볼 권한이 없습니다.");
    await expect(dialog).toContainText("systemd: 설치돼 있지만 꺼져 있습니다.");
    await expect(dialog.getByText("재시작할 대상 등록")).toHaveCount(0);
    for (const name of ["보기 끄기", "서비스 등록", "이 컴퓨터에서 허용"]) await expect(dialog.getByRole("button", { name })).toHaveCount(0);
    expect(await noOverflow(page)).toBe(true);
    await dialog.getByRole("heading", { name: "24시간 흐름" }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/276-view-only-${device}.png` });
    expect(sent.filter((line) => line.includes("/system/services"))).toEqual([]);
    await dialog.getByRole("button", { name: "닫기" }).click();
    await page.locator(".federation-computer-card", { hasText: "오래된 노트북" }).getByRole("button", { name: "관리", exact: true }).click();
    await page.locator(".computer-manage").getByRole("tab", { name: "도커·서비스" }).click();
    await expect(page.locator(".computer-manage")).toContainText("이전 버전입니다. 업데이트해 주세요.");
  });

  test(`등록한 대상만 한 번 재시작하고, 답이 끊기면 결과 미확인으로 보인다 (${device}) #277`, async ({ page }) => {
    const { sent, settle } = await open(page, width, height, ["ok", "refused", "lost", "dropped", "refused", "ok"]);
    await page.getByRole("button", { name: "메인 관리" }).click();
    const view = page.locator(".computer-manage");
    await view.getByRole("tab", { name: "도커·서비스" }).click();
    await view.getByRole("button", { name: "이 컴퓨터에서 허용" }).click();
    // 보기를 허용한 것만으로는 재시작 단추가 없다.
    await expect(view.getByRole("button", { name: `${LONG} 로그 보기` })).toBeVisible();
    await expect(view.getByRole("button", { name: /재시작$/ })).toHaveCount(0);
    await view.getByText("재시작할 대상 등록").click();
    await expect(view.getByText(/같은 계정에서 도는 채팅과 터미널은 등록하지 않은 것도/)).toBeVisible();
    await expect(view.getByRole("checkbox", { name: /shop-worker-0.*WAM 자신/ })).toBeDisabled();
    await expect(view.getByRole("checkbox", { name: /web server.*접속하는 데 쓰는 것/ })).toBeDisabled();
    // 저장한 뒤에 켜지므로 누르고 나서 기다린다.
    for (const name of [new RegExp(LONG), /백업하는 작업/]) { await view.getByRole("checkbox", { name }).click(); await expect(view.getByRole("checkbox", { name })).toBeChecked(); }
    expect(await noOverflow(page)).toBe(true);
    await view.getByText(/같은 계정에서 도는/).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `artifacts/277-targets-${device}.png` });

    const requests = () => sent.filter((line) => line.startsWith("main POST /system/services/restart ")).map((line) => JSON.parse(line.slice(line.indexOf("{"))));
    const row = view.locator("li", { has: page.getByRole("button", { name: `${LONG} 재시작`, exact: true }) }).or(view.locator("li", { has: page.getByRole("group", { name: `${LONG} 재시작 확인` }) }));
    const start = view.getByRole("button", { name: `${LONG} 재시작`, exact: true });
    await start.click();
    await expect(row).toContainText("잠시 멈췄다가 다시 켜집니다. 재시작할까요?");
    expect(requests()).toEqual([]);
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/277-confirm-${device}.png` });
    await view.getByRole("button", { name: "재시작하기" }).dblclick();
    await expect(row.getByRole("status")).toHaveText("재시작하는 중");
    await expect(start).toBeDisabled();
    expect(requests()).toHaveLength(1);
    settle("done");
    await expect(row.getByRole("status")).toHaveText(/에 재시작함$/);

    // 실행하지 않고 거절한 것은 그 이유를 보인다.
    await start.click(); await view.getByRole("button", { name: "재시작하기" }).click();
    await expect(row.getByRole("alert")).toHaveText("재시작하도록 등록한 대상이 아닙니다.");

    // 답만 끊겼으면 같은 번호의 기록을 찾아 이어서 보인다.
    await start.click(); await view.getByRole("button", { name: "재시작하기" }).click();
    await expect(row.getByRole("status")).toHaveText("재시작하는 중");
    settle("unknown");
    await expect(row.getByRole("status")).toHaveText(/^재시작 결과 미확인 · /);
    await expect(row.getByRole("button", { name: "지금 상태 다시 읽기" })).toBeVisible();

    // 닿았는지 모르면 성공이나 실패로 적지 않고, 다시 눌러도 같은 번호로 보낸다.
    await start.click(); await view.getByRole("button", { name: "재시작하기" }).click();
    await expect(row.getByRole("status")).toContainText("요청이 도착했는지 확인하지 못했습니다.");
    expect(await noOverflow(page)).toBe(true);
    await page.screenshot({ path: `artifacts/277-unknown-${device}.png` });
    // 다시 보낸 것이 거절돼도 앞의 요청은 여전히 미확인이다.
    await start.click(); await view.getByRole("button", { name: "재시작하기" }).click();
    await expect(row.getByRole("alert")).toBeVisible();
    await expect(row.getByRole("status")).toContainText("요청이 도착했는지 확인하지 못했습니다.");
    await start.click(); await view.getByRole("button", { name: "재시작하기" }).click();
    await expect(row.getByRole("status")).toHaveText("재시작하는 중");
    const ids = requests().map((item) => item.id);
    expect(ids).toHaveLength(6);
    expect([ids[4], ids[5]]).toEqual([ids[3], ids[3]]);
    expect(new Set(ids).size).toBe(4);
    settle("denied");
    await expect(row.getByRole("status")).toHaveText("재시작하지 못했습니다. WAM을 실행하는 계정에 권한이 없습니다.");
  });
}
