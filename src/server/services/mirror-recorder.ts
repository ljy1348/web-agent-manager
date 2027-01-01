import type { MirrorBatch, MirrorElement, MirrorNode, MirrorState } from "../../shared/browser-mirror";

// 화면이 알려 준 자리. rect는 여러 줄로 꺾인 요소의 몇 번째 네모인지, fx·fy는 그 안의 비율이다.
export interface MirrorSpot { node: number; rect: number; fx: number; fy: number }
export interface MirrorRecorder {
  // 지금 모습 전체. catchUp이면 이미 보고 있는 화면에 줄 밀린 것(없으면 null)을 앞에 함께 준다.
  full(catchUp: boolean): [late: string | null, whole: string];
  next(wait: number): Promise<string | null>;
  poke(): void;
  missing(): string[];
  given(url: string, text: string | null): void;
  locate(spot: MirrorSpot, reach: boolean): { x: number; y: number; top: number } | null;
  report(node: number): void;
  edit(node: number, start: number, end: number, text: string, value: string, enter: boolean): { text: string } | null;
  edited(node: number, edit: number): void;
  choose(node: number, value: string | number[]): boolean;
  // 이 구멍들 가운데 보이는 것을 모두 담는 자리(보이는 화면의 좌표)와, 구멍마다 그 자리의 왼쪽 위까지의 거리
  visible(nodes: number[]): { x: number; y: number; width: number; height: number; holes: Array<[id: number, x: number, y: number]> } | null;
  // 페이지가 실제로 굴러간 위치를 준다.
  scroll(node: number, x: number, y: number, anchor: [number, number] | null): number;
  read(url: string): Promise<string | null>;
  load(url: string): Promise<void>;
  stop(): void;
}

// 페이지를 읽어 바뀐 것을 모으는 기록기(#376). 페이지의 스크립트와 나뉜 곳(isolated world)에서 돌아 페이지가 알아채거나 바꿀 수 없다.
// 이 함수는 글로 바꿔 페이지에 보내므로 바깥의 값을 쓰지 않는다.
export function installRecorder({ mark, blank, nodeLimit, gap }: { mark: string; blank: string; nodeLimit: number; gap: number }): void {
  const home = globalThis as unknown as { __wamMirror?: MirrorRecorder };
  home.__wamMirror?.stop();
  const ELEMENT = 1; const TEXT = 3; const SVG = "http://www.w3.org/2000/svg"; const MATH = "http://www.w3.org/1998/Math/MathML";
  const TICK_MS = 400; const DATA_LIMIT = 60_000; const DATA_KEPT = 32_000_000; const LONG = 20_000; const USED_MS = 1_500; const IDLE_GAP_MS = 120; const MOVED_MS = 1_500; const COVERED_GAP_MS = 1_000; const SWEEP_MS = 1; const HOLD_MS = 5_000;
  const HOLES = new Set(["canvas", "video", "audio", "iframe", "frame", "embed", "object"]);
  // 보이지 않지만 순서를 세는 스타일(:nth-child)이 어긋나지 않게 자리만 남긴다.
  const BLANK = new Set(["script", "noscript", "template", "meta", "base", "title", "link", "source", "track", "param"]);
  const DROP = new Set(["nonce", "integrity", "srcdoc", "ping", "autofocus", "srcset", "sizes", "imagesrcset", "imagesizes", "crossorigin", "referrerpolicy", "action", "formaction", "target", "download", "manifest", "poster", "loading", "is", "sandbox", "allow", "autoplay", "http-equiv", "cite", "longdesc", "usemap"]);
  const NO_CARET = new Set(["email", "number"]);
  const PICKERS = new Set(["date", "time", "month", "week", "datetime-local", "color", "range", "file", "hidden"]);
  const BUTTONS = new Set(["checkbox", "radio", "button", "submit", "reset", "image"]);

  const ids = new WeakMap<Node, number>(); const nodes = new Map<number, Node>(); let lastId = 0;
  // 화면이 가지고 있는 것
  const sent = new Set<number>(); let fresh = new Set<number>();
  const roots = new Set<Document | ShadowRoot>(); const holes = new Set<Element>(); const fields = new Set<Element>(); const customs = new Set<Element>(); const waitingOnes = new WeakSet<Element>(); const blanks = new WeakSet<Element>(); const images = new WeakSet<Element>();
  const dirtyKids = new Set<Node>(); const dirtyTexts = new Set<Node>(); const dirtyAttrs = new Map<Element, Set<string>>(); const dirtyStates = new Set<Element>();
  const newHosts = new Set<Element>(); const newRoots = new Set<Document | ShadowRoot>(); let usedAt = -Infinity; let force = false; let stopped = false; let wake: (() => void) | null = null; let lastSent = 0; let lastTick = 0;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;

  const wakeUp = (): void => { force = true; wake?.(); };
  const idOf = (node: Node): number => { let id = ids.get(node); if (!id) ids.set(node, id = lastId += 1); nodes.set(id, node); return id; };
  const known = (node: Node): boolean => sent.has(ids.get(node) ?? 0);
  const isField = (el: Element): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement => el.localName === "input" || el.localName === "textarea" || el.localName === "select";

  // ── 자원의 주소 ──
  // 큰 data: 주소는 서버에 보내지 않고 여기에 두었다가, 화면이 달라고 할 때 번호(run과 함께 쓴다)로 내용을 준다. 그림을 계속 새로 만드는 페이지에서 쌓이지 않게 오래된 것부터 버린다.
  // 스타일시트의 것은 버리지 않는다. 그 글은 한 번 읽은 뒤 번호로만 남아 있다.
  const run = Math.random().toString(36).slice(2) + Date.now().toString(36); const inline = new Map<number, { key: string; pinned: boolean }>(); let inlineSize = 0;
  const assets = new Map<string, number>(); let lastAsset = 0; let newAssets: Array<[number, string]> = [];
  const assetName = (key: string, number: number): string => key.startsWith("data:") ? `wam-data:${run}:${number}` : key;
  const dropAsset = (key: string, number: number): void => { assets.delete(key); if (inline.delete(number)) inlineSize -= key.length; };
  const asset = (address: string, base: string, pinned = false): string | undefined => {
    let url: URL; try { url = new URL(address, base); } catch { return undefined; }
    if (url.protocol === "data:" && address.length <= DATA_LIMIT) return address;
    if (!/^(?:https?|data|blob):$/.test(url.protocol)) return undefined;
    const { hash } = url; url.hash = ""; const key = url.href; let number = assets.get(key);
    if (!number) {
      assets.set(key, number = lastAsset += 1); newAssets.push([number, assetName(key, number)]);
      if (url.protocol === "data:") { inline.set(number, { key, pinned }); inlineSize += key.length; if (inlineSize > DATA_KEPT) for (const [old, item] of inline) { if (inlineSize <= DATA_KEPT) break; if (!item.pinned && old !== number) dropAsset(item.key, old); } }
    } else if (pinned && inline.has(number)) inline.get(number)!.pinned = true;
    return `${mark}${number}${hash}`;
  };
  // 스타일의 주소를 바꾸고, 보는 기기가 아니라 원격 브라우저의 기준으로 정해지는 것을 고정한다.
  const cssText = (text: string, base: string, pinned = true): string => {
    let out = text;
    if (/url\(/i.test(out)) out = out.replace(/url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)"']*))\s*\)/gi, (whole, a?: string, b?: string, c?: string) => {
      const address = (a ?? b ?? c ?? "").replace(/\\([^\da-fA-F\n])/g, "$1").trim();
      if (!address || address.startsWith("#")) return whole;
      const found = asset(address, base, pinned); return found ? `url("${found.replace(/"/g, "%22")}")` : "url(\"data:,\")";
    });
    if (out.includes("color-scheme")) out = out.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/g, (_all, wanted: string) => (wanted === "dark") === dark ? "(min-width: 0px)" : "(max-width: 0px)")
      .replace(/(^|[;{\s])color-scheme\s*:\s*([^;}]+)/g, (whole, before: string, value: string) => /dark/.test(value) && /light/.test(value) ? `${before}color-scheme: ${dark ? "dark" : "light"}` : whole);
    // 화면에는 웹 컴포넌트의 코드가 없어 모두 정의되지 않은 것으로 보인다.
    return out.includes(":defined") ? out.replace(/:defined\b/g, ":not([wam-undefined])") : out;
  };

  // ── 스타일시트 ──
  // 규칙마다 글을 들고 있다가 바뀐 구간만 보낸다. 내용이 같은 스타일시트(그림자마다 되풀이되는 것)는 한 권(book)을 함께 쓴다.
  // 쓰는 곳이 없어진 책은 버리고(gone), 다시 쓰이면 새로 만든다.
  interface Book { id: number; texts: string[]; users: number; key: string; gone: boolean }
  // memo는 규칙마다 바꿔 둔 글이고, 통째로 읽은 스타일시트면 비어 있다. dirty면 다시 읽어야 한다. 그때도 memo에 남은 규칙은 그대로 쓴다.
  interface Held { book: Book; rules: CSSRule[]; memo: Map<CSSRule, string>; dirty: boolean }
  let lastBook = 0; const books = new Map<number, Book>(); const byText = new Map<string, Book>(); const sheets = new WeakMap<CSSStyleSheet, Held>();
  let newSheets: NonNullable<MirrorBatch["sheets"]> = [];
  const rulesOf = (sheet: CSSStyleSheet): CSSRuleList | null => { try { return sheet.cssRules; } catch { return null; } };
  // 다른 사이트의 스타일은 규칙을 읽을 수 없어 서버가 받아 온 글을 쓴다. 아직 없으면 청해 두고, 오면 그것을 쓰는 스타일시트를 다시 읽는다.
  const outsides = new Map<string, string | null>(); const wanted = new Set<string>(); const readers = new Map<string, Set<CSSStyleSheet>>(); let reading: CSSStyleSheet | null = null; const nested: string[] = [];
  const outside = (url: string): string => {
    if (!/^https?:/.test(url) || nested.includes(url) || nested.length > 5) return "";
    if (reading) { const list = readers.get(url) ?? new Set(); list.add(reading); readers.set(url, list); }
    if (!outsides.has(url)) { wanted.add(url); return ""; }
    nested.push(url); try { return sourceText(outsides.get(url) ?? "", url); } finally { nested.pop(); }
  };
  // 페이지도 아직 받지 못해 비어 있던 스타일을 다시 청한다. 다른 스타일시트가 불러오는 것은 늦게 온다.
  const again = (): void => { for (const [url, text] of outsides) if (text === null) { outsides.delete(url); wanted.add(url); } };
  // 불러온 스타일시트(@import)는 화면에서 쓸 수 없어 그 자리에 펼친다.
  const imported = (body: string, layer: string | null | undefined, supports: string | null | undefined, media: string, base: string): string => {
    let out = body; if (!out) return "";
    if (media.trim()) out = `@media ${cssText(media, base)} {\n${out}\n}`;
    if (supports) out = `@supports (${supports}) {\n${out}\n}`;
    return layer === null || layer === undefined ? out : `@layer ${layer} {\n${out}\n}`;
  };
  const ruleText = (rule: CSSRule, base: string): string => {
    if (!(rule instanceof CSSImportRule)) return cssText(rule.cssText, base);
    const inner = rule.styleSheet; const rules = inner && rulesOf(inner); let from = base; try { from = inner?.href ?? new URL(rule.href, base).href; } catch { return ""; }
    return imported(rules ? [...rules].map((item) => ruleText(item, from)).join("\n") : outside(from), rule.layerName, rule.supportsText, rule.media.mediaText, base);
  };
  const sourceText = (text: string, base: string): string => cssText(!/@import/i.test(text) ? text : text.replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import\s*(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^)"'\s;]+))\s*\)?([^;]*);/gi, (_all, a?: string, b?: string, c?: string, rest = "") => {
      const [, layer, name, supports, media] = /^\s*(?:(layer)(?:\(([^)]*)\))?(?=\s|$))?\s*(?:supports\((.*?)\)(?=\s|$))?\s*(.*)$/is.exec(rest)!;
      try { return imported(outside(new URL(a ?? b ?? c ?? "", base).href), layer ? name ?? "" : null, supports, media, base); } catch { return ""; }
    }), base);
  // 크롬은 var()가 든 줄임 속성 뒤에 낱개 속성이 오면 규칙을 글로 바꿀 때 값을 비운다. 그런 스타일시트는 원래 글을 쓴다.
  const broken = (text: string): boolean => /[;{]\s*(?!--)[\w-]+:\s*;/.test(text);
  const baseOf = (sheet: CSSStyleSheet): string => sheet.href ?? document.baseURI;
  const send = (book: Book, at: number, drop: number, rules: string[]): void => { newSheets.push([book.id, at, drop, rules]); };
  // 규칙을 글로 바꾼다. 규칙마다 읽을 수 없거나 글이 깨지면 통째로 한 글로 둔다.
  const read = (sheet: CSSStyleSheet, rules: CSSRule[] | null, memo?: Held["memo"]): { texts: string[]; memo: Held["memo"] } => {
    reading = sheet;
    try {
      if (!rules) return { texts: sheet.href ? [outside(sheet.href)] : [], memo: new Map() };
      const base = baseOf(sheet); let lost = false;
      const texts = rules.map((rule) => { const kept = memo?.get(rule); if (kept !== undefined) return kept; const text = ruleText(rule, base); lost ||= broken(text); return text; });
      const source = !lost ? "" : sheet.ownerNode?.textContent ? sourceText(sheet.ownerNode.textContent, base) : sheet.href ? outside(sheet.href) : "";
      return source ? { texts: [source], memo: new Map() } : { texts, memo: new Map(rules.map((rule, at) => [rule, texts[at]])) };
    } finally { reading = null; }
  };
  // 이 스타일시트의 번호. 처음 보거나 바뀌었으면 바뀐 규칙을 함께 보낸다.
  const sheetId = (sheet: CSSStyleSheet): number => {
    const list = rulesOf(sheet); const held = sheets.get(sheet);
    if (held && !held.dirty && !held.book.gone && (!list || held.rules.length === list.length && held.rules[0] === list[0] && held.rules[list.length - 1] === list[list.length - 1])) return held.book.id;
    // 버린 책의 글에는 이미 잊은 자원의 번호가 있을 수 있어 처음부터 다시 읽는다.
    const rules = list && [...list]; const { texts, memo } = read(sheet, rules, held?.book.gone ? undefined : held?.memo); const now = { rules: rules ?? [], memo, dirty: false };
    if (held && held.book.users === 1 && !held.book.gone) {
      const { book } = held; const before = book.texts; let from = 0; let tail = 0;
      while (from < before.length && from < texts.length && before[from] === texts[from]) from += 1;
      while (tail < before.length - from && tail < texts.length - from && before[before.length - 1 - tail] === texts[texts.length - 1 - tail]) tail += 1;
      const drop = before.length - from - tail; const added = texts.slice(from, texts.length - tail); if (byText.get(book.key) === book) byText.delete(book.key); book.texts = texts;
      if (drop || added.length) send(book, from, drop, added);
      sheets.set(sheet, { book, ...now }); return book.id;
    }
    if (held) held.book.users -= 1;
    const key = texts.join("\n"); const same = key.length > 200 ? byText.get(key) : undefined;
    const book: Book = same ?? { id: lastBook += 1, texts, users: 0, key, gone: false }; book.users += 1; if (!same) { books.set(book.id, book); byText.set(key, book); send(book, 0, 1e9, texts); }
    sheets.set(sheet, { book, ...now }); return book.id;
  };
  const cssOf = (el: Element): number => { const { sheet } = el as HTMLStyleElement; return sheet && !sheet.disabled ? sheetId(sheet) : 0; };
  const styled = new Map<Element, number>(); const adopted = new Map<Document | ShadowRoot, string>(); let newAdopted = new Map<number, number[]>();
  const rootId = (root: Document | ShadowRoot): number => root === document ? 0 : idOf(root);
  // 지금 쓰는 스타일시트와, 규칙을 견주던 자리
  let live: CSSStyleSheet[] = []; let sweepSheet = 0; let sweepRule = 0;
  const checkAdopted = (root: Document | ShadowRoot): void => {
    const list = (root.adoptedStyleSheets ?? []).filter((sheet) => !sheet.disabled).map((sheet) => { live.push(sheet); return sheetId(sheet); }); const key = list.join();
    if (key !== (adopted.get(root) ?? "")) { adopted.set(root, key); newAdopted.set(rootId(root), list); }
  };
  // 규칙을 제자리에서 고치거나 가운데를 바꾼 것은 신호도 없고 개수도 같다. 전체를 훑지 않고 살필 때마다 1ms만큼씩 돌아가며 견준다.
  const sweep = (): void => {
    const end = performance.now() + SWEEP_MS;
    for (let passed = 0; passed < live.length && performance.now() < end;) {
      const sheet = live[sweepSheet % live.length]; const held = sheets.get(sheet); const list = held && rulesOf(sheet); const base = baseOf(sheet); const stop = Math.min(sweepRule + 20, held?.rules.length ?? 0);
      if (held && list) for (; sweepRule < stop; sweepRule += 1) {
        const rule = held.rules[sweepRule]; const kept = held.memo.get(rule);
        if (list[sweepRule] !== rule || kept !== undefined && ruleText(rule, base) !== kept) { held.memo.delete(rule); held.dirty = true; }
      }
      if (!held || !list || sweepRule >= held.rules.length) { sweepSheet = (sweepSheet + 1) % live.length; sweepRule = 0; passed += 1; }
    }
  };
  // 쓰는 곳이 없는 책을 버린다. 페이지가 <style>을 계속 새로 만들어도 쌓이지 않게 한다.
  const dropBooks = (): void => {
    const used = new Set([...styled.values(), ...[...adopted.values()].flatMap((list) => list.split(",").map(Number))]);
    for (const [id, book] of books) if (!used.has(id)) { book.gone = true; books.delete(id); if (byText.get(book.key) === book) byText.delete(book.key); send(book, 0, 1e9, []); }
  };
  // 견주는 것을 먼저 해, 찾은 것이 이번에 함께 나가게 한다. 처음부터 읽을 때(quiet)는 견주지 않는다. 앞의 것을 받은 화면이 그 변화를 놓친다.
  const checkSheets = (quiet: boolean): void => {
    if (!quiet) sweep(); live = [];
    for (const [el, id] of styled) { if (!el.isConnected) { styled.delete(el); continue; } const { sheet } = el as HTMLStyleElement; if (sheet && !sheet.disabled) live.push(sheet); const now = cssOf(el); if (now !== id) { styled.set(el, now); dirtyStates.add(el); } }
    roots.forEach(checkAdopted); dropBooks();
  };

  // ── 요소 ──
  // 길어도 보내야 하는 속성인지. 보이는 모양이나 글을 정하는 것이다. 나머지 긴 것은 스크립트가 쓰는 자료다.
  const shows = (el: Element, name: string): boolean => !name.startsWith("data-") && (el.namespaceURI === SVG || el.namespaceURI === MATH || /^(?:style|class|id|value|title|alt|placeholder|src|background|label)$/.test(name));
  const attribute = (el: Element, name: string, value: string): string | undefined => {
    const lower = name.toLowerCase(); const tag = el.localName;
    if (lower.startsWith("on") || DROP.has(lower) || value.length > LONG && !shows(el, lower)) return undefined;
    if (lower === "href" || lower === "xlink:href") {
      if (value.startsWith("#") && tag !== "a" && tag !== "area") return value;
      // 누르는 것은 원격에서 한다. 주소는 보내지 않고, 링크처럼 보이게만 둔다.
      if (tag === "a" || tag === "area") return "about:invalid";
      return tag === "use" || tag === "image" || tag === "feImage" ? asset(value, document.baseURI) : undefined;
    }
    if (lower === "src") return tag === "input" ? asset(value, document.baseURI) : undefined;
    if (lower === "background") return asset(value, document.baseURI);
    if (lower === "data" && tag === "object") return undefined;
    // 보이지 않는 칸에는 로그인 확인값 같은 것이 들어 있다.
    if (lower === "value" && tag === "input" && /^(?:password|hidden)$/.test((el as HTMLInputElement).type)) return undefined;
    if (lower === "style" || lower === "media" || /url\(/i.test(value)) return cssText(value, document.baseURI, false);
    return value;
  };
  const attributes = (el: Element): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const { name, value } of el.attributes) { const text = attribute(el, name, value); if (text !== undefined) out[name] = text; }
    if (el.localName.includes("-") && !el.matches(":defined")) { waitingOnes.add(el); out["wam-undefined"] = ""; }
    return out;
  };
  const density = (img: HTMLImageElement, url: string): number => {
    const sets = [img.srcset, ...(img.parentElement?.localName === "picture" ? [...img.parentElement.querySelectorAll("source")].map((item) => item.srcset) : [])];
    for (const set of sets) for (const [, address, amount, unit] of set.matchAll(/(\S*[^,\s])(?:\s+([\d.]+)([wx]))?\s*(?:,|$)/g)) {
      let full = ""; try { full = new URL(address, document.baseURI).href; } catch { continue; }
      if (full === url && amount) return unit === "x" ? Number(amount) || 1 : img.naturalWidth ? Number(amount) / img.naturalWidth : 1;
    }
    return 1;
  };
  const HOLE_STYLE = ["display", "position", "top", "right", "bottom", "left", "margin", "float", "z-index", "vertical-align", "opacity", "visibility", "border-radius", "flex", "align-self", "justify-self", "grid-area", "transform", "object-fit", "pointer-events", "touch-action"];
  const holeStyle = (el: HTMLElement): string => {
    const style = getComputedStyle(el); const box = el.getBoundingClientRect(); const wide = el.offsetWidth ?? box.width; const tall = el.offsetHeight ?? box.height;
    return `${HOLE_STYLE.map((name) => `${name}:${style.getPropertyValue(name)}!important`).join(";")};box-sizing:border-box!important;padding:0!important;border:0!important;min-width:0!important;max-width:none!important;min-height:0!important;max-height:none!important;width:${wide}px!important;height:${tall}px!important`;
  };
  // 비밀번호 칸에서 화면이 마지막으로 만든 값과, 다른 까닭으로 바뀐 횟수. 값은 이 안에만 둔다.
  const secrets = new WeakMap<Element, { value: string; turn: number; byHand?: boolean }>(); let writing: { el: Element; until: number } | null = null;
  const secretTurn = (input: HTMLInputElement): number => {
    const held = secrets.get(input); if (!held) { secrets.set(input, { value: input.value, turn: 0 }); return 0; }
    // 화면이 보낸 글을 넣는 중이면 아직 견주지 않는다. 다른 화면에서 자판으로 쓰는 것(byHand)을 글자마다 세면 길이가 드러나므로, 비워지거나 칸을 떠날 때 한 번만 센다.
    if (held.value !== input.value && !(writing?.el === input && performance.now() < writing.until) && (!input.value || active() !== input || !held.byHand)) { held.byHand = false; held.value = input.value; held.turn += 1; }
    return held.turn;
  };
  const edits = new WeakMap<Element, number>(); const lastState = new WeakMap<Element, string>();
  const fieldState = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): MirrorState => {
    if (el.localName === "select") return { selected: [...(el as HTMLSelectElement).options].flatMap((item, at) => item.selected ? [at] : []) };
    const input = el as HTMLInputElement; const edit = edits.get(el) ?? 0;
    if (input.type === "checkbox" || input.type === "radio") return { checked: input.checked, ...(input.indeterminate ? { mixed: true } : {}) };
    // 비밀번호는 값도 길이도 보내지 않는다. 사이트가 비웠거나 스스로 채운 것은 바뀌었다는 것만 알린다.
    if (input.type === "password") return { secret: secretTurn(input), edit };
    return /^(?:file|image|hidden)$/.test(input.type) ? {} : { value: input.value, edit };
  };
  // 속성으로 나타나지 않는 것. withScroll은 처음 보낼 때만 읽는다.
  const stateOf = (el: Element, first: boolean): MirrorState => {
    const state: MirrorState = {}; const tag = el.localName;
    if (isField(el)) { Object.assign(state, fieldState(el)); lastState.set(el, JSON.stringify(state)); }
    if (tag === "style" || tag === "link") { state.css = cssOf(el); styled.set(el, state.css); }
    if (tag === "img") {
      const img = el as HTMLImageElement; images.add(el);
      const url = img.currentSrc || (img.getAttribute("src") ? img.src : ""); const source = url && !(img.complete && !img.naturalWidth && !/\.svg|svg\+xml/.test(url)) ? asset(url, document.baseURI) : undefined;
      if (source) state.image = [source, img.naturalWidth, img.naturalHeight, Math.round(density(img, url) * 1_000) / 1_000 || 1]; else state.image = ["", 0, 0, 1];
    }
    if (HOLES.has(tag) && el.namespaceURI !== SVG) state.hole = [tag === "canvas" || tag === "video" ? "live" : "frame", holeStyle(el as HTMLElement)];
    if (tag === "dialog") state.open = el.matches(":modal") ? "modal" : "";
    else if (el.hasAttribute("popover")) state.open = el.matches(":popover-open") ? "popover" : "";
    if (first && (el.scrollTop || el.scrollLeft) && el !== document.scrollingElement) state.scroll = [el.scrollLeft, el.scrollTop];
    return state;
  };
  const kidsOf = (parent: Node): MirrorNode[] => {
    const out: MirrorNode[] = [];
    for (let node = parent.firstChild; node; node = node.nextSibling) { const made = nodeOf(node); if (made !== null) out.push(made); }
    return out;
  };
  // 안을 따로 보내지 않는 요소
  const opaque = (el: Element): boolean => HOLES.has(el.localName) && el.namespaceURI !== SVG || BLANK.has(el.localName) && el.namespaceURI !== SVG || el.localName === "style" || el.localName === "textarea";
  const nodeOf = (node: Node): MirrorNode | null => {
    if (known(node)) return ids.get(node)!;
    if (node.nodeType === TEXT) { const id = idOf(node); sent.add(id); fresh.add(id); return [id, node.nodeValue ?? ""]; }
    return node.nodeType === ELEMENT ? elementOf(node as Element) : null;
  };
  const elementOf = (el: Element): MirrorElement | null => {
    const tag = el.localName; const isSvg = el.namespaceURI === SVG; const sheet = tag === "style" || tag === "link" && /\bstylesheet\b/i.test(el.getAttribute("rel") ?? "");
    if (BLANK.has(tag) && !isSvg && !sheet) {
      if (el.parentNode === document.head) return null;
      const id = idOf(el); sent.add(id); fresh.add(id); blanks.add(el); return { id, tag: blank };
    }
    if (tag === "script") return null;
    blanks.delete(el); if (tag.includes("-")) customs.add(el);
    if (nodes.size > nodeLimit) throw new Error("too many nodes");
    const id = idOf(el); sent.add(id); fresh.add(id); const attrs = attributes(el);
    if (HOLES.has(tag) && !isSvg) holes.add(el); if (isField(el)) fields.add(el);
    const kids = opaque(el) ? [] : kidsOf(el); const state = stateOf(el, true);
    const out: MirrorElement = { id, tag: sheet ? "style" : tag };
    if (isSvg) out.space = "svg"; else if (el.namespaceURI === MATH) out.space = "math";
    if (Object.keys(attrs).length) out.attrs = attrs;
    if (kids.length) out.kids = kids; if (Object.keys(state).length) out.state = state;
    if (el.shadowRoot) out.shadow = shadowOf(el.shadowRoot);
    return out;
  };
  const shadowOf = (root: ShadowRoot): NonNullable<MirrorElement["shadow"]> => { observe(root); const id = idOf(root); sent.add(id); fresh.add(id); return { id, kids: kidsOf(root) }; };

  // ── 바뀌는 것 지켜보기 ──
  const noted = (records: MutationRecord[]): void => {
    const removed = new Set<Node>();
    for (const { type, target, attributeName, removedNodes } of records) {
      if (type === "childList") { dirtyKids.add(target); for (const node of removedNodes) removed.add(node); if ((target as Element).localName === "style") dirtyStates.add(target as Element); }
      else if (type === "characterData") { dirtyTexts.add(target); if (target.parentElement?.localName === "style") dirtyStates.add(target.parentElement); }
      else if ((target as Element).localName === "link" && attributeName === "rel" && target.parentNode) { sent.delete(ids.get(target) ?? 0); dirtyKids.add(target.parentNode); }
      else { const el = target as Element; const names = dirtyAttrs.get(el) ?? new Set<string>(); names.add(attributeName!); dirtyAttrs.set(el, names); }
    }
    // 떼어 놓은 것은 더 지켜볼 수 없으므로 바로 잊는다. 고친 뒤 다시 붙이면 처음 보는 것처럼 통째로 보낸다. 자리만 옮긴 것은 이미 다시 붙어 있다.
    for (const node of removed) if (!node.isConnected) forget(node);
  };
  const observer = new MutationObserver((records) => { noted(records); wake?.(); });
  // 우리가 굴린 자리. 그 때문에 난 신호는 화면에 돌려보내지 않는다.
  const placed = new Map<Node, [number, number]>(); const scrolled = new Set<Element | Document>();
  const turns = new WeakMap<Element, number>(); const turn = (el: Element): void => { turns.set(el, (turns.get(el) ?? 0) + 1); };
  const heard = (event: Event): void => {
    const target = event.target as Element | Document;
    if (event.type === "scroll") {
      const [x, y] = target === document ? [window.scrollX, window.scrollY] : [(target as Element).scrollLeft, (target as Element).scrollTop]; const mine = placed.get(target);
      if (mine && Math.abs(mine[0] - x) < 2 && Math.abs(mine[1] - y) < 2) return;
      placed.delete(target); scrolled.add(target);
    } else if (holes.has(target as Element)) { turn(target as Element); lastTick = 0; }
    else if (event.type === "load" || event.type === "error") { if (images.has(target as Element)) dirtyStates.add(target as Element); else if ((target as Element).localName === "link") { lastTick = 0; again(); } else return; }
    else {
      lastTick = 0; const held = event.type === "input" && event.isTrusted ? secrets.get(target as Element) : undefined; if (held) held.byHand = true;
      if (target.nodeType === ELEMENT && isField(target as Element)) dirtyStates.add(target as Element);
    }
    wakeUp();
  };
  const HEARD = ["scroll", "load", "error", "input", "change", "focusin", "focusout", "toggle", "reset", "playing", "pause", "seeked", "loadeddata", "ended"];
  const observe = (root: Document | ShadowRoot): void => {
    if (roots.has(root)) return;
    roots.add(root); newRoots.add(root); observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
    for (const name of HEARD) root.addEventListener(name, heard, { capture: true, passive: true });
  };
  const unobserve = (root: Document | ShadowRoot): void => { roots.delete(root); newRoots.delete(root); adopted.delete(root); for (const name of HEARD) root.removeEventListener(name, heard, { capture: true }); };
  observe(document);

  // ── 모아 보내기 ──
  let sizeKey = ""; let focusKey = ""; let holeKey = ""; let tall = 0; let off: MirrorBatch["off"] = ""; let extra: MirrorBatch = {};
  const active = (): Element | null => { let at = document.activeElement; while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement; return at === document.body ? null : at; };
  // 아직 보내지 않은 요소면 null이다. 그 요소를 보내는 묶음에 함께 싣는다. 초점이 없다고 먼저 알리면 화면이 자판을 닫는다.
  const focusOf = (): [number, "field" | "rich" | ""] | null => {
    const at = active(); if (!at) return [0, ""]; if (!known(at)) return null;
    const el = at as HTMLElement; const type = (el as HTMLInputElement).type;
    const kind = el.isContentEditable || HOLES.has(el.localName) ? "rich" : el.localName === "textarea" || el.localName === "input" && !PICKERS.has(type) && !BUTTONS.has(type) ? "field" : "";
    return [ids.get(at)!, kind];
  };
  const checkFocus = (): void => { const focus = focusOf(); if (focus && focus.join() !== focusKey) { focusKey = focus.join(); extra.focus = focus; } };
  const isFixed = (el: Element): boolean => { for (let at: Element | null = el; at; at = at.parentElement ?? (at.getRootNode() as ShadowRoot).host ?? null) if (getComputedStyle(at).position === "fixed") return true; return false; };
  // ── 구멍이 바뀌고 있는지 ──
  // 바뀌지 않는 구멍은 화면이 한 장만 받는다. 캔버스는 작게 줄여 앞의 것과 견준다. 다른 사이트의 그림이 섞여 읽을 수 없으면 바뀌지 않는 것으로 본다.
  const looks = new WeakMap<Element, { print: string; blind: boolean; changedAt: number }>(); let sampling = false; let sampled = 0; const wasMoving = new WeakSet<Element>();
  let pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const print = (el: Element): string | null => {
    if (!pen) return null;
    try { pen.clearRect(0, 0, 32, 32); pen.drawImage(el as HTMLCanvasElement, 0, 0, 32, 32); return String.fromCharCode(...pen.getImageData(0, 0, 32, 32).data); }
    catch { pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true }); return null; }
  };
  // WebGL은 그린 바로 그 프레임에만 읽을 수 있다.
  const sample = (list: Element[]): void => {
    if (sampling || !list.length) return;
    sampling = true;
    requestAnimationFrame(() => {
      sampling = false;
      // 한 번에 세 개씩 돌아가며 본다.
      const from = sampled; sampled += 3; const some = list.length > 3 ? [0, 1, 2].map((step) => list[(from + step) % list.length]) : list;
      for (const el of some) {
        const before = looks.get(el); const { width, height } = el as HTMLCanvasElement; if (before?.blind || !width || !height) continue;
        const now = print(el); if (now === null) { looks.set(el, { print: "", blind: true, changedAt: -Infinity }); continue; }
        if (!before) looks.set(el, { print: now, blind: false, changedAt: -Infinity }); else if (before.print !== now) { before.print = now; before.changedAt = performance.now(); }
      }
    });
  };
  const isMoving = (el: Element): boolean => {
    if (el.localName === "video") { const video = el as HTMLVideoElement; return !video.paused && !video.ended && video.readyState > 2; }
    return performance.now() - (looks.get(el)?.changedAt ?? -Infinity) < MOVED_MS;
  };
  // 사건으로 알 수 없는 것을 가끔 살핀다.
  const tick = (quiet = false): void => {
    lastTick = performance.now(); checkSheets(quiet);
    const view = window.visualViewport; const size: [number, number, number, number] = [document.compatMode === "BackCompat" ? document.body?.clientWidth || innerWidth : document.documentElement.clientWidth || innerWidth, innerHeight, view?.scale ?? 1, innerWidth];
    if (size.join() !== sizeKey) { sizeKey = size.join(); extra.size = size; }
    for (const el of fields) { if (!el.isConnected) fields.delete(el); else if (JSON.stringify(fieldState(el as HTMLInputElement)) !== lastState.get(el)) dirtyStates.add(el); }
    // 늦게 등록된 웹 컴포넌트는 이미 보낸 요소에 그림자를 붙인다. 신호가 없어 그림자가 없던 것만 살핀다.
    for (const el of customs) {
      if (!el.isConnected || !waitingOnes.has(el) && el.shadowRoot && known(el.shadowRoot)) { customs.delete(el); continue; }
      if (!known(el)) continue;
      if (el.shadowRoot && !known(el.shadowRoot)) newHosts.add(el);
      if (waitingOnes.has(el) && el.matches(":defined")) { waitingOnes.delete(el); const names = dirtyAttrs.get(el) ?? new Set<string>(); names.add("wam-undefined"); dirtyAttrs.set(el, names); }
    }
    const height = document.scrollingElement?.scrollHeight ?? 0; const rolls = height > innerHeight * 1.5;
    let covered = false; const places: NonNullable<MirrorBatch["holes"]> = []; let count = 0; const shownBoards: Element[] = [];
    for (const el of holes) {
      if (!el.isConnected) { holes.delete(el); continue; }
      if (!known(el) || (count += 1) > 60) continue;
      const style = holeStyle(el as HTMLElement); if (lastState.get(el) !== style) { lastState.set(el, style); dirtyStates.add(el); }
      const box = el.getBoundingClientRect(); if (box.width < 2 || box.height < 2) continue;
      const seen = Math.max(0, Math.min(innerWidth, box.right) - Math.max(0, box.left)) * Math.max(0, Math.min(innerHeight, box.bottom) - Math.max(0, box.top));
      const moving = seen > 0 && isMoving(el); if (seen > 0 && el.localName === "canvas") shownBoards.push(el);
      // 멎으면 마지막 모습을 찍게 한다.
      if (wasMoving.has(el) !== moving) { if (moving) wasMoving.add(el); else { wasMoving.delete(el); turn(el); } }
      const fixed = isFixed(el); places.push([ids.get(el)!, Math.round(box.left), Math.round(box.top + (fixed ? 0 : scrollY)), Math.round(box.width), Math.round(box.height), fixed ? 1 : 0, moving ? 1 : 0, turns.get(el) ?? 0]);
      // 굴러가는 페이지의 큰 동영상은 지나가는 것이다. 그때마다 장면으로 바꾸면 굴리던 손이 끊긴다. 화면을 덮은 투명한 캔버스(꾸미기용)도 가린 것이 아니다.
      if (seen > innerWidth * innerHeight * 0.7 && (fixed || !rolls) && getComputedStyle(el).pointerEvents !== "none") covered = true;
    }
    sample(shownBoards);
    const key = JSON.stringify(places); if (key !== holeKey) { holeKey = key; extra.holes = places; }
    if ((off === "cover") !== covered) { off = covered ? "cover" : ""; extra.off = off; }
    if (Math.abs(height - tall) > tall * 0.01) { tall = height; extra.tall = tall; }
    checkFocus();
  };
  const take = (batch: MirrorBatch): string => {
    if (newSheets.length) batch.sheets = newSheets;
    if (newAdopted.size) batch.adopted = [...newAdopted];
    if (newAssets.length) batch.assets = newAssets;
    Object.assign(batch, extra);
    newSheets = []; newAdopted = new Map(); newAssets = []; extra = {}; fresh = new Set(); force = false; lastSent = performance.now();
    return JSON.stringify(batch);
  };
  const dirty = (): boolean => Boolean(dirtyKids.size || dirtyTexts.size || dirtyAttrs.size || dirtyStates.size || scrolled.size || newHosts.size || newSheets.length || newAdopted.size || newAssets.length || Object.keys(extra).length);
  const collect = (): string => {
    // 문서를 통째로 다시 썼으면 처음부터 보낸다.
    if (!known(document.documentElement)) return whole();
    const batch: MirrorBatch = {}; const kids: NonNullable<MirrorBatch["kids"]> = []; const written: NonNullable<MirrorBatch["texts"]> = []; const attrs: NonNullable<MirrorBatch["attrs"]> = []; const states: NonNullable<MirrorBatch["states"]> = [];
    // 요소가 바뀌면서 그림자가 붙었을 수도 있다.
    for (const el of [...dirtyKids, ...dirtyAttrs.keys()]) if ((el as Element).shadowRoot && !known((el as Element).shadowRoot!)) newHosts.add(el as Element);
    const shadows: NonNullable<MirrorBatch["shadows"]> = [];
    for (const el of newHosts) if (known(el) && el.isConnected && !fresh.has(ids.get(el)!) && !blanks.has(el) && !known(el.shadowRoot!)) shadows.push([ids.get(el)!, shadowOf(el.shadowRoot!)]);
    newHosts.clear();
    for (const parent of dirtyKids) {
      if (!known(parent) || !parent.isConnected || fresh.has(ids.get(parent)!) || parent.nodeType === ELEMENT && opaque(parent as Element)) continue;
      kids.push([ids.get(parent)!, kidsOf(parent)]);
    }
    for (const [el, names] of dirtyAttrs) {
      if (!known(el) || !el.isConnected || fresh.has(ids.get(el)!) || blanks.has(el)) continue;
      const out: Record<string, string | null> = {};
      for (const name of names) { const value = el.getAttribute(name); out[name] = value === null ? null : attribute(el, name, value) ?? null; }
      attrs.push([ids.get(el)!, out]);
      // 속성이 바뀌면 함께 바뀌는 상태
      if (el.localName === "img" || el.localName === "dialog" || names.has("popover") || isField(el)) dirtyStates.add(el);
    }
    for (const text of dirtyTexts) if (known(text) && text.isConnected && !fresh.has(ids.get(text)!)) written.push([ids.get(text)!, text.nodeValue ?? ""]);
    for (const el of dirtyStates) if (known(el) && el.isConnected && !fresh.has(ids.get(el)!)) states.push([ids.get(el)!, stateOf(el, false)]);
    for (const target of scrolled) { if (target === document) batch.scroll = [scrollX, scrollY]; else if (known(target) && target.isConnected) states.push([ids.get(target)!, { scroll: [(target as Element).scrollLeft, (target as Element).scrollTop] }]); }
    dirtyKids.clear(); dirtyTexts.clear(); dirtyAttrs.clear(); dirtyStates.clear(); scrolled.clear();
    // 새로 보낸 그림자 뿌리의 스타일도 이번에 함께 보낸다.
    newRoots.forEach(checkAdopted); newRoots.clear();
    if (shadows.length) batch.shadows = shadows; if (kids.length) batch.kids = kids; if (written.length) batch.texts = written; if (attrs.length) batch.attrs = attrs; if (states.length) batch.states = states;
    checkFocus(); return take(batch);
  };
  // 빠진 요소와 그 안의 것을 잊는다. 페이지 전체를 훑지 않고 빠진 것만 따라간다.
  const forget = (node: Node): void => {
    const id = ids.get(node); if (id !== undefined) { nodes.delete(id); sent.delete(id); }
    if (node instanceof ShadowRoot) unobserve(node);
    const inner = (node as Element).shadowRoot; if (inner) forget(inner);
    for (let child = node.firstChild; child; child = child.nextSibling) forget(child);
  };
  // 지금 모습 전체. 번호는 그대로라 이미 보고 있는 화면은 이어서 쓴다. 바뀐 것은 앞에서 모두 모았어야 한다(full).
  const whole = (): string => {
    sent.clear(); fresh = new Set(); for (const el of [...holes, ...fields]) if (!el.isConnected) { holes.delete(el); fields.delete(el); }
    dirtyKids.clear(); dirtyTexts.clear(); dirtyAttrs.clear(); dirtyStates.clear(); scrolled.clear(); newHosts.clear(); adopted.clear(); styled.clear();
    const root = elementOf(document.documentElement)!;
    for (const [id, node] of nodes) if (!node.isConnected) nodes.delete(id);
    sizeKey = focusKey = holeKey = ""; tall = 0; tick(true);
    newSheets = []; for (const book of books.values()) send(book, 0, 1e9, book.texts); newAssets = []; extra.off = off;
    // 자원은 지금 모습에 나오는 것만 싣고, 나오지 않는 것은 잊는다. 다시 나오면 새 번호를 받는다.
    const text = take({ full: root, run, quirks: document.compatMode === "BackCompat", scroll: [scrollX, scrollY] });
    const used = new Set([...text.matchAll(new RegExp(`${mark}(\\d+)`, "g"))].map(([, number]) => Number(number))); const named: Array<[number, string]> = [];
    for (const [key, number] of assets) if (used.has(number)) named.push([number, assetName(key, number)]); else dropAsset(key, number);
    return `{"assets":${JSON.stringify(named)},${text.slice(1)}`;
  };
  // 이미 보고 있는 화면이 밀린 것을 잃지 않게, 그것부터 모은 뒤 전체를 읽는다. 한 번에 이어서 하므로 그사이 페이지가 바뀌지 않는다.
  const full = (catchUp: boolean): [string | null, string] => {
    noted(observer.takeRecords()); if (catchUp) tick();
    return [catchUp && dirty() ? collect() : null, whole()];
  };

  // ── 화면에서 온 조작 ──
  const elementAt = (node: number): Element | null => { const found = nodes.get(node); return found?.nodeType === ELEMENT && found.isConnected ? found as Element : null; };
  const under = (x: number, y: number): Element | null => { let at = document.elementFromPoint(x, y); while (at?.shadowRoot) { const inner = at.shadowRoot.elementFromPoint(x, y); if (!inner || inner === at) break; at = inner; } return at; };
  const holds = (el: Element, hit: Element | null): boolean => { for (let at: Node | null = hit; at; at = at.parentNode ?? (at as ShadowRoot).host ?? null) if (at === el) return true; return false; };
  const write = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value); };
  const notify = (el: Element): void => { for (const name of ["input", "change"]) el.dispatchEvent(new Event(name, { bubbles: true, composed: name === "input" })); };

  const kept: object[] = []; const keep = (made: object): void => { kept.push(made); if (kept.length > 50) kept.shift(); };

  home.__wamMirror = {
    full, poke: wakeUp,
    async next(wait) {
      const end = performance.now() + wait;
      for (;;) {
        if (stopped) return null;
        const now = performance.now(); if (now - lastTick >= TICK_MS) tick();
        if (dirty()) break;
        if (force) { force = false; return null; }
        if (now >= end) return null;
        await new Promise<void>((resolve) => { const timer = setTimeout(resolve, Math.max(10, Math.min(TICK_MS, end - now))); wake = () => { clearTimeout(timer); resolve(); }; }); wake = null;
      }
      // 손대지 않는데 저절로 바뀌는 것(움직이는 광고)은 드문드문 모아 보낸다. 장면으로 보이는 동안(cover)에는 더 드물게 보낸다.
      const rest = lastSent + (off === "cover" ? COVERED_GAP_MS : performance.now() - usedAt < USED_MS ? gap : IDLE_GAP_MS) - performance.now(); if (rest > 0) await new Promise((resolve) => setTimeout(resolve, rest));
      return collect();
    },
    missing: () => { const out = [...wanted]; wanted.clear(); return out; },
    given(url, text) {
      outsides.set(url, text); for (const sheet of readers.get(url) ?? []) { const held = sheets.get(sheet); if (held) { held.memo.clear(); held.dirty = true; } }
      if (text !== null) readers.delete(url); lastTick = 0; wakeUp();
    },
    locate({ node, rect, fx, fy }, reach) {
      usedAt = performance.now();
      const el = elementAt(node); if (!el) return null;
      const box = (): DOMRect => { const all = [...el.getClientRects()]; return all[rect] ?? all[0] ?? el.getBoundingClientRect(); };
      const at = (x: number, y: number): { x: number; y: number } => { const now = box(); return { x: now.left + now.width * x, y: now.top + now.height * y }; };
      const inside = ({ x, y }: { x: number; y: number }): boolean => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
      let spot = at(fx, fy);
      if (reach) {
        if (!inside(spot)) { el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); placed.set(document, [scrollX, scrollY]); spot = at(fx, fy); }
        // 글꼴이 달라 배치가 조금 다를 수 있다. 다른 것이 눌릴 자리면 같은 요소의 다른 자리를 찾는다.
        if (!holds(el, under(spot.x, spot.y))) for (const [x, y] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.2], [0.5, 0.8]]) { const other = at(x, y); if (inside(other) && holds(el, under(other.x, other.y))) { spot = other; break; } }
      }
      // 크롬은 누르는 자리도 휠처럼 페이지의 단위로 받는다. 줄어 보이는 페이지라도 배율을 곱하지 않는다.
      const view = window.visualViewport; return { x: spot.x - (view?.offsetLeft ?? 0), y: spot.y - (view?.offsetTop ?? 0), top: scrollY };
    },
    visible(list) {
      const spots = list.flatMap((id) => {
        const el = elementAt(id); if (!el) return [];
        const box = el.getBoundingClientRect(); const left = Math.max(0, box.left); const top = Math.max(0, box.top); const right = Math.min(innerWidth, box.right); const bottom = Math.min(innerHeight, box.bottom);
        return right - left > 2 && bottom - top > 2 ? [{ id, box, left, top, right, bottom }] : [];
      });
      if (!spots.length) return null;
      const x = Math.floor(Math.min(...spots.map((spot) => spot.left))); const y = Math.floor(Math.min(...spots.map((spot) => spot.top))); const view = window.visualViewport;
      return { x: x - (view?.offsetLeft ?? 0), y: y - (view?.offsetTop ?? 0), width: Math.ceil(Math.max(...spots.map((spot) => spot.right))) - x, height: Math.ceil(Math.max(...spots.map((spot) => spot.bottom))) - y, holes: spots.map(({ id, box }) => [id, x - box.left, y - box.top]) };
    },
    // 화면이 먼저 바꿔 보인 켜짐·고름을 실제 값으로 맞춘다.
    report(node) { const el = elementAt(node); if (!el) return; const field = isField(el) ? el : el.closest("label")?.control; if (!field) return;
      dirtyStates.add(field); wakeUp();
      // 라디오는 화면이 같은 묶음의 다른 것을 저절로 껐으므로 묶음을 모두 맞춘다.
      const { type, name, form } = field as HTMLInputElement; if (type === "radio" && name) for (const other of fields) if ((other as HTMLInputElement).type === "radio" && (other as HTMLInputElement).name === name && (other as HTMLInputElement).form === form) dirtyStates.add(other);
    },
    // 고칠 곳을 골라 두고 넣을 글을 준다. 값이 화면이 알던 것과 다르면 전체를 바꾼다. enter면 글 대신 Enter를 누를 자리만 잡는다.
    edit(node, start, end, text, value, enter) {
      usedAt = performance.now();
      const el = elementAt(node) as HTMLInputElement | null; if (!el || !isField(el) || el.readOnly || el.disabled) return null;
      writing = { el, until: performance.now() + HOLD_MS }; if (active() !== el) el.focus({ preventScroll: true });
      const before = el.value; if (before === value) return null;
      const fits = before.slice(0, start) + text + before.slice(end) === value;
      // 보낸 뒤 사이트가 비운 칸(채팅)에 이어서 쓴 것이면 새로 쓴 것만 넣는다.
      const emptied = !before && start > 0 && start === end;
      if ((fits || emptied) && !NO_CARET.has(el.type)) { el.setSelectionRange(emptied ? 0 : start, emptied ? 0 : end); return { text }; }
      if (enter) return { text };
      el.select(); return { text: value };
    },
    // 여기까지 넣었다고 적는다. 화면은 자기가 보낸 것이 모두 들어간 뒤의 값만 받아들인다.
    edited(node, edit) {
      writing = null; const el = elementAt(node); if (!el || !isField(el)) return;
      const held = secrets.get(el); if (held) { held.value = el.value; held.byHand = false; }
      edits.set(el, edit); dirtyStates.add(el); wakeUp();
    },
    choose(node, value) {
      usedAt = performance.now();
      const el = elementAt(node); if (!el || !isField(el) || el.disabled || (el as HTMLInputElement).readOnly) return false;
      el.focus({ preventScroll: true });
      if (el.localName === "select") { const wanted = new Set(value as number[]); [...(el as HTMLSelectElement).options].forEach((item, at) => { item.selected = wanted.has(at); }); } else write(el as HTMLInputElement, String(value));
      notify(el); dirtyStates.add(el); wakeUp(); return true;
    },
    scroll(node, x, y, anchor) {
      usedAt = performance.now();
      const el = node ? elementAt(node) : null; if (node && !el) return scrollY;
      const target: Node = el ?? document; if (el) el.scrollTo({ left: x, top: y, behavior: "instant" }); else window.scrollTo({ left: x, top: y, behavior: "instant" });
      // 글꼴이 달라 높이가 어긋나면, 화면에 보이던 요소가 같은 자리에 오게 맞춘다. 맨 위로 올린 것은 그대로 맨 위에 둔다.
      const seen = !el && anchor && y > 0 ? elementAt(anchor[0]) : null; const apart = seen ? seen.getBoundingClientRect().top - anchor![1] : 0;
      if (seen && Math.abs(apart) > 2 && Math.abs(apart) < innerHeight * 3 && !isFixed(seen)) window.scrollBy({ top: apart, behavior: "instant" });
      placed.set(target, el ? [el.scrollLeft, el.scrollTop] : [scrollX, scrollY]); lastTick = 0; wake?.(); return scrollY;
    },
    async read(url) {
      if (url.startsWith("wam-data:")) {
        const [, whose, number] = url.split(":"); const found = whose === run ? inline.get(Number(number))?.key : undefined; if (!found) return null;
        const at = found.indexOf(","); const body = found.slice(at + 1); return /;\s*base64\s*$/i.test(found.slice(0, at)) ? decodeURIComponent(body).replace(/\s+/g, "") : btoa(unescape(body));
      }
      const blob = await fetch(url).then((reply) => reply.blob()).catch(() => null); if (!blob || blob.size > 20_000_000) return null;
      return new Promise((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, "")); reader.onerror = () => resolve(null); reader.readAsDataURL(blob); });
    },
    // 페이지가 아직 받지 않은 그림이나 글꼴을 이 페이지의 규칙대로 받는다. 서버가 꺼내 갈 때까지 들고 있는다.
    async load(url) {
      const image = async (): Promise<void> => { const made = new Image(); keep(made); await new Promise<void>((resolve, reject) => { made.onload = () => resolve(); made.onerror = () => reject(new Error("image")); made.src = url; }); };
      const font = async (): Promise<void> => { const made = new FontFace("wam", `url(${JSON.stringify(url)})`); keep(made); await made.load(); };
      const ways = /\.(?:woff2?|ttf|otf)(?:[?#]|$)/i.test(url) ? [font, image] : [image, font];
      await Promise.race([ways[0]().catch(ways[1]).catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 15_000); })]);
    },
    stop() { stopped = true; observer.disconnect(); roots.forEach(unobserve); wake?.(); delete home.__wamMirror; },
  };
}
