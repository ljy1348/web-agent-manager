import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import express from "express";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { requireAuth, requireCsrf, type AuthenticatedRequest } from "../src/server/core/auth";
import { openDatabase } from "../src/server/core/database";
import { createNetworkCapability, DEFAULT_TRUSTED_NETWORKS } from "../src/server/core/network";
import { createFederationPairRouter, restrictTunnelRequests } from "../src/server/routes/federation-routes";
import { CredentialVault } from "../src/server/services/credential-vault";
import { authenticateFederationAgent, createFederationAgentToken, FederationService, setFederationTokenAccess } from "../src/server/services/federation";
import { FederationPairingService, FederationUplinkService } from "../src/server/services/federation-pairing";
import { RealtimeHub } from "../src/server/services/realtime";
import { deriveTunnelSecrets, createKeyPair, formatPairingLink, parsePairingLink, seal, unseal } from "../src/server/services/tunnel-crypto";
import { TunnelHub } from "../src/server/services/tunnel-hub";
import { TunnelUplink } from "../src/server/services/tunnel-uplink";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// 실제 서버와 같은 순서로 인증을 거는 작은 WAM 한 대를 띄운다.
async function installation(waitMs = 1_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-tunnel-"));
  const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
  const config: AppConfig = { rootDir: root, homeDir: root, dataDir, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", allowedRoots: [root], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } } as AppConfig;
  const database = openDatabase(config);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  const vault = new CredentialVault(database, dataDir);
  const app = express();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // 시험에서는 사설망 주소로 보이게 해 PUBLIC_URL 검사를 통과시키고, 실제 접속만 로컬로 한다.
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const federation = new FederationService(database, vault, "http://10.0.0.1:1", new TunnelHub(waitMs));
  const pairing = new FederationPairingService(federation, "http://10.0.0.1:1");
  const uplinks = new FederationUplinkService(database, vault, url, server);
  const realtime = new RealtimeHub(server, database, url, undefined, 720, federation);
  uplinks.onAccessReduced = () => realtime.sweepAuthorization();
  app.use(express.json()); app.use(createNetworkCapability(DEFAULT_TRUSTED_NETWORKS)); app.use(authenticateFederationAgent(database)); app.use(restrictTunnelRequests);
  app.get("/health", (_request, response) => response.json({ ok: true }));
  app.use("/api", createFederationPairRouter(database, pairing)); app.use("/api", requireAuth, requireCsrf);
  app.get("/api/projects", (request: AuthenticatedRequest, response) => response.json({ user: request.authUser!.username, trusted: request.trustedNetwork }));
  app.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
  app.get("/api/system/summary", (_request, response) => response.json({ cpu: 1 }));
  app.all("/api/system/services{/*path}", (_request, response) => response.json({ enabled: true }));
  app.get("/api/files/big", (_request, response) => response.type("application/octet-stream").send(Buffer.alloc(3_000_000, 7)));
  app.post("/api/files/upload", (request, response) => { const hash = crypto.createHash("sha256"); request.on("data", (chunk) => hash.update(chunk)).on("end", () => response.json({ hash: hash.digest("hex") })); });
  app.use((error: Error & { statusCode?: number }, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(error.statusCode ?? 500).json({ error: error.message }); });
  cleanups.push(async () => {
    uplinks.close(); realtime.close(); federation.close(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.close(); fs.rmSync(root, { recursive: true, force: true });
  });
  // 만든 링크의 주소를 실제로 떠 있는 시험 서버로 바꾼다.
  const link = (): string => formatPairingLink({ ...parsePairingLink(pairing.createLink(1).link), origin: url });
  return { database, server, url, federation, pairing, uplinks, realtime, link };
}

const json = (result: { body: Uint8Array }): Record<string, unknown> => JSON.parse(Buffer.from(result.body).toString());

describe("링크로 연결하는 통로 #167", () => {
  it("링크 하나로 연결해 요청, 큰 파일, 실시간 통신을 주고받는다", async () => {
    const [main, pc] = [await installation(), await installation()];
    const connected = await pc.uplinks.connect(main.link(), "맥미니", 1);
    expect(connected.name).toBe("맥미니");
    const [node] = main.federation.list();
    expect(node).toMatchObject({ name: "맥미니", tunnel: 1 });
    await expect.poll(() => pc.uplinks.list()[0].state).toBe("connected");

    expect(json(await main.federation.request(node.id, "/projects"))).toEqual({ user: "admin", trusted: true });
    // 외부망에서 온 요청이면 PC도 외부망으로 본다.
    expect(json(await main.federation.request(node.id, "/projects", "GET", undefined, 5_000, { "x-wam-client-network": "external" }))).toMatchObject({ trusted: false });
    expect(Buffer.from((await main.federation.request(node.id, "/files/big")).body).equals(Buffer.alloc(3_000_000, 7))).toBe(true);
    const body = crypto.randomBytes(3_000_000);
    expect(json(await main.federation.upload(node.id, "/files/upload", Readable.from([body]), { "content-type": "application/octet-stream" }))).toEqual({ hash: crypto.createHash("sha256").update(body).digest("hex") });
    const many = await Promise.all(Array.from({ length: 40 }, () => main.federation.request(node.id, "/projects")));
    expect(many.every((result) => result.status === 200)).toBe(true);

    // 브라우저가 연결되자마자 보낸 메시지도 통로를 꺼내는 동안 잃지 않는다.
    const front = http.createServer();
    const { WebSocketServer } = await import("ws");
    new WebSocketServer({ server: front }).on("connection", (socket) => { void main.federation.relaySocket(node.id, socket); });
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { front.closeAllConnections(); front.close(); });
    const browser = new WebSocket(`ws://127.0.0.1:${(front.address() as AddressInfo).port}`);
    const received: string[] = [];
    browser.on("message", (data) => received.push(String(data)));
    browser.on("open", () => browser.send(JSON.stringify({ type: "ping" })));
    await expect.poll(() => received.length).toBeGreaterThan(0);
    browser.terminate();
  }, 20_000);

  it("비밀을 평문으로 저장하지 않고, 양쪽 어디서 끊어도 접근이 막힌다", async () => {
    const [main, pc] = [await installation(200), await installation()];
    const uplink = await pc.uplinks.connect(main.link(), "작업 PC", 1);
    const second = await pc.uplinks.connect(main.link(), "작업 PC", 1);
    expect(second.name).toBe("작업 PC 2");
    const dump = JSON.stringify([main, pc].flatMap(({ database }) => ["federation_nodes", "federation_uplinks", "federation_agent_tokens"].map((table) => database.prepare(`SELECT * FROM ${table}`).all())));
    const secret = await new Promise<string>((resolve) => { const row = pc.database.prepare("SELECT secret_credential_id AS id FROM federation_uplinks WHERE id = ?").get(uplink.id) as { id: string }; void new CredentialVault(pc.database, path.join(path.dirname(pc.database.name))).withSecret(row.id, "test", async (value) => resolve(value)); });
    for (const value of Object.values(JSON.parse(secret) as Record<string, string>)) expect(dump).not.toContain(value);

    const [first, other] = ["작업 PC", "작업 PC 2"].map((name) => main.federation.list().find((node) => node.name === name)!);
    // PC에서 끊으면 메인에 넘긴 토큰도 함께 폐기된다.
    expect(pc.uplinks.remove(uplink.id)).toBe(true);
    expect((pc.database.prepare("SELECT COUNT(*) AS count FROM federation_agent_tokens WHERE revoked_at IS NULL").get() as { count: number }).count).toBe(1);
    await expect.poll(async () => main.federation.request(first.id, "/projects").then(() => "", (error: Error) => error.message)).toContain("연결돼 있지 않습니다");
    // 메인에서 해제하면 PC는 거부됐다고 알고 재시도를 늦춘다.
    expect(main.federation.remove(other.id)).toBe(true);
    await expect.poll(() => pc.uplinks.list()[0].state, { timeout: 5_000 }).toBe("rejected");
    // 연결을 해제한 컴퓨터의 비밀은 메인에 남지 않는다.
    expect(main.federation.remove(first.id)).toBe(true);
    expect(main.database.prepare("SELECT 1 FROM credential_vault_entries").get()).toBeUndefined();
  }, 20_000);

  it("보기만 되는 연결은 상태 조회 말고는 연결된 컴퓨터가 모두 거절한다(#275)", async () => {
    const pc = await installation();
    const token = createFederationAgentToken(pc.database, 1, "view");
    const call = (path: string, method = "GET"): Promise<Response> => fetch(`${pc.url}/api${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
    for (const path of ["/system/summary", "/system/summary?x=1", "/federation/ping", "/system/services", "/system/services/history", "/system/services/logs?kind=container&name=web"]) expect((await call(path)).status, path).toBe(200);
    // 도커·서비스도 조회만 되고, 허용하거나 등록하는 것은 막힌다(#276).
    for (const [method, path] of [["PUT", "/system/services/settings"], ["PUT", "/system/services/watched"], ["POST", "/system/services"], ["GET", "/system/services/available"], ["POST", "/system/services/logs"]]) expect((await call(path, method)).status, `${method} ${path}`).toBe(403);
    // 메인의 검사를 거치지 않고 토큰으로 바로 물어도 막힌다. 있는 API인지도 알려 주지 않는다.
    const refused = ["/projects", "/chats", "/chats/1/messages", "/approvals", "/usage", "/system", "/system/assist", "/system/security-check", "/runtime", "/files/big", "/files/upload", "/folders", "/logs/server",
      "/admin/updates", "/admin/updates/install", "/federation/direct", "/federation/push-events", "/system/summary/", "/system/summary/x", "/system/summary%2f..", "/projects?/system/summary"];
    for (const path of refused) for (const method of ["GET", "POST", "DELETE"]) expect((await call(path, method)).status, `${method} ${path}`).toBe(403);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await call("/system/summary", method)).status, method).toBe(403);
    // 허용 목록 밖의 주소는 토큰이 있어도 로그인하지 않은 요청이다.
    for (const path of ["/federation/agent-tokens", "/users", "/SYSTEM/summary"]) expect((await call(path)).status, path).toBe(401);
    const socket = new WebSocket(`${pc.url.replace("http", "ws")}/ws/federation`, { headers: { Authorization: `Bearer ${token}` } });
    await expect(new Promise((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); })).rejects.toThrow();
  });

  it("연결할 때 고른 권한을 메인이 알고, 나중에 바꾸면 열어 둔 화면까지 바로 따른다(#275)", async () => {
    const [main, pc] = [await installation(), await installation()];
    await pc.uplinks.connect(main.link(), "서버", 1, "view");
    const node = (): ReturnType<typeof main.federation.list>[number] => main.federation.list()[0];
    const [uplink] = pc.uplinks.list();
    expect([node().access, uplink.access]).toEqual(["view", "view"]);
    await expect.poll(() => pc.uplinks.list()[0].state).toBe("connected");
    expect((await main.federation.request(node().id, "/system/summary")).status).toBe(200);
    await expect(main.federation.request(node().id, "/projects")).rejects.toMatchObject({ statusCode: 403 });
    await expect(main.federation.upload(node().id, "/files/upload", Readable.from(["x"]), {})).rejects.toMatchObject({ statusCode: 403 });

    const front = http.createServer();
    const { WebSocketServer } = await import("ws");
    new WebSocketServer({ server: front }).on("connection", (socket) => { void main.federation.relaySocket(node().id, socket); });
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { front.closeAllConnections(); front.close(); });
    // 화면을 열고 답이 오는지와, 끊겼는지를 본다.
    const open = (): { received: string[]; closed(): boolean } => {
      const browser = new WebSocket(`ws://127.0.0.1:${(front.address() as AddressInfo).port}`); const received: string[] = [];
      browser.on("message", (data) => received.push(String(data))); browser.on("open", () => browser.send(JSON.stringify({ type: "ping" })));
      return { received, closed: () => browser.readyState === WebSocket.CLOSED };
    };
    const refused = open();
    await expect.poll(refused.closed).toBe(true);
    expect(refused.received).toEqual([]);

    // 다시 관리하게 하면 다음 상태 조회에서 메인이 안다.
    expect(setFederationTokenAccess(pc.database, uplink.token_id, "full")).toBe(true);
    await main.federation.request(node().id, "/system/summary");
    expect(node().access).toBe("full");
    expect((await main.federation.request(node().id, "/projects")).status).toBe(200);
    const working = open();
    await expect.poll(() => working.received.length).toBeGreaterThan(0);

    // 줄이면 메인이 아직 몰라도 막히고, 열려 있던 화면이 바로 끊긴다. 거절한 답으로 메인도 안다. 다른 메인과의 직접 연결은 건드리지 않는다.
    const other = await installation(); await pc.uplinks.connect(other.link(), "서버", 1);
    const closed: string[] = [];
    for (const [id, tunnel] of (pc.uplinks as unknown as { uplinks: Map<string, { closeDirect(): void }> }).uplinks) tunnel.closeDirect = () => { closed.push(id); };
    const sockets = (pc.realtime as unknown as { clients: Set<unknown> }).clients;
    expect(sockets.size).toBe(1);
    expect(pc.uplinks.setAccess(uplink.token_id, "view")).toBe(true);
    expect([sockets.size, closed]).toEqual([0, [uplink.id]]);
    // 이 답으로 처음 알았어도, 알고 난 뒤 보내지 않은 때와 같은 오류다.
    for (let time = 0; time < 2; time += 1) { await expect(main.federation.request(node().id, "/projects")).rejects.toMatchObject({ statusCode: 403 }); expect(node().access).toBe("view"); }
    await expect.poll(working.closed, { timeout: 4_000 }).toBe(true);
  }, 20_000);

  it("링크는 한 번만, 시간 안에만 쓸 수 있고 실패하면 토큰을 남기지 않는다", async () => {
    const [main, pc] = [await installation(), await installation()];
    const link = main.link();
    await pc.uplinks.connect(link, "첫 번째", 1);
    await expect(pc.uplinks.connect(link, "두 번째", 1)).rejects.toThrow(/이미 사용/);
    // 링크의 코드를 모르면 번호와 공개키를 알아도 등록할 수 없다.
    const known = parsePairingLink(main.link());
    await expect(pc.uplinks.connect(formatPairingLink({ ...known, code: crypto.randomBytes(32).toString("base64url") }), "가짜", 1)).rejects.toThrow(/확인하지 못/);
    await expect(pc.uplinks.connect("https://example.test/connect#bad", "가짜", 1)).rejects.toThrow(/형식/);
    await expect(pc.uplinks.connect(pc.link(), "자기 자신", 1)).rejects.toThrow(/이 컴퓨터에서/);
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM federation_agent_tokens").get()).toEqual({ count: 1 });
    let now = 0;
    const expiring = new FederationPairingService(main.federation, "https://wam.example", () => now);
    const { id } = parsePairingLink(expiring.createLink(1).link);
    now = 10 * 60_000;
    expect(() => expiring.accept({ id, key: "x", sealed: "x" })).toThrow(/만료/);
    expect(() => new FederationPairingService(main.federation, "http://127.0.0.1:1").createLink(1)).toThrow(/PUBLIC_URL/);
  }, 20_000);

  it("통로로는 연결 토큰이 있는 요청만 받는다", async () => {
    const [main, pc] = [await installation(), await installation()];
    const hub = new TunnelHub(1_000);
    const psk = crypto.randomBytes(32);
    const relay = http.createServer(); relay.on("upgrade", (request, socket, head) => hub.accept("n", psk, request, socket, head));
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const uplink = new TunnelUplink({ mainUrl: `http://127.0.0.1:${(relay.address() as AddressInfo).port}`, nodeId: "n", psk, token: "t" }, pc.server);
    uplink.start();
    cleanups.push(() => { uplink.close(); hub.close(); relay.closeAllConnections(); relay.close(); });
    await expect.poll(() => uplink.state).toBe("connected");
    for (const target of ["/health", "/api/federation/pair", "/api/projects"]) {
      expect((await fetch(`http://pc${target}`, { dispatcher: hub.agent("n") } as RequestInit)).status).toBe(401);
    }
    const socket = await hub.take("n");
    const browser = new WebSocket("ws://pc/ws", { createConnection: (() => socket) as never });
    await expect(new Promise((resolve, reject) => { browser.on("open", resolve); browser.on("error", reject); })).rejects.toThrow();
    // 등록되지 않은 컴퓨터와 틀린 토큰은 통로를 열 수 없다.
    await pc.uplinks.connect(main.link(), "PC", 1);
    const [node] = main.federation.list();
    for (const authorization of ["", "Bearer x.y", `Bearer ${node.id}.${"a".repeat(43)}`]) {
      const status = await new Promise((resolve) => { const attempt = new WebSocket(`${main.url.replace("http", "ws")}/ws/tunnel`, { headers: { authorization } }); attempt.on("unexpected-response", (_request, response) => resolve(response.statusCode)); attempt.on("error", () => undefined); });
      expect(status).toBe(401);
    }
  }, 20_000);

  it("메인이 잠시 사라졌다 돌아오면 스스로 다시 연결한다", async () => {
    const hub = new TunnelHub(3_000, 50);
    const psk = crypto.randomBytes(32);
    const relay = (): http.Server => http.createServer().on("upgrade", (request, socket, head) => hub.accept("n", psk, request, socket, head));
    let main = relay();
    await new Promise<void>((resolve) => main.listen(0, "127.0.0.1", resolve));
    const { port } = main.address() as AddressInfo;
    const pc = http.createServer((_request, response) => response.end("ok"));
    const uplink = new TunnelUplink({ mainUrl: `http://127.0.0.1:${port}`, nodeId: "n", psk, token: "t" }, pc);
    uplink.start();
    cleanups.push(() => { uplink.close(); hub.close(); main.closeAllConnections(); main.close(); });
    const ask = (): Promise<string> => fetch("http://pc/", { dispatcher: hub.agent("n") } as RequestInit).then((response) => response.text());
    expect(await ask().catch(() => "")).toMatch(/^(ok|)$/);
    await expect.poll(() => uplink.state).toBe("connected");
    expect(await ask()).toBe("ok");
    hub.disconnect("n"); main.closeAllConnections(); await new Promise<void>((resolve) => main.close(() => resolve()));
    await expect.poll(() => uplink.state).toBe("connecting");
    main = relay(); await new Promise<void>((resolve) => main.listen(port, "127.0.0.1", resolve));
    await expect.poll(() => uplink.state, { timeout: 8_000 }).toBe("connected");
    expect(await ask()).toBe("ok");
  }, 20_000);

  it("열쇠가 다르거나 봉투가 바뀌면 통하지 않는다", () => {
    const [main, pc, stranger] = [createKeyPair(), createKeyPair(), createKeyPair()];
    const mine = deriveTunnelSecrets(main.privateKey, pc.publicKey, "Y29kZQ", ["a"]);
    const yours = deriveTunnelSecrets(pc.privateKey, main.publicKey, "Y29kZQ", ["a"]);
    expect(mine.psk.equals(yours.psk) && mine.token === yours.token).toBe(true);
    for (const other of [deriveTunnelSecrets(stranger.privateKey, main.publicKey, "Y29kZQ", ["a"]), deriveTunnelSecrets(pc.privateKey, main.publicKey, "b3RoZXI", ["a"]), deriveTunnelSecrets(pc.privateKey, main.publicKey, "Y29kZQ", ["b"])]) expect(other.psk.equals(mine.psk)).toBe(false);
    const sealed = seal(mine.box, "main", { ok: 1 });
    expect(unseal(yours.box, "main", sealed)).toEqual({ ok: 1 });
    expect(() => unseal(yours.box, "pc", sealed)).toThrow();
    expect(() => deriveTunnelSecrets(main.privateKey, "short", "Y29kZQ", [])).toThrow(/형식/);
  });
});

describe("연결하지 못한 이유 #180", () => {
  it("이유를 상태로 알려 주고, 다시 연결되면 지운다", async () => {
    // 처음에는 401, 다음에는 503으로 답하는 메인.
    let status = 503;
    const main = http.createServer();
    main.on("upgrade", (_request, socket) => socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
    await new Promise<void>((resolve) => main.listen(0, "127.0.0.1", resolve));
    const port = (main.address() as AddressInfo).port;
    cleanups.push(() => { main.closeAllConnections(); main.close(); });
    const start = (target: string): TunnelUplink => { const uplink = new TunnelUplink({ mainUrl: target, nodeId: "n", psk: Buffer.alloc(32), token: "t" }, http.createServer()); uplink.start(); cleanups.push(() => uplink.close()); return uplink; };
    const busy = start(`http://127.0.0.1:${port}`);
    await expect.poll(() => busy.error).toBe("메인이 HTTP 503로 응답했습니다.");
    expect(busy.state).toBe("connecting");
    status = 401;
    const refused = start(`http://127.0.0.1:${port}`);
    await expect.poll(() => refused.error).toContain("거부");
    expect(refused.state).toBe("rejected");
    const missing = start("http://127.0.0.1:1");
    await expect.poll(() => missing.error).toContain("ECONNREFUSED");

    const [hub, pc] = [await installation(), await installation()];
    await pc.uplinks.connect(hub.link(), "맥미니", 1);
    await expect.poll(() => pc.uplinks.list()[0]).toMatchObject({ state: "connected", error: null });
  }, 20_000);
});
