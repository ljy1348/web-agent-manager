import crypto from "node:crypto";
import type { CdpPage as Page } from "./browser-cdp";

const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const MAX_STYLE_BYTES = 4 * 1024 * 1024;
const MAX_ASSETS = 20_000;

export interface MirrorAsset { data: Buffer; type: string }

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

// 브라우저는 https 페이지의 http 그림을 https로 바꿔 받는다.
const secured = (url: string): string[] => [...new Set([url, url.replace(/^http:/, "https:")])];

interface Dependencies {
  page: Page;
  names: MirrorAssets;
  // 지금 페이지가 써도 되는 주소인지. 같은 출처에는 답이 같다.
  allowed: (url: string) => Promise<boolean>;
  // 페이지 안의 기록기에게 blob의 내용을 읽게 하거나(read), 페이지의 규칙대로 그림이나 글꼴을 받게 한다(load).
  inside: { read(url: string): Promise<string | null>; load(url: string): Promise<void> };
}

// 직접 그린 화면에 줄 자원을 읽는 문(#376). 그림, 글꼴, 다른 사이트의 스타일이 모두 여기를 지난다.
// 브라우저가 그 페이지에서 열 수 있는 것보다 더 열어 주지 않는다. 그림과 글꼴은 페이지가 스스로 받은 것만 꺼내므로 사이트의 보안 규칙이 그대로 걸린다.
export class PageAssets {
  private rulings = new Map<string, Promise<boolean>>();
  private ruledFor = "";

  constructor(private readonly dependencies: Dependencies) {}

  // 이름으로 달라고 한 그림이나 글꼴
  async asset(name: string): Promise<MirrorAsset | null> {
    const url = this.dependencies.names.url(name); const data = url ? await this.picture(url) : null;
    const type = data && data.length <= MAX_ASSET_BYTES ? assetType(data) : null;
    return data && type ? { data, type } : null;
  }

  // 페이지가 규칙을 읽을 수 없는 다른 사이트의 스타일. CSS라고 답한 것만 준다.
  async style(url: string): Promise<string | null> {
    if (!await this.open(url)) return null;
    const { page } = this.dependencies; const { mainSession: session } = page;
    const { resource } = await session.send<{ resource: { success: boolean; stream?: string; headers?: Record<string, string> } }>("Network.loadNetworkResource", { frameId: page.mainFrameId, url, options: { disableCache: false, includeCredentials: true } });
    if (!resource.stream) return null;
    try {
      const type = Object.entries(resource.headers ?? {}).find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
      if (!resource.success || !/^\s*text\/css\s*(?:;|$)/i.test(type)) return null;
      const parts: Buffer[] = []; let size = 0;
      for (;;) {
        const { data, base64Encoded, eof } = await session.send<{ data: string; base64Encoded?: boolean; eof: boolean }>("IO.read", { handle: resource.stream, size: 1024 * 1024 });
        const part = Buffer.from(data, base64Encoded ? "base64" : "utf8"); size += part.length;
        if (size > MAX_STYLE_BYTES) return null;
        parts.push(part); if (eof) return Buffer.concat(parts).toString("utf8");
      }
    } finally { void session.send("IO.close", { handle: resource.stream }).catch(() => undefined); }
  }

  private async picture(url: string): Promise<Buffer | null> {
    const { inside } = this.dependencies;
    if (url.startsWith("blob:")) { const text = await inside.read(url); return text ? Buffer.from(text, "base64") : null; }
    if (url.startsWith("data:")) return url.length > MAX_ASSET_BYTES * 1.4 ? null : Buffer.from(await (await fetch(url)).arrayBuffer());
    if (!await this.open(url)) return null;
    let data = await this.held(url);
    if (!data) { await inside.load(url); data = await this.held(url); }
    // 받는 동안 금지된 곳으로 넘어갔을 수 있다.
    return data && await this.open(url) ? data : null;
  }

  // 페이지가 받아 둔 내용
  private async held(url: string): Promise<Buffer | null> {
    const { page } = this.dependencies;
    for (const address of secured(url)) {
      const found = await page.mainSession.send<{ content: string; base64Encoded: boolean }>("Page.getResourceContent", { frameId: page.mainFrameId, url: address }).catch(() => null);
      const data = found?.content ? Buffer.from(found.content, found.base64Encoded ? "base64" : "utf8") : await page.fontBody(address);
      if (data) return data;
    }
    return null;
  }

  // 이 주소와, 여기에서 넘어간 주소가 모두 열어도 되는 곳인지 본다.
  private async open(url: string): Promise<boolean> {
    for (const address of secured(url).flatMap((item) => [item, ...this.dependencies.page.landed(item)])) if (!/^https?:/.test(address) || !await this.rule(address)) return false;
    return true;
  }

  // 그림마다 이름을 풀지 않게, 문서가 바뀔 때까지 출처마다 한 번만 정한다.
  private rule(url: string): Promise<boolean> {
    const key = this.dependencies.page.documentKey(); if (this.ruledFor !== key) { this.ruledFor = key; this.rulings = new Map(); }
    const { origin } = new URL(url); const made = this.rulings.get(origin) ?? this.dependencies.allowed(url).catch(() => false);
    this.rulings.set(origin, made); return made;
  }
}
