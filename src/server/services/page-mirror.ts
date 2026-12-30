import crypto from "node:crypto";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { ASSET_MARK, type MirrorBatch, type MirrorPayload } from "../../shared/browser-mirror";
import { createLogger } from "../core/logger";
import { inPage, type CdpPage as Page } from "./browser-cdp";
import { installRecorder, type MirrorRecorder } from "./mirror-recorder";

const log = createLogger("page-mirror");
const deflate = promisify(zlib.deflateRaw) as (data: Buffer) => Promise<Buffer>;
const NODE_LIMIT = 60_000;
const NEXT_WAIT_MS = 8_000;
// 묶음 사이에 이만큼은 모은다. 움직임이 많은 페이지가 회선을 채우지 않게 한다.
const BATCH_GAP_MS = 40;
const ROOM_WAIT_MS = 250;
const ZIP_BYTES = 1_500;
const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const MAX_ASSETS = 20_000;
const MAX_FAILURES = 4;

export type MirrorBody = Omit<Extract<MirrorPayload, { z: string }>, "id"> | Omit<Extract<MirrorPayload, { batch: MirrorBatch }>, "id">;
export interface MirrorAsset { data: Buffer; type: string }

interface Dependencies {
  page: Page;
  // 화면에 줄 자원의 이름을 만든다. 주소를 아는 것만으로는 만들 수 없어, 화면은 페이지가 쓴 자원만 달라고 할 수 있다.
  assets: MirrorAssets;
  // 보는 화면이 더 받을 수 있는지
  room: () => boolean;
  send: (body: MirrorBody, full: boolean) => void;
}

// 화면이 달라고 할 수 있는 자원. 브라우저를 켜 둔 동안 같은 주소에는 같은 이름을 줘, 다시 열어도 새로 받지 않게 한다.
export class MirrorAssets {
  private readonly secret = crypto.randomBytes(32);
  private readonly urls = new Map<string, string>();

  name(url: string): string {
    const name = crypto.createHmac("sha256", this.secret).update(url).digest("base64url").slice(0, 27);
    this.urls.delete(name); this.urls.set(name, url);
    if (this.urls.size > MAX_ASSETS) this.urls.delete(this.urls.keys().next().value!);
    return name;
  }

  url(name: string): string | undefined { return this.urls.get(name); }
}

// 내용의 첫 부분으로 그림과 글꼴만 알아본다. 사이트가 붙인 형식을 믿으면 HTML이 WAM의 주소에서 열릴 수 있다.
export function assetType(data: Buffer): string | null {
  const head = data.subarray(0, 12).toString("latin1"); const starts = (...marks: string[]): boolean => marks.some((mark) => head.startsWith(mark));
  if (starts("\x89PNG")) return "image/png";
  if (starts("\xff\xd8\xff")) return "image/jpeg";
  if (starts("GIF8")) return "image/gif";
  if (starts("RIFF") && head.slice(8) === "WEBP") return "image/webp";
  if (head.slice(4, 8) === "ftyp" && /^(?:avi[fs]|mif1|msf1)/.test(head.slice(8))) return "image/avif";
  if (starts("BM")) return "image/bmp";
  if (starts("\0\0\x01\0")) return "image/x-icon";
  if (starts("wOFF")) return "font/woff";
  if (starts("wOF2")) return "font/woff2";
  if (starts("\0\x01\0\0", "true")) return "font/ttf";
  if (starts("OTTO")) return "font/otf";
  // 그림으로 쓴 SVG의 스크립트는 돌지 않고, 주소로 바로 열어도 보안 머리글이 막는다.
  return /^(?:\uFEFF)?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>[]*(?:\[[\s\S]*?\])?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(data.subarray(0, 4_096).toString("utf8")) ? "image/svg+xml" : null;
}

// 페이지 하나를 읽어 바뀐 것을 화면에 보낸다(#376). 화면이 다 받을 때까지 다음 것을 읽지 않으므로, 느린 회선에서는 중간 과정이 저절로 합쳐진다.
export class PageMirror {
  private stopped = false;
  private wantFull = true;
  private context: { key: string; id: number } | null = null;
  private wake: (() => void) | null = null;
  // 페이지가 굴러간 위치. 스크립트로 굴리면 크롬이 장면과 함께 주는 위치가 옛 값에 머무를 수 있어, 장면의 위치는 이것으로 적는다.
  top: number | null = null;

  constructor(private readonly dependencies: Dependencies) { void this.run(); }

  get page(): Page { return this.dependencies.page; }

  // 처음부터 다시 보낸다. 새로 보기 시작했거나 중간에 놓친 화면이 있을 때다.
  refresh(): void { this.wantFull = true; void this.call("poke").catch(() => undefined); this.seen(); }

  // 화면이 받았거나 문서가 바뀌었으면 기다리던 일을 이어서 한다.
  seen(): void { this.wake?.(); }

  stop(): void { if (this.stopped) return; this.stopped = true; this.seen(); void this.call("stop").catch(() => undefined); this.context = null; }

  // 기록기의 함수를 부른다. 문서가 바뀌었거나 아직 켜지 않았으면 실패한다.
  async call<Name extends keyof MirrorRecorder>(name: Name, ...args: Parameters<MirrorRecorder[Name]>): Promise<Awaited<ReturnType<MirrorRecorder[Name]>>> {
    const { context } = this;
    if (!context || context.key !== this.page.documentKey()) throw new Error("옮겨 그리는 문서가 아닙니다.");
    return await this.evaluate(`globalThis.__wamMirror.${name}(${args.map((arg) => JSON.stringify(arg)).join(",")})`, context.id) as Awaited<ReturnType<MirrorRecorder[Name]>>;
  }

  // 자원의 내용. 페이지가 이미 받은 것을 쓰고, 없으면 그 브라우저가 받게 한다.
  async asset(name: string): Promise<MirrorAsset | null> {
    const url = this.dependencies.assets.url(name);
    const data = url ? await this.read(url) : null; const type = data && assetType(data);
    return type ? { data, type } : null;
  }

  private async run(): Promise<void> {
    let failures = 0; let failedAt = "";
    while (!this.stopped) {
      const key = this.page.documentKey();
      try {
        if (this.context?.key !== key) { await this.page.mainFrame().waitForPaint(); if (this.page.documentKey() !== key) continue; await this.install(key); this.wantFull = true; }
        while (!this.stopped && !this.dependencies.room()) await this.pause(ROOM_WAIT_MS);
        if (this.stopped) return;
        const full = this.wantFull; this.wantFull = false;
        const text = full ? await this.call("full") : await this.call("next", NEXT_WAIT_MS);
        if (text && !this.stopped) { await this.deliver(text, key); void this.fill().catch(() => undefined); }
        if (failedAt === key && !full) failures = 0;
      } catch (error) {
        if (this.stopped) return;
        // 문서가 바뀌면 옛 문서에 걸어 둔 것이 모두 실패한다. 새 문서에서 다시 시작한다.
        if (this.page.documentKey() !== key) { this.context = null; failures = 0; await this.pause(30); continue; }
        failures = failedAt === key ? failures + 1 : 1; failedAt = key; this.context = null;
        if (failures === MAX_FAILURES) { log.warn("페이지를 옮겨 그리지 못해 장면으로 보여 줍니다", { error: String(error).slice(0, 200) }); this.dependencies.send({ page: key, batch: { off: "failed" } }, true); }
        // 같은 문서에서 되풀이해 실패하면 새 문서가 올 때까지 쉰다.
        await this.pause(failures >= MAX_FAILURES ? 60_000 : 300 * failures);
      }
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => { const timer = setTimeout(done, ms); const { page } = this; const wake = (): void => done(); function done(): void { clearTimeout(timer); page.off("framenavigated", wake); resolve(); } this.wake = wake; page.on("framenavigated", wake); });
  }

  private async install(key: string): Promise<void> {
    const { executionContextId } = await this.page.mainSession.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: this.page.mainFrameId, worldName: "wam-mirror" });
    await this.evaluate(`(${inPage(installRecorder)})(${JSON.stringify({ mark: ASSET_MARK, nodeLimit: NODE_LIMIT, gap: BATCH_GAP_MS })})`, executionContextId);
    this.context = { key, id: executionContextId };
  }

  private async evaluate(expression: string, contextId: number): Promise<unknown> {
    const { result, exceptionDetails } = await this.page.mainSession.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || "스크립트 실행 오류");
    return result?.value;
  }

  private async deliver(text: string, page: string): Promise<void> {
    const batch = JSON.parse(text) as MirrorBatch; if (batch.scroll) this.top = batch.scroll[1]; else if (batch.full) this.top = 0;
    if (batch.assets) batch.assets = batch.assets.map(([number, url]) => [number, this.dependencies.assets.name(url)]);
    const plain = JSON.stringify(batch);
    const body = plain.length > ZIP_BYTES ? { page, z: (await deflate(Buffer.from(plain))).toString("base64") } : { page, batch };
    if (!this.stopped) this.dependencies.send(body, Boolean(batch.full));
  }

  // 페이지 안에서는 읽을 수 없는 다른 사이트의 스타일시트를 채운다.
  private async fill(): Promise<void> {
    const missing = await this.call("missing");
    await Promise.all(missing.map(async ([id, url]) => {
      const data = await this.read(url).catch(() => null);
      await this.call("given", id, data ? data.toString("utf8") : null);
    }));
  }

  private async read(url: string): Promise<Buffer | null> {
    const session = this.page.mainSession; const frameId = this.page.mainFrameId;
    if (url.startsWith("blob:")) { const text = await this.call("read", url).catch(() => null); return text ? Buffer.from(text, "base64") : null; }
    if (url.startsWith("data:")) return Buffer.from(await (await fetch(url)).arrayBuffer());
    const held = await session.send<{ content: string; base64Encoded: boolean }>("Page.getResourceContent", { frameId, url }).catch(() => null);
    if (held?.content) return Buffer.from(held.content, held.base64Encoded ? "base64" : "utf8");
    const { resource } = await session.send<{ resource: { success: boolean; stream?: string } }>("Network.loadNetworkResource", { frameId, url, options: { disableCache: false, includeCredentials: true } });
    if (!resource.success || !resource.stream) return null;
    const parts: Buffer[] = []; let size = 0;
    try {
      for (;;) {
        const { data, base64Encoded, eof } = await session.send<{ data: string; base64Encoded?: boolean; eof: boolean }>("IO.read", { handle: resource.stream, size: 1024 * 1024 });
        const part = Buffer.from(data, base64Encoded ? "base64" : "utf8"); size += part.length;
        if (size > MAX_ASSET_BYTES) return null;
        parts.push(part); if (eof) return Buffer.concat(parts);
      }
    } finally { void session.send("IO.close", { handle: resource.stream }).catch(() => undefined); }
  }
}
