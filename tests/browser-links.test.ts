import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isMoneySite, parseCode, siteOf as extensionSiteOf, siteOrigins } from "../src/client/public/browser-extension/rules.js";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createBrowserLinkRouter, createBrowserLinkSyncRouter } from "../src/server/routes/browser-link-routes";
import { BrowserLinkService } from "../src/server/services/browser-links";
import { parseLoginImport } from "../src/server/services/browser-login-import";
import { includesSite, siteOf } from "../src/server/services/browser-rules";

const EXTENSION = path.resolve(import.meta.dirname, "../src/client/public/browser-extension");
const code = (origin: string, token = "t".repeat(43)): string => `wamb1.${Buffer.from(JSON.stringify({ u: origin, t: token })).toString("base64url")}`;

describe("쓰던 브라우저에서 로그인 가져오기 (#290)", () => {
  let root = ""; let database: AppDatabase; let server: http.Server; let base = "";
  const received: Array<{ projectId: number; body: any }> = [];
  const forwarded: Array<{ nodeId: string; path: string; body: any }> = [];
  let reply = { status: 200, body: new TextEncoder().encode("{}"), contentType: "application/json" };
  let links: BrowserLinkService;
  // 넣는 데 오래 걸리는 경우와 WAM이 꺼진 경우를 흉내 낸다.
  let hold: Promise<void> | undefined; let down = false; let holdHello: Promise<void> | undefined; let hellos = 0;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-links-"));
    database = openDatabase({ dataDir: root } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin'); INSERT INTO projects(id, name, path) VALUES (1, 'shop', '/tmp/a')");
    links = new BrowserLinkService({
      database, ownUrls: ["https://wam.example.com", "http://127.0.0.1:1"], importLocal: async (projectId, body) => { await hold; parseLoginImport(body); received.push({ projectId, body }); },
      federation: { get: (id: string) => id === "mac" ? { id, name: "작업용 맥" } : undefined, request: async (nodeId: string, target: string, _method: string, body: unknown) => { forwarded.push({ nodeId, path: target, body }); return reply; } } as never,
    });
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/browser-link", (request, response, next) => { if (down) { response.status(503).json({}); return; } if (request.body?.kind !== "hello") { next(); return; } hellos += 1; void Promise.resolve(holdHello).then(() => next()); });
    app.use("/api", createBrowserLinkSyncRouter(links));
    app.use((request: any, _response, next) => { request.authUser = { id: 1, role: request.headers["x-role"] ?? "admin" }; next(); });
    app.use("/api", createBrowserLinkRouter(database, links, EXTENSION));
    // 로그인하면 쿠키를 주는 사이트를 흉내 낸다.
    app.get("/login", (_request, response) => { response.setHeader("set-cookie", ["session=abc; HttpOnly; Path=/", "remember=1; Max-Age=86400; Path=/"]); response.end("<title>shop</title>"); });
    app.get("/logout", (_request, response) => { response.setHeader("set-cookie", ["session=; Max-Age=0; Path=/", "remember=; Max-Age=0; Path=/"]); response.end("<title>shop</title>"); });
    app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); server.closeAllConnections(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const sync = (token: string, body: unknown): Promise<Response> => fetch(`${base}/api/browser-link/sync`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

  it("확장 프로그램과 서버가 사이트를 똑같이 나누고, 은행과 암호화되지 않은 주소를 가려낸다", () => {
    for (const host of ["www.github.com", "github.com", "mail.example.co.kr", "example.co.kr", "a.b.example.io", "localhost", "192.168.0.10", "x.com.", "team-a.github.io", "github.io", "[::1]"]) expect(extensionSiteOf(host), host).toBe(siteOf(`https://${host}`));
    expect(extensionSiteOf(".google.com")).toBe("google.com");
    // 여러 사람이 나눠 쓰는 도메인 아래는 저마다 다른 사이트다.
    for (const [host, site] of [["team-a.github.io", "team-a.github.io"], ["x.team-a.vercel.app", "team-a.vercel.app"], ["www.example.co.kr", "example.co.kr"], ["a.b.c.ck", "b.c.ck"], ["a.www.ck", "www.ck"], ["mail.unlisted.zzz", "unlisted.zzz"]]) expect(siteOf(`https://${host}`), host).toBe(site);
    expect(siteOrigins("github.io")).toEqual(["https://github.io/*", "http://github.io/*"]);
    expect(siteOrigins("example.com")).toContain("https://*.example.com/*");
    // 예전에 넓게 저장한 로그인 표시는 그 아래 사이트에도 계속 쓴다.
    expect(includesSite(["github.io"], "team-a.github.io")).toBe(true);
    expect(includesSite(["example.com"], "badexample.com")).toBe(false);
    for (const site of ["kakaobank.com", "kbstar.com", "paypal.com", "toss.im", "chase.com", "wooribank.com"]) expect(isMoneySite(site), site).toBe(true);
    for (const site of ["github.com", "notion.so", "purchase-guide.org", "google.com", "wisecracker.dev", "citizen.org"]) expect(isMoneySite(site), site).toBe(false);
    expect(parseCode(code("https://wam.example.com/")).origin).toBe("https://wam.example.com");
    for (const origin of ["http://127.0.0.1:4317", "http://192.168.0.4:4317", "http://100.100.1.2:4317"]) expect(parseCode(code(origin)).origin).toBe(origin);
    expect(() => parseCode(code("http://wam.example.com"))).toThrow("암호화되지 않아");
    for (const wrong of ["", "hello", "wamb1.!!!", code("https://wam.example.com", "short")]) expect(() => parseCode(wrong)).toThrow("올바르지 않습니다");
    expect(siteOrigins("example.com")).toContain("https://*.example.com/*");
  });

  it("연결 코드를 가진 쪽만 정해진 프로젝트에 넣을 수 있고, 끊으면 바로 막힌다", async () => {
    const create = await fetch(`${base}/api/browser-links`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: 1, projectName: "shop" }) });
    const { token, link } = await create.json() as { token: string; link: { id: string } };
    expect(await (await sync(token, { kind: "hello" })).json()).toEqual({ project: "shop", computer: null });
    const cookie = { name: "s", value: "v", domain: ".example.com", path: "/", secure: true, httpOnly: true, sameSite: "no_restriction", expires: -1 };
    expect((await sync(token, { kind: "site", site: "example.com", cookies: [cookie] })).status).toBe(200);
    expect(received.at(-1)).toMatchObject({ projectId: 1, body: { site: "example.com" } });
    // 전체 지우기는 관리자 화면에서만 할 수 있다.
    expect((await sync(token, { kind: "clear" })).status).toBe(400);
    expect((await sync("x".repeat(43), { kind: "hello" })).status).toBe(401);
    const list = await (await fetch(`${base}/api/browser-links?projectId=1`)).json() as { links: object[] };
    expect(list.links).toHaveLength(1);
    expect(JSON.stringify(list)).not.toMatch(/token/);
    expect((await fetch(`${base}/api/browser-links?projectId=1`, { headers: { "x-role": "user" } })).status).toBe(403);
    await fetch(`${base}/api/browser-links/${link.id}/remove`, { method: "POST" });
    expect((await sync(token, { kind: "hello" })).status).toBe(401);
  });

  it("다른 컴퓨터의 프로젝트에는 그 컴퓨터로 전하고, 옛 버전이면 이유를 알린다", async () => {
    database.exec("INSERT INTO credential_vault_entries(id, owner_type, owner_id, purpose, secret_name, encrypted_value, nonce, auth_tag, version) VALUES ('c', 'system', 'n', 'federation', 't', x'00', x'00', x'00', 1); INSERT INTO federation_nodes(id, name, base_url, token_credential_id) VALUES ('mac', '작업용 맥', 'http://tunnel.invalid', 'c')");
    const { token } = links.create("mac", 7, "ios-app", 1);
    expect(await (await sync(token, { kind: "site", site: "example.com", cookies: [] })).json()).toEqual({ project: "ios-app", computer: "작업용 맥" });
    expect(forwarded.at(-1)).toEqual({ nodeId: "mac", path: "/projects/7/browser-import", body: { kind: "site", site: "example.com", cookies: [] } });
    reply = { status: 200, body: new TextEncoder().encode("<!doctype html>"), contentType: "text/html" };
    expect((await (await sync(token, { kind: "bookmarks", bookmarks: [] })).json() as { error: string }).error).toContain("업데이트해야");
    expect(() => links.create("none", 1, "x", 1)).toThrow("찾을 수 없습니다");
    expect(() => links.create(null, 99, "x", 1)).toThrow("찾을 수 없습니다");
  });

  it("같은 사이트 아래에 WAM이 있으면 WAM의 로그인은 이 컴퓨터에도 다른 컴퓨터에도 넣지 않는다", async () => {
    const cookies = ["wam.example.com", "a.wam.example.com", ".example.com", "shop.example.com"].map((domain) => ({ name: "s", value: domain, domain, path: "/" }));
    const domains = (body: any): string[] => body.cookies.map((cookie: any) => cookie.domain);
    reply = { status: 200, body: new TextEncoder().encode("{}"), contentType: "application/json" };
    for (const [node, project] of [[null, 1], ["mac", 7]] as const) expect((await sync(links.create(node, project, "x", 1).token, { kind: "site", site: "example.com", cookies })).status).toBe(200);
    expect(domains(received.at(-1)!.body)).toEqual([".example.com", "shop.example.com"]);
    expect(domains(forwarded.at(-1)!.body)).toEqual([".example.com", "shop.example.com"]);
  });

  it("로그아웃한 뒤 늦게 도착한 옛 로그인은 버리고, 겹친 요청은 차례대로 넣는다", async () => {
    const { token } = links.create(null, 1, "x", 1); const cookie = { name: "s", value: "old", domain: "example.com", path: "/" };
    const start = received.length; const send = (order: number, cookies: object[]): Promise<Response> => sync(token, { kind: "site", site: "example.com", order, cookies });
    expect((await send(20, [])).status).toBe(200);
    // 넣지 않은 요청을 성공으로 답하면 보낸 쪽이 지운 줄 안다.
    expect((await send(10, [cookie])).status).toBe(400);
    expect(received.slice(start).map((item) => item.body.cookies)).toEqual([[]]);
    let open!: () => void; hold = new Promise((resolve) => { open = resolve; });
    const slow = send(30, [cookie]); await new Promise((resolve) => setTimeout(resolve, 50));
    const fast = send(40, []); await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toHaveLength(start + 1);
    open(); await Promise.all([slow, fast]); hold = undefined;
    expect(received.slice(start + 1).map((item) => item.body.cookies.length)).toEqual([1, 0]);
    // 같은 코드를 쓰는 다른 브라우저의 차례와는 견주지 않는다.
    expect((await sync(token, { kind: "site", site: "example.com", sender: "other", order: 1, cookies: [] })).status).toBe(200);
  });

  it("줄을 서는 사이 연결을 끊으면 기다리던 요청은 넣지 않는다", async () => {
    const { token, link } = links.create(null, 1, "x", 1); const start = received.length;
    let open!: () => void; hold = new Promise((resolve) => { open = resolve; });
    const [first, second] = ["a.com", "b.com"].map((site) => sync(token, { kind: "site", site, cookies: [] }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    links.remove(link.id); open();
    expect([(await first).status, (await second).status]).toEqual([200, 400]); hold = undefined;
    expect(received.slice(start).map((item) => item.body.site)).toEqual(["a.com"]);
  });

  it("고른 사이트가 아닌 쿠키, 잘못된 형식과 위험한 북마크는 받지 않는다", () => {
    const cookie = { name: "s", value: "v", domain: "www.example.com", path: "/" };
    expect(parseLoginImport({ kind: "site", site: "example.com", cookies: [cookie] })).toMatchObject({ cookies: [{ expires: -1, secure: false }] });
    for (const domain of ["example.org", ".com", "evil-example.com", "example.com.evil.io"]) expect(() => parseLoginImport({ kind: "site", site: "example.com", cookies: [{ ...cookie, domain }] }), domain).toThrow();
    for (const site of ["www.example.com", "", "a/b", "*"]) expect(() => parseLoginImport({ kind: "site", site, cookies: [] }), site).toThrow();
    expect(() => parseLoginImport({ kind: "site", site: "example.com", cookies: Array(501).fill(cookie) })).toThrow();
    expect(parseLoginImport({ kind: "bookmarks", bookmarks: [{ title: "a", url: "https://a.com" }, { title: "b", url: "javascript:alert(1)" }, null] })).toEqual({ kind: "bookmarks", bookmarks: [{ title: "a", url: "https://a.com" }] });
  });

  it("내려받은 압축 파일에 확장 프로그램이 모두 들어 있다", async () => {
    const zip = Buffer.from(await (await fetch(`${base}/api/browser-links/extension.zip`)).arrayBuffer()).toString("latin1");
    for (const name of fs.readdirSync(EXTENSION)) expect(zip).toContain(`wam-browser-extension/${name}`);
  });

  describe.skipIf(!fs.existsSync(chromium.executablePath()))("실제 크로미움에 설치한 확장 프로그램", () => {
    let context: BrowserContext; let popup: Page;
    beforeAll(async () => {
      // 권한을 묻는 창은 시험에서 누를 수 없어, 같은 코드에 권한만 미리 준다.
      const folder = path.join(root, "extension");
      fs.cpSync(EXTENSION, folder, { recursive: true });
      const manifest = JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf8"));
      manifest.permissions.push(...manifest.optional_permissions, "tabs"); manifest.host_permissions = manifest.optional_host_permissions;
      delete manifest.optional_permissions; delete manifest.optional_host_permissions;
      fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
      context = await chromium.launchPersistentContext(path.join(root, "profile"), {
        channel: "chromium", headless: true, chromiumSandbox: false, locale: "ko-KR",
        args: [`--disable-extensions-except=${folder}`, `--load-extension=${folder}`, "--host-resolver-rules=MAP *.shop.test 127.0.0.1"],
      });
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
      popup = await context.newPage();
      await popup.setViewportSize({ width: 330, height: 520 });
      await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
    }, 60_000);
    afterAll(() => context?.close());

    // 창에서 단추를 눌러 권한을 받은 것과 같은 순서로 시킨다.
    const call = (message: object): Promise<any> => popup.evaluate((value) => (globalThis as any).chrome.runtime.sendMessage(value), message);
    const begin = async (pending: object): Promise<string> => { const id = crypto.randomUUID(); await call({ action: "begin", pending: { ...pending, id } }); return id; };
    const choose = async (pending: object): Promise<any> => call({ action: "finish", id: await begin(pending) });

    it("늦게 끝난 앞선 연결은 새 연결을 덮어쓰거나 끊은 연결을 되살리지 않는다", async () => {
      const [slow, fast] = ["slow", "fast"].map((name) => ({ kind: "link", link: { origin: base, token: links.create(null, 1, name, 1).token } }));
      const linked = (): Promise<any> => popup.evaluate(() => (globalThis as any).chrome.storage.local.get(["link", "sites"]));
      const hold = async (): Promise<{ answer: Promise<any>; open: () => void }> => {
        let open!: () => void; const at = hellos; holdHello = new Promise((resolve) => { open = resolve; });
        const answer = choose(slow); await vi.waitFor(() => expect(hellos).toBe(at + 1)); holdHello = undefined;
        return { answer, open };
      };
      const first = await hold();
      expect(await choose(fast)).toMatchObject({ ok: true });
      await choose({ kind: "site", site: "shop.test" });
      first.open();
      expect(await first.answer).toMatchObject({ ok: false, error: expect.stringContaining("쓰지 않았습니다") });
      expect(await linked()).toMatchObject({ link: { project: "fast" }, sites: { "shop.test": {} } });
      const second = await hold();
      await call({ action: "unlink" }); second.open();
      expect(await second.answer).toMatchObject({ ok: false });
      expect(await linked()).toEqual({ link: null, sites: {} });
      // 앞 연결에서 고른 사이트를 다른 연결로 보내지 않는다.
      await choose(fast);
      const third = await hold(); const late = await begin({ kind: "site", site: "shop.test" });
      third.open(); expect(await third.answer).toMatchObject({ ok: true });
      const at = received.length;
      expect(await call({ action: "finish", id: late })).toMatchObject({ ok: false, error: expect.stringContaining("연결이 바뀌어") });
      expect(await linked()).toMatchObject({ link: { project: "slow" }, sites: {} }); expect(received).toHaveLength(at);
      await call({ action: "unlink" });
    }, 40_000);

    it("보낼 것을 모으는 사이 연결을 끊거나 그만두면 보내지 않는다", async () => {
      const worker = context.serviceWorkers()[0];
      // 브라우저에서 읽는 일을 붙들어 둔다. open을 부르면 읽은 것을 준다.
      const holding = async (api: "bookmarks" | "cookies", name: "getTree" | "getAll"): Promise<{ started(): Promise<boolean>; open(): Promise<void> }> => {
        await worker.evaluate(([area, method]) => {
          const scope = globalThis as any; const target = scope.chrome[area]; const real = target[method].bind(target); scope.started = false;
          target[method] = async (...args: unknown[]) => { target[method] = real; scope.started = true; await new Promise((resolve) => { scope.release = resolve; }); return real(...args); };
        }, [api, name]);
        return { started: () => worker.evaluate(() => (globalThis as any).started), open: () => worker.evaluate(() => { (globalThis as any).release(); }) };
      };
      const connect = (): Promise<any> => choose({ kind: "link", link: { origin: base, token: links.create(null, 1, "shop", 1).token } });
      await connect(); const start = received.length;
      let held = await holding("bookmarks", "getTree"); const sending = choose({ kind: "bookmarks" });
      await vi.waitFor(async () => expect(await held.started()).toBe(true));
      await call({ action: "unlink" }); await held.open();
      expect(await sending).toMatchObject({ ok: false, error: expect.stringContaining("보내지 않았습니다") });
      await connect(); held = await holding("cookies", "getAll"); const login = choose({ kind: "site", site: "shop.test" });
      await vi.waitFor(async () => expect(await held.started()).toBe(true));
      await call({ action: "unlink" }); await held.open(); await login;
      expect(received).toHaveLength(start);
      // 취소한 일은 권한을 늦게 받아도 하지 않고, 했다고 답하지도 않는다.
      await connect(); const id = await begin({ kind: "bookmarks" }); await call({ action: "cancel", id });
      expect(await call({ action: "finish", id })).toMatchObject({ ok: false });
      expect(received).toHaveLength(start);
      expect(await choose({ kind: "bookmarks" })).toMatchObject({ ok: true }); expect(received).toHaveLength(start + 1);
      await call({ action: "unlink" });
    }, 40_000);

    it("연결하고 고른 사이트만 보내며, 로그아웃하면 따라가고, 그만 보내면 지운다", async () => {
      const start = received.length;
      const { token } = links.create(null, 1, "shop", 1);
      await popup.getByLabel("연결 코드").fill(code(base, token));
      await popup.getByRole("button", { name: "연결", exact: true }).click();
      await popup.getByRole("heading", { name: "shop" }).waitFor();
      const port = new URL(base).port;
      const site = await context.newPage();
      await site.goto(`http://www.shop.test:${port}/login`);
      expect(received).toHaveLength(start);
      await choose({ kind: "site", site: "shop.test" });
      const last = (): any => received.filter((item) => item.body.site === "shop.test").at(-1)?.body;
      await vi.waitFor(() => expect(last()?.cookies.map((cookie: any) => `${cookie.name}=${cookie.value}`).sort()).toEqual(["remember=1", "session=abc"]), { timeout: 8_000 });
      expect(last().cookies.find((cookie: any) => cookie.name === "session")).toMatchObject({ httpOnly: true, expires: -1, domain: "www.shop.test" });
      await popup.locator("#sites").getByText("shop.test").waitFor();
      fs.mkdirSync("artifacts", { recursive: true });
      await popup.screenshot({ path: "artifacts/290-extension.png" });
      await site.goto(`http://www.shop.test:${port}/logout`);
      await vi.waitFor(() => expect(last().cookies).toEqual([]), { timeout: 10_000 });
      // WAM이 꺼져 있으면 지웠다고 하지 않고, 연결될 때까지 기억했다가 지운다.
      down = true;
      const before = received.length;
      await popup.getByRole("button", { name: "그만 보내기" }).click();
      await popup.getByText("아직 WAM에서 지우지 못했습니다").waitFor();
      await popup.getByText("WAM에 연결되면 지웁니다").waitFor();
      await popup.screenshot({ path: "artifacts/290-extension-removing.png" });
      down = false;
      await popup.evaluate(() => (globalThis as any).chrome.alarms.create("flush", { delayInMinutes: 0.01 }));
      await vi.waitFor(() => expect(received.slice(before).map((item) => item.body.cookies)).toEqual([[]]), { timeout: 8_000 });
      await vi.waitFor(async () => expect(await popup.locator("#sites li").count()).toBe(0));
      // 다시 보내다가 그만 보내면 바로 지운다.
      await choose({ kind: "site", site: "shop.test" });
      await popup.getByRole("button", { name: "그만 보내기" }).click();
      await popup.getByText("shop.test의 로그인을 WAM에서 지웠습니다.").waitFor();
      // 컴퓨터의 시계가 뒤로 가도 보낸 차례는 늘 커져, 지우라는 요청이 버려지지 않는다.
      const orders = received.filter((item) => item.body.site === "shop.test").length;
      await popup.evaluate(() => (globalThis as any).chrome.storage.local.get("link").then(({ link }: any) => (globalThis as any).chrome.storage.local.set({ link: { ...link, order: Date.now() + 3_600_000 } })));
      await choose({ kind: "site", site: "shop.test" });
      await popup.getByRole("button", { name: "그만 보내기" }).click();
      await popup.getByText("shop.test의 로그인을 WAM에서 지웠습니다.").waitFor();
      expect(received.filter((item) => item.body.site === "shop.test").length).toBe(orders + 2);
      // 앞 연결로 보낸 답이 늦게 와도, 새로 연결한 뒤에 고른 사이트를 보낸 것으로 치지 않는다.
      let open!: () => void; hold = new Promise((resolve) => { open = resolve; });
      const waiting = choose({ kind: "site", site: "shop.test" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await call({ action: "unlink" });
      const next = links.create(null, 1, "second", 1);
      await choose({ kind: "link", link: { origin: base, token: next.token } });
      const again = choose({ kind: "site", site: "shop.test" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const at = received.length; open(); hold = undefined;
      await Promise.all([waiting, again]);
      expect(received.slice(at).map((item) => item.body.site)).toEqual(["shop.test", "shop.test"]);
      // 규칙이 바뀌기 전에 고른 이름은 지우고 다시 고르게 한다.
      await popup.evaluate(() => (globalThis as any).chrome.storage.local.set({ rules: 1, sites: { "github.io": { at: 1, dirty: false, rev: 1 }, "www.net.fr": { at: 1, dirty: false, rev: 1 }, "shop.test": { at: 1, dirty: false, rev: 1 } } }).then(() => (globalThis as any).chrome.alarms.create("flush", { delayInMinutes: 0.01 })));
      await vi.waitFor(() => expect(received.slice(at + 2).map((item) => [item.body.site, item.body.cookies.length]).sort()).toEqual([["github.io", 0], ["net.fr", 0]]), { timeout: 8_000 });
      await vi.waitFor(async () => expect(await popup.locator("#sites li").allTextContents()).toHaveLength(1));
      await popup.getByRole("button", { name: "그만 보내기" }).click();
      await popup.getByText("shop.test의 로그인을 WAM에서 지웠습니다.").waitFor();
      const count = received.length;
      await site.goto(`http://www.shop.test:${port}/login`);
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      expect(received).toHaveLength(count);
    }, 60_000);
  });
});
