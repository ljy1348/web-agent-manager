import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Response } from "express";
import { DEFAULT_TRUSTED_NETWORKS, createNetworkCapability, isTrustedNetworkAddress, parseCidrs } from "../src/server/core/network";
import { openDatabase } from "../src/server/core/database";
import { authenticateFederationAgent, createFederationAgentToken } from "../src/server/services/federation";
import { loginClientIp, loginProxyIp } from "../src/server/core/audit";
import type { AuthenticatedRequest } from "../src/server/core/auth";

// 프록시 주소로 들어온 요청을 흉내 내 내부망 capability만 확인한다.
function judge(headers: Record<string, string>, trustProxyConfigured = false, ip = "127.0.0.1", publicUrl?: string, encrypted = false): boolean {
  const middleware = createNetworkCapability(DEFAULT_TRUSTED_NETWORKS, trustProxyConfigured, publicUrl);
  const request = { headers, ip, socket: { remoteAddress: ip, encrypted } } as unknown as AuthenticatedRequest;
  middleware(request, { setHeader: () => undefined } as unknown as Response, () => undefined);
  return request.trustedNetwork === true;
}

describe("로그인 시도를 세는 주소", () => {
  // 사설망의 프록시가 보낸 요청에서 읽은 주소
  const client = (headers: Record<string, string>, ip = "172.17.0.1"): string => loginClientIp({ headers, ip, socket: { remoteAddress: ip } } as unknown as Parameters<typeof loginClientIp>[0]);
  it("CF-Connecting-IP는 바로 앞이 Cloudflare일 때만 믿는다", () => {
    expect(client({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7, 104.16.0.1" })).toBe("203.0.113.7");
    expect(client({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7, 104.16.0.1, 192.168.0.2" })).toBe("203.0.113.7");
    expect(client({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7" })).toBe("203.0.113.7");
    for (const forged of ["198.51.100.9", "1.2.3.4, 198.51.100.9", "104.16.0.1, 198.51.100.9", `${"1.1.1.1, ".repeat(60)}198.51.100.9`, "198.51.100.9, 192.168.0.2"]) {
      expect(client({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": forged }), forged.slice(-40)).toBe("198.51.100.9");
    }
    expect(client({ "cf-connecting-ip": "203.0.113.7" }, "198.51.100.9")).toBe("198.51.100.9");
    // 프록시 없이 내부망에서 바로 온 요청은 헤더를 꾸민 것이다.
    expect(client({ "cf-connecting-ip": "203.0.113.7" })).toBe("172.17.0.1");
    expect(client({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "192.168.0.5" })).toBe("192.168.0.5");
  });
  it("주소를 헤더에서 읽었을 때만 프록시로도 센다", () => {
    const via = (headers: Record<string, string>, ip: string) => loginProxyIp({ headers, ip, socket: { remoteAddress: ip } } as unknown as Parameters<typeof loginClientIp>[0]);
    expect(via({ "x-forwarded-for": "198.51.100.9" }, "172.17.0.1")).toBe("172.17.0.1");
    expect(via({}, "172.17.0.1")).toBeUndefined();
    expect(via({ "x-forwarded-for": "198.51.100.9" }, "203.0.113.1")).toBeUndefined();
  });
});

describe("연결 토큰으로 온 요청의 자격", () => {
  it("함께 보낸 쿠키 세션의 MFA와 앱 기기 자격을 물려받지 않는다", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-network-"));
    const database = openDatabase({ dataDir } as never);
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const token = createFederationAgentToken(database, 1);
    const check = (extra: Partial<AuthenticatedRequest>, headers: Record<string, string> = {}) => {
      const request = { originalUrl: "/api/projects", headers: { authorization: `Bearer ${token}`, ...headers }, mfa: "verified", appTrusted: true, trustedNetwork: true, ...extra } as unknown as AuthenticatedRequest;
      authenticateFederationAgent(database)(request, { setHeader: () => undefined } as unknown as Response, () => undefined);
      return [request.federationAuthenticated, request.mfa, request.appTrusted, request.trustedNetwork];
    };
    expect(check({ networkOriginTrusted: false })).toEqual([true, undefined, false, false]);
    expect(check({ networkOriginTrusted: true })).toEqual([true, undefined, false, true]);
    expect(check({ networkOriginTrusted: true }, { "x-wam-client-network": "external" })).toEqual([true, undefined, false, false]);
    expect(check({ networkOriginTrusted: true }, { "x-wam-client-network": "external-mfa" })).toEqual([true, "verified", false, false]);
    database.close(); fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe("신뢰 네트워크 판정", () => {
  it("로컬·사설망·CGNAT·IPv6 로컬 주소만 기본 내부망으로 판정한다", () => {
    expect(isTrustedNetworkAddress("127.0.0.1", DEFAULT_TRUSTED_NETWORKS)).toBe(true);
    expect(isTrustedNetworkAddress("192.168.10.2", DEFAULT_TRUSTED_NETWORKS)).toBe(true);
    expect(isTrustedNetworkAddress("100.64.0.1", DEFAULT_TRUSTED_NETWORKS)).toBe(true);
    expect(isTrustedNetworkAddress("100.127.255.254", DEFAULT_TRUSTED_NETWORKS)).toBe(true);
    expect(isTrustedNetworkAddress("::ffff:10.0.0.3", DEFAULT_TRUSTED_NETWORKS)).toBe(true);
    expect(isTrustedNetworkAddress("fd00::1", DEFAULT_TRUSTED_NETWORKS)).toBe(true);
    expect(isTrustedNetworkAddress("100.63.255.255", DEFAULT_TRUSTED_NETWORKS)).toBe(false);
    expect(isTrustedNetworkAddress("100.128.0.1", DEFAULT_TRUSTED_NETWORKS)).toBe(false);
    expect(isTrustedNetworkAddress("8.8.8.8", DEFAULT_TRUSTED_NETWORKS)).toBe(false);
  });

  it("사용자 CIDR 목록을 파싱하고 잘못된 설정을 판정 시 거부한다", () => {
    expect(parseCidrs(" 192.0.2.0/24,10.1.0.0/16 ")).toEqual(["192.0.2.0/24", "10.1.0.0/16"]);
    expect(parseCidrs(undefined, ["127.0.0.0/8"])).toEqual(["127.0.0.0/8"]);
    expect(() => isTrustedNetworkAddress("127.0.0.1", ["잘못된-CIDR"])).toThrow("유효하지 않은 네트워크 주소");
  });

  it("신뢰 프록시를 지정하지 않으면 프록시 경유 요청을 내부망으로 보지 않는다", () => {
    // reverse proxy 뒤에서는 socket 주소가 항상 로컬이라, 이 판정이 없으면 외부 도메인 접속이 전부 내부망이 된다.
    expect(judge({})).toBe(true);
    expect(judge({ "x-forwarded-for": "203.0.113.9" })).toBe(false);
    expect(judge({ "cf-connecting-ip": "203.0.113.9" })).toBe(false);
    expect(judge({ forwarded: "for=203.0.113.9" })).toBe(false);
    expect(judge({ "x-real-ip": "203.0.113.9" })).toBe(false);
  });

  it("방문자 주소를 알리지 않는 프록시·터널을 거쳐도 내부망으로 보지 않는다", () => {
    for (const header of ["x-forwarded-proto", "x-forwarded-host", "via"]) expect(judge({ [header]: "https" }), header).toBe(false);
    const url = "https://wam.example.com";
    expect(judge({ host: "wam.example.com" }, false, "172.17.0.1", url)).toBe(false);
    expect(judge({ host: "WAM.example.com:443" }, false, "127.0.0.1", url)).toBe(false);
    // 내부망 IP로 직접 연 접속, HTTP 대표 주소, 서버가 직접 받은 TLS는 그대로 내부망이다.
    expect(judge({ host: "192.168.0.31:14003" }, false, "192.168.0.7", url)).toBe(true);
    expect(judge({ host: "192.168.0.31:14003" }, false, "192.168.0.7", "http://192.168.0.31:14003")).toBe(true);
    expect(judge({ host: "wam.example.com" }, false, "192.168.0.7", url, true)).toBe(true);
    expect(judge({ host: "wam.example.com" }, true, "192.168.0.7", url)).toBe(true);
  });

  it("HTTPS 주소만 적고 프록시도 내부망도 지정하지 않으면 Host를 바꿔 보내도 내부망으로 보지 않는다", () => {
    const run = (host: string, ip: string, networks?: string[], publicUrl = "https://wam.example.com", socket: object = {}) => {
      const request = { headers: { host }, ip, socket: { remoteAddress: ip, ...socket } } as unknown as AuthenticatedRequest;
      createNetworkCapability(networks, false, publicUrl)(request, { setHeader: () => undefined } as unknown as Response, () => undefined);
      return [request.trustedNetwork, request.plainHttpAllowed];
    };
    for (const networks of [undefined, []]) for (const host of ["127.0.0.1:14003", "localhost", "192.168.0.31:14003"]) expect(run(host, "127.0.0.1", networks), host).toEqual([false, true]);
    expect(run("wam.example.com", "127.0.0.1")).toEqual([false, false]);
    // 관리자가 내부망 대역을 직접 적었거나, 서버가 TLS를 직접 받았거나, 대표 주소가 HTTP면 지금까지처럼 본다.
    expect(run("192.168.0.31:14003", "192.168.0.7", ["192.168.0.0/16"])).toEqual([true, true]);
    expect(run("192.168.0.31:14003", "127.0.0.1", ["192.168.0.0/16"])).toEqual([false, false]);
    expect(run("192.168.0.31:14003", "192.168.0.7", undefined, "https://wam.example.com", { encrypted: true })).toEqual([true, true]);
    expect(run("192.168.0.31:14003", "192.168.0.7", undefined, "http://192.168.0.31:14003")).toEqual([true, true]);
  });

  it("신뢰 프록시를 지정하면 프록시가 전달한 실제 클라이언트 주소로 판정한다", () => {
    expect(judge({ "x-forwarded-for": "203.0.113.9" }, true, "192.168.0.31")).toBe(true);
    expect(judge({ "x-forwarded-for": "192.168.0.31" }, true, "203.0.113.9")).toBe(false);
  });
});
