import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionLoader, requiresRecentReauthentication, type AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { MfaService, totpCode } from "../src/server/core/mfa";
import { hashPassword } from "../src/server/core/security";
import { requireTrustedNetwork, requireTrustedNetworkOrMfa, requiresTrustedNetworkOrMfa } from "../src/server/core/network";
import { createAuthRouter } from "../src/server/routes/auth-routes";
import { mode } from "./support/platform";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const item of cleanup.splice(0).reverse()) await item(); });

function context(): { database: AppDatabase; config: AppConfig; dataDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mfa-root-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mfa-data-"));
  const config: AppConfig = { rootDir, homeDir: rootDir, dataDir, host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", allowedRoots: [rootDir], sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } };
  const database = openDatabase(config);
  cleanup.push(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { database, config, dataDir };
}

async function serve(database: AppDatabase, config: AppConfig, trusted: () => boolean = () => true): Promise<string> {
  const app = express(); app.use(express.json());
  app.use((request: AuthenticatedRequest, _response, next) => { request.trustedNetwork = trusted(); next(); });
  app.use(createSessionLoader(database)); app.use("/api/auth", createAuthRouter(database, config));
  app.post("/api/auth/probe/delete", requireTrustedNetworkOrMfa, (_request, response) => response.json({ done: true }));
  app.post("/api/auth/probe/backup", requireTrustedNetwork, (_request, response) => response.json({ done: true }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanup.push(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function post(baseUrl: string, pathName: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/api/auth${pathName}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

describe("TOTP MFA", () => {
  it("RFC 6238 SHA-1 벡터를 6자리 코드로 계산한다", () => {
    expect(totpCode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000).code).toBe("287082");
  });

  it("seed를 AES-GCM으로 암호화하고 복구 코드를 해시로만 저장한다", async () => {
    const { database, dataDir } = context();
    const user = database.prepare("INSERT INTO users(username, password_hash, role) VALUES ('mfa-user', 'unused', 'admin')").run();
    const service = new MfaService(database, dataDir);
    const setup = service.beginSetup(Number(user.lastInsertRowid), "mfa-user");
    const codes = service.confirmSetup(Number(user.lastInsertRowid), totpCode(setup.secret).code);
    const stored = database.prepare("SELECT encrypted_secret, nonce, auth_tag FROM user_mfa WHERE user_id = ?").get(Number(user.lastInsertRowid)) as Record<string, string>;
    const recovery = database.prepare("SELECT code_hash FROM user_mfa_recovery_codes WHERE user_id = ?").all(Number(user.lastInsertRowid)) as Array<{ code_hash: string }>;
    const keyPath = path.join(dataDir, "secrets", "mfa-master.key");

    expect(codes).toHaveLength(10);
    expect(JSON.stringify(stored)).not.toContain(setup.secret);
    expect(stored.encrypted_secret).not.toBe(setup.secret);
    expect(recovery).toHaveLength(10);
    expect(codes!.every((code) => recovery.every((row) => !row.code_hash.includes(code.replaceAll("-", ""))))).toBe(true);
    expect(fs.statSync(keyPath).size).toBe(32);
    expect(fs.statSync(keyPath).mode & 0o077).toEqual(mode(0));
    fs.rmSync(keyPath);
    expect(() => new MfaService(database, dataDir)).toThrow("master key가 없습니다");
  });

  it("비밀번호 뒤 MFA를 강제하고 TOTP replay·복구 코드 재사용·해제 후 세션을 차단한다", async () => {
    const { database, config } = context();
    database.prepare("INSERT INTO users(username, password_hash, role) VALUES (?, ?, 'admin')").run("mfa-admin", await hashPassword("correct-password"));
    const baseUrl = await serve(database, config);
    const initialLogin = await post(baseUrl, "/login", { username: "mfa-admin", password: "correct-password" });
    const initialBody = await initialLogin.json() as { csrfToken: string };
    const initialCookie = initialLogin.headers.get("set-cookie")?.split(";")[0] ?? "";
    const authHeaders = { cookie: initialCookie, "x-csrf-token": initialBody.csrfToken };

    const wrongSetup = await post(baseUrl, "/mfa/setup", { currentPassword: "wrong-password" }, authHeaders);
    expect(wrongSetup.status).toBe(403);
    const setupResponse = await post(baseUrl, "/mfa/setup", { currentPassword: "correct-password" }, authHeaders);
    const setup = await setupResponse.json() as { secret: string; otpauthUri: string };
    expect(setupResponse.status).toBe(200);
    expect(setup.otpauthUri).toContain(`secret=${setup.secret}`);
    const confirm = await post(baseUrl, "/mfa/confirm", { code: totpCode(setup.secret).code }, authHeaders);
    const confirmed = await confirm.json() as { recoveryCodes: string[] };
    expect(confirm.status).toBe(200);
    expect(confirmed.recoveryCodes).toHaveLength(10);

    const passwordOnly = await post(baseUrl, "/login", { username: "mfa-admin", password: "correct-password" });
    const pending = await passwordOnly.json() as { mfaRequired: boolean; challengeToken: string };
    expect(passwordOnly.status).toBe(202);
    expect(passwordOnly.headers.get("set-cookie")).toBeNull();
    expect(pending.mfaRequired).toBe(true);
    const invalid = await post(baseUrl, "/login/mfa", { challengeToken: pending.challengeToken, code: "000000" });
    expect(invalid.status).toBe(401);
    const completedCode = totpCode(setup.secret).code;
    const completed = await post(baseUrl, "/login/mfa", { challengeToken: pending.challengeToken, code: completedCode });
    const completedBody = await completed.json() as { csrfToken: string };
    const completedCookie = completed.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(completed.status).toBe(200);
    expect(completed.headers.get("set-cookie")).toContain("web_agent_manager_session=");

    database.prepare("UPDATE web_sessions SET reauthenticated_at = datetime('now', '-20 minutes') WHERE token_hash = (SELECT token_hash FROM web_sessions ORDER BY id DESC LIMIT 1)").run();
    const completedHeaders = { cookie: completedCookie, "x-csrf-token": completedBody.csrfToken };
    expect((await post(baseUrl, "/reauth", { currentPassword: "correct-password" }, completedHeaders)).status).toBe(403);
    expect((await post(baseUrl, "/reauth", { currentPassword: "correct-password", code: confirmed.recoveryCodes[0] }, completedHeaders)).status).toBe(200);

    const replayPassword = await post(baseUrl, "/login", { username: "mfa-admin", password: "correct-password" });
    const replayPending = await replayPassword.json() as { challengeToken: string };
    // 같은 코드를 재전송해야 replay를 검증한다. 현재 코드를 다시 계산하면 30초 경계에서
    // 새 코드로 바뀌어 정상 인증(200)이 될 수 있어 CI 시각에 따라 간헐적으로 실패한다.
    expect((await post(baseUrl, "/login/mfa", { challengeToken: replayPending.challengeToken, code: completedCode })).status).toBe(401);
    const recoveryLogin = await post(baseUrl, "/login/mfa", { challengeToken: replayPending.challengeToken, code: confirmed.recoveryCodes[1] });
    expect(recoveryLogin.status).toBe(200);

    const reusedPassword = await post(baseUrl, "/login", { username: "mfa-admin", password: "correct-password" });
    const reusedPending = await reusedPassword.json() as { challengeToken: string };
    expect((await post(baseUrl, "/login/mfa", { challengeToken: reusedPending.challengeToken, code: confirmed.recoveryCodes[1] })).status).toBe(401);

    // 같은 주소에서 남이 계속 틀려도, 로그인한 적이 있는 브라우저는 비밀번호와 인증 코드 단계를 모두 지날 수 있다.
    // 잠금이 뒤의 확인에 남지 않게 따로 띄운 서버에서 본다.
    const shared = await serve(database, config); const device = completed.headers.getSetCookie().find((item) => item.startsWith("web_agent_manager_device="))!.split(";")[0];
    for (let index = 0; index < 31; index += 1) await post(shared, "/login", { username: `nobody-${index}`, password: "wrong" });
    expect((await post(shared, "/login", { username: "mfa-admin", password: "correct-password" })).status).toBe(429);
    const again = await post(shared, "/login", { username: "mfa-admin", password: "correct-password" }, { cookie: device }); const { challengeToken } = await again.json() as { challengeToken: string };
    expect((await post(shared, "/login/mfa", { challengeToken, code: confirmed.recoveryCodes[3] })).status).toBe(429);
    expect((await post(shared, "/login/mfa", { challengeToken, code: confirmed.recoveryCodes[3] }, { cookie: device })).status).toBe(200);

    // MFA를 끄면 비밀번호 없이 로그인하는 앱 기기도 함께 해제한다.
    database.prepare("INSERT INTO mobile_trusted_devices(id, user_id, public_key, key_fingerprint) SELECT 'phone', id, 'k', 'f' FROM users LIMIT 1").run();
    const disabled = await post(baseUrl, "/mfa/disable", { currentPassword: "correct-password", code: confirmed.recoveryCodes[2] }, completedHeaders);
    expect(disabled.status).toBe(200);
    expect(database.prepare("SELECT active FROM mobile_trusted_devices").all()).toEqual([{ active: 0 }]);
    expect((database.prepare("SELECT COUNT(*) AS count FROM web_sessions").get() as { count: number }).count).toBe(0);
    expect((database.prepare("SELECT COUNT(*) AS count FROM user_mfa").get() as { count: number }).count).toBe(0);
    expect((database.prepare("SELECT COUNT(*) AS count FROM user_mfa_recovery_codes").get() as { count: number }).count).toBe(0);
    expect((await post(baseUrl, "/login", { username: "mfa-admin", password: "correct-password" })).status).toBe(200);
  });

  it("외부망에서는 MFA로 확인한 세션만 삭제할 수 있고, 전체 백업과 MFA 등록은 계속 막는다(#111)", async () => {
    const { database, config } = context();
    database.prepare("INSERT INTO users(username, password_hash, role) VALUES (?, ?, 'admin')").run("mfa-remote", await hashPassword("correct-password"));
    let trusted = false;
    const baseUrl = await serve(database, config, () => trusted);
    const login = await post(baseUrl, "/login", { username: "mfa-remote", password: "correct-password" });
    const headers = { cookie: login.headers.get("set-cookie")?.split(";")[0] ?? "", "x-csrf-token": (await login.json() as { csrfToken: string }).csrfToken };
    const probe = async (name: "delete" | "backup") => { const response = await post(baseUrl, `/probe/${name}`, {}, headers); return { status: response.status, ...await response.json() as object }; };

    expect(await probe("delete")).toMatchObject({ status: 403, networkRestricted: true, mfaUnlocks: true });
    // 비밀번호만 아는 사람이 외부에서 자기 MFA를 등록해 제한을 풀 수 없다.
    expect((await post(baseUrl, "/mfa/setup", { currentPassword: "correct-password" }, headers)).status).toBe(403);
    expect(database.prepare("SELECT 1 FROM user_mfa").get()).toBeUndefined();

    trusted = true;
    const setup = await (await post(baseUrl, "/mfa/setup", { currentPassword: "correct-password" }, headers)).json() as { secret: string };
    const { recoveryCodes } = await (await post(baseUrl, "/mfa/confirm", { code: totpCode(setup.secret).code }, headers)).json() as { recoveryCodes: string[] };
    trusted = false;
    // MFA를 켜기 전에 비밀번호만으로 확인한 세션은 코드까지 넣어 다시 확인해야 한다.
    database.prepare("UPDATE web_sessions SET reauthenticated_at = datetime('now', '-1 minute')").run();
    expect(await probe("delete")).toMatchObject({ status: 403, reauthRequired: true });
    expect((await post(baseUrl, "/reauth", { currentPassword: "correct-password", code: recoveryCodes[0] }, headers)).status).toBe(200);
    expect(await probe("delete")).toMatchObject({ status: 200, done: true });
    const backup = await probe("backup");
    expect(backup).toMatchObject({ status: 403, networkRestricted: true });
    expect(backup).not.toHaveProperty("mfaUnlocks");

    // 앱 기기 세션은 지문만으로도 확인 시각이 갱신되고, 임시 세션은 원래 내부망 권한이 없으므로 MFA로 치지 않는다.
    database.prepare("UPDATE web_sessions SET network_access_allowed = 0").run();
    expect((await probe("delete")).status).toBe(403);
    database.prepare("UPDATE web_sessions SET network_access_allowed = 1").run();
    expect((await probe("delete")).status).toBe(200);
  });

  it("MFA로 풀리는 경로는 모두 최근 본인 확인을 요구하고, 중계 검사 목록과 정확히 같다(#111)", () => {
    const paths: Array<[string, string]> = [];
    const others: Array<[string, string]> = [];
    const directory = path.resolve("src/server/routes");
    for (const file of fs.readdirSync(directory)) {
      for (const match of fs.readFileSync(path.join(directory, file), "utf8").matchAll(/router\.(get|post|put|patch|delete)\("([^"]+)"[^\n]*/g)) {
        (/requireTrustedNetworkOrMfa|requireMainOrTrustedNetwork/.test(match[0]) ? paths : others).push([match[1].toUpperCase(), match[2].replace(/:\w+/g, "1")]);
      }
    }
    expect(paths.length).toBeGreaterThan(10);
    for (const [method, route] of paths) {
      expect(requiresRecentReauthentication(method, route), `${method} ${route}`).toBe(true);
      expect(requiresTrustedNetworkOrMfa(method, route), `${method} ${route}`).toBe(true);
    }
    expect(others.length).toBeGreaterThan(100);
    expect(others.filter(([method, route]) => requiresTrustedNetworkOrMfa(method, route))).toEqual([]);
  });

  it("MFA 계정은 인증 코드로 본인 확인을 해야 비밀번호를 바꿀 수 있다", async () => {
    const { database, config } = context();
    database.prepare("INSERT INTO users(username, password_hash, role) VALUES (?, ?, 'admin')").run("mfa-password", await hashPassword("correct-password"));
    const baseUrl = await serve(database, config);
    const login = await post(baseUrl, "/login", { username: "mfa-password", password: "correct-password" });
    const headers = { cookie: login.headers.get("set-cookie")?.split(";")[0] ?? "", "x-csrf-token": (await login.json() as { csrfToken: string }).csrfToken };
    const setup = await (await post(baseUrl, "/mfa/setup", { currentPassword: "correct-password" }, headers)).json() as { secret: string };
    const { recoveryCodes } = await (await post(baseUrl, "/mfa/confirm", { code: totpCode(setup.secret).code }, headers)).json() as { recoveryCodes: string[] };
    const change = () => post(baseUrl, "/password", { currentPassword: "correct-password", newPassword: "another-password-1" }, headers);
    for (const at of ["-2 hours", "-1 minute"]) {
      database.prepare("UPDATE web_sessions SET reauthenticated_at = datetime('now', ?)").run(at);
      const blocked = await change();
      expect([blocked.status, await blocked.json()]).toEqual([403, expect.objectContaining({ reauthRequired: true })]);
    }
    expect((await post(baseUrl, "/reauth", { currentPassword: "correct-password", code: recoveryCodes[0] }, headers)).status).toBe(200);
    expect((await change()).status).toBe(200);
  });

  it("맞는 비밀번호로 MFA 등록을 번갈아 호출해도 인증 코드 실패 횟수는 되돌아가지 않는다(#109)", async () => {
    const { database, config } = context();
    database.prepare("INSERT INTO users(username, password_hash, role) VALUES (?, ?, 'admin')").run("mfa-guess", await hashPassword("correct-password"));
    const baseUrl = await serve(database, config);
    const login = await post(baseUrl, "/login", { username: "mfa-guess", password: "correct-password" });
    const headers = { cookie: login.headers.get("set-cookie")?.split(";")[0] ?? "", "x-csrf-token": (await login.json() as { csrfToken: string }).csrfToken };
    const setup = await (await post(baseUrl, "/mfa/setup", { currentPassword: "correct-password" }, headers)).json() as { secret: string };
    expect((await post(baseUrl, "/mfa/confirm", { code: totpCode(setup.secret).code }, headers)).status).toBe(200);
    for (let index = 0; index < 5; index += 1) {
      expect((await post(baseUrl, "/mfa/disable", { currentPassword: "correct-password", code: "wrong-code" }, headers)).status).toBe(403);
      if (index < 4) expect((await post(baseUrl, "/mfa/setup", { currentPassword: "correct-password" }, headers)).status).not.toBe(200);
    }
    expect((await post(baseUrl, "/mfa/disable", { currentPassword: "correct-password", code: "wrong-code" }, headers)).status).toBe(429);
  });
});
