// 원격 페이지의 구조를 WAM과 같은 출처의 틀에 그릴 때 무엇을 받아들일지 정한다(#376).
// 요청은 보안 정책이 막는다. 여기에 없는 태그와, 브라우저가 뜻을 아는데 목록에 없는 속성은 만들지 않는다.
const HTML = new Set(("html head body style address article aside footer header h1 h2 h3 h4 h5 h6 hgroup main nav section search blockquote dd div dl dt figcaption figure hr li menu ol p pre ul "
  + "a abbr b bdi bdo br cite code data dfn em i kbd mark q rp rt ruby s samp small span strong sub sup time u var wbr img picture map area del ins caption col colgroup table tbody td tfoot th thead tr "
  + "button datalist fieldset form input label legend meter optgroup option output progress select selectedcontent textarea details summary dialog slot "
  + "acronym big center dir font marquee nobr strike tt xmp listing plaintext rb rtc frameset noframes").split(" "));
const SVG = /^(?:svg|g|defs|symbol|use|image|path|rect|circle|ellipse|line|polyline|polygon|text|tspan|textPath|title|desc|a|marker|mask|clipPath|pattern|linearGradient|radialGradient|stop|filter|fe\w+|animate|animateTransform|animateMotion|mpath|set|foreignObject|switch|style|view)$/;
const MATH = /^(?:math|m[a-z]+|semantics|annotation|annotation-xml|none)$/;
// 모양과 읽는 데 쓰는 속성
const PLAIN = new Set(("id title lang dir hidden tabindex draggable style align alt autocapitalize bgcolor border cellpadding cellspacing ch choff checked clear color cols colspan compact controls coords datetime disabled enterkeyhint face frame headers height high hspace inert "
  + "inputmode label link alink vlink text loop low max maxlength media min minlength multiple name noshade nowrap open optimum part pattern placeholder popover readonly rel required reversed role rows rowspan rules scope selected shape size slot span spellcheck start step "
  + "summary target translate type valign value vspace width wrap scrollamount scrolldelay behavior direction abbr axis").split(" "));
const ADDRESSES = new Set(["href", "xlink:href", "src", "background"]);

// 틀 안의 문서가 부를 수 있는 곳. 그림과 글꼴은 이 채팅의 자원 주소에서만 받는다.
export const pagePolicy = (assets: string): string => `default-src 'none'; img-src ${assets} data: blob:; font-src ${assets} data:; style-src 'unsafe-inline'; base-uri 'none'`;

// 그려도 되는 태그인지. 브라우저가 모르는 태그와 웹 컴포넌트는 아무 일도 하지 않으므로 그대로 둔다.
export function safeTag(page: Document, tag: string, space?: "svg" | "math"): boolean {
  if (space) return (space === "svg" ? SVG : MATH).test(tag);
  if (HTML.has(tag) || tag.includes("-")) return true;
  try { return Object.prototype.toString.call(page.createElement(tag)) === "[object HTMLUnknownElement]"; } catch { return false; }
}

const known = new Map<string, Set<string>>();
// 브라우저가 이 요소에서 뜻을 아는 이름들. 사이트가 지어낸 속성(html[dark])과 가려내는 데 쓴다.
function meanings(el: Element): Set<string> {
  let names = known.get(el.localName);
  if (!names) { names = new Set(); for (const name in el) names.add(name.toLowerCase()); known.set(el.localName, names); }
  return names;
}

// 붙여도 되는 속성인지. value는 자원의 주소를 이미 바꾼 값이다.
export function safeAttribute(el: Element, name: string, value: string, assets: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith("on")) return false;
  if (ADDRESSES.has(lower)) return value.startsWith(assets) || /^(?:#|data:|about:invalid$)/.test(value);
  // 움직이는 SVG가 주소를 바꾸지 못하게 한다.
  if (lower === "attributename") return !/href|src|^on/i.test(value);
  return el.namespaceURI !== "http://www.w3.org/1999/xhtml" || PLAIN.has(lower) || !meanings(el).has(lower);
}
