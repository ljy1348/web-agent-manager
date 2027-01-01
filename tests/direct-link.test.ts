import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { Readable } from "node:stream";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { createSessionLoader, createWebSession, requireAuth, requireCsrf, type AuthenticatedRequest } from "../src/server/core/auth";
import { openDatabase } from "../src/server/core/database";
import { createNetworkCapability, DEFAULT_TRUSTED_NETWORKS } from "../src/server/core/network";
import { createFederationLinkRouter, createFederationPairRouter, restrictTunnelRequests } from "../src/server/routes/federation-routes";
import { CredentialVault } from "../src/server/services/credential-vault";
import { DirectLinkSettings, stunServers } from "../src/server/services/direct-links";
import { DirectTransport } from "../src/server/services/direct-transport";
import { authenticateFederationAgent, FederationService } from "../src/server/services/federation";
import { FederationPairingService, FederationUplinkService } from "../src/server/services/federation-pairing";
import { isVisitSocket, MainRoutes, type MainRoute } from "../src/server/services/main-route";
import { RealtimeHub } from "../src/server/services/realtime";
import { formatPairingLink, parsePairingLink } from "../src/server/services/tunnel-crypto";
import { TunnelHub } from "../src/server/services/tunnel-hub";
import { isTunnelSocket } from "../src/server/services/tunnel-uplink";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// 직접 연결까지 갖춘 WAM 한 대. 메인으로 가는 웹소켓 통로가 옮긴 바이트를 세어 어느 길로 갔는지 확인한다.
// visits면 연결된 컴퓨터의 앱 접속을 받고, routes를 주면 앱이 켠 서버처럼 길을 알린다(#334).
async function installation({ visits = false, routes }: { visits?: boolean; routes?: MainRoutes } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-direct-"));
  const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
  const config = { rootDir: root, homeDir: root, dataDir, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", allowedRoots: [root], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } } as AppConfig;
  const database = openDatabase(config);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  const vault = new CredentialVault(database, dataDir);
  const app = express(); const server = http.createServer(app);
  let relayed = 0;
  server.on("connection", (socket) => { if (!isTunnelSocket(socket) && !isVisitSocket(socket)) socket.on("data", (chunk: Buffer) => { relayed += chunk.length; }); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const federation = new FederationService(database, vault, "http://10.0.0.1:1", new TunnelHub(3_000));
  const pairing = new FederationPairingService(federation, "http://10.0.0.1:1");
  const uplinks = new FederationUplinkService(database, vault, url, server, routes);
  const transport = new DirectTransport(path.resolve(".")); const settings = new DirectLinkSettings(database);
  const links = federation.enableDirect(transport, settings, [], visits ? server : undefined);
  const realtime = new RealtimeHub(server, database, url, undefined, 720, federation);
  app.use(express.json()); app.use(createNetworkCapability(DEFAULT_TRUSTED_NETWORKS)); app.use(createSessionLoader(database)); app.use(authenticateFederationAgent(database)); app.use(restrictTunnelRequests);
  app.use("/api", createFederationPairRouter(database, pairing)); app.use("/api", requireAuth, requireCsrf);
  app.use("/api", createFederationLinkRouter(database, pairing, uplinks, { transport, settings, links }));
  app.get("/api/projects", (request: AuthenticatedRequest, response) => response.json({ user: request.authUser!.username, trusted: request.trustedNetwork }));
  app.get("/api/files/big", (_request, response) => response.type("application/octet-stream").send(Buffer.alloc(20_000_000, 7)));
  app.get("/api/files/slow", (_request, response) => { response.type("text"); response.write("시작"); });
  app.post("/api/files/upload", (request, response) => { const hash = crypto.createHash("sha256"); request.on("data", (chunk) => hash.update(chunk)).on("end", () => response.json({ hash: hash.digest("hex") })); });
  cleanups.push(async () => {
    uplinks.close(); realtime.close(); federation.close(); transport.close(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.close(); fs.rmSync(root, { recursive: true, force: true });
  });
  const link = (): string => formatPairingLink({ ...parsePairingLink(pairing.createLink(1).link), origin: url });
  const session = (): string => `web_agent_manager_session=${createWebSession(database, config, 1)!.token}`;
  return { session, database, server, url, federation, pairing, uplinks, link, transport, settings, links, relayed: () => relayed, worker: () => (transport as unknown as { worker?: { pid: number; kill(signal: string): void } }).worker };
}
const json = (result: { body: Uint8Array }): Record<string, unknown> => JSON.parse(Buffer.from(result.body).toString());
const DIRECT = { timeout: 20_000, interval: 50 };

// 두 대를 링크로 잇고 직접 연결이 열릴 때까지 기다린다.
async function pair() {
  const [main, pc] = [await installation(), await installation()];
  await pc.uplinks.connect(main.link(), "맥미니", 1);
  const [node] = main.federation.list();
  await expect.poll(() => pc.uplinks.list()[0].state).toBe("connected");
  return { main, pc, node };
}

describe("컴퓨터끼리 직접 연결 #167", () => {
  it("직접 연결이 막 열린 순간에 요청이 몰려도 메인 주소로 흘러가지 않는다", async () => {
    const { main, node } = await pair();
    await expect.poll(() => main.federation.isDirect(node.id), { timeout: 20_000, interval: 1 }).toBe(true);
    const before = main.relayed();
    const results = await Promise.all([...Array.from({ length: 30 }, () => main.federation.request(node.id, "/projects")), main.federation.request(node.id, "/files/big")]);
    expect(results.every((result) => result.status === 200)).toBe(true);
    expect(main.relayed() - before).toBeLessThan(200_000);
  }, 60_000);

  it("링크로 이으면 스스로 직접 연결하고, 파일과 실시간 통신이 메인 주소를 거치지 않는다", async () => {
    const { main, pc, node } = await pair();
    expect(json(await main.federation.request(node.id, "/projects"))).toEqual({ user: "admin", trusted: true });
    await expect.poll(() => main.federation.isDirect(node.id), DIRECT).toBe(true);
    await expect.poll(() => pc.uplinks.list()[0].direct, DIRECT).toBe(true);
    await expect.poll(async () => (await main.federation.request(node.id, "/projects")).status, DIRECT).toBe(200);

    const before = main.relayed();
    const [big, ...many] = await Promise.all([main.federation.request(node.id, "/files/big"), ...Array.from({ length: 40 }, () => main.federation.request(node.id, "/projects"))]);
    expect(Buffer.from(big.body).equals(Buffer.alloc(20_000_000, 7))).toBe(true);
    expect(many.every((result) => result.status === 200)).toBe(true);
    const body = crypto.randomBytes(20_000_000);
    expect(json(await main.federation.upload(node.id, "/files/upload", Readable.from([body]), { "content-type": "application/octet-stream" }))).toEqual({ hash: crypto.createHash("sha256").update(body).digest("hex") });
    // 외부망 접속자 기준은 직접 연결에서도 그대로다.
    expect(json(await main.federation.request(node.id, "/projects", "GET", undefined, 5_000, { "x-wam-client-network": "external" }))).toMatchObject({ trusted: false });
    // 20MB를 받는 동안 웹소켓 통로로는 확인 신호 정도만 오간다.
    expect(main.relayed() - before).toBeLessThan(200_000);

    const front = http.createServer();
    new WebSocketServer({ server: front }).on("connection", (socket) => { void main.federation.relaySocket(node.id, socket); });
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { front.closeAllConnections(); front.close(); });
    const browser = new WebSocket(`ws://127.0.0.1:${(front.address() as AddressInfo).port}`); const received: string[] = [];
    browser.on("message", (data) => received.push(String(data))); browser.on("open", () => browser.send(JSON.stringify({ type: "ping" })));
    await expect.poll(() => received.length).toBeGreaterThan(0);
    browser.terminate();
  }, 60_000);

  it("직접 연결 프로세스가 죽으면 진행 중이던 요청만 실패하고, 바로 메인 주소로 돌아갔다가 다시 직접 연결한다", async () => {
    const { main, pc, node } = await pair();
    await expect.poll(() => main.federation.isDirect(node.id), DIRECT).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const stuck = main.federation.request(node.id, "/files/slow", "GET", undefined, 30_000).then(() => "끝남", () => "실패");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const first = main.worker()!.pid;
    main.worker()!.kill("SIGKILL");
    expect(await stuck).toBe("실패");
    await expect.poll(() => main.federation.isDirect(node.id)).toBe(false);
    expect(json(await main.federation.request(node.id, "/projects"))).toMatchObject({ user: "admin" });
    // 다시 잇는 첫 시도가 실패하면 제한시간(25초)과 재시도 간격(30초)이 지나야 이어진다. 느린 컴퓨터에서도 거기까지 기다린다.
    await expect.poll(() => main.federation.isDirect(node.id), { ...DIRECT, timeout: 75_000 }).toBe(true);
    expect(main.worker()!.pid).not.toBe(first);
    expect((await main.federation.request(node.id, "/projects")).status).toBe(200);
    // 메인에서 연결을 해제하면 직접 연결도 닫힌다.
    main.federation.remove(node.id);
    await expect.poll(() => pc.uplinks.list()[0].direct, DIRECT).toBe(false);
  }, 130_000);

  it("어느 쪽이든 끄면 메인 주소를 거치고, 다시 켜면 직접 연결한다", async () => {
    const { main, pc, node } = await pair();
    await expect.poll(() => main.federation.isDirect(node.id), DIRECT).toBe(true);
    main.settings.enabled = false; main.links.applySettings();
    expect(main.federation.isDirect(node.id)).toBe(false);
    expect((await main.federation.request(node.id, "/projects")).status).toBe(200);
    await expect.poll(() => pc.uplinks.list()[0].direct, DIRECT).toBe(false);
    // PC가 꺼 두었으면 메인이 켜도 연결하지 않는다.
    pc.settings.enabled = false; main.settings.enabled = true; main.links.applySettings();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(main.federation.isDirect(node.id)).toBe(false);
    pc.settings.enabled = true; main.links.applySettings();
    await expect.poll(() => main.federation.isDirect(node.id), DIRECT).toBe(true);
  }, 60_000);

  it("받는 쪽이 느리면 보내는 쪽을 멈춰 메모리에 쌓지 않는다", async () => {
    const [left, right] = [new DirectTransport(path.resolve(".")), new DirectTransport(path.resolve("."))];
    cleanups.push(() => { left.close(); right.close(); });
    const streams: Record<string, import("node:net").Socket[]> = { a: [], b: [] }; const opened: string[] = [];
    const handlers = (name: "a" | "b") => ({ opened: () => { opened.push(name); }, closed: () => undefined, stream: (socket: import("node:net").Socket) => { streams[name].push(socket); } });
    const offer = await left.start("x", handlers("a"), []);
    left.answer("x", await right.start("y", handlers("b"), [], offer));
    await expect.poll(() => opened.length, DIRECT).toBe(2);
    const sender = await left.openStream("x");
    await expect.poll(() => streams.b.length, DIRECT).toBe(1);
    const [receiver] = streams.b;
    expect(streams.a).toHaveLength(0);
    // 받는 쪽이 읽지 않는 동안 40MB를 보낸다. 소켓 버퍼와 약속한 양(4MB)을 넘지 않아야 한다.
    const chunk = crypto.randomBytes(1024 * 1024); const hash = crypto.createHash("sha256"); let written = 0;
    const send = (async () => { for (let index = 0; index < 40; index += 1) { hash.update(chunk); if (!sender.write(chunk)) await new Promise((resolve) => sender.once("drain", resolve)); written += chunk.length; } sender.end(); })();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(written).toBeLessThan(16 * 1024 * 1024);
    const got = crypto.createHash("sha256"); let bytes = 0;
    receiver.on("data", (data: Buffer) => { got.update(data); bytes += data.length; });
    receiver.resume();
    await send; await new Promise((resolve) => receiver.once("end", resolve));
    expect([bytes, got.digest("hex")]).toEqual([40 * 1024 * 1024, hash.digest("hex")]);
    // 한도를 넘겨 부탁한 통로는 기다리게 두지 않고 거절하고, 자리가 나면 다시 열린다.
    const results = await Promise.allSettled(Array.from({ length: 70 }, () => left.openStream("x")));
    const opens = results.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
    expect(opens.length).toBeGreaterThan(50); expect(opens.length).toBeLessThan(70);
    for (const socket of opens) socket.destroy();
    for (const socket of streams.b) socket.destroy();
    await expect.poll(() => left.openStream("x").then(() => true, () => false), DIRECT).toBe(true);
    const cut = left.openStream("x"); left.drop("x");
    await expect(cut).rejects.toThrow();
  }, 60_000);

  it("같은 메인에 두 번 연결돼 있으면 먼저 것이 끊겨도 나중 것이 연 길은 남는다 (#334)", async () => {
    let routes: MainRoute[] = []; const mainRoutes = new MainRoutes((next) => { routes = next; }); const [first, second] = [{}, {}];
    const visit = async (): Promise<never> => { throw new Error("통로 없음"); };
    await mainRoutes.start("https://main.example", first, visit);
    await mainRoutes.start("https://main.example", second, visit);
    const [route] = routes;
    mainRoutes.stop("https://main.example", first);
    expect(routes).toEqual([route]);
    mainRoutes.stop("https://main.example", second);
    expect(routes).toEqual([]);
  });

  it("잘못된 접속 정보와 통로가 아닌 요청을 거절하고, 이 컴퓨터의 다른 프로그램이 끼어들지 못한다", async () => {
    const main = await installation();
    await expect(main.transport.start("x", { opened: () => undefined, closed: () => undefined, stream: () => undefined }, [], "이상한 값")).rejects.toThrow("형식");
    const { createFederationAgentToken } = await import("../src/server/services/federation");
    const token = createFederationAgentToken(main.database, 1);
    const reply = await fetch(`${main.url}/api/federation/direct`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ sdp: "v=0" }) });
    expect(reply.status).toBe(404);
    // 비밀 값을 모르면 통로로 받지 않는다.
    let accepted = 0;
    await main.transport.start("z", { opened: () => undefined, closed: () => undefined, stream: () => { accepted += 1; } }, []);
    // Windows는 폴더 대신 이름 있는 파이프를 쓴다(#245).
    const { directory, listen } = main.transport as unknown as { directory: string; listen(): Promise<string> };
    if (process.platform !== "win32") expect(fs.statSync(directory).mode & 0o077).toBe(0);
    const address = await listen.call(main.transport);
    const { connect } = await import("node:net");
    const intruder = connect(address); intruder.on("error", () => undefined); intruder.write("wrong z\n");
    await new Promise((resolve) => intruder.once("close", resolve));
    expect(accepted).toBe(0);
  }, 30_000);

  it("주소를 물을 서버는 STUN 주소만 받고, 비우면 묻지 않는다", () => {
    expect(stunServers(undefined)).toHaveLength(2);
    expect(stunServers("")).toEqual([]);
    expect(stunServers("stun:a.example:3478, http://x, turn:b:1, stun:c, stun:[::1]:3478")).toEqual(["stun:a.example:3478", "stun:[::1]:3478"]);
  });
});

// 앱처럼 메인 주소로 가는 접속을 이 컴퓨터의 길로 보낸다. 지문이 다르면 붙지 않는다.
function throughRoute(route: MainRoute, target = `${new URL(route.origin).hostname}:443`): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port: route.port, method: "CONNECT", path: target });
    request.on("error", reject);
    request.on("connect", (response, socket) => {
      if (response.statusCode !== 200) { socket.destroy(); reject(new Error(`거절 ${response.statusCode}`)); return; }
      const secure = tls.connect({ socket, servername: "main.example", rejectUnauthorized: false, ALPNProtocols: ["h2", "http/1.1"] }, () => {
        const raw = secure.getPeerCertificate().raw;
        if (`sha256/${crypto.createHash("sha256").update(raw).digest("base64")}` === route.fingerprint) resolve(secure); else reject(new Error("지문이 다릅니다."));
      });
      secure.on("error", reject);
    });
    request.end();
  });
}

describe("앱에서 메인을 직접 연결로 보기 #334", () => {
  // 메인의 대표 주소가 https인 것처럼 길만 그 주소로 연다.
  async function routed() {
    const main = await installation({ visits: true }); let routes: MainRoute[] = []; const seen: number[] = [];
    const mainRoutes = new MainRoutes((next) => { routes = next; seen.push(next.length); });
    const start = mainRoutes.start.bind(mainRoutes); const stop = mainRoutes.stop.bind(mainRoutes);
    mainRoutes.start = (_url, owner, visit) => start("https://main.example", owner, visit); mainRoutes.stop = (_url, owner) => stop("https://main.example", owner);
    const pc = await installation({ routes: mainRoutes });
    await pc.uplinks.connect(main.link(), "맥미니", 1);
    await expect.poll(() => routes.length, DIRECT).toBe(1);
    return { main, pc, routes: () => routes, seen, get: async (route: MainRoute, path: string, headers: Record<string, string> = {}) => {
      const socket = await throughRoute(route);
      return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = http.request({ createConnection: () => socket, path, headers: { host: "main.example", ...headers } }, (response) => { let body = ""; response.on("data", (chunk) => { body += chunk; }).on("end", () => resolve({ status: response.statusCode!, body })); });
        request.on("error", reject); request.end();
      });
    } };
  }

  it("로그인해야 하고, 내부망으로 보지 않으며, 메인 주소를 거치지 않는다", async () => {
    const { main, routes, get } = await routed();
    const [route] = routes();
    expect(route.origin).toBe("https://main.example");
    expect((await get(route, "/api/projects")).status).toBe(401);
    const cookie = main.session();
    const before = main.relayed();
    const replies = await Promise.all(Array.from({ length: 12 }, () => get(route, "/api/projects", { cookie, "x-forwarded-for": "10.0.0.5" })));
    for (const reply of replies) expect(JSON.parse(reply.body)).toEqual({ user: "admin", trusted: false });
    expect(main.relayed() - before).toBeLessThan(500);
    await expect(throughRoute(route, "other.example:443")).rejects.toThrow("거절 403");
    // 실시간 연결도 같은 길로 오간다.
    const socket = await throughRoute(route);
    socket.write(`GET /ws HTTP/1.1\r\nHost: main.example\r\nOrigin: https://main.example\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n\r\n`);
    expect(String(await new Promise((resolve) => socket.once("data", resolve)))).toMatch(/^HTTP\/1\.1 101 /);
    socket.destroy();
  }, 40_000);

  it("직접 연결이 끊기면 길을 닫아 원래 주소로 돌아가게 하고, 다시 이어지면 연다", async () => {
    const { main, routes, seen } = await routed();
    const [first] = routes(); const socket = await throughRoute(first);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    main.settings.enabled = false; main.links.applySettings();
    await closed;
    await expect.poll(() => routes().length).toBe(0);
    await expect(throughRoute(first)).rejects.toThrow();
    main.settings.enabled = true; main.links.applySettings();
    await expect.poll(() => routes().length, DIRECT).toBe(1);
    expect(routes()[0].fingerprint).not.toBe(first.fingerprint);
    expect(seen).toEqual([1, 0, 1]);
  }, 60_000);

  it("이전 버전의 메인과 이어지면 길을 열지 않는다", async () => {
    let announced = 0;
    const main = await installation(); const pc = await installation({ routes: new MainRoutes(() => { announced += 1; }) });
    await pc.uplinks.connect(main.link(), "맥미니", 1);
    await expect.poll(() => pc.uplinks.list()[0].direct, DIRECT).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(announced).toBe(0);
  }, 40_000);
});
