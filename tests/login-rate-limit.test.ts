import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { DEFAULT_LOGIN_RATE_LIMIT_OPTIONS, LoginRateLimiter, type LoginRateLimitOptions } from "../src/server/core/login-rate-limit";

// 기본값 일부만 바꾼 로그인 제한 테스트 옵션을 만든다.
function options(overrides: Partial<LoginRateLimitOptions> = {}): LoginRateLimitOptions {
  return { ...DEFAULT_LOGIN_RATE_LIMIT_OPTIONS, ...overrides };
}

describe("로그인 요청 제한", () => {
  it("계정별 연속 실패를 잠그고 같은 잠금 감사 이벤트는 한 번만 허용한다", () => {
    const limiter = new LoginRateLimiter(options({ accountFailureLimit: 2 }));
    expect(limiter.begin("127.0.0.1", "admin", 1).allowed).toBe(true);
    limiter.recordFailure("127.0.0.1", "admin", 1);
    expect(limiter.begin("127.0.0.1", "admin", 2).allowed).toBe(true);
    limiter.recordFailure("127.0.0.1", "admin", 2);

    const blocked = limiter.begin("127.0.0.1", "admin", 3);
    const repeated = limiter.begin("127.0.0.1", "admin", 4);
    expect(blocked).toMatchObject({ allowed: false, scope: "account", shouldAudit: true });
    expect(repeated).toMatchObject({ allowed: false, scope: "account", shouldAudit: false });
  });

  it("다른 IP의 실패는 따로 세되, 합계가 계정 전체 한도를 넘으면 처음 보는 IP를 잠그고 재시작 뒤 유지한다", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-login-limit-"));
    try {
      const database = openDatabase({ dataDir: root } as AppConfig);
      const configured = options({ accountFailureLimit: 2, accountGlobalFailureLimit: 3, ipAttemptLimit: 100 });
      const first = new LoginRateLimiter(configured, database);
      first.recordFailure("192.0.2.1", "admin", 1_000);
      first.recordFailure("198.51.100.2", "ADMIN", 1_001);
      expect(first.begin("203.0.113.3", "admin", 1_002).allowed).toBe(true);
      first.recordFailure("203.0.113.3", "admin", 1_002);
      expect(first.begin("203.0.113.5", "admin", 1_002, true).allowed).toBe(true);
      expect(first.begin("203.0.113.3", "admin", 1_002)).toMatchObject({ allowed: false, scope: "account", shouldAudit: true });
      const restarted = new LoginRateLimiter(configured, database);
      expect(restarted.begin("203.0.113.4", "admin", 1_003)).toMatchObject({ allowed: false, scope: "account", shouldAudit: false });
      const stored = database.prepare("SELECT scope, key_hash FROM login_rate_limit_buckets WHERE scope = 'account'").get() as any;
      expect(stored.key_hash).not.toContain("admin");
      database.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("다른 이름의 실패를 쏟아내도 잠긴 계정과 많이 틀린 계정의 기록은 밀려나지 않는다", () => {
    const limiter = new LoginRateLimiter(options({ accountFailureLimit: 100, accountGlobalFailureLimit: 3, ipAttemptLimit: 10_000, maxEntries: 6 }));
    for (let index = 0; index < 3; index += 1) limiter.recordFailure("192.0.2.1", "locked");
    for (let index = 0; index < 2; index += 1) limiter.recordFailure("192.0.2.1", "almost");
    for (let index = 0; index < 50; index += 1) limiter.recordFailure("192.0.2.1", `noise-${index}`);
    expect(limiter.sizes().accounts).toBe(6);
    expect(limiter.begin("203.0.113.9", "locked")).toMatchObject({ allowed: false, scope: "account" });
    limiter.recordFailure("192.0.2.1", "almost");
    expect(limiter.begin("203.0.113.9", "almost")).toMatchObject({ allowed: false, scope: "account" });
  });

  it("계정명을 바꿔도 IP 전체 요청 창을 초과하면 비밀번호 검증 전에 차단한다", () => {
    const limiter = new LoginRateLimiter(options({ ipAttemptLimit: 3 }));
    expect(limiter.begin("192.0.2.10", "one", 1).allowed).toBe(true);
    expect(limiter.begin("192.0.2.10", "two", 2).allowed).toBe(true);
    expect(limiter.begin("192.0.2.10", "three", 3).allowed).toBe(true);
    expect(limiter.begin("192.0.2.10", "four", 4)).toMatchObject({ allowed: false, scope: "ip", shouldAudit: true });
    expect(limiter.begin("192.0.2.10", "five", 5)).toMatchObject({ allowed: false, scope: "ip", shouldAudit: false });
  });

  it("헤더로 IP와 계정명을 계속 바꿔도 프록시 하나를 거친 시도는 함께 세고, 최근 로그인한 주소는 막지 않는다", () => {
    const limiter = new LoginRateLimiter({ ...DEFAULT_LOGIN_RATE_LIMIT_OPTIONS, proxyAttemptLimit: 20 });
    for (let index = 0; index < 20; index += 1) expect(limiter.begin(`203.0.113.${index}`, `user-${index}`, 1_000, false, "172.17.0.1").allowed).toBe(true);
    expect(limiter.begin("203.0.113.99", "user-99", 1_000, false, "172.17.0.1")).toMatchObject({ allowed: false, scope: "ip" });
    expect(limiter.begin("198.51.100.7", "me", 1_000, true, "172.17.0.1").allowed).toBe(true);
    expect(limiter.begin("198.51.100.8", "direct", 1_000).allowed).toBe(true);
  });

  it("공격자가 IP와 계정명을 계속 바꿔도 메모리 항목 상한을 넘지 않는다", () => {
    const limiter = new LoginRateLimiter(options({ maxEntries: 2, ipAttemptLimit: 100 }));
    for (let index = 0; index < 6; index += 1) {
      const ip = `192.0.2.${index}`;
      limiter.begin(ip, `user-${index}`, index + 1);
      limiter.recordFailure(ip, `user-${index}`, index + 1);
    }
    expect(limiter.sizes()).toEqual({ accounts: 2, ips: 2 });
  });

  it("TTL이 지난 잠금 해제 상태를 다음 정리 주기에 제거한다", () => {
    const limiter = new LoginRateLimiter(options({ entryTtlMs: 10, cleanupIntervalMs: 1, ipAttemptLimit: 100 }));
    limiter.begin("192.0.2.1", "old", 1);
    limiter.recordFailure("192.0.2.1", "old", 1);
    limiter.begin("192.0.2.2", "new", 20);
    expect(limiter.sizes()).toEqual({ accounts: 0, ips: 1 });
  });
});
