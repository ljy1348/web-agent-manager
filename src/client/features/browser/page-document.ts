import { ASSET_PATTERN, BLANK_TAG, type MirrorBatch, type MirrorShot, type MirrorElement, type MirrorNode, type MirrorState } from "../../../shared/browser-mirror";
import { HoleShot } from "./hole-shot";
import { pagePolicy, safeAttribute, safeTag } from "./page-safety";

const SVG = "http://www.w3.org/2000/svg"; const MATH = "http://www.w3.org/1998/Math/MathML"; const XLINK = "http://www.w3.org/1999/xlink";
// 그림을 미리 받을 거리
const NEAR = "1200px 600px";
// 받지 못한 그림을 다시 청할 때까지. 회선이 바뀌거나 원격이 늦게 받는 것은 대개 곧 풀린다.
const RETRY_MS = [2_000, 10_000];
// 페이지의 스타일을 이기지 않게 우선순위 없이 덧붙이는 것. 끝까지 굴려도 WAM의 화면이 따라 움직이지 않게 한다.
const BASE_CSS = ":where(html){overscroll-behavior:contain;-webkit-text-size-adjust:100%;text-size-adjust:100%}";

export type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
export const isElement = (node: unknown): node is Element => (node as Node | null)?.nodeType === 1;
export const isField = (node: unknown): node is Field => isElement(node) && /^(?:input|textarea|select)$/.test(node.localName);
const BUTTONS = /^(?:checkbox|radio|button|submit|reset|image|file|hidden)$/; const PICKERS = /^(?:date|time|month|week|datetime-local|color|range)$/;
export const isPicker = (node: unknown): node is Field => isField(node) && (node.localName === "select" || node.localName === "input" && PICKERS.test(node.type));
// 글을 쓰는 칸인지
export const isTyped = (node: unknown): node is HTMLInputElement | HTMLTextAreaElement => isField(node) && (node.localName === "textarea" || node.localName === "input" && !BUTTONS.test(node.type) && !PICKERS.test(node.type));

export interface Hole { kind: "live" | "frame"; picture: HTMLImageElement | null; moving: boolean; turn: number; shot: HoleShot }

// 모르는 번호가 왔다. 빠진 것이 있으므로 처음부터 다시 받아야 한다.
export class LostNode extends Error {}

// 이 화면이 스스로 붙인 속성. 원격에 없어도 지우지 않는다.
const isOwn = (el: Element, name: string): boolean => /^(?:autocomplete|data-1p-ignore|data-lpignore)$/.test(name) || el.localName === "img" && /^src(?:set)?$/.test(name);

// 받은 페이지를 그리는 문서 하나(#376). 스크립트가 돌지 않는 틀 안에 원격 페이지와 같은 요소를 만든다.
// 같은 기록기(run)가 다시 준 처음 모습이면 있던 요소를 고쳐 쓴다. 틀을 새로 만들면 쓰던 칸의 초점과 자판, 굴러간 자리를 잃는다.
export class PageDocument {
  readonly nodes = new Map<number, Node>();
  private readonly ids = new WeakMap<Node, number>();
  // 옮겨 그릴 수 없는 곳과, 그 안에 보일 그림. moving이면 계속 바뀌어 장면을 받고, 아니면 한 장만 받는다.
  readonly holes = new Map<Element, Hole>();
  private readonly assets = new Map<number, string>();
  // 스타일시트의 규칙들과, 그것을 쓰는 요소
  private readonly sheets = new Map<number, string[]>();
  private readonly worn = new Map<Element, number>();
  private readonly shared = new Map<number, CSSStyleSheet>();
  private readonly adopted = new Map<number, number[]>();
  // failed는 이어서 받지 못한 횟수다.
  private readonly images = new WeakMap<Element, { key: string; load: () => void; real: boolean; failed: number; size: [number, number] }>();
  // 요소마다 무엇으로 받은 것인지. 다시 받은 것과 같을 때만 고쳐 쓴다.
  private readonly made = new WeakMap<Element, string>(); private closed = false;
  private readonly near: IntersectionObserver;
  // 화면에 넣은 뒤에야 할 수 있는 일
  private later: Array<() => void> = [];
  private removed: Node[] = [];

  private constructor(readonly frame: HTMLIFrameElement, readonly document: Document, readonly page: string, readonly run: string | undefined, private readonly assetUrl: (name: string) => string, private readonly onField: (field: Field, state: MirrorState) => void, private readonly onScroll: (target: Element, at: [number, number]) => void) {
    this.near = new IntersectionObserver((entries) => { for (const { target, isIntersecting } of entries) if (isIntersecting) { this.near.unobserve(target); this.images.get(target)?.load(); } }, { root: document, rootMargin: NEAR, scrollMargin: "400px" } as IntersectionObserverInit);
    document.addEventListener("error", (event) => this.missed(event.target as HTMLImageElement), true);
  }

  // 빈 틀을 만들고 첫 모습을 그린다.
  static async open(host: HTMLElement, title: string, batch: MirrorBatch, page: string, assetUrl: (name: string) => string, onField: (field: Field, state: MirrorState) => void, onScroll: (target: Element, at: [number, number]) => void): Promise<PageDocument> {
    const frame = document.createElement("iframe");
    // 스크립트, 폼, 새 창, 바깥 이동을 모두 막는다. 그림과 글꼴도 이 채팅의 자원 주소에서만 받게 한다. 부모가 내용을 넣을 수 있게 같은 출처로만 둔다.
    frame.setAttribute("sandbox", "allow-same-origin"); frame.title = title; frame.className = "browser-page waiting";
    // 옛 방식으로 그리는 문서(문서 형식 선언이 없는 것)는 빈 틀이 이미 그 방식이다.
    if (!batch.quirks) frame.srcdoc = "<!doctype html>";
    const loaded = new Promise<void>((resolve) => { frame.addEventListener("load", () => resolve(), { once: true }); });
    host.append(frame); await loaded;
    const made = frame.contentDocument; if (!made) throw new Error("no document");
    const self = new PageDocument(frame, made, page, batch.run, assetUrl, onField, onScroll);
    try {
      const policy = made.createElement("meta"); policy.httpEquiv = "Content-Security-Policy"; policy.content = pagePolicy(assetUrl("")); made.head.append(policy);
      const base = self.sheet(BASE_CSS); if (base) made.adoptedStyleSheets = [base];
      self.apply(batch); return self;
    } catch (error) { self.close(); throw error; }
  }

  idOf(node: Node): number | undefined { return this.ids.get(node); }

  close(): void { this.closed = true; this.near.disconnect(); this.frame.remove(); }

  apply(batch: MirrorBatch): void {
    // 처음부터 담은 모습에 없는 스타일은 더 쓰지 않는 것이다.
    if (batch.full) {
      const dressed = new Set(batch.adopted?.map(([root]) => root)); for (const root of this.adopted.keys()) { this.adopted.set(root, []); if (!dressed.has(root)) this.adopt(root); }
      this.assets.clear(); const kept = new Set(batch.sheets?.map(([id]) => id)); for (const id of [...this.sheets.keys()]) if (!kept.has(id)) this.drop(id);
    }
    for (const [number, name] of batch.assets ?? []) this.assets.set(number, this.assetUrl(name));
    for (const [id, at, drop, rules] of batch.sheets ?? []) this.style(id, at, drop, rules);
    if (batch.full) this.root(batch.full);
    for (const [host, shadow] of batch.shadows ?? []) this.shade(this.node(host) as Element, shadow);
    for (const [id, kids] of batch.kids ?? []) this.arrange(this.node(id), kids.map((kid) => this.build(kid)));
    for (const [id, text] of batch.texts ?? []) this.node(id).nodeValue = text;
    for (const [id, attrs] of batch.attrs ?? []) { const el = this.node(id) as Element; for (const [name, value] of Object.entries(attrs)) this.attribute(el, name, value); }
    for (const [id, state] of batch.states ?? []) this.state(this.node(id) as Element, state);
    for (const [root, sheets] of batch.adopted ?? []) { this.adopted.set(root, sheets); this.adopt(root); }
    this.forget();
    const { later } = this; this.later = [];
    if (later.length) this.quietly(() => { for (const run of later) try { run(); } catch { /* 이미 열려 있거나 열 수 없는 창이다. */ } });
  }

  // 창을 띄우면 브라우저가 초점을 옮긴다. 채팅 입력칸에서 쓰던 글이 끊기지 않게 되돌린다.
  private quietly(run: () => void): void { const before = document.activeElement as HTMLElement | null; run(); if (document.activeElement !== before) before?.focus?.({ preventScroll: true }); }

  private node(id: number): Node { const node = this.nodes.get(id); if (!node) throw new LostNode(String(id)); return node; }
  private keep(id: number, node: Node): void { this.nodes.set(id, node); this.ids.set(node, id); }

  // 이미 있는 <html>에 옮겨 담는다.
  private root(made: MirrorElement): void {
    const html = this.document.documentElement; this.keep(made.id, html); this.dress(html, made.attrs); this.arrange(html, (made.kids ?? []).map((kid) => this.build(kid)));
  }

  // 속성을 받은 것과 똑같이 맞춘다.
  private dress(el: Element, attrs: Record<string, string> = {}): void {
    for (const { name } of [...el.attributes]) if (!(name in attrs) && !isOwn(el, name)) this.attribute(el, name, null);
    for (const [name, value] of Object.entries(attrs)) this.attribute(el, name, value);
  }

  private build(node: MirrorNode): Node {
    if (typeof node === "number") return this.node(node);
    if (Array.isArray(node)) {
      const held = this.nodes.get(node[0]); if (held?.nodeType === 3) { if (held.nodeValue !== node[1]) held.nodeValue = node[1]; return held; }
      const text = this.document.createTextNode(node[1]); this.keep(node[0], text); return text;
    }
    const { id, tag, space, attrs, kids, shadow, state } = node; let el: Element; const kind = `${tag} ${space ?? ""} ${state?.hole?.[0] ?? ""}`; const held = this.nodes.get(id) as Element | undefined;
    if (held && this.made.get(held) === kind) {
      if (tag !== BLANK_TAG) this.dress(held, attrs);
      if (state?.css === undefined) this.arrange(held, (kids ?? []).map((kid) => this.build(kid)));
      if (shadow) this.shade(held, shadow);
      if (state) this.state(held, state);
      return held;
    }
    const safe = safeTag(this.document, tag, space) && tag !== BLANK_TAG;
    try { el = !safe && !state?.hole ? this.blank() : state?.hole ? this.document.createElement("span") : space ? this.document.createElementNS(space === "svg" ? SVG : MATH, tag) : this.document.createElement(tag); } catch { el = this.document.createElement("span"); }
    this.keep(id, el); this.made.set(el, kind);
    if (state?.hole) this.holes.set(el, { kind: state.hole[0], picture: this.picture(el), moving: false, turn: 0, shot: new HoleShot() });
    if (safe || state?.hole) for (const [name, value] of Object.entries(attrs ?? {})) this.attribute(el, name, value);
    // WAM의 로그인 정보가 원격 사이트의 칸에 저절로 채워지지 않게 한다.
    if (isTyped(el)) { el.setAttribute("autocomplete", el.type === "password" ? "new-password" : "off"); el.setAttribute("data-1p-ignore", ""); el.setAttribute("data-lpignore", "true"); }
    if (kids) el.append(...kids.map((kid) => this.build(kid)));
    if (shadow) this.shade(el, shadow);
    if (state) this.state(el, state);
    return el;
  }

  // 보이지 않는 자리. 순서를 세는 스타일만 맞춘다. 그리지 않기로 한 태그도 이것으로 바꾼다.
  private blank(): Element { const el = this.document.createElement(BLANK_TAG); el.style.setProperty("display", "none", "important"); return el; }

  // 요소에 그림자를 붙인다. 붙일 수 없는 요소면 보이지 않는 조각에 담아, 뒤에 오는 번호를 잃지 않게 한다.
  private shade(el: Element, { id, kids }: NonNullable<MirrorElement["shadow"]>): void {
    let root: ParentNode & Node; try { root = el.shadowRoot ?? el.attachShadow({ mode: "open" }); } catch { root = this.document.createDocumentFragment(); }
    this.keep(id, root); this.arrange(root, kids.map((kid) => this.build(kid))); this.adopt(id);
  }

  // 자식을 받은 순서대로 맞춘다. 그대로 있는 것은 건드리지 않아 스크롤과 움직임이 이어진다.
  private arrange(parent: Node, kids: Node[]): void {
    const wanted = new Set(kids);
    for (const kid of [...parent.childNodes]) if (!wanted.has(kid)) { kid.remove(); this.removed.push(kid); }
    let at = parent.firstChild;
    for (const kid of kids) { if (kid === at) at = at.nextSibling; else parent.insertBefore(kid, at); }
  }

  // 사라진 요소의 번호를 버린다. 기록기도 같은 규칙으로 버린다.
  private forget(): void {
    const drop = (node: Node): void => {
      const id = this.ids.get(node); if (id !== undefined && this.nodes.get(id) === node) this.nodes.delete(id);
      if (id !== undefined) this.adopted.delete(id);
      if (isElement(node)) { this.holes.delete(node); this.worn.delete(node); if (node.shadowRoot) drop(node.shadowRoot); }
      node.childNodes.forEach(drop);
    };
    for (const node of this.removed) if (!node.isConnected) drop(node);
    this.removed = [];
  }

  private resolve(text: string): string { return text.includes("wam-asset:") ? text.replace(ASSET_PATTERN, (_mark, number: string) => this.assets.get(Number(number)) ?? "data:,") : text; }

  private attribute(el: Element, name: string, value: string | null): void {
    if (el.localName === BLANK_TAG || name === "contenteditable" || name === "autocomplete" || this.holes.has(el) && /^(?:style|width|height)$/.test(name)) return;
    try {
      const text = value === null ? null : this.resolve(value);
      if (text === null || !safeAttribute(el, name, text, this.assetUrl(""))) el.removeAttribute(name);
      else if (el.getAttribute(name) === text) return;
      else if (name.startsWith("xlink:")) el.setAttributeNS(XLINK, name, text);
      else el.setAttribute(name, text);
    } catch { /* HTML에서는 쓸 수 있지만 여기서는 만들 수 없는 이름이다. */ }
  }

  private state(el: Element, state: MirrorState): void {
    if (state.css !== undefined) this.wear(el, state.css);
    if (state.image) this.image(el as HTMLImageElement, state.image);
    // 글자 사이에 놓인 구멍도 크기를 갖게 한다.
    if (state.hole) el.setAttribute("style", state.hole[1].replace("display:inline!", "display:inline-block!"));
    if (state.open !== undefined) this.later.push(() => this.open(el as HTMLDialogElement, state.open!));
    if (state.scroll) { const at = state.scroll; this.later.push(() => this.onScroll(el, at)); }
    if (isField(el)) this.onField(el, state);
  }

  private open(el: HTMLDialogElement, how: "modal" | "popover" | ""): void {
    if (how === "modal") { if (!el.matches(":modal")) { el.removeAttribute("open"); el.showModal(); } }
    else if (how === "popover") el.showPopover();
    else if (el.localName === "dialog" && el.matches(":modal")) { const open = el.hasAttribute("open"); el.close(); if (open) el.show(); }
    else if (el.hasAttribute("popover")) el.hidePopover();
  }

  // ── 스타일 ──
  private sheet(text: string): CSSStyleSheet | null { try { const made = new (this.document.defaultView as unknown as typeof globalThis).CSSStyleSheet(); made.replaceSync(text); return made; } catch { return null; } }
  private css(id: number): string { return this.sheets.get(id)?.join("\n") ?? ""; }
  // 바뀐 규칙만 받아 글을 고치고, 그것을 쓰는 곳에 다시 입힌다.
  private style(id: number, at: number, drop: number, rules: string[]): void {
    const before = this.sheets.get(id) ?? []; if (!rules.length && drop >= before.length) { this.drop(id); return; }
    const old = this.shared.has(id) || [...this.worn.values()].includes(id) ? this.css(id) : null; this.sheets.set(id, [...before.slice(0, at), ...rules.map((rule) => this.resolve(rule)), ...before.slice(at + drop)]);
    // 처음부터 다시 받은 것은 대개 그대로다. 같은 것을 다시 입히면 움직이던 것이 처음으로 돌아간다.
    const text = this.css(id); if (text === old) return;
    for (const [el, worn] of this.worn) if (worn === id) el.textContent = text;
    try { this.shared.get(id)?.replaceSync(text); } catch { /* 받을 수 없으면 앞의 것을 둔다. */ }
  }
  // 규칙이 없어진 스타일시트를 비운다. 아직 쓰는 곳이 있으면 다시 채워질 수 있다.
  private drop(id: number): void {
    this.sheets.delete(id); this.shared.get(id)?.replaceSync(""); if (![...this.adopted.values()].some((list) => list.includes(id))) this.shared.delete(id);
    for (const [el, worn] of this.worn) if (worn === id) el.textContent = "";
  }
  private wear(el: Element, id: number): void { if (this.worn.get(el) === id && el.textContent === this.css(id)) return; this.worn.set(el, id); el.textContent = this.css(id); }
  private adopt(rootId: number): void {
    const root = rootId ? this.nodes.get(rootId) as ShadowRoot | undefined : this.document; const list = this.adopted.get(rootId);
    if (!root || !list || !("adoptedStyleSheets" in root)) return;
    const sheets = list.flatMap((id) => { const made = this.shared.get(id) ?? this.sheet(this.css(id)); if (made) this.shared.set(id, made); return made ? [made] : []; });
    root.adoptedStyleSheets = rootId ? sheets : [...this.document.adoptedStyleSheets.slice(0, 1), ...sheets];
  }

  // ── 그림 ── 크기는 먼저 잡아 두고, 내용은 가까이 왔을 때 받는다.
  // 받지 못한 그림은 깨진 표시 대신 자리만 남기고, 잠깐 뒤 다시 받아 본다.
  private missed(el: HTMLImageElement): void {
    const held = this.images.get(el); if (!held?.real) return;
    const wait = RETRY_MS[held.failed]; this.placeholder(el, ...held.size); const next = { ...held, real: false, failed: held.failed + 1 }; this.images.set(el, next);
    if (wait) window.setTimeout(() => { if (!this.closed && this.images.get(el) === next) next.load(); }, wait);
  }
  private placeholder(el: HTMLImageElement, width: number, height: number): void {
    el.removeAttribute("srcset");
    el.src = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="${SVG}" width="${width || 1}" height="${height || 1}"/>`)}`;
  }
  private image(el: HTMLImageElement, [source, width, height, density]: NonNullable<MirrorState["image"]>): void {
    const key = `${source} ${density}`; const held = this.images.get(el);
    if (!source) { this.images.delete(el); el.removeAttribute("src"); el.removeAttribute("srcset"); return; }
    const url = this.resolve(source);
    const load = (): void => {
      this.images.set(el, { key, load, real: true, failed: this.images.get(el)?.failed ?? 0, size: [width, height] });
      if (density === 1) { el.src = url; el.removeAttribute("srcset"); } else { el.srcset = `${url} ${density}x`; el.removeAttribute("src"); }
    };
    // 아직 받지 않은 것은 다시 잡는다. 원격이 늦게 받은 그림은 크기가 나중에 온다.
    if (held?.key === key && held.real) return;
    if (url.startsWith("data:") && density === 1) { this.images.delete(el); load(); return; }
    if (!held?.real) this.placeholder(el, width, height);
    this.images.set(el, { key, load, real: false, failed: 0, size: [width, height] }); this.near.unobserve(el); this.near.observe(el);
  }

  // 구멍 안에 놓을 그림. 스크립트가 꺼진 문서에서는 캔버스를 쓸 수 없어, 받은 장면을 통째로 넣고 구멍만큼만 보인다. 페이지의 스타일이 닿지 않게 그림자 안에 둔다.
  private picture(el: Element): HTMLImageElement | null {
    try {
      const box = this.document.createElement("div"); const picture = this.document.createElement("img");
      box.style.cssText = "position:relative;width:100%;height:100%;overflow:hidden"; picture.style.cssText = "position:absolute;max-width:none;visibility:hidden"; picture.alt = "";
      box.append(picture); el.attachShadow({ mode: "open" }).append(box); return picture;
    } catch { return null; }
  }

  holeOf(id: number): Hole | undefined { const node = this.nodes.get(id); return node && this.holes.get(node as Element); }

  // 구멍만 찍은 그림을 넣는다. x와 y는 그림의 왼쪽 위가 구멍의 왼쪽 위에서 떨어진 거리다.
  putShot(url: string, { width, height, holes }: MirrorShot): void {
    for (const [id, x, y] of holes) { const picture = this.holeOf(id)?.picture; if (picture) { Object.assign(picture.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, visibility: "visible" }); picture.src = url; } }
  }

  // 원격 장면(url)에서 움직이는 구멍의 자리를 보인다. width와 height는 장면이 담은 페이지의 크기이고 scrollY는 그때 굴러간 위치다.
  fillHoles(url: string, places: NonNullable<MirrorBatch["holes"]>, width: number, height: number, scrollY: number): void {
    for (const [id, left, top, wide, tall, fixed] of places) {
      const hole = this.holeOf(id); const picture = hole?.moving ? hole.picture : null; const y = top - (fixed ? 0 : scrollY);
      if (!picture || y + tall < 1 || y > height - 1 || left + wide < 1 || left > width - 1) continue;
      Object.assign(picture.style, { left: `${-left}px`, top: `${-y}px`, width: `${width}px`, height: `${height}px`, visibility: "visible" }); if (picture.src !== url) picture.src = url;
    }
  }
}
