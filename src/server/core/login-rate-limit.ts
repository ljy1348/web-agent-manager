import type { AppDatabase } from "./database";
import { hashToken } from "./security";

interface AccountAttemptState { failures: number; blockedUntil: number; auditedBlockUntil: number; lastSeenAt: number }
interface IpAttemptState { attempts: number; windowStartedAt: number; blockedUntil: number; auditedBlockUntil: number; lastSeenAt: number }

export interface LoginRateLimitOptions {
  // accountFailureLimit은 같은 IP에서의 실패, accountGlobalFailureLimit은 모든 IP의 실패를 합친 한도다.
  accountFailureLimit: number; accountGlobalFailureLimit: number; accountBaseBlockMs: number; accountMaxBlockMs: number;
  // proxyAttemptLimit은 신뢰 프록시로 지정하지 않은 프록시 하나를 거친 시도를 모두 합친 한도다.
  ipAttemptLimit: number; proxyAttemptLimit: number; ipWindowMs: number; ipBlockMs: number;
  entryTtlMs: number; cleanupIntervalMs: number; maxEntries: number;
}
export interface LoginRateLimitDecision { allowed: boolean; retryAfterMs: number; scope?: "account" | "ip"; shouldAudit: boolean }

export const DEFAULT_LOGIN_RATE_LIMIT_OPTIONS: LoginRateLimitOptions = {
  accountFailureLimit: 5, accountGlobalFailureLimit: 30, accountBaseBlockMs: 60_000, accountMaxBlockMs: 15 * 60_000,
  ipAttemptLimit: 30, proxyAttemptLimit: 300, ipWindowMs: 5 * 60_000, ipBlockMs: 15 * 60_000,
  entryTtlMs: 24 * 60 * 60_000, cleanupIntervalMs: 60_000, maxEntries: 10_000,
};

// 한도를 넘긴 실패 횟수에 따라 잠금 시간을 두 배씩 늘린다.
function accountBlockMs(failures: number, limit: number, options: LoginRateLimitOptions): number {
  if (failures < limit) return 0;
  return Math.min(options.accountMaxBlockMs, options.accountBaseBlockMs * (2 ** (failures - limit)));
}

// 같은 계정이라도 IP마다 따로 잠가, 외부인의 실패가 정상 사용자의 로그인을 막지 않게 한다(#109).
function pairKey(ip: string, username: string): string {
  return hashToken(`${ip.slice(0, 128)}\n${username.toLowerCase().slice(0, 64)}`);
}

// IP와 계정 원문은 저장하지 않고 각각 독립 SHA-256 bucket으로 관리한다. DB가 주어지면 모든 변경을
// 즉시 upsert해 프로세스 재시작 뒤에도 잠금과 감사 중복 방지 상태가 유지된다.
export class LoginRateLimiter {
  private readonly accounts = new Map<string, AccountAttemptState>();
  private readonly ips = new Map<string, IpAttemptState>();
  private readonly options: LoginRateLimitOptions;
  private readonly database?: AppDatabase;
  private lastCleanupAt = 0;

  constructor(optionsOrDatabase: LoginRateLimitOptions | AppDatabase = DEFAULT_LOGIN_RATE_LIMIT_OPTIONS, database?: AppDatabase) {
    if ("prepare" in optionsOrDatabase) {
      this.options = DEFAULT_LOGIN_RATE_LIMIT_OPTIONS;
      this.database = optionsOrDatabase;
    } else {
      this.options = optionsOrDatabase;
      this.database = database;
    }
    if (this.database) this.hydrate();
  }

  // 비밀번호를 검증하기 전에 IP·계정 한도를 확인한다. trustedIp는 이 계정으로 로그인에 성공한 적 있는 IP로,
  // 여러 IP를 쓴 공격 때문에 걸린 계정 전체·프록시 전체 잠금에서 제외한다.
  begin(ip: string, username: string, now = Date.now(), trustedIp = false, proxyIp?: string): LoginRateLimitDecision {
    this.cleanup(now);
    const blocked = this.countAttempt(hashToken(ip.slice(0, 128)), this.options.ipAttemptLimit, now)
      ?? (proxyIp && !trustedIp ? this.countAttempt(hashToken(`proxy\n${proxyIp}`), this.options.proxyAttemptLimit, now) : null);
    if (blocked) return blocked;

    const accountKeys = [pairKey(ip, username), ...(trustedIp ? [] : [hashToken(username.toLowerCase().slice(0, 64))])];
    for (const accountKey of accountKeys) {
      const accountState = this.accounts.get(accountKey);
      if (!accountState || accountState.blockedUntil <= now) continue;
      accountState.lastSeenAt = now;
      this.setAccount(accountKey, accountState);
      return this.blockedDecision(accountState, "account", now, () => this.setAccount(accountKey, accountState));
    }
    return { allowed: true, retryAfterMs: 0, shouldAudit: false };
  }

  // 주소 하나의 시도를 세고, 한도를 넘었으면 막는 판정을 돌려준다.
  private countAttempt(ipKey: string, limit: number, now: number): LoginRateLimitDecision | null {
    let ipState = this.ips.get(ipKey);
    if (!ipState || (ipState.blockedUntil <= now && now - ipState.windowStartedAt >= this.options.ipWindowMs)) {
      ipState = { attempts: 0, windowStartedAt: now, blockedUntil: 0, auditedBlockUntil: 0, lastSeenAt: now };
    }
    ipState.lastSeenAt = now;
    if (ipState.blockedUntil > now) {
      this.setIp(ipKey, ipState);
      return this.blockedDecision(ipState, "ip", now, () => this.setIp(ipKey, ipState!));
    }
    ipState.attempts += 1;
    if (ipState.attempts > limit) ipState.blockedUntil = now + this.options.ipBlockMs;
    this.setIp(ipKey, ipState);
    return ipState.blockedUntil > now ? this.blockedDecision(ipState, "ip", now, () => this.setIp(ipKey, ipState!)) : null;
  }

  // 실패를 IP별·계정 전체 횟수에 함께 더하고, 둘 중 긴 잠금 시간을 돌려준다.
  recordFailure(ip: string, username: string, now = Date.now()): { failures: number; blockedMs: number } {
    const own = this.addFailure(pairKey(ip, username), this.options.accountFailureLimit, now);
    const total = this.addFailure(hashToken(username.toLowerCase().slice(0, 64)), this.options.accountGlobalFailureLimit, now);
    return { failures: own.failures, blockedMs: Math.max(own.blockedMs, total.blockedMs) };
  }

  private addFailure(key: string, limit: number, now: number): { failures: number; blockedMs: number } {
    const current = this.accounts.get(key);
    const failures = (current?.failures ?? 0) + 1;
    const blockedMs = accountBlockMs(failures, limit, this.options);
    this.setAccount(key, { failures, blockedUntil: blockedMs ? now + blockedMs : 0, auditedBlockUntil: current?.auditedBlockUntil ?? 0, lastSeenAt: now });
    return { failures, blockedMs };
  }

  resetAccount(ip: string, username: string): void {
    for (const key of [pairKey(ip, username), hashToken(username.toLowerCase().slice(0, 64))]) {
      this.accounts.delete(key);
      this.database?.prepare("DELETE FROM login_rate_limit_buckets WHERE scope = 'account' AND key_hash = ?").run(key);
    }
  }

  sizes(): { accounts: number; ips: number } { return { accounts: this.accounts.size, ips: this.ips.size }; }

  private hydrate(): void {
    const rows = this.database!.prepare("SELECT * FROM login_rate_limit_buckets ORDER BY last_seen_at_ms").all() as Array<Record<string, number | string>>;
    for (const row of rows) {
      if (row.scope === "account") this.accounts.set(String(row.key_hash), { failures: Number(row.failures), blockedUntil: Number(row.blocked_until_ms), auditedBlockUntil: Number(row.audited_block_until_ms), lastSeenAt: Number(row.last_seen_at_ms) });
      else this.ips.set(String(row.key_hash), { attempts: Number(row.attempts), windowStartedAt: Number(row.window_started_at_ms), blockedUntil: Number(row.blocked_until_ms), auditedBlockUntil: Number(row.audited_block_until_ms), lastSeenAt: Number(row.last_seen_at_ms) });
    }
    this.trimOldest(this.accounts, "account"); this.trimOldest(this.ips, "ip");
  }

  private blockedDecision(state: { blockedUntil: number; auditedBlockUntil: number }, scope: "account" | "ip", now: number, persist: () => void): LoginRateLimitDecision {
    const shouldAudit = state.auditedBlockUntil !== state.blockedUntil;
    if (shouldAudit) { state.auditedBlockUntil = state.blockedUntil; persist(); }
    return { allowed: false, retryAfterMs: Math.max(1, state.blockedUntil - now), scope, shouldAudit };
  }

  private setAccount(key: string, state: AccountAttemptState): void {
    this.accounts.delete(key); this.accounts.set(key, state);
    this.database?.prepare(`INSERT INTO login_rate_limit_buckets(scope,key_hash,failures,last_seen_at_ms,blocked_until_ms,audited_block_until_ms)
      VALUES ('account',?,?,?,?,?) ON CONFLICT(scope,key_hash) DO UPDATE SET failures=excluded.failures,last_seen_at_ms=excluded.last_seen_at_ms,blocked_until_ms=excluded.blocked_until_ms,audited_block_until_ms=excluded.audited_block_until_ms`)
      .run(key, state.failures, state.lastSeenAt, state.blockedUntil, state.auditedBlockUntil);
    this.trimOldest(this.accounts, "account");
  }

  private setIp(key: string, state: IpAttemptState): void {
    this.ips.delete(key); this.ips.set(key, state);
    this.database?.prepare(`INSERT INTO login_rate_limit_buckets(scope,key_hash,attempts,window_started_at_ms,last_seen_at_ms,blocked_until_ms,audited_block_until_ms)
      VALUES ('ip',?,?,?,?,?,?) ON CONFLICT(scope,key_hash) DO UPDATE SET attempts=excluded.attempts,window_started_at_ms=excluded.window_started_at_ms,last_seen_at_ms=excluded.last_seen_at_ms,blocked_until_ms=excluded.blocked_until_ms,audited_block_until_ms=excluded.audited_block_until_ms`)
      .run(key, state.attempts, state.windowStartedAt, state.lastSeenAt, state.blockedUntil, state.auditedBlockUntil);
    this.trimOldest(this.ips, "ip");
  }

  private cleanup(now: number): void {
    if (now - this.lastCleanupAt < this.options.cleanupIntervalMs && this.accounts.size <= this.options.maxEntries && this.ips.size <= this.options.maxEntries) return;
    this.lastCleanupAt = now;
    for (const [key, state] of this.accounts) if (state.blockedUntil <= now && now - state.lastSeenAt >= this.options.entryTtlMs) { this.accounts.delete(key); this.database?.prepare("DELETE FROM login_rate_limit_buckets WHERE scope='account' AND key_hash=?").run(key); }
    for (const [key, state] of this.ips) if (state.blockedUntil <= now && now - state.lastSeenAt >= this.options.entryTtlMs) { this.ips.delete(key); this.database?.prepare("DELETE FROM login_rate_limit_buckets WHERE scope='ip' AND key_hash=?").run(key); }
  }

  private trimOldest(map: Map<string, { blockedUntil: number; failures?: number; attempts?: number }>, scope: "account" | "ip"): void {
    while (map.size > this.options.maxEntries) {
      // 다른 이름으로 실패를 쏟아내 잠긴 계정의 기록을 밀어내지 못하게, 잠기지 않았고 시도가 가장 적은 것부터 지운다.
      let victim: { key: string; blockedUntil: number; tries: number } | undefined;
      const now = Date.now();
      let rest = map.size;
      for (const [key, state] of map) {
        // 맨 뒤는 방금 센 기록이다. 이것을 지우면 새 시도가 아예 세어지지 않는다.
        if (--rest === 0 && victim) break;
        const item = { key, blockedUntil: state.blockedUntil > now ? state.blockedUntil : 0, tries: state.failures ?? state.attempts ?? 0 };
        if (!victim || item.blockedUntil < victim.blockedUntil || (item.blockedUntil === victim.blockedUntil && item.tries < victim.tries)) victim = item;
        if (victim.blockedUntil === 0 && victim.tries <= 1) break;
      }
      if (!victim) return;
      map.delete(victim.key);
      this.database?.prepare("DELETE FROM login_rate_limit_buckets WHERE scope = ? AND key_hash = ?").run(scope, victim.key);
    }
  }
}
