import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { createSessionLoader, createWebSession, requireAuth, requireCsrf, requiresRecentReauthentication, type AuthenticatedRequest } from "../src/server/core/auth";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { DEFAULT_LOGIN_RATE_LIMIT_OPTIONS, LoginRateLimiter } from "../src/server/core/login-rate-limit";
import { hashToken } from "../src/server/core/security";
import { createMobileTrustBootstrapRouter, createMobileTrustRouter } from "../src/server/routes/mobile-trust-routes";
import { MobileDeviceTrustService } from "../src/server/services/mobile-device-trust";

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) await item();
});

// 실제 SQLite 스키마와 관리자 웹 세션이 있는 격리 테스트 문맥을 만든다.
function createContext(): { database: AppDatabase; config: AppConfig; userId: number; sessionId: number; cookie: string; csrf: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mobile-trust-root-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mobile-trust-data-"));
  const config: AppConfig = {
    rootDir,
    homeDir: rootDir,
    dataDir,
    host: "127.0.0.1",
    port: 0,
    publicUrl: "http://127.0.0.1",
    allowedRoots: [rootDir],
    sessionTtlHours: 1,
    runtimeEnabled: false,
    slack: {},
    ntfy: { serverUrl: "https://ntfy.sh" },
  };
  const database = openDatabase(config);
  const userId = Number(database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('device-admin', 'hash', 'admin')").run().lastInsertRowid);
  const rawToken = "mobile-device-session-token";
  const csrf = "mobile-device-csrf";
  const sessionId = Number(database.prepare(`
    INSERT INTO web_sessions(user_id, token_hash, csrf_token, expires_at)
    VALUES (?, ?, ?, datetime('now', '+1 hour'))
  `).run(userId, hashToken(rawToken), csrf).lastInsertRowid);
  cleanup.push(() => {
    database.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { database, config, userId, sessionId, cookie: `web_agent_manager_session=${rawToken}`, csrf };
}

const ORIGIN = "http://127.0.0.1";
// 새 앱이 세션을 앱 기기로 올릴 때 서명하는 문구
const activatePayload = (challenge: string, origin = ORIGIN) => `wam-device-activate-v1\n${origin}\n${challenge}`;

// Android Keystore와 같은 P-256 공개키·서명 쌍을 테스트용으로 만든다.
function createDeviceKey() {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    sign: (challenge: string) => crypto.sign("sha256", Buffer.from(challenge, "utf8"), pair.privateKey).toString("base64"),
  };
}

// 실제 인증·CSRF 미들웨어를 포함한 모바일 기기 신뢰 API 서버를 연다.
async function serve(database: AppDatabase, config: AppConfig, trust: MobileDeviceTrustService, rateLimiter?: LoginRateLimiter): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.networkOriginTrusted = request.headers["x-test-internal"] === "1";
    request.trustedNetwork = request.networkOriginTrusted;
    next();
  });
  app.use(createSessionLoader(database));
  app.use("/api", createMobileTrustBootstrapRouter(database, config, trust, rateLimiter));
  app.use("/api", requireAuth, requireCsrf);
  app.use("/api", createMobileTrustRouter(database, config, trust));
  app.get("/probe", (request: AuthenticatedRequest, response) => response.json({ trusted: request.trustedNetwork === true, appTrusted: request.appTrusted === true }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("Android 앱 기기 서명 신뢰", () => {
  it("등록된 P-256 기기 서명만 현재 웹 세션을 신뢰 상태로 승격하고 challenge를 재사용하지 못한다", () => {
    const { database, userId, sessionId } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const device = createDeviceKey();
    const { deviceId } = trust.enroll(userId, device.publicKey, "Pixel test");
    expect(trust.resolve(userId, sessionId, device.publicKey)).toEqual({ deviceId, enrolled: true, sessionTrusted: false });
    const challenge = trust.createChallenge(userId, sessionId, deviceId);

    expect(trust.activate(userId, sessionId, deviceId, challenge, "invalid-signature", ORIGIN)).toBe(false);
    expect(trust.activate(userId, sessionId, deviceId, challenge, device.sign(activatePayload(challenge)), ORIGIN)).toBe(true);
    expect(trust.activate(userId, sessionId, deviceId, challenge, device.sign(activatePayload(challenge)), ORIGIN)).toBe(false);
    expect(trust.status(userId, sessionId, deviceId)).toEqual({ enrolled: true, sessionTrusted: true });
    const otherSessionId = Number(database.prepare(`
      INSERT INTO web_sessions(user_id, token_hash, csrf_token, expires_at)
      VALUES (?, ?, 'other-csrf', datetime('now', '+1 hour'))
    `).run(userId, hashToken("other-mobile-session")).lastInsertRowid);
    expect(trust.status(userId, otherSessionId, deviceId)).toEqual({ enrolled: true, sessionTrusted: false });
    expect(trust.revoke(userId, deviceId)).toBe(true);
    expect(trust.status(userId, sessionId, deviceId)).toEqual({ enrolled: false, sessionTrusted: false });
  });

  it("외부망에서는 최초 등록을 거부하고 내부망 등록 뒤 외부 세션 서명 인증을 허용한다", async () => {
    const { database, config, cookie, csrf } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const device = createDeviceKey();
    const baseUrl = await serve(database, config, trust);
    const headers = { "content-type": "application/json", cookie, "x-csrf-token": csrf };

    const denied = await fetch(`${baseUrl}/api/mobile/trust/enroll`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicKey: device.publicKey, label: "Pixel" }),
    });
    const enrolled = await fetch(`${baseUrl}/api/mobile/trust/enroll`, {
      method: "POST",
      headers: { ...headers, "x-test-internal": "1" },
      body: JSON.stringify({ publicKey: device.publicKey, label: "Pixel" }),
    });
    const { deviceId } = await enrolled.json() as { deviceId: string };
    const resolved = await fetch(`${baseUrl}/api/mobile/trust/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicKey: device.publicKey }),
    });
    const resolvedBody = await resolved.json() as { deviceId: string; enrolled: boolean };
    const challengeResponse = await fetch(`${baseUrl}/api/mobile/trust/challenge`, {
      method: "POST",
      headers,
      body: JSON.stringify({ deviceId }),
    });
    // 외부망에서는 주소가 없거나 다른 주소를 적은 서명을 받지 않고, 처음 보는 주소는 내부망에서 한 번 인증해야 한다.
    const activate = async (sign: (value: string) => string, extra: Record<string, string> = {}): Promise<number> => {
      const next = await (await fetch(`${baseUrl}/api/mobile/trust/challenge`, { method: "POST", headers, body: JSON.stringify({ deviceId }) })).json() as { challenge: string };
      return (await fetch(`${baseUrl}/api/mobile/trust/activate`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ deviceId, challenge: next.challenge, signature: device.sign(sign(next.challenge)) }) })).status;
    };
    const refused = [await activate((value) => value), await activate((value) => activatePayload(value, "https://evil.example")), await activate((value) => activatePayload(value, baseUrl))];
    const oldAppInside = await activate((value) => value, { "x-test-internal": "1" });
    const reactivated = await activate((value) => activatePayload(value, baseUrl));
    const probe = await (await fetch(`${baseUrl}/probe`, { headers: { cookie } })).json();

    expect(denied.status).toBe(403);
    expect(enrolled.status).toBe(201);
    expect(resolvedBody).toMatchObject({ deviceId, enrolled: true });
    expect(challengeResponse.status).toBe(200);
    expect(refused).toEqual([403, 403, 403]);
    expect([oldAppInside, reactivated]).toEqual([200, 200]);
    expect(probe).toEqual({ trusted: true, appTrusted: true });
    // 로그인한 세션에서 앱 인증을 마친 주소만 기억한다.
    expect([trust.knowsOrigin(deviceId, baseUrl), trust.knowsOrigin(deviceId, "http://other.example")]).toEqual([true, false]);
    const { devices } = await (await fetch(`${baseUrl}/api/mobile/trust/devices`, { headers: { cookie } })).json() as { devices: unknown[] };
    expect(devices).toEqual([{ id: deviceId, label: "Pixel", createdAt: expect.any(String), lastUsedAt: expect.any(String) }]);
  });

  it("모두 해제하면 앱 로그인도 막히고, 지금 쓰는 기기는 남길 수 있다", () => {
    const { database, userId, sessionId } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const [mine, lost] = [createDeviceKey(), createDeviceKey()].map((device) => ({ device, id: trust.enroll(userId, device.publicKey).deviceId }));
    const challenge = trust.createChallenge(userId, sessionId, mine.id);
    trust.activate(userId, sessionId, mine.id, challenge, mine.device.sign(activatePayload(challenge)), ORIGIN);
    expect(trust.revokeAll(userId, sessionId)).toBe(1);
    expect(trust.devices(userId).map((device) => device.id)).toEqual([mine.id]);
    expect(() => trust.createLoginChallenge(lost.id, lost.device.publicKey, "http://127.0.0.1")).toThrow();
    expect(trust.revokeAll(userId)).toBe(1);
    expect(trust.devices(userId)).toEqual([]);
  });

  it("기기를 해제하면 그 기기로 로그인한 세션도 끊는다. 해제를 누른 세션은 기기 권한만 잃는다", () => {
    const { database, config, userId, sessionId } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const { deviceId } = trust.enroll(userId, createDeviceKey().publicKey);
    const lost = createWebSession(database, config, userId, deviceId)!;
    const sessions = () => (database.prepare("SELECT id, mobile_trusted_device_id AS device FROM web_sessions ORDER BY id").all());
    expect(sessions()).toHaveLength(2);
    expect(trust.revoke(userId, deviceId, sessionId)).toBe(true);
    expect(sessions()).toEqual([{ id: sessionId, device: null }]);
    expect(database.prepare("SELECT 1 FROM web_sessions WHERE csrf_token = ?").get(lost.csrfToken)).toBeUndefined();

    const mine = bindSessionToDevice(trust, userId, sessionId);
    expect(trust.revoke(userId, mine.deviceId, sessionId)).toBe(true);
    expect(sessions()).toEqual([{ id: sessionId, device: null }]);
  });

  it("로그인 쿠키가 없는 새 외부 origin도 등록 기기 서명으로 신뢰 세션을 발급한다", async () => {
    const { database, config, userId } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const device = createDeviceKey();
    const { deviceId } = trust.enroll(userId, device.publicKey, "Pixel external");
    const baseUrl = await serve(database, config, trust);
    const headers = { "content-type": "application/json" };
    // 로그인한 적이 없는 주소로는 서명을 넘겨받아도 로그인할 수 없다.
    const unknown = await fetch(`${baseUrl}/api/mobile/trust/session/challenge`, { method: "POST", headers, body: JSON.stringify({ deviceId, publicKey: device.publicKey }) });
    expect(unknown.ok).toBe(false);
    trust.rememberOrigin(deviceId, baseUrl);

    const challengeResponse = await fetch(`${baseUrl}/api/mobile/trust/session/challenge`, {
      method: "POST",
      headers,
      body: JSON.stringify({ deviceId, publicKey: device.publicKey }),
    });
    const { challenge } = await challengeResponse.json() as { challenge: string };
    const wrongOrigin = await fetch(`${baseUrl}/api/mobile/trust/session/activate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ deviceId, challenge, signature: device.sign(challenge) }),
    });
    const body = JSON.stringify({ deviceId, challenge, signature: device.sign(`wam-device-login-v1\n${baseUrl}\n${challenge}`) });
    const activated = await fetch(`${baseUrl}/api/mobile/trust/session/activate`, { method: "POST", headers, body });
    const cookie = activated.headers.get("set-cookie")?.split(";")[0] ?? "";
    const replay = await fetch(`${baseUrl}/api/mobile/trust/session/activate`, { method: "POST", headers, body });
    const probe = await (await fetch(`${baseUrl}/probe`, { headers: { cookie } })).json();

    expect(challengeResponse.status).toBe(200);
    expect(wrongOrigin.status).toBe(403);
    expect(activated.status).toBe(200);
    expect(cookie).toContain("web_agent_manager_session=");
    expect(replay.status).toBe(403);
    expect(probe).toEqual({ trusted: true, appTrusted: true });
  });

  it("무인증 기기 로그인 요청이 주소 한도를 넘으면 재시도 시간을 주고 차단한다", async () => {
    const { database, config, userId } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const device = createDeviceKey();
    const { deviceId } = trust.enroll(userId, device.publicKey, "Pixel limited");
    const limiter = new LoginRateLimiter({ ...DEFAULT_LOGIN_RATE_LIMIT_OPTIONS, ipAttemptLimit: 2 });
    const baseUrl = await serve(database, config, trust, limiter);
    trust.rememberOrigin(deviceId, baseUrl);
    const headers = { "content-type": "application/json" };
    const body = JSON.stringify({ deviceId, publicKey: device.publicKey });

    expect((await fetch(`${baseUrl}/api/mobile/trust/session/challenge`, { method: "POST", headers, body })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/mobile/trust/session/challenge`, { method: "POST", headers, body })).status).toBe(200);
    const blocked = await fetch(`${baseUrl}/api/mobile/trust/session/challenge`, { method: "POST", headers, body });

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(database.prepare("SELECT action FROM audit_logs WHERE action = 'mobile.trust.session.rate_limited'").get())
      .toEqual({ action: "mobile.trust.session.rate_limited" });
  });

  it("RSA 등 허용하지 않은 키 형식은 등록하지 않는다", () => {
    const { database, userId } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
    expect(() => trust.enroll(userId, rsa)).toThrow("P-256");
  });
});

// 기기 등록 후 현재 세션을 기기 서명으로 묶어 지문 테스트의 출발 상태를 만든다.
function bindSessionToDevice(trust: MobileDeviceTrustService, userId: number, sessionId: number) {
  const device = createDeviceKey();
  const { deviceId } = trust.enroll(userId, device.publicKey, "Galaxy test");
  const challenge = trust.createChallenge(userId, sessionId, deviceId);
  expect(trust.activate(userId, sessionId, deviceId, challenge, device.sign(activatePayload(challenge)), ORIGIN)).toBe(true);
  return { device, deviceId };
}

describe("Android 지문 본인 확인", () => {
  it("기기 키가 보증한 지문 키만 등록하고, 지문 서명만 최근 본인 확인을 갱신한다", () => {
    const { database, userId, sessionId } = createContext();
    const trust = new MobileDeviceTrustService(database);
    expect(trust.biometricStatus(userId, sessionId)).toEqual({ deviceBound: false, enrolled: false });
    expect(() => trust.createBiometricChallenge(userId, sessionId, "enroll")).toThrow("앱 기기 인증");

    const { device, deviceId } = bindSessionToDevice(trust, userId, sessionId);
    const biometric = createDeviceKey();
    expect(() => trust.createBiometricChallenge(userId, sessionId, "reauth")).toThrow("등록되어 있지 않습니다");

    // 지문 키가 스스로 서명한 등록은 같은 기기라는 증명이 아니므로 거부하고 challenge도 소진한다.
    let challenge = trust.createBiometricChallenge(userId, sessionId, "enroll");
    const enrollPayload = (value: string) => `wam-biometric-enroll-v1\n${value}\n${biometric.publicKey}`;
    expect(trust.enrollBiometric(userId, sessionId, biometric.publicKey, challenge, biometric.sign(enrollPayload(challenge)))).toBe(false);
    expect(trust.enrollBiometric(userId, sessionId, biometric.publicKey, challenge, device.sign(enrollPayload(challenge)))).toBe(false);
    challenge = trust.createBiometricChallenge(userId, sessionId, "enroll");
    expect(trust.enrollBiometric(userId, sessionId, biometric.publicKey, challenge, device.sign(enrollPayload(challenge)))).toBe(true);
    expect(trust.biometricStatus(userId, sessionId)).toEqual({ deviceBound: true, enrolled: true });

    database.prepare("UPDATE web_sessions SET reauthenticated_at = datetime('now', '-1 day') WHERE id = ?").run(sessionId);
    const reauthPayload = (value: string) => `wam-biometric-reauth-v1\n${value}`;
    challenge = trust.createBiometricChallenge(userId, sessionId, "reauth");
    expect(trust.verifyBiometricReauth(userId, sessionId, challenge, device.sign(reauthPayload(challenge)), null)).toBe(false);
    challenge = trust.createBiometricChallenge(userId, sessionId, "reauth");
    expect(trust.verifyBiometricReauth(userId, sessionId, challenge, biometric.sign(reauthPayload(challenge)), null)).toBe(true);
    expect(trust.verifyBiometricReauth(userId, sessionId, challenge, biometric.sign(reauthPayload(challenge)), null)).toBe(false);
    expect(database.prepare("SELECT reauthenticated_at > datetime('now', '-1 minute') AS recent FROM web_sessions WHERE id = ?").get(sessionId)).toEqual({ recent: 1 });

    // 새 앱은 서버 주소를 넣어 서명하고, 다른 주소를 적은 서명은 받지 않는다.
    const boundPayload = (value: string, origin: string) => `wam-biometric-reauth-v2\n${origin}\n${value}`;
    challenge = trust.createBiometricChallenge(userId, sessionId, "reauth");
    expect(trust.verifyBiometricReauth(userId, sessionId, challenge, biometric.sign(boundPayload(challenge, "https://evil.example")), ORIGIN)).toBe(false);
    challenge = trust.createBiometricChallenge(userId, sessionId, "reauth");
    expect(trust.verifyBiometricReauth(userId, sessionId, challenge, biometric.sign(boundPayload(challenge, ORIGIN)), ORIGIN)).toBe(true);

    // 등록용 challenge로는 본인 확인을 통과할 수 없다.
    challenge = trust.createBiometricChallenge(userId, sessionId, "enroll");
    expect(trust.verifyBiometricReauth(userId, sessionId, challenge, biometric.sign(reauthPayload(challenge)), null)).toBe(false);

    expect(trust.revoke(userId, deviceId, sessionId)).toBe(true);
    expect(database.prepare("SELECT biometric_public_key FROM mobile_trusted_devices WHERE id = ?").get(deviceId)).toEqual({ biometric_public_key: null });
    // 취소한 기기의 지문 확인이 남아 외부망 제한을 푸는 MFA 확인으로 오인되지 않게 한다(#111).
    expect(database.prepare("SELECT reauthenticated_at FROM web_sessions WHERE id = ?").get(sessionId)).toEqual({ reauthenticated_at: null });
  });

  it("HTTP 본인 확인은 실패를 403으로 알리고 등록 경로만 최근 재인증을 요구한다", async () => {
    const { database, config, userId, sessionId, cookie, csrf } = createContext();
    const trust = new MobileDeviceTrustService(database);
    const { device } = bindSessionToDevice(trust, userId, sessionId);
    const biometric = createDeviceKey();
    const enrollChallenge = trust.createBiometricChallenge(userId, sessionId, "enroll");
    expect(trust.enrollBiometric(userId, sessionId, biometric.publicKey, enrollChallenge, device.sign(`wam-biometric-enroll-v1\n${enrollChallenge}\n${biometric.publicKey}`))).toBe(true);
    const baseUrl = await serve(database, config, trust);
    const headers = { "content-type": "application/json", cookie, "x-csrf-token": csrf };

    expect(await (await fetch(`${baseUrl}/api/mobile/biometric`, { headers })).json()).toEqual({ deviceBound: true, enrolled: true });
    const { challenge } = await (await fetch(`${baseUrl}/api/mobile/biometric/reauth/challenge`, { method: "POST", headers })).json();
    const rejected = await fetch(`${baseUrl}/api/mobile/biometric/reauth`, { method: "POST", headers, body: JSON.stringify({ challenge, signature: device.sign(`wam-biometric-reauth-v1\n${challenge}`) }) });
    expect(rejected.status).toBe(403);
    const next = (await (await fetch(`${baseUrl}/api/mobile/biometric/reauth/challenge`, { method: "POST", headers })).json()).challenge;
    const accepted = await fetch(`${baseUrl}/api/mobile/biometric/reauth`, { method: "POST", headers, body: JSON.stringify({ challenge: next, signature: biometric.sign(`wam-biometric-reauth-v1\n${next}`) }) });
    expect(await accepted.json()).toEqual({ reauthenticated: true });
    expect(database.prepare("SELECT count(*) AS count FROM audit_logs WHERE action = 'auth.reauthenticate'").get()).toEqual({ count: 1 });

    expect(requiresRecentReauthentication("POST", "/mobile/biometric/enroll/challenge")).toBe(true);
    expect(requiresRecentReauthentication("POST", "/mobile/biometric/enroll")).toBe(true);
    expect(requiresRecentReauthentication("POST", "/mobile/trust/enroll")).toBe(true);
    expect(requiresRecentReauthentication("DELETE", "/mobile/biometric")).toBe(true);
    expect(requiresRecentReauthentication("POST", "/mobile/biometric/reauth/challenge")).toBe(false);
    expect(requiresRecentReauthentication("POST", "/mobile/biometric/reauth")).toBe(false);
  });
});
