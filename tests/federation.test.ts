import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { WebSocket } from "ws";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { createSessionLoader, createWebSession, requireAuth, requireCsrf } from "../src/server/core/auth";
import { authenticateFederationAgent, createFederationAgentToken, FederationService, normalizeFederationUrl } from "../src/server/services/federation";
import { CredentialVault } from "../src/server/services/credential-vault";
import { RealtimeHub } from "../src/server/services/realtime";
import { KeepaliveOwner } from "../src/server/services/keepalive-owner";
import { PushEventJournal } from "../src/server/services/push-event-journal";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { createNetworkCapability, DEFAULT_TRUSTED_NETWORKS, requireTrustedNetworkOrMfa } from "../src/server/core/network";
import { createFileRouter } from "../src/server/routes/file-routes";
import { createFederationRouter } from "../src/server/routes/federation-routes";
import type { Notifier } from "../src/server/services/notifier";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-federation-"));
  const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
  const config: AppConfig = { rootDir: root, homeDir: root, dataDir, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1:9999", allowedRoots: [root], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } };
  const database = openDatabase(config);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  return { root, dataDir, config, database, vault: new CredentialVault(database, dataDir) };
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server address unavailable");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("optional WAM federation", () => {
  it("single-node default stays empty and limits plaintext credentials to internal IPs", () => {
    const value = fixture();
    try {
      const federation = new FederationService(value.database, value.vault, value.config.publicUrl);
      expect(federation.list()).toEqual([]);
      for (const address of ["10.0.0.3", "172.17.0.1", "172.31.255.254", "192.168.1.3", "100.64.0.1", "100.127.255.254"]) {
        expect(normalizeFederationUrl(`http://${address}:8000/`)).toBe(`http://${address}:8000`);
      }
      expect(normalizeFederationUrl("http://localhost:8000/")).toBe("http://localhost:8000");
      expect(normalizeFederationUrl("http://[fc00::1]:8000/")).toBe("http://[fc00::1]:8000");
      for (const address of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "169.254.169.254", "example.test", "node.tailnet.ts.net"]) {
        expect(() => normalizeFederationUrl(`http://${address}:8000/`)).toThrow(/HTTPS/);
      }
      expect(() => normalizeFederationUrl("https://example.test/private?token=secret")).toThrow(/경로/);
      expect(() => normalizeFederationUrl("http://user:pass@172.17.0.1:8000/")).toThrow(/경로/);
      expect(() => normalizeFederationUrl("http://172.17.0.1:8000/other")).toThrow(/경로/);
      expect(normalizeFederationUrl("https://example.test/")).toBe("https://example.test");
    } finally { value.database.close(); fs.rmSync(value.root, { recursive: true, force: true }); }
  });

  it("pairs two installations, proxies only allowed APIs, stores no plaintext token and revokes access", async () => {
    const node = fixture(); const hub = fixture();
    const token = createFederationAgentToken(node.database, 1);
    const app = express(); app.use(express.json()); app.use(authenticateFederationAgent(node.database)); app.use("/api", requireAuth, requireCsrf);
    app.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    app.get("/api/projects", (_request, response) => response.json({ projects: [{ id: 7, name: "remote" }] }));
    app.post("/api/chats/9/messages", (request, response) => response.status(202).json({ text: request.body.text, idempotencyKey: request.header("idempotency-key") ?? null }));
    app.get("/api/models/claude", (_request, response) => response.json({ options: { models: [] } }));
    app.get("/api/instructions", (_request, response) => response.json({ instructions: [] }));
    app.get("/api/github/repositories", (_request, response) => response.json({ repositories: [] }));
    app.get("/api/prompt-schedules", (_request, response) => response.json({ schedules: [] }));
    app.get("/api/tools/commands", (_request, response) => response.json({ commands: [] }));
    app.get("/api/token-usage/summary", (_request, response) => response.json({ totalTokens: 0 }));
    app.get("/api/agent-delegations", (_request, response) => response.json({ delegations: [] }));
    app.get("/api/agent-integrations", (_request, response) => response.json({ providers: [] }));
    app.get("/api/admin/updates", (_request, response) => response.json({ current: "0.9.0" }));
    app.post("/api/admin/updates/install", (request, response) => response.status(202).json({ progress: { version: request.body.version } }));
    app.get("/api/admin/problem-report", (_request, response) => response.json({ report: "내용" }));
    // 메인에서 관리하는 설정과 자료(#299)
    const managed = ["cli-prompt-settings", "idle-chat-settings", "work-routing", "review-models", "slack-settings", "ntfy-settings", "webhook-settings", "messengers", "full-backups", "audit-logs", "data-summary"];
    for (const name of managed) app.get(`/api/admin/${name}`, (_request, response) => response.json({ name }));
    app.get("/api/logs/server", (request, response) => response.json({ date: request.query.date }));
    const server = http.createServer(app);
    const baseUrl = await listen(server);
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    try {
      const nodeRecord = await federation.add("workstation", `${baseUrl}/`, token, 1);
      expect(federation.list()).toMatchObject([{ id: nodeRecord.id, name: "workstation", base_url: baseUrl }]);
      expect(JSON.stringify(hub.database.prepare("SELECT * FROM federation_nodes").all())).not.toContain(token);
      expect(JSON.stringify(hub.database.prepare("SELECT * FROM credential_vault_entries").all())).not.toContain(token);
      const projects = await federation.request(nodeRecord.id, "/projects");
      expect(JSON.parse(Buffer.from(projects.body).toString())).toEqual({ projects: [{ id: 7, name: "remote" }] });
      const sent = await federation.request(nodeRecord.id, "/chats/9/messages", "POST", { text: "hello" }, 10_000, { "Idempotency-Key": "idem-123" });
      expect(sent.status).toBe(202);
      expect(JSON.parse(Buffer.from(sent.body).toString())).toEqual({ text: "hello", idempotencyKey: "idem-123" });
      for (const workspacePath of ["/models/claude", "/instructions", "/github/repositories", "/prompt-schedules", "/tools/commands", "/token-usage/summary", "/agent-delegations", "/agent-integrations", "/admin/updates", "/admin/problem-report"]) {
        expect((await federation.request(nodeRecord.id, workspacePath)).status).toBe(200);
      }
      for (const name of managed) expect((await federation.request(nodeRecord.id, `/admin/${name}`)).status, name).toBe(200);
      // 메인에서 연결된 컴퓨터를 업데이트한다(#182). 로그인과 등록 기기는 계속 막는다.
      expect((await federation.request(nodeRecord.id, "/admin/updates/install", "POST", { version: "0.9.1" })).status).toBe(202);
      for (const blockedPath of ["/auth/sessions", "/admin/hook-stats", "/admin/messengers-x", "/webhook/other", "/admin/updates-x", "/mobile/push", "/federation/nodes"]) {
        await expect(federation.request(nodeRecord.id, blockedPath)).rejects.toThrow(/사용할 수 없습니다/);
      }
      // 로그 조회(#116)는 읽기 경로만 중계하고 로그 쓰기 경로는 계속 막는다.
      const logs = await federation.request(nodeRecord.id, "/logs/server?date=2026-09-26");
      expect(logs.status).toBe(200);
      expect(JSON.parse(Buffer.from(logs.body).toString())).toEqual({ date: "2026-09-26" });
      await expect(federation.request(nodeRecord.id, "/logs/client", "POST", { entries: [] })).rejects.toThrow(/사용할 수 없습니다/);
      await expect(federation.request(nodeRecord.id, "/projects/../auth")).rejects.toThrow(/잘못된/);
      node.database.prepare("UPDATE federation_agent_tokens SET revoked_at = CURRENT_TIMESTAMP").run();
      expect((await federation.request(nodeRecord.id, "/projects")).status).toBe(401);
      expect(federation.remove(nodeRecord.id)).toBe(true);
      expect(federation.list()).toEqual([]);
      expect(hub.database.prepare("SELECT 1 FROM credential_vault_entries").get()).toBeUndefined();
    } finally {
      federation.close(); await close(server); node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });

  it("원격 알림 이벤트는 연결 토큰으로만 제목·내용을 조회하고 원래 ID는 해시로 바꾼다", async () => {
    const node = fixture(); const hub = fixture();
    const token = createFederationAgentToken(node.database, 1);
    const journal = new PushEventJournal(node.database);
    await (journal as Notifier).notify("chat:42:private-id", "approval_requested", "비밀 승인 본문");
    const app = express();
    app.use(authenticateFederationAgent(node.database));
    app.use("/api", requireAuth, requireCsrf);
    const remoteFederation = new FederationService(node.database, node.vault, node.config.publicUrl);
    const remoteOwner = new KeepaliveOwner(remoteFederation, () => []);
    app.use(express.json());
    app.use("/api", createFederationRouter(node.database, remoteFederation, journal, remoteOwner));
    const server = http.createServer(app);
    const baseUrl = await listen(server);
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    try {
      const registered = await federation.add("remote-events", `${baseUrl}/`, token, 1);
      const reply = await federation.request(registered.id, "/federation/push-events?after=0");
      const result = JSON.parse(Buffer.from(reply.body).toString()) as { events: Array<{ seq: number; event_id: string; event_type: string }> };
      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toMatchObject({ seq: 1, event_type: "approval_requested" });
      expect(result.events[0].event_id).toMatch(/^[0-9a-f]{64}$/);
      expect(result.events[0]).toMatchObject({ title: "권한 요청", body: "비밀 승인 본문" });
      expect(JSON.stringify(result)).not.toContain("private-id");
      const owner = await federation.request(registered.id, "/usage/keepalive-owner", "POST", { accounts: [{ provider: "claude", account_key: "same" }] });
      expect(owner.status).toBe(204);
      expect(remoteOwner.covers({ provider: "claude", account_key: "same" })).toBe(true);
      expect((await fetch(`${baseUrl}/api/usage/keepalive-owner`, { method: "POST" })).status).toBe(401);
      node.database.prepare("UPDATE federation_agent_tokens SET revoked_at = CURRENT_TIMESTAMP").run();
      expect((await federation.request(registered.id, "/federation/push-events?after=0")).status).toBe(401);
    } finally {
      federation.close(); await close(server); node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });

  it("외부망 접속자는 연결된 컴퓨터에서도 숨김 파일을 못 보고, MFA로 확인해야 삭제할 수 있다(#111)", async () => {
    const node = fixture(); const hub = fixture();
    const project = path.join(node.root, "project"); fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, ".env"), "SECRET=1"); fs.writeFileSync(path.join(project, "a.txt"), "a");
    node.database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', ?)").run(project);
    const deleted: string[] = [];
    // legacy는 접속망 헤더를 모르는 예전 버전 상대를 흉내 낸다.
    let legacy = false;
    const remote = express(); remote.use(express.json());
    remote.use((request, _response, next) => { if (legacy) delete request.headers["x-wam-client-network"]; next(); });
    remote.use(createNetworkCapability(DEFAULT_TRUSTED_NETWORKS)); remote.use(authenticateFederationAgent(node.database)); remote.use("/api", requireAuth, requireCsrf);
    remote.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    remote.delete("/api/chats/:id", requireTrustedNetworkOrMfa, (request, response) => { deleted.push(String(request.params.id)); response.json({ done: true }); });
    remote.use("/api", createFileRouter(node.database, { resolve: () => ({ root: project }) } as never));
    remote.use(((error, _request, response, _next) => { response.status(400).json({ error: error.message }); }) as express.ErrorRequestHandler);
    const remoteServer = http.createServer(remote);
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    let client: Pick<AuthenticatedRequest, "trustedNetwork" | "mfa"> = {};
    const app = express(); app.use(express.json());
    app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role: "admin" } as never; Object.assign(request, client); next(); });
    app.use("/api", createFederationRouter(hub.database, federation));
    const hubServer = http.createServer(app);
    try {
      const record = await federation.add("n", await listen(remoteServer), createFederationAgentToken(node.database, 1), 1);
      const base = `${await listen(hubServer)}/api/federation/nodes/${record.id}/api`;
      const names = async () => ((await (await fetch(`${base}/projects/1/files?path=`)).json()) as { entries: Array<{ name: string }> }).entries.map((entry) => entry.name).sort();
      const remove = async (route = "/chats/5") => { const response = await fetch(`${base}${route}`, { method: "DELETE" }); return { status: response.status, upstream: response.headers.get("x-wam-federation-upstream"), ...await response.json() as object }; };

      client = { trustedNetwork: true };
      expect(await names()).toEqual([".env", "a.txt"]);
      expect((await remove()).status).toBe(200);

      client = { trustedNetwork: false };
      expect(await names()).toEqual(["a.txt"]);
      // 이 서버가 먼저 막으므로(upstream 없음) 화면이 해결 방법을 안내할 수 있고, 상대가 구버전이어도 막힌다.
      for (const route of ["/chats/5", "/Chats/5/", "/chats/5?force=1"]) expect(await remove(route), route).toMatchObject({ status: 403, upstream: null, mfaUnlocks: true });
      legacy = true;
      expect((await remove()).status).toBe(403);
      legacy = false;
      client = { trustedNetwork: false, mfa: "enabled" };
      expect(await remove()).toMatchObject({ status: 403, upstream: null, reauthRequired: true });

      client = { trustedNetwork: false, mfa: "verified" };
      expect((await remove()).status).toBe(200);
      expect(await names()).toEqual(["a.txt"]);
      expect(deleted).toEqual(["5", "5"]);
    } finally {
      federation.close(); await close(hubServer); await close(remoteServer); node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });

  // #103: 예전 버전 노드는 이름이 붙은 다운로드 주소를 모르므로 중계할 때 뗀다.
  it("다운로드 주소 끝의 파일 이름은 떼고 원격에 전달한다", async () => {
    const paths: string[] = [];
    const stub = { request: async (_id: string, path: string) => { paths.push(path); return { status: 200, body: new Uint8Array(), contentType: "text/plain" }; } };
    const app = express();
    app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role: "admin" }; next(); });
    app.use("/api", createFederationRouter({} as never, stub as never));
    const server = http.createServer(app);
    const baseUrl = await listen(server);
    try {
      const name = encodeURIComponent("보고서.pdf");
      for (const route of [`/projects/3/files/download/${name}?path=a`, `/projects/3/attachments/content/${name}?path=a&download=1`, `/projects/3/chats/5/artifacts/content/${name}?path=a`, "/projects/3/files/download?path=a", "/projects/3/files/content/src/a.ts?chatId=5"]) {
        expect((await fetch(`${baseUrl}/api/federation/nodes/n/api${route}`)).status).toBe(200);
      }
      expect(paths).toEqual(["/projects/3/files/download?path=a", "/projects/3/attachments/content?path=a&download=1", "/projects/3/chats/5/artifacts/content?path=a", "/projects/3/files/download?path=a", "/projects/3/files/content/src/a.ts?chatId=5"]);
    } finally { await close(server); }
  });

  it("다른 컴퓨터 채팅의 첨부 사진과 파일 링크를 중계하고, 경로를 속이는 주소는 막는다(#208)", async () => {
    const node = fixture(); const hub = fixture();
    const received: string[] = [];
    const remoteApp = express();
    remoteApp.use(authenticateFederationAgent(node.database)); remoteApp.use("/api", requireAuth);
    remoteApp.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    remoteApp.get("/api/projects/3/attachments/content", (request, response) => { received.push(String(request.query.path)); response.type("image/jpeg").send(Buffer.from([0xff, 0xd8, 0xff])); });
    remoteApp.get("/api/projects/3/files/resolve", (request, response) => { received.push(...(request.query.ref as string[])); response.json({ files: [] }); });
    const remoteServer = http.createServer(remoteApp);
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    const app = express();
    app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role: "admin" }; next(); });
    app.use("/api", createFederationRouter(hub.database, federation));
    app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
    const hubServer = http.createServer(app);
    try {
      const record = await federation.add("workstation", await listen(remoteServer), createFederationAgentToken(node.database, 1), 1);
      const base = `${await listen(hubServer)}/api/federation/nodes/${record.id}/api/projects/3`;
      const image = await fetch(`${base}/attachments/content/a.jpg?path=${encodeURIComponent(".web-agent-manager-uploads/40/100% 사진..jpg")}`);
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toContain("image/jpeg");
      expect((await image.arrayBuffer()).byteLength).toBe(3);
      expect((await fetch(`${base}/files/resolve?ref=${encodeURIComponent("src/a.ts")}&ref=${encodeURIComponent("../b.ts")}`)).status).toBe(200);
      expect(received).toEqual([".web-agent-manager-uploads/40/100% 사진..jpg", "src/a.ts", "../b.ts"]);
      for (const route of ["/projects/..%2fauth/sessions", "/projects/%2e%2e/auth", "/projects%2f..%2fauth?path=a", "/projects/a\\b", "/projects/%252e", "//evil.test/projects", "/auth/sessions?path=/projects"]) {
        await expect(federation.request(record.id, route), route).rejects.toThrow();
      }
      expect(received).toHaveLength(3);
    } finally {
      federation.close(); await close(hubServer); await close(remoteServer); node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });

  it("원격이 보낸 문서와 스크립트를 이 서버의 화면 권한으로 실행하지 않는다 (#176)", async () => {
    let contentType = "";
    const stub = { request: async () => ({ status: 200, body: new Uint8Array(), contentType }) };
    const app = express();
    app.use((request: AuthenticatedRequest, _response, next) => { request.authUser = { id: 1, username: "admin", role: "admin" }; next(); });
    app.use("/api", createFederationRouter({} as never, stub as never));
    const server = http.createServer(app);
    const baseUrl = await listen(server);
    const relayed = async (type: string): Promise<[string | null, string | null]> => {
      contentType = type;
      const { headers } = await fetch(`${baseUrl}/api/federation/nodes/n/api/projects/3/files/content/a`);
      return [headers.get("content-type"), headers.get("content-security-policy")];
    };
    try {
      for (const type of ["text/html; charset=utf-8", "image/svg+xml", "application/json; charset=utf-8", "image/png"]) {
        expect(await relayed(type)).toEqual([type, expect.stringMatching(/^sandbox; default-src 'none';.*script-src 'none'/)]);
      }
      for (const type of ["text/javascript; charset=utf-8", "application/ecmascript"]) expect((await relayed(type))[0]).toBe("text/plain; charset=utf-8");
      expect(await relayed("application/pdf")).toEqual(["application/pdf", "default-src 'none'; frame-ancestors 'self'"]);
    } finally { await close(server); }
  });

  it("로그아웃된 화면이 보낸 입력은 연결된 컴퓨터로 넘기지 않는다", async () => {
    const node = fixture(); const hub = fixture();
    const token = createFederationAgentToken(node.database, 1);
    const nodeApp = express(); nodeApp.use(authenticateFederationAgent(node.database)); nodeApp.use("/api", requireAuth);
    nodeApp.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    const nodeServer = http.createServer(nodeApp);
    const nodeRealtime = new RealtimeHub(nodeServer, node.database);
    const inputs: string[] = [];
    nodeRealtime.setTerminalHandlers((_chatId, data) => { inputs.push(data); }, () => undefined);
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    const registered = await federation.add("node", `${await listen(nodeServer)}/`, token, 1);
    const hubServer = http.createServer();
    const hubRealtime = new RealtimeHub(hubServer, hub.database, undefined, { intervalMs: 60_000, timeoutMs: 60_000, authRevalidateMs: 60_000 }, 720, federation);
    const hubUrl = await listen(hubServer);
    const session = createWebSession(hub.database, hub.config, 1)!;
    const browser = new WebSocket(`${hubUrl.replace("http", "ws")}/ws?node=${registered.id}`, { headers: { Cookie: `web_agent_manager_session=${session.token}` } });
    try {
      await new Promise<void>((resolve, reject) => { browser.once("open", resolve); browser.once("error", reject); });
      const type = (data: string) => browser.send(JSON.stringify({ type: "terminal_input", chatId: 9, data }));
      type("before");
      await vi.waitFor(() => expect(inputs).toEqual(["before"]));
      hub.database.prepare("DELETE FROM web_sessions").run();
      const closed = new Promise<void>((resolve) => browser.once("close", () => resolve()));
      type("after"); await closed;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(inputs).toEqual(["before"]);
    } finally {
      browser.terminate(); hubRealtime.close(); nodeRealtime.close(); federation.close();
      await close(hubServer); await close(nodeServer);
      node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });

  it("같은 컴퓨터의 화면은 터미널만 바로 붙어 쓰고, 메인에서 로그아웃하면 함께 끊긴다 (#331)", async () => {
    const node = fixture(); const hub = fixture();
    const token = createFederationAgentToken(node.database, 1);
    const nodeApp = express(); nodeApp.use(authenticateFederationAgent(node.database)); nodeApp.use("/api", requireAuth);
    nodeApp.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    const nodeServer = http.createServer(nodeApp);
    const nodeRealtime = new RealtimeHub(nodeServer, node.database);
    const inputs: string[] = []; const views: string[] = [];
    let viewer: object | null = null;
    nodeRealtime.setShellHandlers({ view: (id, key) => { viewer = key; views.push(`view:${id}`); }, unview: (id) => { views.push(`unview:${id}`); }, input: (_id, _key, data) => { inputs.push(data); }, scroll: () => undefined, resize: () => undefined });
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    const nodeUrl = await listen(nodeServer);
    const registered = await federation.add("node", `${nodeUrl}/`, token, 1);
    const hubServer = http.createServer();
    const hubRealtime = new RealtimeHub(hubServer, hub.database, undefined, { intervalMs: 60_000, timeoutMs: 60_000, authRevalidateMs: 100 }, 720, federation);
    const hubUrl = await listen(hubServer);
    const session = createWebSession(hub.database, hub.config, 1)!;
    const browser = new WebSocket(`${hubUrl.replace("http", "ws")}/ws?node=${registered.id}`, { headers: { Cookie: `web_agent_manager_session=${session.token}` } });
    const received: any[] = []; const direct: any[] = [];
    browser.on("message", (raw) => received.push(JSON.parse(raw.toString())));
    const say = (socket: WebSocket, message: object): void => socket.send(JSON.stringify(message));
    // 표를 들고 다른 사이트 주소에서 붙어 본다. 앱의 화면은 메인의 주소에서 열린다.
    const attach = (ticket: string, headers = {}): Promise<WebSocket | null> => new Promise((resolve) => { const socket = new WebSocket(`${nodeUrl.replace("http", "ws")}/ws/direct?ticket=${ticket}`, { headers: { Origin: "https://main.example", ...headers } }); socket.once("open", () => resolve(socket)); socket.once("error", () => resolve(null)); });
    let shortcut: WebSocket | null = null;
    try {
      await new Promise<void>((resolve, reject) => { browser.once("open", resolve); browser.once("error", reject); });
      say(browser, { type: "shell_view", shellId: "s1" });
      say(browser, { type: "direct_request" });
      await vi.waitFor(() => expect(received.find((item) => item.type === "direct_offer")).toBeTruthy());
      const { port, ticket } = received.find((item) => item.type === "direct_offer").payload;
      expect(nodeUrl).toContain(`:${port}`);
      for (const [value, headers] of [["", {}], ["wrong", {}], [ticket, { "X-Forwarded-For": "203.0.113.9" }]] as const) expect(await attach(value, headers)).toBeNull();
      shortcut = await attach(ticket);
      expect(shortcut).not.toBeNull();
      expect(await attach(ticket)).toBeNull();
      shortcut!.on("message", (raw) => direct.push(JSON.parse(raw.toString())));
      // 옮기기 전에는 새 길의 입력을 받지 않고, 원래 길로 먼저 보낸 글자가 앞선다.
      say(shortcut!, { type: "shell_input", shellId: "s1", data: "early" });
      say(browser, { type: "shell_input", shellId: "s1", data: "a" });
      say(browser, { type: "direct_start" });
      await vi.waitFor(() => expect(direct).toEqual([{ type: "direct_ready" }]));
      say(shortcut!, { type: "shell_input", shellId: "s1", data: "b" });
      say(shortcut!, { type: "auth_terminal_input", provider: "claude", data: "x" });
      say(shortcut!, { type: "shell_view", shellId: "s1" });
      say(browser, { type: "shell_leave", shellId: "s1" });
      await vi.waitFor(() => expect(views).toEqual(["view:s1", "view:s1"]));
      nodeRealtime.shellOutput(viewer!, "s1", { data: "out", cols: 80, rows: 20 });
      await vi.waitFor(() => expect(direct.at(-1)).toMatchObject({ type: "shell_output", payload: { data: "out" } }));
      expect(received.some((item) => item.type === "shell_output")).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(inputs).toEqual(["a", "b"]); expect(views).toHaveLength(2);
      const closed = new Promise<void>((resolve) => shortcut!.once("close", () => resolve()));
      hub.database.prepare("DELETE FROM web_sessions").run();
      await closed;
      expect(views.at(-1)).toBe("unview:s1");
    } finally {
      browser.terminate(); shortcut?.terminate(); hubRealtime.close(); nodeRealtime.close(); federation.close();
      await close(hubServer); await close(nodeServer);
      node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });

  it("CLI 로그인 화면의 입력은 최근 본인 확인이 있어야 이 컴퓨터와 연결된 컴퓨터에 들어간다", async () => {
    const node = fixture(); const hub = fixture();
    const token = createFederationAgentToken(node.database, 1);
    const nodeApp = express(); nodeApp.use(authenticateFederationAgent(node.database)); nodeApp.use("/api", requireAuth);
    nodeApp.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    const nodeServer = http.createServer(nodeApp);
    const nodeRealtime = new RealtimeHub(nodeServer, node.database);
    const inputs: string[] = [];
    nodeRealtime.setAuthTerminalHandlers((_provider, data) => { inputs.push(`연결:${data}`); }, () => undefined);
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    const registered = await federation.add("node", `${await listen(nodeServer)}/`, token, 1);
    const hubServer = http.createServer();
    const hubRealtime = new RealtimeHub(hubServer, hub.database, undefined, { intervalMs: 60_000, timeoutMs: 60_000, authRevalidateMs: 60_000 }, 720, federation);
    hubRealtime.setAuthTerminalHandlers((_provider, data) => { inputs.push(data); }, () => undefined);
    const hubUrl = await listen(hubServer);
    const session = createWebSession(hub.database, hub.config, 1)!;
    const reauth = (value: string): void => { hub.database.prepare("UPDATE web_sessions SET reauthenticated_at = datetime('now', ?)").run(value); };
    const open = async (query: string): Promise<{ socket: WebSocket; asked: string[] }> => {
      const socket = new WebSocket(`${hubUrl.replace("http", "ws")}/ws${query}`, { headers: { Cookie: `web_agent_manager_session=${session.token}` } }); const asked: string[] = [];
      socket.on("message", (raw) => { const message = JSON.parse(raw.toString()); if (message.type === "auth_terminal_reauth") asked.push(message.payload.provider); });
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); }); return { socket, asked };
    };
    const [here, there] = [await open(""), await open(`?node=${registered.id}`)];
    try {
      const type = (socket: WebSocket, data: string) => socket.send(JSON.stringify({ type: "auth_terminal_input", provider: "claude", data }));
      reauth("-1 minutes"); type(here.socket, "최근"); await vi.waitFor(() => expect(inputs).toEqual(["최근"]));
      type(there.socket, "최근"); await vi.waitFor(() => expect(inputs).toEqual(["최근", "연결:최근"]));
      reauth("-16 minutes");
      for (const { socket, asked } of [here, there]) { type(socket, "오래됨"); await vi.waitFor(() => expect(asked).toEqual(["claude"])); }
      expect(inputs).toHaveLength(2);
    } finally {
      here.socket.terminate(); there.socket.terminate(); hubRealtime.close(); nodeRealtime.close(); federation.close();
      await close(hubServer); await close(nodeServer);
      node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });

  it("relays terminal events over authenticated WebSockets and stops on token revocation", async () => {
    const node = fixture(); const hub = fixture();
    const token = createFederationAgentToken(node.database, 1);
    const nodeApp = express(); nodeApp.use(authenticateFederationAgent(node.database)); nodeApp.use("/api", requireAuth);
    nodeApp.get("/api/federation/ping", (_request, response) => response.json({ protocol: 1 }));
    const nodeServer = http.createServer(nodeApp);
    const nodeRealtime = new RealtimeHub(nodeServer, node.database, undefined, { intervalMs: 100, timeoutMs: 2_000, authRevalidateMs: 100 });
    nodeRealtime.setTerminalHandlers(() => undefined, (chatId) => nodeRealtime.terminal(chatId, "remote terminal"));
    const nodeUrl = await listen(nodeServer);
    const federation = new FederationService(hub.database, hub.vault, hub.config.publicUrl);
    const registered = await federation.add("node", `${nodeUrl}/`, token, 1);
    const hubServer = http.createServer();
    const hubRealtime = new RealtimeHub(hubServer, hub.database, undefined, { intervalMs: 100, timeoutMs: 2_000, authRevalidateMs: 100 }, 720, federation);
    const hubUrl = await listen(hubServer);
    const session = createWebSession(hub.database, hub.config, 1)!;
    const browser = new WebSocket(`${hubUrl.replace("http", "ws")}/ws?node=${registered.id}`, { headers: { Cookie: `web_agent_manager_session=${session.token}` } });
    try {
      await new Promise<void>((resolve, reject) => { browser.once("open", resolve); browser.once("error", reject); });
      browser.send(JSON.stringify({ type: "subscribe_terminal", chatId: 9 }));
      const output = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("terminal output timed out")), 3_000);
        browser.on("message", (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.type === "terminal_output") { clearTimeout(timer); resolve(message.payload.data); }
        });
      });
      expect(output).toBe("remote terminal");
      node.database.prepare("UPDATE federation_agent_tokens SET revoked_at = CURRENT_TIMESTAMP").run();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("revoked socket remained open")), 3_000);
        browser.once("close", () => { clearTimeout(timer); resolve(); });
      });
    } finally {
      browser.terminate(); hubRealtime.close(); nodeRealtime.close(); federation.close();
      await close(hubServer); await close(nodeServer);
      node.database.close(); hub.database.close();
      fs.rmSync(node.root, { recursive: true, force: true }); fs.rmSync(hub.root, { recursive: true, force: true });
    }
  });
});
