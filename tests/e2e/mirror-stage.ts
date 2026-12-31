import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import express from "express";
import { WebSocket as NodeWebSocket } from "ws";
import { createWebSession, type AuthenticatedRequest } from "../../src/server/core/auth";
import type { AppConfig } from "../../src/server/core/config";
import { openDatabase } from "../../src/server/core/database";
import { createBrowserRouter } from "../../src/server/routes/browser-routes";
import { findBrowserExecutable } from "../../src/server/services/browser-rules";
import { ChatBrowserService } from "../../src/server/services/chat-browser";
import { ChatGrants } from "../../src/server/services/chat-grants";
import { CredentialVault } from "../../src/server/services/credential-vault";
import { RealtimeHub } from "../../src/server/services/realtime";
import { closeLeftBrowsers, quietBrowser } from "../quiet-browser";

type Json = Record<string, any>;

// 직접 그리기(#376)를 실제 브라우저, 실제 실시간 연결, 실제 화면으로 확인하는 무대. 다른 e2e와 달리 원격 브라우저도 진짜로 켠다.
// delay는 휴대폰에서 메인까지의 편도 시간이다. 메시지와 그림 요청에 모두 넣는다. rate는 화면이 1초에 받을 수 있는 글자 수다. 앞의 것을 다 받아야 다음 것이 온다. outside를 주면 그 이름의 사이트가 바깥 사이트인 것처럼 이 컴퓨터의 서버로 이어진다.
export async function startStage(delay = 0, outside = "", rate = Infinity) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mirror-e2e-")); const database = openDatabase({ dataDir: root } as AppConfig);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin'); INSERT INTO projects(id, name, path) VALUES (1, 'shop', '/tmp/shop'); INSERT INTO chats(id, project_id, provider, title, tmux_name, status) VALUES (1, 1, 'claude', 'shop', 'c1', 'running')");
  const app = express(); const server = http.createServer(app); const hub = new RealtimeHub(server, database); let executable = quietBrowser(findBrowserExecutable());
  if (outside) { const file = path.join(root, "outside-browser"); fs.writeFileSync(file, `#!/bin/sh\nexec '${executable}' '--host-resolver-rules=MAP ${outside} 127.0.0.1' "$@"\n`, { mode: 0o700 }); executable = file; }
  const lookup = async (host: string): Promise<string[]> => host === outside ? ["93.184.216.34"] : ["127.0.0.1"];
  const service = new ChatBrowserService({ database, dataDir: root, ownUrls: ["http://127.0.0.1:1"], vault: new CredentialVault(database, root), capacity: () => ({ cpuCores: 4, availableMemory: 8e9, cpuUsage: 0 }), executable: () => executable, transport: hub, lookup });
  hub.setBrowserHandlers({
    view: (chatId, viewport) => void service.view(chatId, viewport).catch(() => undefined), unview: (chatId) => service.unview(chatId), frameSeen: (chatId) => service.frameSeen(chatId), input: (chatId, input) => service.input(chatId, input),
    mirror: (chatId, on) => service.mirror(chatId, on), mirrorSeen: (chatId) => service.mirrorSeen(chatId), shot: (chatId, key, nodes, answer) => service.shot(chatId, key, nodes, answer), reframe: (chatId, fresh) => service.reframe(chatId, fresh),
  });
  app.use(express.json(), (request, _response, next) => { Object.assign(request as AuthenticatedRequest, { authUser: { id: 1, username: "admin", role: "admin" }, authSession: { temporary: false } }); next(); });
  app.use("/api", createBrowserRouter(service, new ChatGrants(database)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo; const { token } = createWebSession(database, { sessionTtlHours: 1 } as unknown as AppConfig, 1)!;
  const sent: Json[] = []; const received: Json[] = []; let bytes = 0; const wait = (): Promise<void> => delay ? new Promise((resolve) => setTimeout(resolve, delay)) : Promise.resolve();
  // 답을 보내지 않게 붙잡아 둔 화면(앱을 뒤로 보낸 휴대폰)
  const held = new Map<Page, Array<() => void>>(); const lines = new Map<Page, { close: () => void }>();
  // 이만큼의 자원 요청은 회선이 끊긴 것처럼 실패한다.
  let refusals = 0;
  // 직접 그린 문서가 실제로 부른 WAM의 주소. 보안 정책이 막은 것은 여기까지 오지 않는다.
  const inner: string[] = [];
  // 채팅 화면을 열고 브라우저 칸을 펼친다. url이 비어 있으면 이미 켜 둔 브라우저를 함께 본다.
  const open = async (page: Page, url: string, device?: "phone", fast = true): Promise<void> => {
    if (fast) await page.addInitScript({ content: "try { localStorage.setItem('wam-browser-fast', '1'); } catch { /* 틀 안 */ }" });
    await page.routeWebSocket("**/ws**", (route) => {
      const upstream = new NodeWebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: `web_agent_manager_session=${token}` } });
      const ready = new Promise<void>((resolve) => upstream.once("open", () => resolve()));
      // 이어지기 전에 화면을 닫으면 오류로 알려 온다.
      upstream.on("error", () => undefined);
      let line = Promise.resolve(); lines.set(page, { close: () => { upstream.terminate(); void route.close({ code: 4_000 }); } });
      const arrive = (size: number): Promise<void> => { if (rate !== Infinity) line = line.then(() => new Promise((resolve) => setTimeout(resolve, size / rate * 1_000))); return line.then(wait); };
      // 구멍 사진(shot)도 묶음과 같은 줄로 온다.
      upstream.on("message", (raw) => { const text = raw.toString(); if (text.startsWith('{"type":"browser_')) { bytes += text.length; received.push({ type: /"kind":"shot"/.test(text.slice(0, 200)) ? "browser_shot" : /"type":"(\w+)"/.exec(text)![1], size: text.length, at: Date.now(), page }); } void arrive(text.length).then(() => route.send(text)); });
      route.onMessage((text) => { const message = JSON.parse(String(text)) as Json; if (String(message.type).startsWith("browser_")) sent.push({ ...message, at: Date.now() }); const pass = (): void => void wait().then(() => ready).then(() => { if (upstream.readyState === NodeWebSocket.OPEN) upstream.send(String(text)); }); const kept = held.get(page); if (kept && message.type === "browser_mirror_ack") kept.push(pass); else pass(); });
      route.onClose(() => upstream.terminate());
    });
    await page.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url()); if (route.request().frame().parentFrame()) inner.push(pathname);
      if (pathname === "/api/chats/1/browser/app") return route.fulfill({ status: 404, json: { error: "없음" } });
      if (pathname.startsWith("/api/chats/1/browser")) {
        if (refusals && pathname.includes("/asset/")) { refusals -= 1; return route.abort(); }
        await wait(); const reply = await route.fetch({ url: `http://127.0.0.1:${port}${pathname}` }).catch(() => null); await wait();
        return reply ? route.fulfill({ response: reply }).catch(() => undefined) : route.abort().catch(() => undefined);
      }
      const responses: Json = {
        "/api/auth/me": { user: { id: 1, username: "ui-test", role: "admin" }, csrfToken: "ui-test" }, "/api/providers": { providers: [{ id: "claude", label: "Claude", usageWindowId: "five_hour", supportsPermissionMode: false }] },
        "/api/projects": { projects: [{ id: 1, name: "shop", path: "/tmp/shop" }] }, "/api/chats": { chats: [{ id: 1, project_id: 1, provider: "claude", status: "running", title: "주문 화면" }] },
        "/api/chats/1/messages": { messages: [{ id: "m1", role: "user", kind: "text", content: "화면 확인", createdAt: "2026-12-28T00:00:00.000Z" }], hasMore: false, queuedPrompts: [] },
        "/api/approvals": { approvals: [] }, "/api/usage": { usage: [] }, "/api/system": { latest: null }, "/api/runtime": {}, "/api/slack": { enabled: false }, "/api/ntfy": { enabled: false },
      };
      return route.fulfill({ json: responses[pathname] ?? {} });
    });
    if (device) { await service.open(1, null, 1, "ko"); await service.command(1, "device", undefined, device); }
    if (url) await service.open(1, url, 1, "ko");
    await page.goto("/?tab=chat&project=1&chat=1");
    await expect(page.getByText("화면 확인", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "브라우저", exact: true }).click();
  };
  return {
    service, hub, open, inner,
    // 화면의 답을 붙잡아 두었다가(앱을 뒤로 보낸 휴대폰) 한꺼번에 보낸다.
    hold: (page: Page): void => void held.set(page, []), release: (page: Page): void => { const kept = held.get(page) ?? []; held.delete(page); for (const pass of kept) pass(); },
    refuse: (count: number): void => { refusals = count; }, refusals: (): number => refusals,
    // 회선이 한 번 끊긴다. 화면이 스스로 다시 잇는다.
    cut: (page: Page): void => lines.get(page)!.close(),
    sent, received, bytes: () => bytes,
    // 원격 브라우저의 페이지
    remote: (): any => [...(service as any).sessions.values()][0].page,
    // 크롬이 화면 사진을 만들고 있는지
    casting: (): boolean => Boolean([...(service as any).sessions.values()][0].stopFrames),
    inputs: (kind: string): Json[] => sent.filter((item) => item.type === "browser_input" && item.input.kind === kind).map((item) => item.input),
    close: async (): Promise<void> => { await service.shutdown(); hub.close(); server.closeAllConnections(); server.close(); await closeLeftBrowsers([path.join(root, "browser-profiles", "project-1")]).catch(() => undefined); database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); },
  };
}

// 직접 그린 페이지
export const drawn = (page: Page) => page.frameLocator("iframe.browser-page:not(.waiting)");

// 손가락으로 쓸어 올린다(음수면 내린다). 브라우저가 스스로 굴리게 진짜 터치를 낱개로 보낸다. 크롬의 합친 손짓은 버전에 따라 무시된다.
export async function swipe(page: Page, distance: number, x = 190, y = distance > 0 ? 700 : 200): Promise<void> {
  const cdp = await page.context().newCDPSession(page); const touch = (type: string, at?: number): Promise<unknown> => cdp.send("Input.dispatchTouchEvent", { type: type as "touchMove", touchPoints: at === undefined ? [] : [{ x, y: at }] });
  for (let left = Math.abs(distance); left > 0; left -= 500) {
    const go = Math.sign(distance) * Math.min(500, left); await touch("touchStart", y);
    for (let step = 1; step <= 12; step += 1) { await touch("touchMove", y - go * step / 12); await page.waitForTimeout(12); }
    await touch("touchEnd");
  }
  await cdp.detach();
}
