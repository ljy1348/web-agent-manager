import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractLargeZip } from "../src/server/core/unzip";
import { DedicatedBrowser, type DedicatedBrowserOptions } from "../src/server/services/dedicated-browser";
import { plainText } from "../src/shared/i18n";

const URL_ROOT = "https://storage.googleapis.com/chrome-for-testing-public";
let root = "";
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-dedicated-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

// 파일과 링크가 든 ZIP을 만든다.
async function zip(files: Record<string, string>, links: Record<string, string> = {}): Promise<Buffer> {
  const file = path.join(root, `${crypto.randomUUID()}.zip`);
  await new Promise<void>((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 9 } }); const output = fs.createWriteStream(file);
    output.on("close", resolve); archive.on("error", reject); archive.pipe(output);
    for (const [name, body] of Object.entries(files)) archive.append(body, { name, mode: 0o755 });
    for (const [name, target] of Object.entries(links)) archive.symlink(name, target);
    void archive.finalize();
  });
  return fs.readFileSync(file);
}

describe("전용 브라우저 (#355)", () => {
  // 공식 목록과 파일을 흉내 낸다.
  const official = (version: string, body: Buffer, changed: { url?: string; md5?: string } = {}) => vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const file = `${URL_ROOT}/${version}/linux64/chrome-linux64.zip`;
    if (String(url).includes("last-known-good")) return Response.json({ channels: { Stable: { version, downloads: { chrome: [{ platform: "linux64", url: changed.url ?? file }] } } } });
    expect(String(url)).toBe(file);
    return new Response(init?.method === "HEAD" ? null : new Uint8Array(body), { headers: { "content-length": String(body.length), "x-goog-hash": `crc32c=AAAAAA==,md5=${changed.md5 ?? crypto.createHash("md5").update(body).digest("base64")}` } });
  });
  const create = (options: Partial<DedicatedBrowserOptions>): DedicatedBrowser => new DedicatedBrowser({
    dataDir: root, busy: () => false, platform: "linux", arch: "x64", env: {}, installed: () => "/설치된/chrome", freeBytes: () => 1e12, probe: async () => "159.0.1.2", ...options,
  });
  const done = (app: DedicatedBrowser): Promise<void> => vi.waitFor(async () => { expect((await app.status()).job).toBeNull(); }, { timeout: 5_000, interval: 10 });

  it("시킬 때만 받고, 한 번 켜서 버전을 본 뒤 그것으로 연다. 두 번 눌러도 한 번만 받는다", async () => {
    const fetcher = official("159.0.1.2", await zip({ "chrome-linux64/chrome": "브라우저" }));
    const probe = vi.fn(async (file: string) => { expect(fs.readFileSync(file, "utf8")).toBe("브라우저"); return "159.0.1.2"; });
    const app = create({ fetcher, probe });
    const before = await app.status();
    expect(before).toMatchObject({ supported: true, version: null, available: { version: "159.0.1.2" }, job: null, useInstalled: false, hasInstalled: true });
    expect(app.choose()).toEqual({ file: "/설치된/chrome", own: null, fallback: null });
    app.download(); app.download(); await done(app);
    expect(await app.status()).toMatchObject({ version: "159.0.1.2", available: null, error: null });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith(".zip") && init?.method !== "HEAD")).toHaveLength(1);
    expect(app.choose()).toEqual({ file: path.join(root, "browser-app", "159.0.1.2", "chrome-linux64", "chrome"), own: "159.0.1.2", fallback: "/설치된/chrome" });
    expect(fs.readdirSync(path.join(root, "browser-app"))).toEqual(["159.0.1.2"]);
    app.setUseInstalled(true); expect(app.choose()).toEqual({ file: "/설치된/chrome", own: null, fallback: null });
    // 설치된 브라우저를 지웠으면 그것으로 열기를 골랐어도 전용으로 연다.
    const alone = create({ fetcher, probe, installed: () => null }); expect(alone.choose()).toMatchObject({ own: "159.0.1.2", fallback: null }); expect((await alone.status()).useInstalled).toBe(false);
    app.setUseInstalled(false); expect(app.choose().own).toBe("159.0.1.2");
  });

  it("공식 주소가 아니거나, 파일이 다르거나, 켜지지 않거나, 디스크가 모자라면 쓰지 않고 이유를 알린다", async () => {
    const body = await zip({ "chrome-linux64/chrome": "브라우저" });
    const cases: Array<[Partial<DedicatedBrowserOptions>, string]> = [
      [{ fetcher: official("159.0.1.2", body, { url: "https://example.com/chrome.zip" }) }, "공식 목록에서"],
      [{ fetcher: official("159.0.1.2", body, { md5: "AAAAAAAAAAAAAAAAAAAAAA==" }) }, "온전하지"],
      [{ fetcher: official("159.0.1.2", body), probe: async () => "158.0.0.0" }, "버전이"],
      [{ fetcher: official("159.0.1.2", body), probe: async () => { throw new Error("라이브러리 없음"); } }, "받지 못했습니다"],
      [{ fetcher: official("159.0.1.2", body), freeBytes: () => 100 }, "디스크에"],
    ];
    for (const [options, reason] of cases) {
      const app = create(options); app.download(); await done(app);
      const status = await app.status();
      expect(status.version, reason).toBeNull(); expect(status.error && plainText(status.error), reason).toContain(reason);
      expect(fs.existsSync(path.join(root, "browser-app")) ? fs.readdirSync(path.join(root, "browser-app")) : [], reason).toEqual([]);
      expect(app.choose()).toEqual({ file: "/설치된/chrome", own: null, fallback: null });
    }
  });

  it("새 버전을 받으면 쓰는 중이 아닐 때만 옛 버전을 지운다", async () => {
    const body = await zip({ "chrome-linux64/chrome": "브라우저" }); let busy = false;
    const first = create({ fetcher: official("159.0.1.2", body) }); first.download(); await done(first);
    busy = true;
    const app = create({ fetcher: official("160.0.0.10", body), probe: async () => "160.0.0.10", busy: () => busy });
    expect((await app.status()).available?.version).toBe("160.0.0.10");
    app.download(); await done(app);
    expect(fs.readdirSync(path.join(root, "browser-app")).sort()).toEqual(["159.0.1.2", "160.0.0.10"]);
    expect(app.choose().own).toBe("160.0.0.10");
    busy = false; app.prune();
    await vi.waitFor(() => expect(fs.readdirSync(path.join(root, "browser-app"))).toEqual(["160.0.0.10"]));
  });

  it("목록에 접속하지 못하면 잠시 다시 확인하지 않고, 함께 물으면 한 번만 확인한다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fetcher = vi.fn<typeof fetch>(async () => { throw new Error("막힘"); }); const app = create({ fetcher });
      expect((await Promise.all([app.status(), app.status()])).map((status) => status.available)).toEqual([null, null]);
      await app.status(); expect(fetcher).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 11 * 60_000); await app.status(); expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("실행 파일을 직접 정했으면 받지 않고 그것을 쓴다", async () => {
    const fetcher = vi.fn<typeof fetch>(); const app = create({ fetcher, env: { WEB_AGENT_MANAGER_BROWSER_PATH: "/정한/chrome" }, installed: () => "/정한/chrome" });
    expect((await app.status()).supported).toBe(false);
    expect(app.choose().file).toBe("/정한/chrome");
    app.download(); await done(app);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("큰 ZIP의 폴더 안 링크는 살리고, 밖을 가리키는 링크는 거부한다", async () => {
    const good = path.join(root, "good.zip"); fs.writeFileSync(good, await zip({ "a/Versions/1/app": "내용", "a/빈파일": "" }, { "a/Versions/Current": "1", "a/app": "Versions/Current/app" }));
    await extractLargeZip(good, path.join(root, "good"));
    expect(fs.readFileSync(path.join(root, "good/a/app"), "utf8")).toBe("내용");
    expect(fs.statSync(path.join(root, "good/a/Versions/1/app")).mode & 0o111).not.toBe(0);
    for (const [index, links] of [{ "a/out": "../../secret" }, { "a/self": ".", "a/out": "self/../../secret" }].entries()) {
      fs.writeFileSync(path.join(root, "secret"), "밖"); const bad = path.join(root, `bad${index}.zip`); fs.writeFileSync(bad, await zip({ "a/x": "x" }, links as Record<string, string>));
      await expect(extractLargeZip(bad, path.join(root, `bad${index}`))).rejects.toThrow("폴더 밖");
    }
  });
});
