import type { MirrorBatch, MirrorPiece, MirrorShot, MirrorState } from "../../../shared/browser-mirror";
import type { BrowserInput, MirrorInput } from "../../../shared/browser";
import { isElement, isField, isPicker, isTyped, LostNode, PageDocument, type Field, type Hole } from "./page-document";

type Button = "left" | "right" | "middle";
export type FrameWant = "all" | "none";
interface Scene { blob: Blob; url?: string; frame: { width: number; height: number; scrollY?: number; page?: string } }
interface Options {
  host: HTMLElement;
  title: string;
  assetUrl: (name: string) => string;
  send: (message: Record<string, unknown>) => void;
  // 직접 그린 화면을 보일지. 옮겨 그릴 수 없는 페이지면 false이고, 그때는 장면을 보인다.
  onShow: (shown: boolean) => void;
  // 원격 페이지가 차지하는 크기(보이는 픽셀)
  onSize: (size: { width: number; height: number }) => void;
  // 장면이 얼마나 필요한지
  onWant: (want: FrameWant) => void;
  // 이 화면이 옮기지 못하는 편집기나 안쪽 틀에 쓸 글을 받는 바깥 칸. rich면 초점을 거기에 두고(없으면 열고), 아니면 저절로 연 것을 닫는다.
  outside: () => HTMLElement | null;
  onRich: (rich: boolean) => void;
}

const EDIT_GAP_MS = 30; const SCROLL_GAP_MS = 100; const MOVE_GAP_MS = 50; const WATCH_MS = 250;
// 사용자의 손짓에서 이어진 스크롤로 볼 시간
const RECENT_MS = 3_000; const GLIDE_MS = 400; const EDIT_LOST_MS = 5_000;
const REST_MS = 1_000;
// 굴리기가 멎은 뒤에 찍고, 답이 없으면 다시 청한다. 만진 캔버스(지도)는 잠깐 바로 이어 받는다.
const SETTLE_MS = 300; const SHOT_LOST_MS = 5_000; const TOUCHED_MS = 2_000;
// 한 번 굴리는 동안의 휠은 처음 정한 곳(이 기기나 원격)으로 이어서 보낸다.
const WHEEL_MS = 400; const WHEEL_GAP_MS = 40;
const DRAG_PX = 10; const CHECK_MS = 2_000; const TALL_GAP = 0.3;
const FORWARDED = new Set(["Enter", "Tab", "Escape", "Backspace", "Delete"]);
const buttonOf = (event: PointerEvent): Button => event.button === 2 ? "right" : event.button === 1 ? "middle" : "left";
const targetOf = (event: Event): Node => (event.composedPath()[0] ?? event.target) as Node;
// 이 자리의 요소부터 바깥으로 하나씩. 그림자 안에서는 그것을 가진 요소로 이어진다.
function* lineage(node: Node | null): Generator<Element> { for (let at = node; at; at = at.parentNode ?? (at as ShadowRoot).host ?? null) if (isElement(at)) yield at; }

export const canMirror = (): boolean => typeof DecompressionStream !== "undefined" && typeof IntersectionObserver !== "undefined" && "adoptedStyleSheets" in Document.prototype;

async function unzip(text: string): Promise<string> {
  const bytes = Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
  return await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
}

// 원격 페이지를 이 기기에서 그리고, 조작을 요소의 번호로 돌려보낸다(#376). 스크롤과 글자는 답을 기다리지 않고 바로 보인다.
export class PageView {
  private shown: PageDocument | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private lastId = 0;
  // 나누어 오는 묶음의 앞부분과 그 번호
  private parts: string[] = []; private partId = 0;
  private size: [number, number, number, number] = [0, 0, 1, 0];
  private holes: NonNullable<MirrorBatch["holes"]> = [];
  private scene: Scene | null = null; private sceneUrl = "";
  private tall = 0; private off: MirrorBatch["off"] = ""; private wrong = ""; private quit = false; private visible = false;
  private asked: { nodes: number[]; at: number; page: string } | null = null; private shotUrls: string[] = []; private touchedHole: Hole | null = null; private movingUntil = -Infinity;
  private want: FrameWant = "all"; private neededAt = -Infinity;
  private readonly watch: number;
  private checkAt = 0; private mismatched = 0;
  // 원격의 초점이 있는 요소와 그 종류. 글을 어디에서 받을지는 이것으로 정한다.
  private remote: NonNullable<MirrorBatch["focus"]> = [0, ""];
  // 마지막 손짓과 스크롤
  private usedAt = -Infinity; private rolledAt = -Infinity; private wheel = { remote: false, at: -Infinity, dx: 0, dy: 0, timer: 0, x: 0, y: 0, target: null as Node | null };
  private touching = false;
  // 마우스로 누르고 있는 곳. 틀 밖에서 떼면 부모 문서가 받는다.
  private held: { target: Node; x: number; y: number; button: Button } | null = null;
  private readonly letGo = (): void => { const { held } = this; if (held) { this.held = null; this.point("up", held.target, held.x, held.y, held.button, this.down.count); this.pressedOn(held.target); } };
  private readonly placed = new Map<Node, [number, number]>();
  private readonly rolling = new Map<Node, { timer: number; again: boolean }>();
  private touch: { x: number; y: number; at: number; target: Element; moves: number; drag: boolean } | null = null;
  private pointer = ""; private movedAt = 0; private down = { at: 0, x: 0, y: 0, count: 1 };
  private skip: Element | null = null; private entered = -Infinity;
  // 칸마다 원격이 알고 있는 값과, 아직 들어갔다는 답이 없는 고침들. at은 마지막으로 보내거나 답을 받은 때다.
  private readonly known = new WeakMap<Field, string>(); private readonly pending = new WeakMap<Field, { edits: number[]; at: number }>();
  private readonly typed = new Set<HTMLInputElement | HTMLTextAreaElement>(); private typing = 0; private composing = false;
  // 비밀번호 칸마다 원격에서 다른 까닭으로 바뀐 횟수. 달라지면 이 화면의 값은 맞지 않는 것이다.
  private readonly secrets = new WeakMap<Field, number>(); private shifted = false;

  constructor(private readonly options: Options) { this.watch = window.setInterval(() => this.look(), WATCH_MS); window.addEventListener("pointerup", this.letGo); }

  close(): void {
    this.letGo(); this.flush(); window.removeEventListener("pointerup", this.letGo);
    this.closed = true; window.clearInterval(this.watch);
    this.leave(); this.shown = null; if (this.sceneUrl) URL.revokeObjectURL(this.sceneUrl);
  }

  // 보이던 문서와, 그 문서에 걸어 둔 것을 치운다.
  private leave(): void {
    for (const { timer } of this.rolling.values()) window.clearTimeout(timer);
    this.rolling.clear(); this.shown?.close(); this.shotUrls.forEach((url) => URL.revokeObjectURL(url)); this.shotUrls = [];
    window.clearTimeout(this.typing); this.typing = 0; this.typed.clear(); this.composing = false; window.clearTimeout(this.wheel.timer); Object.assign(this.wheel, { at: -Infinity, dx: 0, dy: 0, timer: 0, target: null });
    this.holes = []; this.asked = null; this.touchedHole = null; this.remote = [0, ""]; this.held = null; this.touch = null; this.touching = false;
  }

  // 쓰는 칸이 있는지. 휴대폰 자판이 올라와 화면이 줄어도 원격 페이지의 크기는 그대로 둔다.
  get writing(): boolean { return document.activeElement === this.shown?.frame && isTyped(this.active()); }

  // 처음부터 다시 달라고 한다. 같은 문서면 그리던 것을 이어서 고쳐 쓴다.
  restart(): void { this.lastId = 0; this.parts = []; this.partId = 0; this.quit = false; if (this.asked) this.answer(null); this.options.send({ type: "browser_mirror", on: true }); }

  receive(piece: MirrorPiece): void { this.queue = this.queue.then(() => this.take(piece)).catch(() => undefined); }

  // 조각마다 답하고, 묶음이 다 모이면 그린다.
  private async take({ id, kind, page, text, zip, more }: MirrorPiece): Promise<void> {
    if (this.closed) return;
    this.options.send({ type: "browser_mirror_ack", id });
    // 다 오지 않은 앞의 묶음은 서버가 버린 것이다.
    if (id !== this.partId) { this.parts = []; this.partId = id; }
    this.parts.push(text); if (more) return;
    const joined = this.parts.join(""); this.parts = []; const made = JSON.parse(zip ? await unzip(joined) : joined) as MirrorBatch | MirrorShot; const batch = kind === "batch" ? made as MirrorBatch : null;
    if (this.closed || this.quit) return;
    // 옮겨 그리지 못한다는 알림에는 그릴 것이 없다.
    if (batch?.off === "failed") { this.lastId = id; this.off = "failed"; this.show(); return; }
    // 다시 달라고 하기 전에 보낸 것이거나 중간이 빠졌다.
    if (!batch?.full && id !== this.lastId + 1) { if (this.lastId) this.restart(); return; }
    if (!batch) { this.lastId = id; if (this.asked?.page === page) this.answer(made as MirrorShot); return; }
    try {
      // 같은 기록기가 다시 준 처음 모습이면 그리던 문서를 고쳐, 쓰던 칸과 굴러간 자리를 지킨다.
      if (batch.full && !(this.shown?.page === page && batch.run && this.shown.run === batch.run)) await this.replace(batch, page); else this.shown?.apply(batch);
      this.lastId = id; this.after(batch);
    } catch (error) {
      if (this.closed) return;
      console.warn("[web-agent-manager:browser] mirror failed", error);
      if (error instanceof LostNode && !batch.full) this.restart(); else this.giveUp(page);
    }
  }

  // 새 문서를 뒤에서 다 그린 뒤 앞의 것과 바꾼다.
  private async replace(batch: MirrorBatch, page: string): Promise<void> {
    const before = this.shown; const same = before?.page === page;
    const at: [number, number] = same ? [before.frame.contentWindow!.scrollX, before.frame.contentWindow!.scrollY] : batch.scroll ?? [0, 0];
    this.placed.clear(); if (batch.size) this.resize(batch.size);
    const next = await PageDocument.open(this.options.host, this.options.title, batch, page, this.options.assetUrl, (field, state) => this.fill(field, state), (target, spot) => this.place(target, spot));
    if (this.closed) { next.close(); return; }
    // 이 화면을 쓰던 중이면 새 문서에서도 이어서 쓴다.
    const here = Boolean(before) && document.activeElement === before!.frame; this.leave(); this.shown = next;
    if (!this.listen(next)) { this.leave(); this.shown = null; throw new Error("no events from a scriptless frame"); }
    next.frame.classList.remove("waiting"); if (here) next.frame.focus({ preventScroll: true }); this.fit();
    if (this.wrong !== page) this.wrong = "";
    this.checkAt = performance.now() + CHECK_MS; this.mismatched = 0;
    this.place(next.document, at); delete batch.scroll;
  }

  private after(batch: MirrorBatch): void {
    if (batch.size && batch.size.join() !== this.size.join()) { this.resize(batch.size); this.fit(); }
    if (batch.holes) { this.holes = batch.holes; this.turnHoles(); this.fillHoles(); }
    if (batch.tall !== undefined) this.tall = batch.tall;
    if (batch.off !== undefined) this.off = batch.off; else if (batch.full) this.off = "";
    // 원격이 스스로 굴린 것(맨 위로 단추, AI의 조작)을 따라간다. 손으로 굴리는 중에는 손을 따른다.
    if (batch.scroll && !this.touching && performance.now() - this.rolledAt > GLIDE_MS * 2) this.place(this.shown!.document, batch.scroll);
    this.show(); if (batch.focus) this.follow(batch.focus);
    this.look();
  }

  // 이 문서는 옮겨 그리지 못한다. 다른 문서로 넘어갈 때까지 서버도 읽지 않게 한다.
  private giveUp(page: string): void { this.wrong = page; this.quit = true; this.options.send({ type: "browser_mirror", on: false }); this.show(); }

  private show(): void {
    const visible = Boolean(this.shown) && !this.off && !this.quit && this.wrong !== this.shown?.page;
    if (visible !== this.visible) { this.visible = visible; this.options.onShow(visible); }
  }

  private resize(size: NonNullable<MirrorBatch["size"]>): void { this.size = size; this.options.onSize({ width: Math.round(size[3] * size[2]), height: Math.round(size[1] * size[2]) }); }

  // 틀의 크기를 원격과 같게 두고, 화면의 칸에 맞춰 줄인다.
  fit(): void {
    const { shown } = this; const host = this.options.host; if (!shown || !host.clientWidth) return;
    const { style } = shown.frame; const [width, height] = this.size;
    const bar = Math.max(0, shown.frame.contentWindow!.innerWidth - shown.document.documentElement.clientWidth); const wide = width + (bar < 30 ? bar : 0); const scale = host.clientWidth / wide;
    const room = host.closest(".browser-screen")?.clientHeight ?? Infinity;
    style.width = `${wide}px`; style.height = `${Math.min(height, room / scale)}px`; style.transform = Math.abs(scale - 1) < 0.005 ? "" : `scale(${scale})`;
  }

  // 구멍마다 움직이는지와 내용이 바뀌었는지를 적는다.
  private turnHoles(): void {
    for (const [id, , , , , , moving, turn] of this.holes) {
      const hole = this.shown?.holeOf(id); if (!hole) continue;
      hole.moving = moving === 1; if (hole.turn !== turn) { hole.turn = turn; if (!hole.shot.empty) hole.shot.stir(performance.now(), false); }
    }
  }

  // 청한 한 장이 왔다. 찍지 못했거나 답이 없으면(null) 잠깐 뒤 다시 청한다.
  private answer(shot: MirrorShot | null): void {
    const { asked, shown } = this; this.asked = null; if (!asked || !shown || shown.page !== asked.page) return;
    if (shot?.data) { const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(shot.data), (letter) => letter.charCodeAt(0))], { type: "image/jpeg" })); shown.putShot(url, shot); this.shotUrls.push(url); }
    const spots = new Map(shot?.holes.map(([id, x, y]) => [id, { x, y, width: shot.width, height: shot.height }]));
    for (const id of asked.nodes) shown.holeOf(id)?.shot.took(performance.now(), spots.get(id) ?? null, !shot?.data);
    // 어느 구멍도 쓰지 않는 그림은 버린다.
    const used = new Set([...shown.holes.values()].map(({ picture }) => picture?.src)); this.shotUrls = this.shotUrls.filter((url) => { if (used.has(url)) return true; URL.revokeObjectURL(url); return false; });
  }

  // 구멍을 만졌거나 그 안에 글을 썼다. 바뀐 모습을 다시 받는다.
  private stir(hole: Hole | undefined): void {
    if (!hole) return;
    hole.shot.stir(performance.now(), true); this.touchedHole = hole; if (hole.kind === "live") this.movingUntil = performance.now() + TOUCHED_MS;
  }
  // 채팅 화면의 입력칸에서 원격의 틀 안에 글을 썼다.
  typedInside(): void { this.stir(this.shown?.holeOf(this.remote[0])); }

  // 새 장면이 왔다. 구멍이 없으면 쓰지 않는다.
  frame(blob: Blob, frame: Scene["frame"]): void {
    // 옮겨 그리지 못하던 문서에서 벗어났으면 다시 해 본다.
    if (this.quit && frame.page && frame.page !== this.wrong) this.restart();
    this.scene = { blob, frame }; this.fillHoles();
  }

  // 가진 장면에서 구멍을 채운다. 멈춘 페이지는 새 장면이 오지 않으므로, 구멍의 자리를 받았을 때도 부른다.
  private fillHoles(): void {
    const { shown, scene } = this; const zoom = this.size[2];
    if (!shown || !scene || scene.frame.page !== shown.page || !this.holes.length) return;
    if (!scene.url) { const old = this.sceneUrl; this.sceneUrl = scene.url = URL.createObjectURL(scene.blob); if (old) window.setTimeout(() => URL.revokeObjectURL(old), 2_000); }
    shown.fillHoles(scene.url, this.holes, scene.frame.width / zoom, scene.frame.height / zoom, (scene.frame.scrollY ?? 0) / zoom);
  }

  // 구멍이 보이는지와, 옮겨 그린 것이 원본과 크게 다른지 살핀다.
  private look(): void {
    if (this.asked && performance.now() - this.asked.at > SHOT_LOST_MS) this.answer(null);
    const { shown } = this; let want: FrameWant = this.visible ? "none" : "all";
    if (shown && this.visible) {
      const view = shown.frame.contentWindow!;
      const ask: number[] = []; let blank = false; const steady = !this.touching && performance.now() - this.rolledAt > SETTLE_MS && !document.hidden;
      for (const [el, hole] of shown.holes) {
        const box = el.getBoundingClientRect();
        if (box.width < 8 || box.height < 8 || box.bottom < 0 || box.right < 0 || box.top > view.innerHeight || box.left > view.innerWidth) continue;
        if (hole.moving || performance.now() < this.movingUntil && hole === this.touchedHole) { want = "all"; continue; }
        const seen = { x: Math.max(0, -box.left), y: Math.max(0, -box.top), width: 0, height: 0 }; seen.width = Math.min(box.width, view.innerWidth - box.left) - seen.x; seen.height = Math.min(box.height, view.innerHeight - box.top) - seen.y;
        if (!steady || this.asked || seen.width < 4 || seen.height < 4 || !hole.shot.due(performance.now(), seen, box.width, box.height)) continue;
        hole.shot.asked(seen, box.width, box.height); ask.push(shown.idOf(el)!); blank ||= hole.shot.empty;
      }
      if (ask.length) { this.asked = { nodes: ask, at: performance.now(), page: shown.page }; this.options.send({ type: "browser_shot", page: shown.page, nodes: ask, blank }); }
      const now = performance.now();
      if (now > this.checkAt && this.tall > view.innerHeight * 1.5) {
        this.checkAt = now + CHECK_MS; const mine = shown.document.scrollingElement?.scrollHeight ?? 0;
        // 늦게 오는 스타일이 있을 수 있어 두 번 이어서 다를 때만 원래 화면으로 돌아간다.
        this.mismatched = Math.abs(mine - this.tall) > this.tall * TALL_GAP ? this.mismatched + 1 : 0;
        if (this.mismatched > 2) { console.warn("[web-agent-manager:browser] mirror height differs", { mine, tall: this.tall }); this.giveUp(shown.page); want = "all"; }
      }
    }
    // 장면을 켜고 끄는 데 시간이 든다. 광고를 지나칠 때마다 껐다 켜지 않게, 줄이는 것은 한동안 이어질 때만 알린다.
    const now = performance.now(); if (want === "all" || want === this.want) this.neededAt = now;
    if (want !== this.want && (this.neededAt === now || now - this.neededAt > REST_MS)) { this.want = want; this.neededAt = now; this.options.onWant(want); }
  }

  // ── 스크롤 ──
  private place(target: Element | Document, [x, y]: [number, number]): void {
    const { shown } = this; if (!shown && target.nodeType === 9) return;
    if (target.nodeType === 9) { const view = shown!.frame.contentWindow!; view.scrollTo({ left: x, top: y, behavior: "instant" }); this.placed.set(target, [view.scrollX, view.scrollY]); }
    else { const el = target as Element; el.scrollTo({ left: x, top: y, behavior: "instant" }); this.placed.set(el, [el.scrollLeft, el.scrollTop]); }
  }
  private rolled(target: Element | Document): void {
    const { shown } = this; const now = performance.now(); if (!shown) return;
    const [x, y] = this.offset(target); const mine = this.placed.get(target);
    if (mine && Math.abs(mine[0] - x) < 2 && Math.abs(mine[1] - y) < 2) return;
    this.placed.delete(target);
    // 배치가 바뀌어 저절로 밀린 것은 원격에 알리지 않는다.
    if (!this.touching && !this.held && now - this.usedAt > RECENT_MS && now - this.rolledAt > GLIDE_MS) return;
    this.rolledAt = now;
    const waiting = this.rolling.get(target); if (waiting) { waiting.again = true; return; }
    this.report(target);
  }
  private report(target: Element | Document): void {
    const { shown } = this; const node = target.nodeType === 9 ? 0 : shown?.idOf(target);
    if (!shown || node === undefined) { this.rolling.delete(target); return; }
    const [x, y] = this.offset(target);
    this.input({ kind: "scroll", page: shown.page, node, x: Math.max(0, x), y: Math.max(0, y), anchor: node ? null : this.anchor() });
    const entry = { again: false, timer: window.setTimeout(() => { if (entry.again) this.report(target); else this.rolling.delete(target); }, SCROLL_GAP_MS) };
    this.rolling.set(target, entry);
  }
  private offset(target: Element | Document): [number, number] { const view = this.shown!.frame.contentWindow!; return target.nodeType === 9 ? [view.scrollX, view.scrollY] : [(target as Element).scrollLeft, (target as Element).scrollTop]; }
  // 화면 가운데에 보이는 요소. 글꼴이 달라 높이가 어긋나도 같은 곳을 보게 한다.
  private anchor(): [number, number] | null {
    const { shown } = this; const view = shown!.frame.contentWindow!;
    const found = shown!.document.elementsFromPoint(view.innerWidth / 2, view.innerHeight / 2).find((el) => { const box = el.getBoundingClientRect(); return box.height > 0 && box.height < view.innerHeight && shown!.idOf(el); });
    return found ? [shown!.idOf(found)!, found.getBoundingClientRect().top] : null;
  }

  // ── 누르기 ──
  private input(input: BrowserInput): void { this.options.send({ type: "browser_input", input }); }
  private key(key: string, event?: KeyboardEvent): void {
    this.flush();
    this.input({ kind: "key", key, modifiers: event ? [...(event.ctrlKey || event.metaKey ? ["ControlOrMeta"] : []), ...(event.shiftKey ? ["Shift"] : []), ...(event.altKey ? ["Alt"] : [])] : [] });
  }
  private point(type: Extract<MirrorInput, { kind: "node" }>["type"], from: Node, x: number, y: number, button: Button = "left", clicks = 1, held?: Button): void {
    const { shown } = this; const at = [...lineage(from)].find((el) => shown?.idOf(el));
    if (!shown || !at) return;
    if (type !== "move") this.flush();
    if (type !== "move" || held) this.stir(shown.holes.get(at));
    this.input({ kind: "node", type, ...this.spot(at, x, y), button, clicks, ...(held ? { held } : {}) });
  }
  // 화면의 자리를 요소와 그 안의 비율로 바꾼다.
  private spot(el: Element, x: number, y: number): { page: string; node: number; rect: number; fx: number; fy: number } {
    const boxes = [...el.getClientRects()]; const rect = Math.max(0, boxes.findIndex((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)); const box = boxes[rect]; const shown = this.shown!;
    return { page: shown.page, node: shown.idOf(el)!, rect, fx: box?.width ? (x - box.left) / box.width : 0.5, fy: box?.height ? (y - box.top) / box.height : 0.5 };
  }

  // 휠은 이 기기에서 바로 굴린다. 페이지가 스스로 쓰는 곳(지도, 캔버스)이거나 여기서는 더 굴러갈 것이 없으면 원격에서 돌리고, 그 결과를 따라간다.
  private wheeled(event: WheelEvent): void {
    this.usedAt = performance.now(); const { shown, wheel } = this; const target = targetOf(event);
    // Ctrl을 누른 휠은 보는 기기의 확대다.
    if (!shown || event.ctrlKey) return;
    if (this.usedAt - wheel.at > WHEEL_MS) wheel.remote = this.takesWheel(target, event.deltaX, event.deltaY);
    wheel.at = this.usedAt; if (!wheel.remote) return;
    event.preventDefault(); const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? shown.frame.contentWindow!.innerHeight : 1;
    wheel.dx += event.deltaX * unit; wheel.dy += event.deltaY * unit; Object.assign(wheel, { target, x: event.clientX, y: event.clientY }); if (!wheel.timer) this.roll();
  }
  // 모인 휠을 보내고, 더 모이면 조금 뒤에 이어 보낸다.
  private roll(): void {
    const { shown, wheel } = this; wheel.timer = 0; const { dx, dy } = wheel; if (!shown || !dx && !dy) return;
    wheel.dx = wheel.dy = 0; const el = [...lineage(wheel.target)].find((at) => shown.idOf(at)); if (!el) return;
    this.stir(shown.holes.get(el)); this.input({ kind: "roll", ...this.spot(el, wheel.x, wheel.y), dx, dy }); wheel.timer = window.setTimeout(() => this.roll(), WHEEL_GAP_MS);
  }
  private takesWheel(target: Node, dx: number, dy: number): boolean {
    const { shown } = this; const { scrollingElement: root, body } = shown!.document; let rolls = false; let locked = false;
    for (const el of lineage(target)) {
      const style = el.ownerDocument.defaultView!.getComputedStyle(el);
      // 손짓을 스스로 다루는 곳은 브라우저의 손짓을 꺼 둔다(touch-action).
      if (style.touchAction === "none" || shown!.holes.get(el)?.kind === "live") return true;
      // 창을 띄운 페이지는 <body>에 굴리지 않는다고 적어 둔다. 문서 전체에 걸린다.
      if (el === body) locked = style.overflowY === "hidden";
      const can = (at: number, seen: number, all: number, by: number): boolean => by < 0 ? at > 0 : by > 0 && at + seen < all - 1; const free = (how: string): boolean => el === root ? how !== "hidden" && !locked : how === "auto" || how === "scroll";
      rolls ||= free(style.overflowY) && can(el.scrollTop, el.clientHeight, el.scrollHeight, dy) || free(style.overflowX) && can(el.scrollLeft, el.clientWidth, el.scrollWidth, dx);
    }
    return !rolls;
  }

  // 틀 안의 신호를 듣는다. 스크립트를 막은 틀의 신호를 알려 주지 않는 브라우저면 false를 준다.
  private listen(shown: PageDocument): boolean {
    const { document: page } = shown; let heard = false;
    page.addEventListener("wam-check", () => { heard = true; }, { once: true }); page.dispatchEvent(new Event("wam-check"));
    if (!heard) return false;
    const on = <Name extends keyof DocumentEventMap>(name: Name, run: (event: DocumentEventMap[Name]) => void, passive = true): void => { page.addEventListener(name, (event) => { if (this.shown === shown) run(event); }, { capture: true, passive }); };
    const used = (): void => { this.usedAt = performance.now(); };
    on("touchstart", () => { used(); this.touching = true; });
    const lifted = (event: TouchEvent): void => { used(); this.touching = event.touches.length > 0; if (!this.touching) this.rolledAt = performance.now(); };
    on("touchend", lifted); on("touchcancel", lifted); on("wheel", (event) => this.wheeled(event), false);
    on("scroll", (event) => this.rolled(event.target as Element | Document));
    on("dragstart", (event) => event.preventDefault(), false);
    on("submit", (event) => event.preventDefault(), false);
    on("contextmenu", (event) => { if (this.pointer === "mouse") event.preventDefault(); }, false);
    on("pointerdown", (event) => {
      used(); this.pointer = event.pointerType; const target = targetOf(event);
      if (event.pointerType === "touch") { this.touch = event.isPrimary && isElement(target) ? { x: event.clientX, y: event.clientY, at: performance.now(), target, moves: 0, drag: false } : null; return; }
      // 바깥 칸에서 조합하던 글자를 누르기 전에 넣는다.
      const outside = this.options.outside(); if (outside && document.activeElement === outside) outside.blur();
      if (isPicker(target)) return;
      const again = Date.now() - this.down.at < 400 && Math.hypot(event.clientX - this.down.x, event.clientY - this.down.y) < 6;
      this.down = { at: Date.now(), x: event.clientX, y: event.clientY, count: again ? this.down.count + 1 : 1 };
      this.held = { target, x: event.clientX, y: event.clientY, button: buttonOf(event) }; this.point("down", target, event.clientX, event.clientY, buttonOf(event), this.down.count);
    });
    on("pointermove", (event) => {
      if (event.pointerType === "touch") { this.dragTouch(event); return; }
      // 창 밖에서 떼어 뗀 것을 듣지 못했다.
      if (!event.buttons) this.letGo(); else if (this.held) Object.assign(this.held, { target: targetOf(event), x: event.clientX, y: event.clientY });
      if (Date.now() - this.movedAt < MOVE_GAP_MS) return;
      this.movedAt = Date.now(); this.point("move", targetOf(event), event.clientX, event.clientY, "left", 1, event.buttons & 1 ? "left" : event.buttons & 2 ? "right" : event.buttons & 4 ? "middle" : undefined);
    });
    on("pointerup", (event) => {
      used(); const { touch } = this; this.touch = null;
      if (event.pointerType !== "touch") { this.held = null; if (!isPicker(targetOf(event))) this.point("up", targetOf(event), event.clientX, event.clientY, buttonOf(event), this.down.count); this.pressedOn(targetOf(event)); return; }
      if (touch?.drag) this.point("up", touch.target, event.clientX, event.clientY);
    });
    // 브라우저가 스크롤을 시작했다. 끌던 것이면 뗀 것으로 알린다.
    on("pointercancel", (event) => { const { touch } = this; this.touch = null; if (touch?.drag) this.point("up", touch.target, event.clientX, event.clientY); });
    on("click", (event) => this.clicked(event), false);
    on("keydown", (event) => this.pressed(event), false);
    on("beforeinput", (event) => {
      const field = targetOf(event); if (event.inputType !== "insertLineBreak" || !isField(field)) return;
      // 여러 줄 칸의 줄바꿈은 이 기기에서 바로 넣고, 그 앞에 쓴 글을 먼저 보낸다.
      if (field.localName === "textarea") this.flush(); else if (performance.now() - this.entered > 200) { event.preventDefault(); this.key("Enter"); }
    }, false);
    on("compositionstart", () => { this.composing = true; });
    on("compositionend", (event) => { this.composing = false; this.write(targetOf(event)); });
    on("input", (event) => { used(); const field = targetOf(event); if (isPicker(field)) { if (field.localName === "input" && (field as HTMLInputElement).type === "range") this.choose(field); } else if ((event as InputEvent).inputType === "insertLineBreak" && this.active() === field) { this.change(field as HTMLTextAreaElement, this.shifted ? "shift" : "plain"); this.shifted = false; } else this.write(field); });
    on("change", (event) => { const field = targetOf(event); if (isPicker(field)) this.choose(field); });
    return true;
  }

  // 페이지가 굴러가지 않는 자리에서 손가락을 끌면(지도, 넘기는 그림) 원격에서도 끈다. 굴러가면 브라우저가 곧바로 그만두라고 알린다.
  private dragTouch(event: PointerEvent): void {
    const { touch } = this; if (!touch || !event.isPrimary) return;
    if (!touch.drag) {
      touch.moves += 1;
      if (touch.moves < 3 || Math.hypot(event.clientX - touch.x, event.clientY - touch.y) < DRAG_PX) return;
      touch.drag = true; this.point("move", touch.target, touch.x, touch.y); this.point("down", touch.target, touch.x, touch.y);
    } else if (Date.now() - this.movedAt < MOVE_GAP_MS) return;
    this.movedAt = Date.now(); this.point("move", touch.target, event.clientX, event.clientY, "left", 1, "left");
  }

  private clicked(event: MouseEvent): void {
    const target = targetOf(event); if (!isElement(target)) { event.preventDefault(); return; }
    // 이름표를 누르면 브라우저가 그 칸도 누른 것으로 한 번 더 알린다.
    if (this.skip === target) { this.skip = null; return; }
    // 링크는 이름표 안에 있어도 링크다. 기본 동작을 두면 틀이 다른 곳으로 넘어간다.
    const link = [...lineage(target)].some((el) => el.matches("a[*|href], area[*|href]"));
    const label = link ? null : target.closest("label"); const control = label?.control as Element | null | undefined; const field = isField(target) ? target : isField(control) ? control : null;
    if (control && control !== target) { this.skip = control; window.setTimeout(() => { this.skip = null; }, 0); }
    // 칸은 이 기기의 자판과 고르는 창을 쓰고, 체크는 바로 바뀌어 보인다. 나머지는 원격에서 일어난 일을 보여 준다.
    if (!field || /^(?:submit|reset|button|image|file)$/.test(field.type)) event.preventDefault();
    if (isPicker(target)) return;
    // 마우스는 누르고 뗄 때 이미 보냈다. 자판으로 누른 것에는 자리가 없다.
    if (this.pointer !== "touch" && event.detail > 0) return;
    const box = target.getBoundingClientRect(); const pressed = event.detail > 0;
    this.point("tap", target, pressed ? event.clientX : box.left + box.width / 2, pressed ? event.clientY : box.top + box.height / 2); this.pressedOn(target);
  }

  // ── 글자 ──
  private active(): Element | null { let at = this.shown?.document.activeElement ?? null; while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement; return at; }
  private pressed(event: KeyboardEvent): void {
    this.usedAt = performance.now(); if (event.isComposing || event.keyCode === 229) return;
    const field = this.active(); const command = event.ctrlKey || event.metaKey; const forward = (): void => { event.preventDefault(); this.key(event.key, event); };
    if (isTyped(field)) {
      // 여러 줄 칸에서는 브라우저가 줄을 바꾼 뒤 그 자리에서 Enter를 누른 것으로 보낸다. 원격의 커서는 이 화면의 커서를 모른다.
      if (event.key === "Enter" && field.localName === "textarea" && !command && !event.altKey) this.shifted = event.shiftKey;
      // 빈 비밀번호 칸을 지우면 원격에 채워져 있던 것을 지운다.
      else if (field.type === "password" && !field.value && (event.key === "Backspace" || event.key === "Delete")) { event.preventDefault(); this.known.set(field, ""); this.change(field, undefined, true); }
      else if (event.key === "Enter") { this.entered = performance.now(); forward(); }
      else if (event.key === "Tab" || event.key === "Escape" || field.localName === "input" && (event.key === "ArrowUp" || event.key === "ArrowDown")) forward();
      return;
    }
    if (isPicker(field) && event.key !== "Tab" && event.key !== "Escape") return;
    // 자판으로 단추를 누른 것은 click으로 온다.
    if (event.key === "Enter" && isField(field)) return;
    if (FORWARDED.has(event.key)) forward();
    else if (event.key.length === 1 && event.key !== " " && !command && !event.altKey) { event.preventDefault(); this.input({ kind: "text", text: event.key }); }
  }
  private write(field: Node): void {
    // 누르지 않은 칸이 저절로 채워진 것(브라우저의 자동 완성)은 원격 사이트에 보내지 않는다.
    if (!isTyped(field) || this.active() !== field) return;
    this.typed.add(field); if (!this.typing) this.typing = window.setTimeout(() => this.flush(), EDIT_GAP_MS);
  }
  // 바뀐 부분만 보낸다. 누르거나 다른 키를 보내기 전에도 불러 순서를 지킨다.
  private flush(): void {
    window.clearTimeout(this.typing); this.typing = 0; const fields = [...this.typed]; this.typed.clear();
    for (const field of fields) this.change(field);
  }
  // 칸 하나에서 바뀐 부분을 보낸다. enter면 그 자리에서 Enter를 누른 것이고, always면 바뀐 것이 없어도 이 화면의 값으로 맞춘다.
  private change(field: HTMLInputElement | HTMLTextAreaElement, enter?: "plain" | "shift", always = false): void {
    const { shown } = this; const node = shown?.idOf(field); const { value } = field; const before = this.known.get(field) ?? "";
    if (!shown || !node || value === before && !always) return;
    let start = 0; while (start < before.length && start < value.length && before[start] === value[start]) start += 1;
    let end = 0; while (end < before.length - start && end < value.length - start && before[before.length - 1 - end] === value[value.length - 1 - end]) end += 1;
    // 보는 기기마다 시계가 달라 시간으로 만들지 않는다. 답은 같은 번호인지만 본다.
    const edit = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
    this.known.set(field, value); this.pending.set(field, { edits: [...this.pending.get(field)?.edits ?? [], edit], at: performance.now() });
    this.input({ kind: "edit", page: shown.page, node, start, end: before.length - end, text: value.slice(start, value.length - end), value, edit, ...(enter ? { enter } : {}) });
  }
  private choose(field: Field): void {
    const { shown } = this; const node = shown?.idOf(field); if (!shown || !node) return;
    this.input({ kind: "choose", page: shown.page, node, value: field.localName === "select" ? [...(field as HTMLSelectElement).options].flatMap((item, at) => item.selected ? [at] : []) : field.value });
  }

  // 원격의 값을 칸에 넣는다. 아직 보내는 중인 글이 있으면 그것이 들어간 뒤의 값만 받아, 쓰던 글이 되돌아가지 않게 한다.
  private fill(field: Field, state: MirrorState): void {
    if (state.checked !== undefined) { const box = field as HTMLInputElement; box.checked = state.checked; box.indeterminate = Boolean(state.mixed); }
    if (state.selected) { const chosen = new Set(state.selected); [...(field as HTMLSelectElement).options].forEach((item, at) => { item.selected = chosen.has(at); }); }
    const waiting = this.pending.get(field);
    if (state.edit !== undefined && waiting) {
      // 앞의 고침까지 들어갔으면 나머지도 오는 중이다. 한참 아무 답이 없을 때만 잃어버린 것으로 본다.
      const done = waiting.edits.indexOf(state.edit) + 1; if (done) { waiting.edits.splice(0, done); waiting.at = performance.now(); }
      if (!waiting.edits.length || performance.now() - waiting.at > EDIT_LOST_MS) this.pending.delete(field);
    }
    if (state.secret !== undefined && !this.pending.has(field) && !this.typed.has(field as HTMLInputElement)) {
      // 사이트가 비웠거나 스스로 채웠다. 무엇으로 바뀌었는지는 모르므로 비워 두고, 다음에 쓰는 것으로 통째로 바꾼다.
      const turn = this.secrets.get(field); this.secrets.set(field, state.secret); if (turn !== undefined && turn !== state.secret) { field.value = ""; this.known.set(field, ""); }
    }
    if (state.value === undefined || this.pending.has(field) || this.typed.has(field as HTMLInputElement) || this.composing && this.active() === field) return;
    this.known.set(field, state.value); if (field.value === state.value) return;
    const focused = this.active() === field && isTyped(field); const text = field as HTMLInputElement; let caret: number | null = null; try { caret = text.selectionStart; } catch { /* 자리를 알려 주지 않는 칸이다. */ }
    // 커서 앞이 바뀌었으면 끝에서부터 센 자리를, 뒤가 바뀌었으면 앞에서부터 센 자리를 지킨다.
    const old = text.value; field.value = state.value; let same = 0; while (same < old.length && old[same] === state.value[same]) same += 1;
    if (focused && caret !== null) { const to = same < caret || same === caret && caret === old.length ? Math.max(0, state.value.length - (old.length - caret)) : caret; try { text.setSelectionRange(to, to); } catch { /* 자리를 정할 수 없는 칸이다. */ } }
  }

  // ── 초점 ──
  // 사용자가 이 화면에 글을 쓰고 있는지. 채팅 입력칸처럼 다른 곳에 있으면 초점을 절대 옮기지 않는다. 옮기면 쓰던 글이 사이트로 간다.
  private get here(): boolean { const at = document.activeElement; return this.visible && at !== null && (at === this.shown?.frame || at === this.options.outside()); }

  // 원격의 초점이 옮겨 갔다. 글 받을 곳을 맞춘다.
  private follow(next: NonNullable<MirrorBatch["focus"]>): void {
    const [before] = this.remote; this.remote = next; const [id, kind] = next; const { shown, here } = this; const active = this.active();
    // 닫는 것은 어디에 있든 해도 된다. 여는 것은 초점을 가져온다.
    if (kind !== "rich") this.options.onRich(false); else if (here) this.options.onRich(true);
    if (!shown || !here || kind === "rich") return;
    const el = shown.nodes.get(id) as HTMLElement | undefined; const inside = document.activeElement === shown.frame;
    if (kind === "field" && el && !(inside && active === el)) el.focus({ preventScroll: true });
    else if (kind !== "field" && !inside) shown.frame.focus({ preventScroll: true });
    // 찾기를 누른 뒤처럼 원격이 쓰던 칸에서 나갔으면 자판도 닫는다. 이 기기에서 먼저 옮겨 간 칸은 그대로 둔다.
    else if (!id && isTyped(active) && shown.idOf(active) === before && !this.typed.size && !this.composing) active.blur();
  }

  // 원격의 초점이 이미 있는 편집기를 다시 눌렀다. 원격에서는 바뀐 것이 없어 알려 오지 않으므로, 누르느라 틀로 온 초점을 여기서 돌려놓는다.
  private pressedOn(target: Node): void {
    const [id, kind] = this.remote; const el = this.shown?.nodes.get(id);
    if (kind === "rich" && el && this.here && [...lineage(target)].includes(el as Element)) this.options.onRich(true);
  }
}
