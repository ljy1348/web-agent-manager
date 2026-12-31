import { CLOUDFLARE_NETWORKS, DEFAULT_TRUSTED_NETWORKS, isTrustedNetworkAddress } from "./network";
import type { IncomingMessage } from "node:http";
import type { AppDatabase } from "./database";

// 감사 본문에 넣을 헤더 값을 길이 제한과 함께 읽는다. 배열로 오는 중복 헤더는 첫 값만 쓴다.
function headerValue(request: IncomingMessage, name: string, limit = 256): string | undefined {
  const raw = request.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value ? value.slice(0, limit) : undefined;
}

// 로그인 시도 제한에 쓸 실제 접속 주소를 구한다.
export function loginClientIp(request: IncomingMessage & { ip?: string }): string {
  const ip = (request.ip || request.socket?.remoteAddress || "unknown").slice(0, 128);
  // 신뢰 프록시를 설정하지 않은 프록시 뒤에서는 모든 외부 사용자가 프록시 주소 하나로 보인다. 그대로 쓰면 한 사람의 실패가
  // 모두를 막으므로, 사설망의 프록시가 전달한 원래 주소로 구분한다(#109). 위조될 수 있어 내부망 판정에는 쓰지 않는다.
  if (ip !== request.socket?.remoteAddress || !isTrustedNetworkAddress(ip, DEFAULT_TRUSTED_NETWORKS)) return ip;
  // 프록시는 자기에게 접속한 주소를 X-Forwarded-For 끝에 덧붙인다. 그 앞은 요청자가 적어 보낸 값일 수 있어 끝에서부터 사설망이 아닌 첫 주소만 본다.
  // CF-Connecting-IP도 요청자가 적을 수 있으므로, 그 주소가 Cloudflare일 때만 쓴다.
  const forwarded = request.headers["x-forwarded-for"];
  const hops = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "").split(",").map((hop) => hop.trim()).filter(Boolean);
  const nearest = [...hops].reverse().find((hop) => !isTrustedNetworkAddress(hop, DEFAULT_TRUSTED_NETWORKS));
  const cloudflare = headerValue(request, "cf-connecting-ip", 128);
  if (cloudflare && nearest && isTrustedNetworkAddress(nearest, CLOUDFLARE_NETWORKS)) return cloudflare;
  return (nearest ?? hops.at(-1) ?? ip).slice(0, 128);
}

// 접속 주소를 프록시가 알려 준 헤더에서 읽었으면 그 프록시의 주소. 헤더를 바꿔 가며 시도해도 이 주소로는 함께 센다.
export function loginProxyIp(request: IncomingMessage & { ip?: string }): string | undefined {
  const ip = (request.ip || request.socket?.remoteAddress || "unknown").slice(0, 128);
  return loginClientIp(request) === ip ? undefined : ip;
}

// 로그인 요청을 나중에 추적할 수 있게 식별자를 모은다(성공·실패 모두 같은 항목을 남긴다).
// 비밀번호·세션 토큰·CSRF 토큰·일회용 코드 원문과 Cookie·Authorization 헤더는 절대 넣지 않는다.
export function loginRequestIdentifiers(request: IncomingMessage & { ip?: string }): Record<string, unknown> {
  const identifiers: Record<string, unknown> = {
    ip: (request.ip || request.socket?.remoteAddress || "unknown").slice(0, 128),
    clientIp: loginClientIp(request),
    // 접속한 쪽이 적어 보낸 헤더에서 읽어 꾸며 낸 값일 수 있다.
    clientIpFromHeader: loginProxyIp(request) ? true : undefined,
    forwardedFor: headerValue(request, "x-forwarded-for"),
    realIp: headerValue(request, "x-real-ip", 128),
    userAgent: headerValue(request, "user-agent", 512),
    origin: headerValue(request, "origin"),
    referer: headerValue(request, "referer"),
    acceptLanguage: headerValue(request, "accept-language", 128),
  };
  // 값이 없는 항목은 빼서 기록을 읽기 쉽게 유지한다.
  for (const key of Object.keys(identifiers)) if (identifiers[key] === undefined) delete identifiers[key];
  return identifiers;
}

// 설정을 바꾸고 감사 기록을 남긴다. 더 허용하는 변경은 기록부터, 거두는 변경은 거두는 것부터 해서 기록 없이 허용되거나 기록 때문에 거두지 못하는 일이 없게 한다.
export function auditedChange(loosens: boolean, change: () => unknown, record: () => void): void {
  if (loosens) { record(); change(); } else { change(); record(); }
}

// 감사 이벤트를 민감 정보 없이 데이터베이스에 기록한다.
export function writeAudit(
  database: AppDatabase,
  userId: number | null,
  action: string,
  targetType: string,
  targetId: string | number | null,
  details?: Record<string, unknown>,
): void {
  database.prepare(`
    INSERT INTO audit_logs(user_id, action, target_type, target_id, details)
    VALUES (?, ?, ?, ?, ?)
  `).run(userId, action, targetType, targetId === null ? null : String(targetId), details ? JSON.stringify(details) : null);
}
