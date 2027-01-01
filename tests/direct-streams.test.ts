import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { describe, expect, it } from "vitest";
import { DirectStreams } from "../src/server/services/direct-streams";

// 열리고 닫히는 것만 흉내 낸 통로
class FakeStream extends EventEmitter { destroyed = false; destroy(): this { if (!this.destroyed) { this.destroyed = true; setImmediate(() => this.emit("close")); } return this; } }

// 통로를 몇 개나 열려고 했는지 세고, 암호화가 언제 어떻게 끝날지 정한다.
function setup(max: number, settle: (secure: FakeStream, attempt: number) => void, others?: { waiting(): number; offer(secure: TLSSocket): boolean }) {
  let attempts = 0;
  const streams = new DirectStreams({
    open: async () => { attempts += 1; return new FakeStream() as unknown as Duplex; },
    secure: () => { const secure = new FakeStream(); settle(secure, attempts); return secure as unknown as TLSSocket; },
    ready: "secure", max, others,
  });
  return { streams, attempts: () => attempts };
}

describe("직접 연결의 암호화된 통로 (#167, #334)", () => {
  it("암호화를 기다리는 통로를 두 번 세지 않아, 한도 안의 요청은 모두 통로를 받는다", async () => {
    const waiting: FakeStream[] = [];
    const { streams, attempts } = setup(32, (secure) => { waiting.push(secure); });
    const first = Array.from({ length: 16 }, () => streams.take(1_000));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const more = Array.from({ length: 4 }, () => streams.take(1_000));
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const secure of waiting) secure.emit("secure");
    expect((await Promise.all([...first, ...more])).filter(Boolean)).toHaveLength(20);
    expect(attempts()).toBe(23);
    streams.close();
  });

  it("다 쓴 통로가 닫히면 한도 때문에 기다리던 요청이 그 자리를 받는다", async () => {
    const { streams } = setup(3, (secure) => { setImmediate(() => secure.emit("secure")); });
    const used = await Promise.all([1, 2, 3].map(() => streams.take(500)));
    const next = streams.take(1_000);
    used[0]!.destroy();
    expect(await next).toBeDefined();
    streams.close();
  });

  it("암호화에 계속 실패하면 쉬었다가 다시 열고, 나아지면 기다리던 요청이 받는다", async () => {
    let broken = true;
    const { streams, attempts } = setup(32, (secure) => { setTimeout(() => { if (broken) secure.destroy(); else secure.emit("secure"); }, 5); });
    const waiting = streams.take(3_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(attempts()).toBeLessThanOrEqual(4);
    broken = false;
    expect(await waiting).toBeDefined();
    expect(attempts()).toBeLessThanOrEqual(8);
    streams.close();
  });

  it("바깥으로 옮겨 가 더 오래 기다린 요청에 새 통로를 먼저 준다", async () => {
    const order: string[] = []; const opening: FakeStream[] = []; let waiting = 1;
    const { streams } = setup(32, (secure) => { opening.push(secure); }, { waiting: () => waiting, offer: () => { if (!waiting) return false; waiting -= 1; order.push("먼저 온 요청"); return true; } });
    const later = streams.take(2_000).then(() => { order.push("나중에 온 요청"); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const secure of opening) { secure.emit("secure"); await new Promise((resolve) => setImmediate(resolve)); }
    await later; expect(order).toEqual(["먼저 온 요청", "나중에 온 요청"]);
    streams.close();
  });

  it("처음 준비한 통로가 모두 실패해도, 바깥에서 기다리던 요청이 있으면 다시 열어 준다", async () => {
    let broken = true; const served: TLSSocket[] = []; let waiting = 1;
    const { streams } = setup(32, (secure) => { setTimeout(() => { if (broken) secure.destroy(); else secure.emit("secure"); }, 5); }, {
      waiting: () => waiting, offer: (secure) => { if (!waiting) return false; waiting -= 1; served.push(secure); return true; },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    broken = false;
    await expect.poll(() => served.length, { timeout: 2_000 }).toBe(1);
    streams.close();
  });
});
