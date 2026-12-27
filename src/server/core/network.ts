import net from "node:net";
import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "./auth";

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

// 비밀이 통째로 나가거나 신뢰 기준을 바꾸는 작업(전체 백업·웹훅·MFA 등록)을 내부망과 인증된 앱 기기로만 제한한다.
// MFA로 확인해도 풀리지 않는다. 삭제 같은 일반 작업에는 requireTrustedNetworkOrMfa를 쓴다.
export function requireTrustedNetwork(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (request.trustedNetwork !== true) {
    response.status(403).json({ error: "이 작업은 내부망이나 인증된 앱 기기에서만 할 수 있습니다.", networkRestricted: true });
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
    response.status(403).json({ error: "외부망에서는 인증 코드로 본인 확인을 다시 해야 합니다.", reauthRequired: true });
    return;
  }
  response.status(403).json({ error: "외부망에서는 2단계 인증(MFA)을 켜야 할 수 있는 작업입니다.", networkRestricted: true, mfaUnlocks: true });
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

// 연결된 컴퓨터로 중계하는 요청에 붙이는, 원래 접속자의 접속망 정보. 내부망이면 붙이지 않는다.
export const CLIENT_NETWORK_HEADER = "x-wam-client-network";

// 접속자가 외부망이면 상대에게 알릴 헤더를 만든다(#111).
export function clientNetworkHeaders(request: AuthenticatedRequest): Record<string, string> {
  if (request.trustedNetwork === true) return {};
  return { [CLIENT_NETWORK_HEADER]: request.mfa === "verified" ? "external-mfa" : "external" };
}

// 중계받은 요청을 원래 접속자의 접속망으로 판정한다. 권한을 낮추기만 하므로 헤더를 위조해도 얻는 것이 없다(#111).
export function applyClientNetwork(request: AuthenticatedRequest): void {
  const origin = request.headers[CLIENT_NETWORK_HEADER];
  if (!origin) return;
  if (request.trustedNetwork === true && origin === "external-mfa") request.mfa = "verified";
  request.networkOriginTrusted = false;
  request.trustedNetwork = false;
}

// 현재 요청 IP의 내부망 capability를 다음 인증·파일 라우터가 사용하도록 주입한다.
export function createNetworkCapability(trustedNetworks: string[], trustProxyConfigured = false, publicUrl?: string) {
  const blockList = createBlockList(trustedNetworks);
  const httpsHost = httpsHostOf(publicUrl);
  return (request: AuthenticatedRequest, _response: Response, next: NextFunction): void => {
    request.networkOriginTrusted = !isUnverifiedProxyRequest(request, trustProxyConfigured, httpsHost)
      && checkBlockList(request.ip || request.socket.remoteAddress, blockList);
    request.trustedNetwork = request.networkOriginTrusted;
    next();
  };
}
