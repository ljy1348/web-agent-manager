import { describe, expect, it, vi } from "vitest";
import { KeepaliveOwner } from "../src/server/services/keepalive-owner";

const MINUTE = 60_000;
let time = Date.parse("2026-12-23T00:00:00Z");
const now = () => time;
const fresh = (provider: string, extra: object = {}) => ({ provider, account_key: `${provider}-key`, details_json: null, data_status: "fresh", last_success_at: new Date(time).toISOString(), ...extra });
// agy처럼 계정 비교값이 없고 주간 초기화 시각만 아는 사용량을 만든다.
const agy = (resetAt: string, usedPercent = 12) => fresh("antigravity", { account_key: null, details_json: JSON.stringify({ windows: [{ id: "gemini-weekly", usedPercent, resetAt }] }) });

// 요청을 상대 컴퓨터의 accept로 바로 넘기는 연결을 만든다.
function connect(target: () => KeepaliveOwner, status = 204) {
  const request = vi.fn(async (_id: string, _path: string, _method?: string, body?: unknown) => {
    if (status === 204) target().accept((body as { accounts: unknown }).accounts);
    return { status, body: new Uint8Array(), contentType: "application/json" };
  });
  return { list: () => [{ id: "peer" }] as never, request };
}
const alone = { list: () => [], request: vi.fn() };

describe("세션 유지 담당 컴퓨터 (#154)", () => {
  it("메인이 정상으로 읽는 같은 계정만 연결된 컴퓨터가 쉬고, 메인이 꺼지면 5분 뒤 다시 보낸다", async () => {
    const remote = new KeepaliveOwner(alone, () => [], now);
    const main = new KeepaliveOwner(connect(() => remote), () => [fresh("claude"), fresh("codex", { data_status: "stale" }), agy("2026-12-28T09:00:00Z")], now);
    await main.announce();
    expect(remote.covers(fresh("claude"))).toBe(true);
    expect(remote.covers(fresh("claude", { account_key: "other" }))).toBe(false);
    expect(remote.covers(fresh("codex"))).toBe(false);
    expect(remote.covers(agy("2026-12-28T09:00:40Z"))).toBe(true);
    expect(remote.covers(agy("2026-12-29T09:00:00Z"))).toBe(false);
    expect(main.covers(fresh("claude"))).toBe(false);
    time += 6 * MINUTE;
    expect(remote.covers(fresh("claude"))).toBe(false);
  });

  it("서로 연결해도 둘 다 쉬지 않는다", async () => {
    const a: KeepaliveOwner = new KeepaliveOwner(connect(() => b), () => [fresh("claude")], now);
    const b: KeepaliveOwner = new KeepaliveOwner(connect(() => a), () => [fresh("claude")], now);
    await a.announce(); await b.announce();
    expect([a.covers(fresh("claude")), b.covers(fresh("claude"))]).toEqual([false, true]);
    time += 6 * MINUTE;
    await Promise.all([a.announce(), b.announce()]);
    expect([a.covers(fresh("claude")), b.covers(fresh("claude"))]).not.toEqual([true, true]);
  });

  it("받지 못하는 예전 버전이면 맡았다고 여기지 않고, 잘못된 목록은 거절한다", async () => {
    const main: KeepaliveOwner = new KeepaliveOwner(connect(() => main, 404), () => [fresh("claude")], now);
    await main.announce();
    main.accept([{ provider: "claude", account_key: "claude-key" }]);
    expect(main.covers(fresh("claude"))).toBe(true);
    expect(() => main.accept("x")).toThrow(); expect(() => main.accept([{}])).toThrow();
  });
});
