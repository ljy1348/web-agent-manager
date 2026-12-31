import crypto from "node:crypto";
import type { BrowserCookie, CdpContext, CookieInput } from "./browser-cdp";
import { belongsTo, isSharedDomain, siteOf as siteOfHost } from "../../client/public/browser-extension/rules.js";
import { hostOf, siteOf } from "./browser-rules";
import { TextError } from "../core/text-error";

const MAX_COOKIES = 500;
const MAX_COOKIE_CHARS = 8_192;
const MAX_BOOKMARKS = 1_000;

export type ImportedCookie = CookieInput;
export interface Bookmark { title: string; url: string }
// from은 보낸 브라우저다. renewed는 앞서 보낸 뒤로 지워진 쿠키 없이 값만 바뀌었다는 뜻이다. 없으면 다른 계정일 수 있다고 본다.
export type LoginImport = { kind: "site"; site: string; cookies: ImportedCookie[]; from: string; renewed: boolean } | { kind: "bookmarks"; bookmarks: Bookmark[] } | { kind: "clear" };

const SAME_SITE: Record<string, "None" | "Lax" | "Strict"> = { no_restriction: "None", lax: "Lax", strict: "Strict" };

// 쓰던 브라우저에서 온 쿠키 하나를 확인한다. 고른 사이트의 것이 아니면 받지 않는다.
function parseCookie(value: unknown, site: string): ImportedCookie {
  const cookie = (value ?? {}) as Record<string, unknown>;
  const { name, domain, path } = cookie;
  if (typeof name !== "string" || typeof cookie.value !== "string" || typeof domain !== "string" || typeof path !== "string" || name.length + cookie.value.length > MAX_COOKIE_CHARS || domain.length > 255 || !path.startsWith("/") || path.length > 1_024) throw new TextError("로그인 정보의 형식이 올바르지 않습니다.");
  if (siteOf(`https://${domain.replace(/^\./, "")}`) !== site) throw new TextError("고른 사이트가 아닌 로그인이 섞여 있습니다.");
  const sameSite = SAME_SITE[String(cookie.sameSite)];
  return { name, value: cookie.value, domain, path, secure: cookie.secure === true, httpOnly: cookie.httpOnly === true, expires: typeof cookie.expires === "number" && cookie.expires > 0 ? cookie.expires : -1, ...(sameSite ? { sameSite } : {}) };
}

// 확장 프로그램이 보낸 내용을 확인한다(#290).
export function parseLoginImport(value: unknown): LoginImport {
  const body = (value ?? {}) as Record<string, unknown>;
  if (body.kind === "clear") return { kind: "clear" };
  if (body.kind === "bookmarks" && Array.isArray(body.bookmarks)) {
    return { kind: "bookmarks", bookmarks: body.bookmarks.slice(0, MAX_BOOKMARKS).flatMap((item: { title?: unknown; url?: unknown } | null) => typeof item?.url === "string" && /^https?:\/\//i.test(item.url) && item.url.length <= 2_000 ? [{ title: String(item.title ?? "").slice(0, 200), url: item.url }] : []) };
  }
  if (body.kind !== "site" || typeof body.site !== "string" || !Array.isArray(body.cookies) || body.cookies.length > MAX_COOKIES) throw new TextError("보낸 내용의 형식이 올바르지 않습니다.");
  const site = body.site.toLowerCase();
  if (!/^[a-z\d.-]{1,253}$/.test(site) || siteOf(`https://${site}`) !== site) throw new TextError("사이트 이름이 올바르지 않습니다.");
  return { kind: "site", site, cookies: body.cookies.map((cookie) => parseCookie(cookie, site)), from: typeof body.sender === "string" ? body.sender.slice(0, 100) : "", renewed: body.renewed === true };
}

// WAM 자신의 로그인을 뺀다. 같은 사이트 아래에 WAM과 다른 서비스가 함께 있을 수 있다.
export function withoutOwnLogin(body: unknown, ownUrls: readonly string[]): unknown {
  const { kind, cookies } = (body ?? {}) as { kind?: unknown; cookies?: unknown };
  if (kind !== "site" || !Array.isArray(cookies)) return body;
  const own = ownUrls.map(hostOf).filter(Boolean);
  return { ...body as object, cookies: cookies.filter((cookie: { domain?: unknown } | null) => typeof cookie?.domain !== "string" || !own.some((host) => belongsTo(cookie.domain as string, host))) };
}

// 고른 도메인의 쿠키를 지운다.
async function removeCookies(context: CdpContext, chosen: (domain: string) => boolean): Promise<void> {
  const domains = [...new Set((await context.cookies()).map(({ domain }) => domain).filter(chosen))];
  if (domains.length) await context.clearCookies({ domain: new RegExp(`^(?:${domains.map((domain) => domain.replace(/[^\w-]/g, "\\$&")).join("|")})$`) });
}

type StoredCookie = BrowserCookie;
const cookieKey = ({ name, domain, path }: { name: string; domain?: string; path?: string }): string => JSON.stringify([name, domain, path]);
const fingerprint = (cookie: StoredCookie): string => crypto.createHash("sha256").update(JSON.stringify([cookieKey(cookie), cookie.value])).digest("base64url");

// 예전 규칙으로 함께 받았지만 지금은 다른 사이트인 쿠키의 지문. 어느 것을 더 보낼지는 사용자가 사이트마다 다시 고른다. kept는 그 뒤에 다시 고른 사이트다.
export async function legacyCookies(context: CdpContext, names: string[], kept: string[]): Promise<string[]> {
  return (await context.cookies()).filter(({ domain }) => !kept.includes(siteOfHost(domain)) && names.some((name) => belongsTo(domain, name) && (siteOfHost(domain) !== name || isSharedDomain(name)))).map(fingerprint);
}

// 지문이 같은 쿠키만 지우고, 있었던 수를 준다. 그 뒤에 새로 한 로그인은 값이 달라 건드리지 않는다.
export async function removeExact(context: CdpContext, fingerprints: string[], kept: string[]): Promise<number> {
  const found = (await context.cookies()).filter((cookie) => !kept.includes(siteOfHost(cookie.domain)) && fingerprints.includes(fingerprint(cookie)));
  for (const { name, domain, path } of found) await context.clearCookies({ name, domain, path });
  return found.length;
}

// 받은 쿠키가 모두 이미 있던 것이면 참이다. 새 이름이 있으면 새로 로그인했을 수 있다.
export function hasAll(cookies: Array<Parameters<typeof cookieKey>[0]>, received: ImportedCookie[]): boolean {
  const present = new Set(cookies.map(cookieKey));
  return received.every((cookie) => present.has(cookieKey(cookie)));
}

// 쿠키를 넣는다. 하나라도 규칙에 어긋나면 모두 거절되므로, 그때는 하나씩 넣어 되는 것만 남긴다.
export async function addEach(context: CdpContext, cookies: Parameters<CdpContext["addCookies"]>[0]): Promise<void> {
  await context.addCookies(cookies).catch(async () => { for (const cookie of cookies) await context.addCookies([cookie]).catch(() => undefined); });
}

// 그 사이트의 쿠키를 받은 것으로 바꾼다. 받을 때와 같은 규칙으로 그 사이트의 것만 지우고 넣는다.
// 지우라는 요청은 실패해도 알려 주지 않으므로, 앞의 쿠키가 정말 없어졌는지 다시 읽어 본다. 남아 있으면 바꾼 것이 아니다.
export async function replaceCookies(context: CdpContext, site: string, received: ImportedCookie[]): Promise<void> {
  const present = async (): Promise<string[]> => (await context.cookies()).filter(({ domain }) => siteOfHost(domain) === site).map(fingerprint);
  const old = new Set(await present());
  for (let left = 3; old.size; left -= 1) {
    await removeCookies(context, (domain) => siteOfHost(domain) === site);
    if (!(await present()).some((item) => old.has(item))) break;
    if (left <= 1) throw new Error("앞의 로그인을 지우지 못했습니다.");
  }
  const cookies = received.filter(({ domain }) => siteOfHost(domain!) === site);
  if (cookies.length) await addEach(context, cookies);
}
