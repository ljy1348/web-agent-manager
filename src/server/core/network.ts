import net from "node:net";
import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "./auth";
import { phrase } from "../../shared/i18n";
import { isVisitSocket } from "../services/main-route";
import { isTunnelSocket } from "../services/tunnel-uplink";

export const DEFAULT_TRUSTED_NETWORKS = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

// Cloudflare가 원 서버에 접속할 때 쓰는 주소(https://www.cloudflare.com/ips-v4, ips-v6). 이 주소가 바로 앞에 있을 때만 CF-Connecting-IP를 믿는다.
export const CLOUDFLARE_NETWORKS = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22", "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32",
  "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

// 쉼표로 구분한 CIDR 설정을 기본 목록 또는 빈 목록과 합의된 형태로 정규화한다.
export function parseCidrs(value: string | undefined, fallback: string[] = []): string[] {
  const entries = value?.split(",").map((item) => item.trim()).filter(Boolean);
  return entries?.length ? entries : [...fallback];
}

// IPv4-mapped IPv6 주소를 IPv4로 바꿔 CIDR 검사 결과를 일관되게 만든다.
function normalizeAddress(address: string): string {
  const value = address.split("%", 1)[0];
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return mapped ? mapped[1] : value;
}

// CIDR 문자열을 Node BlockList에 추가하며 주소·prefix 범위를 검증한다.
function addCidr(blockList: net.BlockList, cidr: string): void {
  const [rawAddress, rawPrefix] = cidr.split("/", 2);
  const address = normalizeAddress(rawAddress);
  const version = net.isIP(address);
  if (!version) throw new Error(`유효하지 않은 네트워크 주소입니다: ${cidr}`);
  const maxPrefix = version === 4 ? 32 : 128;
  const prefix = rawPrefix === undefined ? maxPrefix : Number(rawPrefix);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) throw new Error(`유효하지 않은 CIDR prefix입니다: ${cidr}`);
  blockList.addSubnet(address, prefix, version === 4 ? "ipv4" : "ipv6");
}

// 설정된 CIDR 목록을 한 번 컴파일해 반복 요청에서 재사용한다.
function createBlockList(cidrs: string[]): net.BlockList {
  const blockList = new net.BlockList();
  for (const cidr of cidrs) addCidr(blockList, cidr);
  return blockList;
}

// 정규화한 IP 주소를 이미 컴파일된 네트워크 목록에서 검사한다.
function checkBlockList(address: string | undefined, blockList: net.BlockList): boolean {
  if (!address) return false;
  const normalized = normalizeAddress(address);
  const version = net.isIP(normalized);
  return version ? blockList.check(normalized, version === 4 ? "ipv4" : "ipv6") : false;
}

// 요청 주소가 허용된 내부·VPN CIDR 중 하나에 포함되는지 판정한다.
export function isTrustedNetworkAddress(address: string | undefined, cidrs: string[]): boolean {
  return checkBlockList(address, createBlockList(cidrs));
}

// reverse proxy가 원 클라이언트를 알리려고 붙이는 헤더들. 하나라도 있으면 프록시를 거친 요청으로 본다.
const FORWARDED_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-forwarded-proto", "x-forwarded-host", "via"];

// 신뢰 프록시를 지정하지 않은 상태에서 프록시를 거쳐 들어왔는지 판정한다.
// 이때 request.ip는 방문자가 아니라 프록시 주소라 내부망 대역과 무조건 일치해버리므로,
// 실제 출처를 알 수 없다고 보고 내부망 판정을 포기해야 외부 접속이 내부망으로 새지 않는다.
// 헤더를 붙이지 않는 프록시·터널도 있어, HTTPS 대표 주소로 온 요청이 이 서버까지 암호화되지 않았으면 앞에 프록시가 있다고 본다.
function isUnverifiedProxyRequest(request: AuthenticatedRequest, trustProxyConfigured: boolean, httpsHost: string | null): boolean {
  if (trustProxyConfigured) return false;
  if (httpsHost && String(request.headers.host ?? "").toLowerCase().replace(/:443$/, "") === httpsHost && !(request.socket as { encrypted?: boolean }).encrypted) return true;
  return FORWARDED_HEADERS.some((header) => Boolean(request.headers[header]));
}

// 대표 주소가 HTTPS일 때 그 호스트. 주소가 아니거나 HTTP면 null이다.
function httpsHostOf(publicUrl: string | undefined): string | null {
  try { const url = new URL(publicUrl ?? ""); return url.protocol === "https:" ? url.host : null; } catch { return null; }
}

// 이 요청이 프록시나 터널을 거쳐 왔는지. 그 프로그램을 재시작하면 지금 쓰는 접속이 끊긴다(#277).
export function cameThroughProxy(request: AuthenticatedRequest, publicUrl?: string): boolean {
  return isUnverifiedProxyRequest(request, false, httpsHostOf(publicUrl));
}

// 메인이 스스로 보낸 요청인지. 화면의 요청을 중계한 것이면 중계 표시나 접속망 정보가 붙어 있다.
export function isFromMain(request: AuthenticatedRequest): boolean {
  return request.federationAuthenticated === true && !request.headers[CLIENT_RELAYED_HEADER] && !request.headers[CLIENT_NETWORK_HEADER];
}

// 비밀이 통째로 나가거나 신뢰 기준을 바꾸는 작업(전체 백업·웹훅·MFA 등록)을 내부망과 인증된 앱 기기로만 제한한다.
// MFA로 확인해도 풀리지 않는다. 삭제 같은 일반 작업에는 requireTrustedNetworkOrMfa를 쓴다.
export function requireTrustedNetwork(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (request.trustedNetwork !== true) {
    response.status(403).json({ error: phrase("이 작업은 내부망이나 인증된 앱 기기에서만 할 수 있습니다."), networkRestricted: true });
    return;
  }
  next();
}

// 삭제처럼 되돌릴 수 없는 작업은 내부망이 아니어도 MFA로 본인 확인한 세션이면 허용한다(#111).
// 확인한 지 오래됐는지는 앞단의 재인증 가드가 검사하므로, 이 가드를 쓰는 경로는 requiresRecentReauthentication에도 있어야 한다.
export function requireTrustedNetworkOrMfa(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (request.trustedNetwork === true || request.mfa === "verified") return next();
  // MFA를 켜기 전에 비밀번호만으로 확인한 세션은 코드까지 넣어 다시 확인하면 된다.
  if (request.mfa === "enabled") {
    response.status(403).json({ error: phrase("외부망에서는 인증 코드로 본인 확인을 다시 해야 합니다."), reauthRequired: true });
    return;
  }
  response.status(403).json({ error: phrase("외부망에서는 2단계 인증(MFA)을 켜야 할 수 있는 작업입니다."), networkRestricted: true, mfaUnlocks: true });
}

// 로그인 정보·설정·프로젝트를 받아 이 컴퓨터에 쓰는 API. 연결된 메인이 보낸 것이 아니면 내부망이나 MFA 확인을 요구한다.
// 없으면 비밀번호만 아는 외부 접속자가 서버의 CLI 로그인을 자기 계정으로 바꿀 수 있다.
export function requireMainOrTrustedNetwork(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (isFromMain(request)) return next();
  requireTrustedNetworkOrMfa(request, response, next);
}

// requireTrustedNetworkOrMfa를 쓰는 경로. 연결된 컴퓨터로 중계할 때 이 서버가 먼저 검사해 상대가 구버전이어도 막는다(#111).
// 라우트와 어긋나지 않는지는 tests/mfa.test.ts가 확인한다.
const NETWORK_OR_MFA_ROUTES: Array<[method: string, path: RegExp]> = [
  ["DELETE", /^\/tools\/mcp\/[^/]+\/[^/]+\/[^/]+$/],
  ["DELETE", /^\/(?:agent-accounts|projects|session-backups|chats)\/[^/]+$/],
  ["POST", /^\/chats\/delete$/],
  ["DELETE", /^\/projects\/[^/]+\/(?:files|git\/worktree)$/],
  ["POST", /^\/projects\/[^/]+\/profiles(?:\/[^/]+\/(?:versions|activate))?$/],
  ["POST", /^\/projects\/[^/]+\/git\/(?:hunks\/decision|discard)$/],
  ["POST", /^\/projects\/[^/]+\/github\/pr\/[^/]+\/(?:merge|auto-merge)$/],
  // 다른 컴퓨터를 이 서버에 연결하거나 로그인 정보·프로젝트를 보내는 작업.
  ["POST", /^\/federation\/(?:pairings|uplinks|agent-tokens|nodes)$/],
  ["POST", /^\/federation\/nodes\/[^/]+\/credentials\/[^/]+\/sync$/],
  ["POST", /^\/projects\/[^/]+\/transfer$/],
  ["POST", /^\/credential-sync\/[^/]+$/],
  ["POST", /^\/provider-settings\/(?:apply|backups\/[^/]+\/restore)$/],
  // 컴퓨터들의 전역 지침·스킬·훅을 바꾸는 작업.
  ["DELETE", /^\/provider-settings\/backups\/[^/]+$/],
  ["PATCH", /^\/federation\/nodes\/[^/]+$/],
  ["POST", /^\/federation\/nodes\/[^/]+\/provider-settings\/sync$/],
  ["POST", /^\/device-tests\/(?:runs|uploads\/[^/]+\/chunks\/[^/]+)$/],
  // 컨테이너와 서비스를 재시작하거나, 재시작할 대상을 고르는 작업(#277).
  ["PUT", /^\/system\/services\/restart-targets$/],
  ["POST", /^\/system\/services\/restart$/],
  ["POST", /^\/project-transfer\/uploads(?:\/[^/]+\/(?:chunks\/[^/]+|complete))?$/],
];

// 경로로 권한을 판정할 때 비교할 모양들. Express처럼 끝 슬래시와 대소문자를 구분하지 않고, `%`로 바꿔 쓴 글자는 푼 것도 함께 본다.
export function pathVariants(rawPath: string): string[] {
  const path = rawPath.split("?", 1)[0];
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { /* 풀 수 없는 주소는 라우트도 받지 않는다 */ }
  return [...new Set([path, decoded].map((value) => value.toLowerCase().replace(/(?<=.)\/$/, "")))];
}

// 내부망이나 MFA 확인이 필요한 API인지 판정한다.
export function requiresTrustedNetworkOrMfa(method: string, rawPath: string): boolean {
  return pathVariants(rawPath).some((path) => NETWORK_OR_MFA_ROUTES.some(([allowed, pattern]) => allowed === method && pattern.test(path)));
}

// 연결된 메인 서버만 스스로 불러야 하는 경로. 화면의 중계 요청은 접속망·재인증과 상관없이 막는다(#396).
const MAIN_ONLY_ROUTES: RegExp[] = [
  /^\/chats\/browser-seats(?:\/|$)/,
  /^\/chats\/[^/]+\/browser\/(?:allowance|agent)$/,
];

// 메인이 직접 부르는 서버 전용 경로인지 판정한다.
export function isMainOnlyRoute(rawPath: string): boolean {
  return pathVariants(rawPath).some((path) => MAIN_ONLY_ROUTES.some((pattern) => pattern.test(path)));
}

// 화면의 요청을 메인이 대신 중계할 때 늘 붙이는 헤더. 메인이 스스로 보낸 요청과 구별한다(#396).
export const CLIENT_RELAYED_HEADER = "x-wam-client-relayed";

// 연결된 컴퓨터로 중계하는 요청에 붙이는, 원래 접속자의 접속망 정보. 내부망이면 붙이지 않는다.
export const CLIENT_NETWORK_HEADER = "x-wam-client-network";

// 중계하는 요청의 본인 확인이 오래됐음을 알리는 헤더. 어떤 파일을 고치는지는 상대만 알아 그쪽에서 판정한다.
export const CLIENT_REAUTH_HEADER = "x-wam-client-reauth";

// 화면의 요청을 연결된 컴퓨터로 중계할 때 붙일 헤더. 중계 표시는 늘 붙이고, 외부망·오래된 본인 확인도 함께 알린다(#111, #396).
export function clientNetworkHeaders(request: AuthenticatedRequest): Record<string, string> {
  return {
    [CLIENT_RELAYED_HEADER]: "1",
    ...(request.trustedNetwork === true ? {} : { [CLIENT_NETWORK_HEADER]: request.mfa === "verified" ? "external-mfa" : "external" }),
    ...(request.recentReauth ? {} : { [CLIENT_REAUTH_HEADER]: "stale" }),
  };
}

// 중계받은 요청을 원래 접속자의 접속망으로 판정한다. 권한을 낮추기만 하므로 헤더를 위조해도 얻는 것이 없다(#111).
export function applyClientNetwork(request: AuthenticatedRequest): void {
  const origin = request.headers[CLIENT_NETWORK_HEADER];
  if (!origin) return;
  if (request.trustedNetwork === true && origin === "external-mfa") request.mfa = "verified";
  request.networkOriginTrusted = false;
  request.trustedNetwork = false;
}

// 현재 요청 IP의 내부망 capability를 다음 인증·파일 라우터가 사용하도록 주입한다. 내부망 대역을 비워 두면 기본 사설망을 쓴다.
// HTTPS 대표 주소를 쓰면서 프록시도 내부망도 적지 않았으면, 암호화되지 않은 요청이 집 안에서 왔는지 헤더를 떼는 터널에서 왔는지 알 수 없다.
// Host는 요청자가 정하므로 근거가 못 된다. 이때는 내부망으로 보지 않고, 쿠키만 직접 연 HTTP 접속에서도 로그인되게 둔다.
export function createNetworkCapability(trustedNetworks: string[] | undefined, trustProxyConfigured = false, publicUrl?: string) {
  const explicit = Boolean(trustedNetworks?.length);
  const blockList = createBlockList(explicit ? trustedNetworks! : DEFAULT_TRUSTED_NETWORKS);
  const httpsHost = httpsHostOf(publicUrl);
  return (request: AuthenticatedRequest, _response: Response, next: NextFunction): void => {
    // 연결된 컴퓨터의 앱이 직접 연결로 온 것은 주소와 상관없이 외부 접속이다(#334).
    const privateOrigin = !isVisitSocket(request.socket) && !isUnverifiedProxyRequest(request, trustProxyConfigured, httpsHost)
      && checkBlockList(request.ip || request.socket.remoteAddress, blockList);
    const unknownOrigin = httpsHost !== null && !trustProxyConfigured && !explicit && !(request.socket as { encrypted?: boolean }).encrypted && !isTunnelSocket(request.socket);
    request.plainHttpAllowed = privateOrigin;
    request.networkOriginTrusted = privateOrigin && !unknownOrigin;
    request.trustedNetwork = request.networkOriginTrusted;
    next();
  };
}
