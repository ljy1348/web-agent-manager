import { promisify } from "node:util";
import zlib from "node:zlib";
import { ASSET_MARK, BLANK_TAG, type MirrorBatch, type MirrorPayload } from "../../shared/browser-mirror";
import { createLogger } from "../core/logger";
import { inPage, type CdpPage as Page } from "./browser-cdp";
import { installRecorder, type MirrorRecorder } from "./mirror-recorder";
import type { MirrorAudience } from "./mirror-viewer";
import { PageAssets, type MirrorAsset, type MirrorAssets } from "./page-assets";

const log = createLogger("page-mirror");
const deflate = promisify(zlib.deflateRaw) as (data: Buffer) => Promise<Buffer>;
const NODE_LIMIT = 60_000;
const NEXT_WAIT_MS = 8_000;
// 묶음 사이에 이만큼은 모은다. 움직임이 많은 페이지가 회선을 채우지 않게 한다.
const BATCH_GAP_MS = 40;
const ROOM_WAIT_MS = 250;
const ZIP_BYTES = 1_500;
// 압축해도 이보다 크면 휴대폰이 받는 데 너무 오래 걸린다. 장면으로 보인다.
const MAX_ZIP_CHARS = 12_000_000;
const MAX_FAILURES = 4;

export type MirrorBody = Omit<Extract<MirrorPayload, { z: string }>, "id"> | Omit<Extract<MirrorPayload, { batch: MirrorBatch }>, "id">;

// 다시 해도 같은 까닭으로 실패하는 페이지
class Hopeless extends Error {}

interface Dependencies {
  page: Page;
  // 화면에 줄 자원의 이름을 만든다. 주소를 아는 것만으로는 만들 수 없어, 화면은 페이지가 쓴 자원만 달라고 할 수 있다.
  assets: MirrorAssets;
  // 이 페이지가 써도 되는 주소인지
  allowed: (url: string) => Promise<boolean>;
  // 보는 화면이 더 받을 수 있는지
  room: () => boolean;
  send: (body: MirrorBody, audience: MirrorAudience) => void;
}

// 페이지 하나를 읽어 바뀐 것을 화면에 보낸다(#376). 화면이 다 받을 때까지 다음 것을 읽지 않으므로, 느린 회선에서는 중간 과정이 저절로 합쳐진다.
export class PageMirror {
  private stopped = false;
  // 처음부터 보내야 하는 화면. 새로 온 화면만인지, 문서가 바뀌어 모두인지다.
  private wanted: "new" | "all" | null = "all";
  private context: { key: string; id: number } | null = null;
  private wake: (() => void) | null = null;
  private place: { key: string; y: number } | null = null;
  private readonly assets: PageAssets;

  constructor(private readonly dependencies: Dependencies) {
    this.assets = new PageAssets({ page: dependencies.page, names: dependencies.assets, allowed: dependencies.allowed, inside: { read: (url) => this.call("read", url), load: (url) => this.call("load", url) } });
    void this.run();
  }

  get page(): Page { return this.dependencies.page; }

  // 페이지가 굴러간 위치. 스크립트로 굴리면 크롬이 장면과 함께 주는 위치가 옛 값에 머무를 수 있어, 장면의 위치는 이것으로 적는다.
  // 다른 문서로 넘어갔거나 더 읽지 않고 있으면 모르는 것(null)으로 둔다.
  get top(): number | null { return this.place?.key === this.page.documentKey() ? this.place.y : null; }
  set top(y: number | null) { this.place = y === null ? null : { key: this.page.documentKey(), y }; }

  // 새로 보기 시작했거나 중간에 놓친 화면이 있다. 그 화면에만 처음부터 보낸다.
  refresh(): void { this.wanted ??= "new"; void this.call("poke").catch(() => undefined); this.seen(); }

  // 화면이 받았거나 문서가 바뀌었으면 기다리던 일을 이어서 한다.
  seen(): void { this.wake?.(); }

  stop(): void { if (this.stopped) return; this.stopped = true; this.seen(); void this.call("stop").catch(() => undefined); this.context = null; }

  // 기록기의 함수를 부른다. 문서가 바뀌었거나 아직 켜지 않았으면 실패한다.
  async call<Name extends keyof MirrorRecorder>(name: Name, ...args: Parameters<MirrorRecorder[Name]>): Promise<Awaited<ReturnType<MirrorRecorder[Name]>>> {
    const { context } = this;
    if (!context || context.key !== this.page.documentKey()) throw new Error("옮겨 그리는 문서가 아닙니다.");
    return await this.evaluate(`globalThis.__wamMirror.${name}(${args.map((arg) => JSON.stringify(arg)).join(",")})`, context.id) as Awaited<ReturnType<MirrorRecorder[Name]>>;
  }

  // 이름으로 달라고 한 그림이나 글꼴
  asset(name: string): Promise<MirrorAsset | null> { return this.assets.asset(name); }

  private async run(): Promise<void> {
    let failures = 0; let failedAt = "";
    while (!this.stopped) {
      const key = this.page.documentKey();
      try {
        if (this.context?.key !== key) { await this.page.mainFrame().waitForPaint(); if (this.page.documentKey() !== key) continue; await this.install(key); this.wanted = "all"; }
        while (!this.stopped && !this.dependencies.room()) { this.top = null; await this.pause(ROOM_WAIT_MS); }
        if (this.stopped) return;
        const { wanted } = this; this.wanted = null;
        if (wanted) {
          const [late, whole] = await this.call("full", wanted === "new");
          if (late) await this.deliver(late, key, "old");
          await this.deliver(whole, key, wanted);
        } else {
          const text = await this.call("next", NEXT_WAIT_MS); if (text) await this.deliver(text, key, "old");
          if (failedAt === key) failures = 0;
        }
        void this.fill().catch(() => undefined);
      } catch (error) {
        if (this.stopped) return;
        // 문서가 바뀌면 옛 문서에 걸어 둔 것이 모두 실패한다. 새 문서에서 다시 시작한다.
        if (this.page.documentKey() !== key) { this.context = null; failures = 0; await this.pause(30); continue; }
        failures = failedAt === key ? failures + 1 : 1; failedAt = key; const hopeless = error instanceof Hopeless || /too many nodes/.test(String(error));
        if (hopeless || failures >= MAX_FAILURES) { log.warn("페이지를 옮겨 그리지 못해 장면으로 보여 줍니다", { error: String(error).slice(0, 200) }); await this.giveUp(key, hopeless); } else { this.context = null; await this.pause(300 * failures); }
      }
    }
  }

  // 이 문서는 그만 읽는다. 새 문서가 오거나, 다시 해 볼 만한 까닭이었고 화면이 다시 청할 때까지 페이지에서 아무 일도 하지 않는다.
  private async giveUp(key: string, hopeless: boolean): Promise<void> {
    await this.call("stop").catch(() => undefined); this.context = null; this.top = null; this.wanted = "all";
    while (!this.stopped && this.page.documentKey() === key) {
      // 나중에 온 화면에도 알린다.
      if (this.wanted) { const first = this.wanted === "all"; if (!first && !hopeless) return; this.wanted = null; this.dependencies.send({ page: key, batch: { off: "failed" } }, first ? "all" : "new"); }
      await this.pause(60_000);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => { const timer = setTimeout(done, ms); const { page } = this; const wake = (): void => done(); function done(): void { clearTimeout(timer); page.off("framenavigated", wake); resolve(); } this.wake = wake; page.on("framenavigated", wake); });
  }

  private async install(key: string): Promise<void> {
    const { executionContextId } = await this.page.mainSession.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: this.page.mainFrameId, worldName: "wam-mirror" });
    await this.evaluate(`(${inPage(installRecorder)})(${JSON.stringify({ mark: ASSET_MARK, blank: BLANK_TAG, nodeLimit: NODE_LIMIT, gap: BATCH_GAP_MS })})`, executionContextId);
    this.context = { key, id: executionContextId };
  }

  private async evaluate(expression: string, contextId: number): Promise<unknown> {
    const { result, exceptionDetails } = await this.page.mainSession.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || "스크립트 실행 오류");
    return result?.value;
  }

  private async deliver(text: string, page: string, audience: MirrorAudience): Promise<void> {
    if (this.stopped) return;
    const batch = JSON.parse(text) as MirrorBatch; if (batch.scroll) this.place = { key: page, y: batch.scroll[1] };
    if (batch.assets) batch.assets = batch.assets.map(([number, url]) => [number, this.dependencies.assets.name(url)]);
    const plain = JSON.stringify(batch);
    const body = plain.length > ZIP_BYTES ? { page, z: (await deflate(Buffer.from(plain))).toString("base64") } : { page, batch };
    if ("z" in body && body.z!.length > MAX_ZIP_CHARS) throw new Hopeless("too large");
    // 문서를 통째로 다시 쓴 페이지는 보고 있던 화면에도 처음부터 보낸다.
    if (!this.stopped) this.dependencies.send(body, batch.full && audience === "old" ? "all" : audience);
  }

  // 페이지 안에서는 읽을 수 없는 다른 사이트의 스타일을 채운다. 주소로 주고받으므로 그사이 기록기를 새로 켰어도 어긋나지 않는다.
  private async fill(): Promise<void> {
    await Promise.all((await this.call("missing")).map(async (url) => this.call("given", url, await this.assets.style(url).catch(() => null))));
  }
}
