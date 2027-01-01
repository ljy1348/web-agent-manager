import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BundleStore, fetchBundle, sendBundle } from "../src/server/services/code-bundles";

describe("코드 묶음 주고받기 (#397)", () => {
  let root = ""; let folder = ""; let store: BundleStore;
  const body = (text: string): Readable => Readable.from([Buffer.from(text)]);
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-bundles-")); folder = path.join(root, "bundles"); store = new BundleStore(folder); });
  afterEach(() => { vi.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }); });

  it("여러 묶음을 함께 받고, 순서가 어긋난 조각은 받지 않으며, 한 번만 쓰고 버린다", async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await Promise.all([store.receive(a, 0, body("가")), store.receive(b, 0, body("나"))]);
    await store.receive(a, 1, body("다"));
    for (const [id, index] of [[a, 1], [a, 3], [crypto.randomUUID(), 1], ["../x", 0]] as const) await expect(store.receive(id, index, body("x"))).rejects.toThrow("순서");
    await store.use(a, async (file) => { expect(fs.readFileSync(file, "utf8")).toBe("가다"); await expect(store.receive(a, 2, body("x"))).rejects.toThrow("순서"); });
    await expect(store.use(a, async () => undefined)).rejects.toThrow("받은 코드가 없습니다");
    expect(fs.readdirSync(folder)).toEqual([`${b}.bundle`]);
  });

  it("가져가지 않은 묶음은 저절로 버리고, 서버가 꺼져 남은 파일은 다음에 받을 때 치운다", async () => {
    fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, "남은 것.bundle"), "x");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = crypto.randomUUID(); await store.receive(id, 0, body("가"));
    expect(fs.readdirSync(folder)).toEqual([`${id}.bundle`]);
    vi.advanceTimersByTime(11 * 60_000); expect(fs.readdirSync(folder)).toEqual([]);
  });

  it("큰 묶음을 나눠 보내고 나눠 가져오며, 끝나면 남기지 않는다", async () => {
    const file = path.join(root, "code.bundle"); const data = crypto.randomBytes(40 * 1024 * 1024 + 7); fs.writeFileSync(file, data);
    const reply = (value: Uint8Array | object) => ({ status: 200, contentType: "", body: value instanceof Uint8Array ? value : Buffer.from(JSON.stringify(value)) });
    const at = (route: string): [string, number] => { const parts = route.split("/"); return [parts[3], Number(parts[5])]; };
    const peer = { upload: async (_place: string, route: string, chunk: Readable) => reply(await store.receive(...at(route), chunk)), request: async (_place: string, route: string) => reply(await store.read(...at(route))) };
    const sent = await sendBundle(peer, "mac", file); if (!("upload" in sent)) throw new Error("나눠 보내지 않았습니다.");
    await store.use(sent.upload, async (received) => { expect(fs.readFileSync(received).equals(data)).toBe(true); });
    const offered = (await store.offer(async (target) => { fs.writeFileSync(target, data); return true; }))!; const back = path.join(root, "back.bundle");
    await fetchBundle(peer, "mac", offered, back); expect(fs.readFileSync(back).equals(data)).toBe(true);
    expect(await store.offer(async () => false)).toBeNull(); expect(fs.readdirSync(folder)).toEqual([]);
  }, 30_000);
});
