import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BundleStore, fetchBundle, movingBundles, requireSpace, sendBundle, withBundleFile } from "../src/server/services/code-bundles";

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
    fs.mkdirSync(folder); for (const name of ["남은 것.bundle", `${crypto.randomUUID()}.bundle.lock`]) fs.writeFileSync(path.join(folder, name), "x");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = crypto.randomUUID(); await store.receive(id, 0, body("가"));
    expect(fs.readdirSync(folder)).toEqual([`${id}.bundle`]);
    vi.advanceTimersByTime(11 * 60_000); expect(fs.readdirSync(folder)).toEqual([]);
  });

  it("가져가다 실패해 다시 부탁해도 묶음을 하나만 두고, 겹쳐 묶지 않으며, 주고받는 동안에는 쉬는 것이 아니다", async () => {
    let making = 0; let most = 0;
    const write = async (file: string) => { making += 1; most = Math.max(most, making); await new Promise((resolve) => setTimeout(resolve, 5)); fs.writeFileSync(file, "가"); making -= 1; return true; };
    expect(store.busy()).toBe(false);
    const asked = await Promise.all([store.offer("a", write), store.offer("a", write), store.offer("a", write)]); const last = store.offer("b", write); expect(store.busy()).toBe(true); await last;
    expect(most).toBe(1); expect(fs.readdirSync(folder)).toHaveLength(2); expect(store.busy()).toBe(false); // 만들어 두기만 한 것
    await expect(store.read(asked[0]!.upload, 0)).rejects.toThrow("받은 코드가 없습니다"); expect((await store.read(asked[2]!.upload, 0)).toString()).toBe("가");
  });

  it("디스크가 부족한 컴퓨터를 바로 가리킨다", async () => {
    await expect(requireSpace(root, Number.MAX_VALUE, true)).rejects.toThrow("이 컴퓨터의"); await expect(requireSpace(root, Number.MAX_VALUE)).rejects.toThrow("그 컴퓨터의");
  });

  it("하루가 지난 임시 묶음만 치운다", async () => {
    vi.stubEnv("TMPDIR", root); vi.stubEnv("TEMP", root); vi.stubEnv("TMP", root);
    try {
      for (const [name, days] of [["wam-bundle-old", 2], ["wam-bundle-new", 0], ["other", 2]] as const) { fs.mkdirSync(path.join(root, name)); const at = new Date(Date.now() - days * 86_400_000); fs.utimesSync(path.join(root, name), at, at); }
      await withBundleFile(async () => { expect(fs.readdirSync(root).filter((name) => ["wam-bundle-old", "wam-bundle-new", "other"].includes(name)).sort()).toEqual(["other", "wam-bundle-new"]); });
    } finally { vi.unstubAllEnvs(); }
  });

  it("큰 묶음을 나눠 보내고 나눠 가져오며, 끝나면 남기지 않는다", async () => {
    const file = path.join(root, "code.bundle"); const data = crypto.randomBytes(40 * 1024 * 1024 + 7); fs.writeFileSync(file, data);
    const reply = (value: Uint8Array | object) => ({ status: 200, contentType: "", body: value instanceof Uint8Array ? value : Buffer.from(JSON.stringify(value)) });
    const at = (route: string): [string, number] => { const parts = route.split("/"); return [parts[3], Number(parts[5])]; };
    const peer = { upload: async (_place: string, route: string, chunk: Readable) => reply(await store.receive(...at(route), chunk)), request: async (_place: string, route: string) => { expect(movingBundles()).toBe(true); return reply(await store.read(...at(route))); } };
    const sent = await sendBundle(peer, "mac", file); if (!("upload" in sent)) throw new Error("나눠 보내지 않았습니다.");
    await store.use(sent.upload, async (received) => { expect(fs.readFileSync(received).equals(data)).toBe(true); });
    const offered = (await store.offer("a", async (target) => { fs.writeFileSync(target, data); return true; }))!; const back = path.join(root, "back.bundle");
    await fetchBundle(peer, "mac", offered, back); expect(fs.readFileSync(back).equals(data)).toBe(true); expect(movingBundles()).toBe(false);
    expect(await store.offer("a", async () => false)).toBeNull(); expect(fs.readdirSync(folder)).toEqual([]);
  }, 30_000);
});
