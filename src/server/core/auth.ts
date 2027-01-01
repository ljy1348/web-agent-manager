import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "./config";
import type { AppDatabase } from "./database";
import { pathVariants } from "./network";
import { createToken, dummyPasswordHash, hashToken, parseCookies, verifyPassword } from "./security";
import type { AuthUser } from "../../shared/types";
import { phrase } from "../../shared/i18n";

export interface AuthenticatedRequest extends Request {
  authUser?: AuthUser;
  authSession?: { id: number; csrfToken: string; expiresAt: string; temporary: boolean; reauthenticatedAt?: string | null };
  networkOriginTrusted?: boolean;
  // 사설망에서 IP로 직접 연 HTTP 접속으로 보이는지. 쿠키를 HTTPS 전용으로 만들지 정할 때만 쓴다.
  plainHttpAllowed?: boolean;
  // 최근에 본인 확인을 했는지. 경로만으로 정할 수 없는 작업(지침 파일 저장 등)이 쓴다.
  recentReauth?: boolean;
  appTrusted?: boolean;
  trustedNetwork?: boolean;
  // 이 세션이 MFA로 외부망 제한을 풀 수 있는지. verified는 MFA를 켠 뒤 코드까지 확인한 세션이다(#111).
  mfa?: "enabled" | "verified";
  federationAuthenticated?: boolean;
}

// 요청 Cookie의 세션 토큰을 검증해 사용자 정보를 주입한다.
export function createSessionLoader(database: AppDatabase, idleMinutes = 720, reauthMinutes = 15) {
  const touchIntervalMinutes = Math.max(0.5, Math.min(5, idleMinutes / 2));
  return (request: AuthenticatedRequest, _response: Response, next: NextFunction): void => {
    const cookies = parseCookies(request.headers.cookie);
    const token = cookies.web_agent_manager_session ?? cookies.myagent_session;
    if (!token) return next();
    const row = database.prepare(`
      SELECT s.id AS session_id, s.csrf_token, s.mobile_trusted_device_id, s.network_access_allowed,
        s.expires_at, s.reauthenticated_at, s.reauthenticated_at > datetime('now', ?) AS reauth_recent, d.active AS mobile_device_active, u.temporary_expires_at,
        m.enabled_at AS mfa_enabled_at, s.reauthenticated_at >= m.enabled_at AS mfa_verified,
        u.id, u.username, u.role, u.access_scope, u.last_project_id, u.last_chat_id, u.chat_view_mode
      FROM web_sessions s JOIN users u ON u.id = s.user_id
      LEFT JOIN mobile_trusted_devices d
        ON d.id = s.mobile_trusted_device_id AND d.user_id = s.user_id
      LEFT JOIN user_mfa m ON m.user_id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > datetime('now')
        AND COALESCE(s.last_seen_at, s.created_at) > datetime('now', ?)
        AND (u.temporary_expires_at IS NULL OR u.temporary_expires_at > datetime('now'))
    `).get(`-${reauthMinutes} minutes`, hashToken(token), `-${idleMinutes} minutes`) as {
      session_id: number;
      reauth_recent: number | null;
      csrf_token: string;
      mobile_trusted_device_id: string | null;
      network_access_allowed: number;
      expires_at: string;
      reauthenticated_at: string | null;
      mobile_device_active: number | null;
      temporary_expires_at: string | null;
      mfa_enabled_at: string | null;
      mfa_verified: number | null;
      id: number;
      username: string;
      role: "admin" | "user";
      access_scope: "standard" | "test_only";
      last_project_id: number | null;
      last_chat_id: number | null;
      chat_view_mode: "chat" | "terminal";
    } | undefined;
    if (row) {
      request.authUser = { id: row.id, username: row.username, role: row.role, access_scope: row.access_scope, last_project_id: row.last_project_id, last_chat_id: row.last_chat_id, chat_view_mode: row.chat_view_mode };
      request.authSession = { id: row.session_id, csrfToken: row.csrf_token, expiresAt: row.expires_at, temporary: row.temporary_expires_at !== null, reauthenticatedAt: row.reauthenticated_at };
      request.recentReauth = row.reauth_recent === 1;
      request.appTrusted = Boolean(row.network_access_allowed === 1 && row.mobile_trusted_device_id && row.mobile_device_active === 1);
      if (row.network_access_allowed !== 1) request.trustedNetwork = false;
      else if (request.appTrusted) request.trustedNetwork = true;
      // MFA 계정은 코드 없이 본인 확인 시각을 갱신할 수 없다. 예외인 지문 확인은 앱 기기 세션에서만 되므로 기기 세션은 뺀다.
      if (row.network_access_allowed === 1 && row.mfa_enabled_at && !row.mobile_trusted_device_id) request.mfa = row.mfa_verified === 1 ? "verified" : "enabled";
      database.prepare("UPDATE web_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < datetime('now', ?))").run(row.session_id, `-${touchIntervalMinutes} minutes`);
    } else database.prepare("DELETE FROM web_sessions WHERE token_hash = ? AND (expires_at <= datetime('now') OR COALESCE(last_seen_at, created_at) <= datetime('now', ?))").run(hashToken(token), `-${idleMinutes} minutes`);
    next();
  };
}

// 인증되지 않은 HTTP 요청을 거부한다.
export function requireAuth(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (!request.authUser) {
    response.status(401).json({ error: phrase("로그인이 필요합니다.") });
    return;
  }
  next();
}

// 관리자 역할이 아닌 요청을 거부한다.
export function requireAdmin(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (request.authUser?.role !== "admin") {
    response.status(403).json({ error: phrase("관리자만 접근할 수 있습니다.") });
    return;
  }
  next();
}

// test_only 계정이 실행할 수 있던 검증 API는 #200에서 제거됐다. 지금은 허용하는 변경 API가 없어 tester는 읽기 전용이다.
const TEST_ONLY_MUTATION_PATHS: RegExp[] = [];

// tester는 읽기 화면을 사용할 수 있지만 상태를 바꾸는 API는 명시된 테스트 실행만 허용한다.
// auth login/logout/navigation은 /api/auth 라우터가 이 middleware보다 앞에서 자체 가드를 적용한다.
export function restrictTestOnlyMutations(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (request.authUser?.access_scope !== "test_only" || ["GET", "HEAD", "OPTIONS"].includes(request.method)) return next();
  if (request.method === "POST" && TEST_ONLY_MUTATION_PATHS.some((pattern) => pattern.test(request.path))) return next();
  response.status(403).json({ error: phrase("테스트 전용 계정은 테스트 기능만 실행할 수 있습니다.") });
}

// 일회용 코드로 만든 임시 세션의 변경 작업을 막는다(조회는 그대로 허용).
// 임시 세션은 role이 'user'라 requireAdmin에도, 일반 사용자용 가드에도 걸리지 않는다. 8자리(약
// 26.6비트) 코드로 발급되는 손님 세션이 실행 중인 CLI나 서버 동작을 건드리지 못하게 한다.
export function requireNonTemporarySession(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (request.authSession?.temporary) {
    response.status(403).json({ error: phrase("임시 로그인 세션에서는 변경할 수 없습니다.") });
    return;
  }
  next();
}

// 일회용 코드로 들어온 손님과 테스트 전용 계정인지 확인한다.
export function isLimitedViewer(request: AuthenticatedRequest): boolean {
  return Boolean(request.authSession?.temporary) || request.authUser?.access_scope === "test_only";
}

// 소스 코드, 지침 원문, 채팅별 사용량, 삭제한 채팅의 백업처럼 손님에게 가린 내용은 정식 계정만 본다.
export function requireRegularAccount(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (!isLimitedViewer(request)) return next();
  response.status(403).json({ error: phrase("임시 로그인과 테스트 전용 계정은 이 내용을 볼 수 없습니다.") });
}

// 손님은 목록에 나오는 채팅만 다룬다. `/chats/번호` 아래의 모든 조회에 함께 적용한다.
export function limitViewerToUserChats(database: AppDatabase) {
  return (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    const id = Number(request.params.id);
    if (!isLimitedViewer(request) || !Number.isInteger(id)) return next();
    if (database.prepare("SELECT 1 FROM chats WHERE id = ? AND origin = 'user' AND delete_requested_at IS NULL").get(id)) return next();
    response.status(400).json({ error: phrase("채팅을 찾을 수 없습니다.") });
  };
}

// 손님이 맡긴 작업의 채팅 번호나 다른 작업 폴더를 적어 그쪽 파일 목록과 Git 상태를 보지 못하게 한다. `/projects/번호` 아래의 모든 조회에 함께 적용한다.
export function limitViewerWorkspace(database: AppDatabase) {
  return (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    const { chatId, worktree } = request.query;
    if (!isLimitedViewer(request) || (chatId === undefined && worktree === undefined)) return next();
    const id = Number(chatId);
    const allowed = !worktree && (!Number.isInteger(id) || id <= 0
      || Boolean(database.prepare("SELECT 1 FROM chats WHERE id = ? AND origin = 'user' AND delete_requested_at IS NULL").get(id)));
    if (allowed) return next();
    response.status(400).json({ error: phrase("작업 폴더를 찾을 수 없습니다.") });
  };
}

// 변경 요청의 CSRF 토큰이 로그인 세션과 일치하는지 확인한다.
export function requireCsrf(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (request.federationAuthenticated) return next();
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return next();
  if (!request.authSession || request.headers["x-csrf-token"] !== request.authSession.csrfToken) {
    response.status(403).json({ error: phrase("CSRF 검증에 실패했습니다.") });
    return;
  }
  next();
}

// 이 세션이 최근에 본인 확인을 했는지 본다.
export function isRecentlyReauthenticated(database: AppDatabase, sessionId: number, windowMinutes: number): boolean {
  return Boolean(database.prepare("SELECT 1 FROM web_sessions WHERE id = ? AND reauthenticated_at > datetime('now', ?)").get(sessionId, `-${windowMinutes} minutes`));
}

// 본인 확인을 다시 하라고 답한다. 화면은 확인 창을 띄운 뒤 같은 요청을 다시 보낸다.
export function requestReauthentication(response: Response): void {
  response.status(403).json({ error: phrase("중요 작업 전에 설정에서 본인 확인을 다시 해주세요."), reauthRequired: true });
}

export function createRecentReauthenticationGuard(database: AppDatabase, windowMinutes = 15) {
  return (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    if (request.federationAuthenticated) return next();
    if (!request.authSession) {
      response.status(401).json({ error: phrase("로그인이 필요합니다.") });
      return;
    }
    if (!isRecentlyReauthenticated(database, request.authSession.id, windowMinutes)) {
      requestReauthentication(response);
      return;
    }
    next();
  };
}

// 최근 본인 확인이 필요한 작업인지 판정한다. Express는 끝 슬래시와 대소문자를 구분하지 않으므로 같은 기준으로 맞춘 뒤 비교한다(#109).
// 번호 자리는 `%31`이나 `1.0`도 라우트가 1로 읽으므로 형식을 가리지 않는다.
export function requiresRecentReauthentication(method: string, rawPath: string): boolean {
  return pathVariants(rawPath).some((path) => isReauthenticationPath(method, path));
}

function isReauthenticationPath(method: string, requestPath: string): boolean {
  const remotePath = requestPath.replace(/^\/federation\/nodes\/[^/]+\/api(?=\/)/, "");
  if (remotePath !== requestPath) return isReauthenticationPath(method, remotePath);
  if (method === "GET" && /^\/admin\/full-backups\/[^/]+\/download$/.test(requestPath)) return true;
  if (method === "DELETE") return true;
  if (!["POST", "PUT", "PATCH"].includes(method)) return false;
  return [
    /^\/mobile\/biometric\/enroll(?:\/challenge)?$/,
    /^\/mobile\/trust\/enroll$/,
    // 공급자 이름을 나열하지 않아 새 공급자(예: Antigravity)의 CLI 업데이트도 재인증을 요구한다(#199).
    /^\/chats\/delete$/,
    /^\/admin\/updates\/(?:install|settings)$/,
    /^\/providers\/[^/]+\/update$/,
    /^\/system\/processes\/[^/]+\/kill$/,
    // 이 컴퓨터의 컨테이너와 서비스, 그 로그를 보이게 하거나(#276) 재시작한다(#277).
    /^\/system\/services\/(?:settings|restart|restart-targets)$/,
    /^\/agent-accounts(?:\/|$)/,
    /^\/cli-auth\//,
    /^\/tools\/mcp(?:\/|$)/,
    /^\/agent-integrations\//,
    /^\/admin\/full-backups(?:\/|$)/,
    /^\/projects\/[^/]+\/profiles(?:\/[^/]+\/(?:versions|activate))?$/,
    /^\/federation\/(?:agent-tokens|nodes|pairings|uplinks)(?:\/[^/]+)?$/,
    /^\/federation\/agent-tokens\/[^/]+\/access$/,
    /^\/federation\/nodes\/[^/]+\/provider-settings\/sync$/,
    /^\/provider-settings\/(?:apply|backups\/[^/]+\/restore)$/,
    /^\/projects\/[^/]+\/transfer$/,
    /^\/project-transfer\/uploads(?:\/|$)/,
    /^\/federation\/nodes\/[^/]+\/credentials\/[^/]+\/sync$/,
    /^\/credential-sync\//,
    // 자동 승인·지침·예약·알림 주소·컴퓨터 연결은 켜 두면 사람이 없어도 계속 효력이 있다.
    /^\/admin\/(?:cli-prompt|ntfy|slack|webhook)-settings$/,
    /^\/federation\/heartbeat$/,
    // 로그인 없이 알림을 넣을 수 있는 주소를 새로 만든다(#278).
    /^\/watches\/sources$/,
    // 채팅에 작업 폴더 밖 접근을 계속 허용한다(#293).
    /^\/chats\/[^/]+\/outside-access$/,
    // 채팅의 AI가 브라우저에서 사이트 조작이나 결제까지 묻지 않고 하게 한다(#346, #394).
    /^\/chats\/[^/]+\/browser-(?:auto|sites)$/,
    // 채팅의 AI가 휴대폰에서 결제까지 묻지 않고 하게 한다(#372).
    /^\/chats\/[^/]+\/phone-auto$/,
    // 작업을 맡길 모델과 컴퓨터를 바꾸거나, 이 컴퓨터의 로그인 정보를 읽게 한다.
    /^\/admin\/(?:work-routing|review-models)$/,
    // 실제 기기에서 한 번 쓰는 시험 계정을 AI가 만들 수 있게 한다(#371).
    /^\/admin\/test-access$/,
    /^\/chats\/[^/]+\/review-models$/,
    // 다른 컴퓨터에서 명령을 실행한다(#306).
    /^\/chats\/[^/]+\/device-tests(?:\/settings)?$/,
    /^\/device-tests\/(?:runs|uploads\/[^/]+\/chunks\/[^/]+)$/,
    /^\/usage\/claude\/keychain$/,
    /^\/instructions(?:\/|$)/,
    /^\/prompt-schedules(?:\/|$)/,
    /^\/federation\/settings$/,
    /^\/admin\/messengers\/[^/]+$/,
    /^\/webhook\/test$/,
    /^\/projects\/[^/]+\/git\/hunks\/decision$/,
    /^\/projects\/[^/]+\/git\/(?:discard|push)$/,
    /^\/projects\/[^/]+\/github\/pr\/[^/]+\/(?:close|merge|auto-merge)$/,
  ].some((pattern) => pattern.test(requestPath));
}

// 확인된 사용자와 선택적 앱 기기를 묶어 만료 가능한 웹 세션을 생성한다.
export function createWebSession(
  database: AppDatabase,
  config: AppConfig,
  userId: number,
  mobileTrustedDeviceId: string | null = null,
  options: { ttlMinutes?: number; networkAccessAllowed?: boolean; reauthenticated?: boolean } = {},
): { user: AuthUser; token: string; csrfToken: string; expiresAt: string } | null {
  const row = database.prepare(`
    SELECT id, username, role, access_scope, last_project_id, last_chat_id, chat_view_mode FROM users
    WHERE id = ? AND (temporary_expires_at IS NULL OR temporary_expires_at > datetime('now'))
  `).get(userId) as AuthUser | undefined;
  if (!row) return null;
  const token = createToken();
  const csrfToken = createToken(24);
  const ttlModifier = options.ttlMinutes === undefined ? `+${config.sessionTtlHours} hours` : `+${options.ttlMinutes} minutes`;
  const created = database.prepare(`
    INSERT INTO web_sessions(user_id, token_hash, csrf_token, mobile_trusted_device_id, network_access_allowed, expires_at, reauthenticated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now', ?), CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE NULL END)
    RETURNING expires_at
  `).get(row.id, hashToken(token), csrfToken, mobileTrustedDeviceId, options.networkAccessAllowed === false ? 0 : 1, ttlModifier, options.reauthenticated === false ? 0 : 1) as { expires_at: string };
  return { user: row, token, csrfToken, expiresAt: created.expires_at };
}

// 대표 주소가 HTTPS면 쿠키도 HTTPS 전용으로 만든다. 단, 내부망에서 IP로 직접 연 HTTP 접속은 그러면 로그인할 수 없으므로 뺀다(#140).
export function usesSecureCookie(request: AuthenticatedRequest, config: AppConfig): boolean {
  if (!config.publicUrl.startsWith("https://")) return false;
  return request.secure || request.plainHttpAllowed !== true;
}

// 비밀번호·기기 서명 로그인에 동일한 HttpOnly 웹 세션 쿠키 정책을 적용한다.
export function setWebSessionCookie(response: Response, config: AppConfig, token: string, ttlMinutes = config.sessionTtlHours * 60): void {
  response.cookie("web_agent_manager_session", token, {
    httpOnly: true,
    secure: usesSecureCookie(response.req as AuthenticatedRequest, config),
    sameSite: "strict",
    path: "/",
    maxAge: ttlMinutes * 60 * 1000,
  });
}

// 사용자 자격 증명을 검증하고 새 웹 세션을 생성한다.
export async function login(
  database: AppDatabase,
  config: AppConfig,
  username: string,
  password: string,
): Promise<{ user: AuthUser; token: string; csrfToken: string; expiresAt: string } | null> {
  const user = await verifyLoginCredentials(database, username, password);
  return user ? createWebSession(database, config, user.id) : null;
}

// MFA 계정은 비밀번호 확인과 웹 세션 생성을 분리해야 두 번째 단계 전에 cookie가 생기지 않는다.
export async function verifyLoginCredentials(database: AppDatabase, username: string, password: string): Promise<AuthUser | null> {
  const row = database.prepare("SELECT id, password_hash FROM users WHERE username = ? AND temporary_expires_at IS NULL").get(username) as { id: number; password_hash: string } | undefined;
  const passwordMatches = await verifyPassword(password, row?.password_hash ?? dummyPasswordHash());
  if (!row || !passwordMatches) return null;
  return database.prepare("SELECT id, username, role, access_scope, last_project_id, last_chat_id, chat_view_mode FROM users WHERE id = ?").get(row.id) as AuthUser;
}

// 현재 웹 세션을 데이터베이스에서 제거한다.
export function logout(database: AppDatabase, request: AuthenticatedRequest): void {
  if (request.authSession) database.prepare("DELETE FROM web_sessions WHERE id = ?").run(request.authSession.id);
}
