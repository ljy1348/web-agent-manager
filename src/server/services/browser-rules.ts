import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { siteOf as siteOfHost } from "../../client/public/browser-extension/rules.js";
import { TextError } from "../core/text-error";

// 돈이 나가는 단추로 볼 글자. 삭제나 전송은 묻지 않기로 했다(#346). 내역 보기나 결제 수단 고르기는 뺀다.
const PAYMENT_LABEL = /(?:결제|구매|주문(?!서|자|\s*[/·])|송금|(?<!아)이체|납부|출금|(?<!고속|급속|무선)충전(?![기식용]|\s*케이블)|후원|기부(?![가-힣]*니)|입찰|매수|매도|환전|決済|購入|注文|支払い?|送金|振込|购买|支付|付款|下单|提交订单|结算|转账)(?!\s*(?:내역|목록|기록|조회|상세|방법|수단|안내|가이드|문의|후기|현황|관리|번호|취소|해지|履歴|方法|记录|历史|方式))|페이(?![가-힣])|\b(?:pay|buy|purchase|checkout|donate|withdraw|top.?up|(?:place|submit|complete|confirm|make|send|process|authorize)\s+(?:an?\s+|your\s+|the\s+|my\s+)?(?:payment|order|bid)|order\s+now|(?:send|transfer)\s+(?:money|funds))\b(?!\s+(?:history|methods?|options?))/gi;

// 페이지 안에서 실행해, 값을 가려야 하는 입력칸의 종류를 본다. card는 카드 정보, secret은 비밀번호와 인증번호다. followLabel이면 이름표를 골랐을 때 그 칸을 본다.
export function fieldKind(element: Element, followLabel?: boolean): "card" | "secret" | "" {
  const input = (followLabel && (element as HTMLLabelElement).control || element) as HTMLInputElement;
  if (["checkbox", "radio", "submit", "button", "reset", "image"].includes(input.type)) return "";
  const hints = [input.name, input.id, input.getAttribute("autocomplete"), input.getAttribute("aria-label"), input.placeholder].filter(Boolean).join(" ");
  // 이름표에는 `비밀번호를 찾을 이메일`처럼 다른 칸의 설명에도 같은 말이 적히므로, 뒤에 그 칸에 적는 것이 아닌 일이 붙은 것은 뺀다. 이름표가 감싼 단추의 글도 뺀다.
  const said = (node: Node): string => node.nodeType === 3 ? node.textContent ?? "" : /^button$/i.test(node.nodeName) ? " " : [...node.childNodes].map(said).join("");
  const labels = [...input.labels ?? []].map((label) => said(label).replace(/\s+/g, " ").trim().slice(0, 80)
    .replace(/(?:비밀번호|암호|인증\s*(?:번호|코드)|카드\s*번호)\s*[를을가는은이로와]?\s*(?:찾|재설정|변경|분실|잊|힌트|없이|받|발송|전송|보내|확인용|확인할)|(?:forgot|reset)\s*(?:your\s*)?password|password\s*(?:reset|hint|recovery)|tokens|(?:token|key)\s*name|one-time\s*(?:donation|payment|purchase|gift|amount|price|fee|charge)/gi, " "));
  const has = (pattern: RegExp): boolean => [hints, ...labels].some((text) => pattern.test(text));
  if (has(/cvc|cvv|\bcc-|card.?(?:num|no(?![a-z])|expir)|카드\s*번호|(?<!여권\s*|쿠폰\s*|면허\s*)유효\s*기간/i) || labels.some((label) => /^expir(?:y|ation)\b/i.test(label))) return "card";
  return input.type === "password" || has(/passw|pwd|passcode|otp|one-time|\bpin\b|secret|token|api.?key|(?:security|verification)\s*code|비밀번호|암호(?!화)|보안\s*코드|인증\s*(?:번호|코드)|주민(?:등록)?\s*번호/i) ? "secret" : "";
}

// 비교할 호스트 이름. 같은 곳을 가리키는 다른 표기(끝의 점, IPv4를 담은 IPv6)를 하나로 맞춘다(#303).
export function hostOf(url: string): string {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return ""; }
  const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(host);
  if (!mapped) return host;
  const [high, low] = mapped.slice(1).map((part) => Number.parseInt(part, 16));
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

// 같은 사이트로 볼 이름. mail.example.com과 www.example.com은 로그인을 함께 쓰므로 하나로 본다. 확장 프로그램과 같은 규칙을 쓴다(#290).
export function siteOf(url: string): string { return siteOfHost(hostOf(url)); }

// 저장해 둔 사이트 가운데 이 사이트를 가리키는 것이 있는지. 예전에는 github.io처럼 넓게 저장했으므로 그 아래도 함께 본다.
export function includesSite(saved: readonly string[], site: string): boolean {
  return saved.some((item) => site === item || site.endsWith(`.${item}`));
}

// 이 컴퓨터에서 띄운 개발 화면인지 본다.
export function isLocalPage(url: string): boolean {
  return /^(?:localhost|.+\.localhost|127(?:\.\d+){3}|\[::1\])$/.test(hostOf(url));
}

// 클라우드 서버의 인증 정보를 내주는 주소인지 본다. 링크 로컬 밖에 있는 Alibaba, Oracle, Azure, GCP의 주소도 넣었다(#278).
export function isMetadataPage(url: string): boolean {
  return /^(?:169\.254(?:\.\d+){2}|100\.100\.100\.200|192\.0\.0\.192|168\.63\.129\.16|\[fe[89ab][\da-f]:.*\]|\[fd00:ec2::254\]|\[fd20:ce::254\]|metadata\.google\.internal|metadata\.goog)$/.test(hostOf(url));
}

// 이름에 든, 돈이 나가는 말. 비어 있으면 결제가 아니다.
export function paymentWords(labels: readonly string[]): string[] {
  return [...new Set(labels.flatMap((label) => label.match(PAYMENT_LABEL) ?? []).map((word) => word.toLowerCase()))].sort();
}

// 단추 앞에서 모은 글 조각. shown은 화면에 보이는 글인지다. 수량을 적는 칸의 값은 FIELD로, 금액을 적는 칸의 값은 MONEY로 시작한다.
export interface PressText { text: string; shown: boolean }
export const FIELD = "\u2060";
export const MONEY = "\u2061";

// key는 같은 숫자인지 볼 때 쓰는 값과 앞에 적힌 글이다.
interface Figure { value: string; at: number; end: number; money: boolean; key: string }

// 글에 적힌 금액과 수량을 적힌 순서대로 준다. 통화나 수량 표시가 붙었거나 세 자리가 넘는 숫자다. 남은 시간과 보는 사람 수처럼 저절로 바뀌는 숫자는 뺀다.
export function figuresIn(input: string): Figure[] {
  // 시계는 뒤에 오는 글자를 단위로 잘못 읽을 수 있어 먼저 지운다. 자리는 그대로 둔다.
  const text = input.replace(/(?<![\d,.])\d{1,2}(?:\s?:\s?\d{2})+(?![\d,])/g, (clock) => "~".repeat(clock.length));
  const figures: Figure[] = [];
  for (const found of text.matchAll(/([₩￦$€£¥￥₹\u2060\u2061]\s?|\b[A-Z]{3}\s?)?(\d+(?:[,.]\d+)*(?:\s?[만천억]+\s?\d+(?:,\d+)*)*)(?=(.{0,10}))/gs)) {
    const [whole, mark = "", number, after] = found;
    const large = /[만천억]/.test(number);
    const unit = /^\s?(?:[만천억]*\s?원|달러|円|元|[€₩$](?!\d)|(?:USD|KRW|EUR|GBP|JPY|CNY)\b)/i.exec(after)?.[0] ?? "";
    const counted = /^(?:[만천억개매장박인병권석]|\s[개매장박인병권석](?![가-힣])|\s?ea\b)/i.test(after);
    if (!mark && !unit && !large) {
      if (/^(?:명(?![세품])|회(?!원)|人(?!民)|名|\s?(?:people|viewers?)\b|(?:개|석|자리|장)\s*남)/i.test(after)) continue;
      if (!counted && /^\d{1,3}(?:\.\d+)?$/.test(number) && /^\s?(?:초(?![과특])|분(?![할납])|시간|秒|分(?!期)|時|时|(?:m?s|h|m|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|left)\b)/i.test(after)) continue;
      if (!counted && number.replace(/\D/g, "").length <= 2) continue;
    }
    const digits = found.index + whole.length - number.length; const field = mark.startsWith(FIELD) || mark.startsWith(MONEY);
    const at = digits - (field ? 0 : mark.length);
    const before = text.slice(Math.max(0, at - 40), at); const value = number.replace(/\s/g, "") + (/^\s?([만천억])/.exec(after)?.[1] ?? "");
    figures.push({
      value, at, end: digits + number.length + unit.length,
      // 앞에 적힌 글에서 저절로 바뀔 수 있는 숫자는 뺀다.
      key: `${value} ${before.replace(/[\d,.:~\s\u2060\u2061]/g, "").slice(-12)}`,
      money: Boolean(unit) || large || /[₩￦$€£¥￥₹]|USD|KRW|EUR|GBP|JPY|CNY|HKD|TWD|SGD|AUD|CAD|CHF|THB|VND|INR/.test(mark) || /\d,\d{3}/.test(number)
        || mark.startsWith(MONEY) || field && /[₩￦$€£¥￥₹]\s*$/.test(text.slice(Math.max(0, at - 3), at)),
    });
  }
  return figures;
}

// 카드에 적을 금액의 수(가까운 것과 합계로 보이는 것 각각)와 단추 가까이로 볼 글자 수
const SHOWN_AMOUNTS = 6;
const NEAR = 300;
export const TOTAL = /총|합계|결제\s*(?:예정\s*)?금액|\btotal|合計|支払い?\s*金額|合计|总|应付/i;

// 글의 끝을 size자까지 준다. 자른 자리가 낱말이나 숫자 가운데면 `12개`가 `2개`로 보이지 않게 그 조각을 버린다.
const tail = (text: string, size: number): string => text.length > size && /\S/.test(text.at(-size - 1)!) ? text.slice(-size).replace(/^(?:\S+\s+|[\d,.]+)/, "") : text.slice(-size);

// 결제 단추 앞에서 읽은 것. card는 승인 카드에 적을 글, seen은 그 글에 든 숫자, near는 단추 가까이의 모든 숫자, shown과 all은 화면에 보이는 숫자와 가려진 것까지 더한 모든 숫자, around는 숫자를 뺀 가까운 글이다.
export interface Payment { card: string; seen: string[]; near: string[]; shown: string[]; all: string[]; around: string }

// 승인 카드에 보일 글과, 누르기 직전에 견줄 값을 함께 만든다.
export function readPayment(pieces: readonly PressText[]): Payment {
  // visibleAt[i]는 text의 i번째 글자 앞에 있는 보이는 글자의 수다.
  let text = ""; let visibleText = ""; let spaced = true; const visibleAt = [0];
  for (const piece of pieces) {
    const collapsed = piece.text.replace(/\s+/g, " "); const said: string = spaced ? collapsed.trimStart() : collapsed;
    text += said; if (said) spaced = said.endsWith(" "); if (piece.shown) visibleText += said;
    for (let index = 0; index < said.length; index += 1) visibleAt.push(visibleAt.at(-1)! + (piece.shown ? 1 : 0));
  }
  const visible = (from: number, to = text.length): string => visibleText.slice(visibleAt[from], visibleAt[to]).replace(/[\u2060\u2061]/g, "").replace(/\s+/g, " ").trim();
  const figures = figuresIn(text); const shown = figures.filter((item) => visibleAt[item.at + 1] > visibleAt[item.at]);
  // 이름은 앞 금액과 이 금액 사이에 보이는 글이다. 이름표처럼 같은 글이 두 번 읽힌 금액은 하나만 센다.
  const amounts: Array<Figure & { label: string; card: string }> = []; let after = 0;
  for (const item of shown) {
    if (!item.money) continue;
    const said = visible(after, item.end); const name = said.slice(0, said.length - visible(item.at, item.end).length); const label = name.slice(-40).trim();
    const last = amounts.at(-1); const named = { ...item, label, card: `${tail(name, TOTAL.test(label) ? 40 : 20)}${said.slice(name.length)}`.trim() }; after = item.end;
    if (last?.value !== item.value || !last.label.endsWith(named.label) && !named.label.endsWith(last.label)) amounts.push(named); else if (named.label.length > last.label.length) amounts[amounts.length - 1] = named;
  }
  // 단추에 가까운 금액에, 그보다 멀지만 합계로 보이는 금액을 더한다. 어느 것이 합계인지 고르지 않으므로 잘못 봐도 빠지는 금액은 없다.
  const chosen = [...amounts.slice(0, -SHOWN_AMOUNTS).filter((item) => TOTAL.test(item.label)).slice(-SHOWN_AMOUNTS), ...amounts.slice(-SHOWN_AMOUNTS)];
  // 단추 가까이의 보이는 글 100자. 그보다 앞의 금액은 이름과 함께 따로 적는다.
  let from = text.length; while (from > 0 && visibleAt[text.length] - visibleAt[from] < 100) from -= 1;
  from = figures.find((item) => item.at < from && item.end > from)?.at ?? from;
  const far = chosen.filter((item) => item.at < from);
  const keys = (items: Figure[]): string[] => items.map((item) => item.key);
  return {
    card: [far.map((item) => item.card).join(" · "), visible(from)].filter(Boolean).join(" … "),
    seen: keys([...far, ...shown.filter((item) => item.at >= from)]), near: keys(figures.filter((item) => item.at >= text.length - NEAR)), shown: keys(shown), all: keys(figures),
    around: text.replace(/[\d,.:\s]+/g, "").slice(-NEAR),
  };
}

// 허용한 결제와 지금 누를 결제가 같은지 본다. 사용자가 카드에서 본 숫자가 지금도 화면에 있고, 단추 가까이의 숫자와 글이 그대로면 같다.
// 가까운 숫자는 가려진 것도 센다. 단추 위로 마우스가 가면서 나타나거나 숨은 글을 달라진 것으로 보지 않게 한다.
export function samePayment(granted: Payment, now: Payment): boolean {
  const within = (some: string[], all: string[]): boolean => {
    const left = [...all];
    return some.every((item) => { const index = left.indexOf(item); if (index >= 0) left.splice(index, 1); return index >= 0; });
  };
  return granted.around === now.around && within(granted.seen, now.shown) && within(granted.near, now.all);
}

// 주소창과 에이전트가 준 주소를 정리한다. 파일과 브라우저 내부 주소, WAM 자신은 열지 않는다.
export function normalizeBrowserUrl(input: unknown, ownUrls: readonly string[]): string {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text || text.length > 4_000) throw new TextError("주소를 입력해 주세요.");
  const local = /^(?:localhost|127\.|\[::1\]|[\w-]+\.localhost)/i.test(text);
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:(?!\d)/i.test(text) ? text : `${local ? "http" : "https"}://${text}`); } catch { throw new TextError("주소가 올바르지 않습니다."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new TextError("http와 https 주소만 열 수 있습니다.");
  if (isOwnPage(url.href, ownUrls)) throw new TextError("WAM 자신의 화면은 이 브라우저에서 열 수 없습니다.");
  if (isMetadataPage(url.href)) throw new TextError("클라우드 서버의 내부 주소는 열 수 없습니다.");
  return url.href;
}

// 주소창에 넣은 글이 주소가 아니면 Google 검색 주소로 바꾼다. 점이 있는 이름, IP, localhost, 포트가 붙은 이름은 주소로 본다(#333).
export function addressOrSearch(input: unknown): unknown {
  const text = typeof input === "string" ? input.trim() : "";
  const host = /^(?:[a-z][a-z\d+.-]*:\/\/|(?:javascript|data|file|chrome|edge|about|view-source|blob):|localhost(?=[:/?#]|$)|\[[\da-f:.]+\]|\d{1,3}(?:\.\d{1,3}){3}(?=[:/?#]|$)|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*(?::\d{1,5}(?=[/?#]|$)|\/)|(?:[\p{L}\p{N}_-]+\.)+[\p{L}][\p{L}\p{N}-]+\.?(?=[/?#]|$))/iu;
  if (!text || host.test(text) && (/^[a-z]+:\/\//i.test(text) || !/\s/.test(text))) return input;
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

// WAM 자신의 주소인지 본다. 에이전트가 관리자 화면을 조작하면 모든 권한 제한을 벗어난다.
export function isOwnPage(url: string, ownUrls: readonly string[]): boolean {
  const key = (value: string): string => {
    try { const parsed = new URL(value); return `${isLocalPage(value) || ["0.0.0.0", "[::]"].includes(hostOf(value)) ? "local" : hostOf(value)}:${parsed.port || (parsed.protocol === "https:" ? "443" : "80")}`; } catch { return ""; }
  };
  const target = key(url);
  return target !== "" && ownUrls.some((own) => key(own) === target);
}

// 다른 컴퓨터의 브라우저에 전할 비-로컬 WAM 주소만 고른다. localhost와 127.0.0.1을 빼야 그 컴퓨터의 개발 서버가 잘못 막히지 않는다(#396).
export function externalOwnUrls(urls: unknown): string[] {
  if (!Array.isArray(urls)) return [];
  const result: string[] = []; const seen = new Set<string>();
  for (const item of urls) {
    if (typeof item !== "string" || item.length > 500) continue;
    let parsed: URL;
    try { parsed = new URL(item); } catch { continue; }
    if (!["http:", "https:"].includes(parsed.protocol)) continue;
    const host = hostOf(parsed.href);
    if (!host || isLocalPage(parsed.href) || host === "0.0.0.0" || host === "[::]") continue;
    if (!seen.has(parsed.origin)) { seen.add(parsed.origin); result.push(parsed.origin); if (result.length >= 64) break; }
  }
  return result;
}

// 이름이 실제로 가리키는 주소까지 풀어, WAM 자신이나 클라우드 내부 주소인지 본다(#303).
export async function leadsToBlockedPage(url: string, ownUrls: readonly string[], lookup: (host: string) => Promise<string[]>): Promise<boolean> {
  const blocked = (value: string): boolean => isOwnPage(value, ownUrls) || isMetadataPage(value);
  return blocked(url) || (await resolvedUrls(url, lookup)).some(blocked);
}

// 이름을 풀어 실제 주소로 바꾼 URL. 이미 주소이거나 풀지 못하면 비어 있다.
async function resolvedUrls(url: string, lookup: (host: string) => Promise<string[]>): Promise<string[]> {
  const host = hostOf(url);
  if (!host || isLocalPage(url) || host.startsWith("[") || /^[\d.]+$/.test(host)) return [];
  const { protocol, port } = new URL(url);
  const addresses = await lookup(host).catch(() => []);
  return addresses.map((address) => `${protocol}//${address.includes(":") ? `[${address}]` : address}${port ? `:${port}` : ""}/`);
}

// 회사나 집 안에서만 열리는 화면인지 본다. 로그인 없이 열려도 에이전트가 읽기 전에 묻는다(#304).
export async function isInternalPage(url: string, lookup: (host: string) => Promise<string[]>): Promise<boolean> {
  const host = hostOf(url);
  if (!host || isLocalPage(url)) return false;
  // 점이 없는 이름과 내부용 도메인은 풀어 보지 않아도 안다.
  if (/^[^.:[\]]+$|\.(?:local|localdomain|internal|intranet|lan|home|corp|private|home\.arpa)$/.test(host)) return true;
  const isPrivate = (value: string): boolean => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)[\d.]+$|^\[f[cd][\da-f]{2}:/.test(hostOf(value));
  return isPrivate(url) || (await resolvedUrls(url, lookup)).some(isPrivate);
}

// 이 컴퓨터나 내부망의 화면인지 본다. 밖의 이름이 이 컴퓨터를 가리키는 것도 찾는다(#371).
export async function isInsidePage(url: string, lookup: (host: string) => Promise<string[]>): Promise<boolean> {
  return isLocalPage(url) || (await resolvedUrls(url, lookup)).some(isLocalPage) || isInternalPage(url, lookup);
}

// 직접 그린 화면이 이 페이지의 자원으로 받아도 되는 주소인지 본다(#376). WAM 자신과 클라우드 내부 주소는 늘 막는다.
// 이 컴퓨터와 내부망의 것은 사용자가 그런 페이지를 직접 열었을 때만 준다. 바깥 사이트의 페이지나 시험 계정에는 주지 않는다.
export async function mayUseAsset(url: string, page: { url: string; test: boolean }, ownUrls: readonly string[], lookup: (host: string) => Promise<string[]>): Promise<boolean> {
  if (await leadsToBlockedPage(url, ownUrls, lookup)) return false;
  return !await isInsidePage(url, lookup) || !page.test && await isInsidePage(page.url, lookup);
}

// 요소 목록에서 비밀 칸의 값을 가린다. 값은 같은 줄이나 바로 아래 들여 쓴 줄에 온다.
export function maskSnapshot(snapshot: string, secretRefs: ReadonlySet<string>): string {
  const lines: string[] = [];
  let hiddenIndent = -1;
  for (const line of snapshot.split("\n")) {
    const indent = line.search(/\S/);
    if (hiddenIndent >= 0 && indent > hiddenIndent) continue;
    hiddenIndent = -1;
    const ref = /\[ref=(\w+)\]/.exec(line);
    if (!ref || !secretRefs.has(ref[1])) { lines.push(line); continue; }
    hiddenIndent = indent;
    lines.push(`${line.slice(0, ref.index + ref[0].length)}: (비밀 입력칸이라 값을 가렸습니다)`);
  }
  return lines.join("\n");
}

// 이 컴퓨터에 설치된 크로미움 계열 브라우저를 찾는다.
export function findBrowserExecutable(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = fs.existsSync): string | null {
  if (env.WEB_AGENT_MANAGER_BROWSER_PATH) return exists(env.WEB_AGENT_MANAGER_BROWSER_PATH) ? env.WEB_AGENT_MANAGER_BROWSER_PATH : null;
  let candidates: string[];
  if (platform === "darwin") {
    const apps = ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"];
    candidates = ["/Applications", path.posix.join(env.HOME ?? os.homedir(), "Applications")].flatMap((root) => apps.map((app) => `${root}/${app}.app/Contents/MacOS/${app}`));
  } else if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
    candidates = ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"].flatMap((file) => roots.map((root) => path.win32.join(root, file)));
  } else {
    const folders = [...(env.PATH ?? "").split(":"), "/usr/bin", "/usr/local/bin", "/snap/bin"].filter(Boolean);
    candidates = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"].flatMap((name) => folders.map((folder) => path.posix.join(folder, name)));
  }
  return candidates.find((file) => exists(file)) ?? null;
}
