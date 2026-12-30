import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { siteOf as siteOfHost } from "../../client/public/browser-extension/rules.js";

// 되돌리기 어려운 동작으로 볼 버튼 글자. 놓칠 수 있으므로 사이트 허용과 함께 쓴다(#289).
const RISKY_LABEL = /결제|구매|주문|송금|이체|입금|출금|충전|환불|삭제|제거|지우|탈퇴|해지|취소하|초기화|게시|올리기|발행|등록|보내기|전송|발송|답장|공유|초대|승인|동의|제출|배포|병합|\b(?:pay|buy|purchase|checkout|order|transfer|withdraw|refund|delete|remove|destroy|erase|deactivate|unsubscribe|cancel|reset|post|publish|tweet|send|reply|share|invite|approve|authorize|confirm|submit|deploy|merge)\b/i;

// 페이지 안에서 실행해, 값을 에이전트에게 보이면 안 되는 입력칸인지 본다.
export function isSecretField(element: Element): boolean {
  const input = element as HTMLInputElement;
  if (input.type === "password") return true;
  const hints = [input.name, input.id, input.getAttribute("autocomplete"), input.getAttribute("aria-label"), input.placeholder].filter(Boolean).join(" ");
  return /passw|pwd|passcode|otp|one-time|\bpin\b|cvc|cvv|cc-|card.?num|secret|token|api.?key|비밀번호|암호|인증번호|카드번호|주민/i.test(hints);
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

// 클라우드 서버의 인증 정보를 내주는 주소인지 본다.
export function isMetadataPage(url: string): boolean {
  return /^(?:169\.254(?:\.\d+){2}|\[fe[89ab][\da-f]:.*\]|\[fd00:ec2::254\]|metadata\.google\.internal)$/.test(hostOf(url));
}

export function isRiskyLabel(label: string): boolean {
  return RISKY_LABEL.test(label);
}

// 이름에 든 위험한 말. 이름은 남은 시간처럼 바뀌는 글이 섞이기도 해 말로 견준다.
export function riskyWords(labels: readonly string[]): string[] {
  return [...new Set(labels.flatMap((label) => label.match(new RegExp(RISKY_LABEL, "gi")) ?? []).map((word) => word.toLowerCase()))];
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
