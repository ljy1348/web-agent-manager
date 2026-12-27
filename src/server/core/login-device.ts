import crypto from "node:crypto";
import type { Response } from "express";
import { usesSecureCookie, type AuthenticatedRequest } from "./auth";
import { parseCookies } from "./security";
import type { AppConfig } from "./config";
import type { AppDatabase } from "./database";
import { serverSecret } from "./server-secret";

const COOKIE = "web_agent_manager_device";
const TTL_MS = 90 * 24 * 60 * 60 * 1000;

// 비밀번호를 바꾸면 예전 표시가 모두 무효가 되도록 비밀번호 해시도 함께 서명한다.
function sign(config: AppConfig, body: string, passwordHash: string): Buffer {
  return crypto.createHmac("sha256", serverSecret(config.dataDir, "login-device-secret")).update(`${body}\n${passwordHash}`).digest();
}

// 로그인에 성공한 브라우저에 표시를 남긴다. 로그인 자체를 대신하지는 못하고, 남이 계정을 잠갔을 때 본인이 비밀번호를 넣어 볼 수 있게만 한다.
export function rememberLoginDevice(response: Response, database: AppDatabase, config: AppConfig, userId: number): void {
  const row = database.prepare("SELECT password_hash AS hash FROM users WHERE id = ?").get(userId) as { hash: string };
  const body = `${userId}.${Date.now() + TTL_MS}.${crypto.randomBytes(12).toString("hex")}`;
  response.cookie(COOKIE, `${body}.${sign(config, body, row.hash).toString("hex")}`, { httpOnly: true, secure: usesSecureCookie(response.req as AuthenticatedRequest, config), sameSite: "strict", path: "/", maxAge: TTL_MS });
}

// 이 계정으로 로그인한 적이 있는 브라우저면 그 브라우저의 이름을 돌려준다. 접속 주소와 달리 헤더를 꾸며서 만들 수 없다.
export function knownLoginDevice(request: AuthenticatedRequest, database: AppDatabase, config: AppConfig, account: string | number): string | null {
  const match = /^((\d+)\.(\d+)\.([0-9a-f]{24}))\.([0-9a-f]{64})$/.exec(parseCookies(request.headers.cookie)[COOKIE] ?? "");
  if (!match || Number(match[3]) <= Date.now()) return null;
  const row = database.prepare(`SELECT id, password_hash AS hash FROM users WHERE ${typeof account === "number" ? "id" : "username"} = ? AND temporary_expires_at IS NULL`).get(account) as { id: number; hash: string } | undefined;
  if (!row || row.id !== Number(match[2])) return null;
  return crypto.timingSafeEqual(sign(config, match[1], row.hash), Buffer.from(match[5], "hex")) ? `device\n${match[4]}` : null;
}
