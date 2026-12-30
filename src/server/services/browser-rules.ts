import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { siteOf as siteOfHost } from "../../client/public/browser-extension/rules.js";

// 돈이 나가는 단추로 볼 글자. 삭제나 전송은 묻지 않기로 했다(#346). 내역 보기나 결제 수단 고르기는 뺀다.
const PAYMENT_LABEL = /(?:결제|구매|주문(?!서|자|\s*[/·])|송금|(?<!아)이체|납부|출금|(?<!고속|급속|무선)충전(?![기식용]|\s*케이블)|후원|기부(?![가-힣]*니)|입찰|매수|매도|환전|決済|購入|注文|支払い?|送金|振込|购买|支付|付款|下单|提交订单|结算|转账)(?!\s*(?:내역|목록|기록|조회|상세|방법|수단|안내|가이드|문의|후기|현황|관리|번호|취소|해지|履歴|方法|记录|历史|方式))|페이(?![가-힣])|\b(?:pay|buy|purchase|checkout|donate|withdraw|top.?up|(?:place|submit|complete|confirm|make|send|process|authorize)\s+(?:an?\s+|your\s+|the\s+|my\s+)?(?:payment|order|bid)|order\s+now|(?:send|transfer)\s+(?:money|funds))\b(?!\s+(?:history|methods?|options?))/gi;

// 페이지 안에서 실행해, 값을 가려야 하는 입력칸의 종류를 본다. card는 카드 정보, secret은 비밀번호와 인증번호다. followLabel이면 이름표를 골랐을 때 그 칸을 본다.
export function fieldKind(element: Element, followLabel?: boolean): "card" | "secret" | "" {
  const input = (followLabel && (element as HTMLLabelElement).control || element) as HTMLInputElement;
  if (["checkbox", "radio", "submit", "button", "reset", "image"].includes(input.type)) return "";
  const hints = [input.name, input.id, input.getAttribute("autocomplete"), input.getAttribute("aria-label"), input.placeholder].filter(Boolean).join(" ");
  // 이름표에는 `비밀번호를 찾을 이메일`처럼 설명이 길게 적히므로, 이름표 전체가 그 이름일 때만 본다.
  const labels = [...input.labels ?? []].map((label) => (label.textContent ?? "").replace(/[*:()\s]|필수/g, "").toLowerCase());
  if (/cvc|cvv|\bcc-|card.?(?:num|no(?![a-z])|expir)|카드\s*번호|(?<!여권\s*|쿠폰\s*|면허\s*)유효\s*기간/i.test(hints) || labels.some((label) => /^(?:신용|체크|카드|신용카드|체크카드)*(?:카드번호|유효기간|cvc|cvv|cardnumber|expirydate|expirationdate)(?:번호|mm\/yy|월\/년)?$/.test(label))) return "card";
  return input.type === "password" || /passw|pwd|passcode|otp|one-time|\bpin\b|secret|token|api.?key|비밀번호|암호(?!화)|인증\s*번호|주민(?:등록)?\s*번호/i.test(hints)
    || labels.some((label) => /^(?:새|현재|카드|결제|계좌)?(?:비밀번호|암호|인증번호|보안코드|otp|주민번호|주민등록번호|password|passcode|pin|verificationcode|securitycode)(?:확인|입력|앞?\d자리)?$/.test(label)) ? "secret" : "";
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

const AMOUNT = "(?:[₩￦$€£¥￥₹]|\\b[A-Z]{3})\\s?\\d+(?:[,.]\\d+)*|\\d+(?:[,.]\\d+)*\\s?(?:[만천억]*\\s?원|달러|円|元|[€₩]|(?:USD|KRW|EUR|GBP|JPY|CNY)\\b)";

// 승인 카드에 보일 글. 단추 가까이의 글을 보이고, 합계(없으면 가장 가까운 금액)가 그보다 앞에 있으면 앞에 붙인다.
export function nearbyText(seen: string): string {
  const near = seen.slice(-100).trim(); const last = (pattern: string): string => [...seen.matchAll(new RegExp(pattern, "gi"))].at(-1)?.[0].trim() ?? "";
  const amount = last(`(?:합계|총액|총\\s?결제|결제\\s?(?:예정\\s?)?금액|\\btotal|合計|合计|总计)[^\\d₩￦$€£¥￥₹]{0,20}(?:${AMOUNT})`) || last(`.{0,20}(?:${AMOUNT})`);
  return amount && !near.includes(amount) ? `${amount} … ${near}` : near;
}

// 글에 적힌 금액과 수량을 적힌 순서대로 준다. 통화나 수량 표시가 붙었거나 세 자리가 넘는 숫자다. 남은 시간과 보는 사람 수처럼 저절로 바뀌는 숫자는 뺀다.
// `[`는 금액이나 수량을 적는 칸의 값이라는 표시다.
export function moneyIn(text: string): string[] {
  const found = text.matchAll(/([₩￦$€£¥￥₹[]\s?|\b[A-Z]{3}\s?)?(\d+(?:[,.]\d+)*)(?=(.{0,10}))/gs);
  return [...found].filter(([, mark, number, after]) => {
    if (mark) return true;
    if (/^(?:명(?![세품])|회(?!원)|人(?!民)|名|\s?(?:people|viewers?)\b|(?:개|석|자리|장)\s*남)/i.test(after)) return false;
    if (/^\s?(?:[만천억원개매장박인병권석]|달러|円|元|[€₩$]|(?:ea|USD|KRW|EUR|GBP|JPY|CNY)\b)/i.test(after)) return true;
    if (/^\d{1,3}(?:\.\d+)?$/.test(number) && /^\s?(?:초(?![과특])|분(?![할납])|시간|秒|分(?!期)|時|时|(?:m?s|h|m|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|left)\b)/i.test(after)) return false;
    return number.replace(/\D/g, "").length > 2;
  }).map(([, , number, after]) => number + (/^\s?([만천억])/.exec(after)?.[1] ?? ""));
}

// 주소창과 에이전트가 준 주소를 정리한다. 파일과 브라우저 내부 주소, WAM 자신은 열지 않는다.
export function normalizeBrowserUrl(input: unknown, ownUrls: readonly string[]): string {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text || text.length > 4_000) throw new Error("주소를 입력해 주세요.");
  const local = /^(?:localhost|127\.|\[::1\]|[\w-]+\.localhost)/i.test(text);
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:(?!\d)/i.test(text) ? text : `${local ? "http" : "https"}://${text}`); } catch { throw new Error("주소가 올바르지 않습니다."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("http와 https 주소만 열 수 있습니다.");
  if (isOwnPage(url.href, ownUrls)) throw new Error("WAM 자신의 화면은 이 브라우저에서 열 수 없습니다.");
  if (isMetadataPage(url.href)) throw new Error("클라우드 서버의 내부 주소는 열 수 없습니다.");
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
