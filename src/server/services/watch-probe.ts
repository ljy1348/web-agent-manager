import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import type { WatchKind, WatchResult } from "../../shared/watch";
import { TextError } from "../core/text-error";
import { hostOf, isMetadataPage, isOwnPage } from "./browser-rules";

const TIMEOUT_MS = 10_000;
const SCAN_TIMEOUT_MS = 30_000;
const MAX_SCANNED = 20_000;
const MAX_TARGET = 2_000;
// 응답이 없는 네트워크 폴더에 묶이는 작업의 최대 수. 이보다 많으면 WAM의 다른 파일 작업까지 멈출 수 있다.
const MAX_SCANS = 2;
// 시계가 어긋난 파일 하나 때문에 백업이 늘 최신으로 보이지 않게 한다.
const FUTURE_MS = 86_400_000;
const DAY_MS = 86_400_000;
// 백업이 아니라 운영체제가 남기거나 아직 쓰는 중인 파일.
const IGNORED_FILE = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$|\.(?:tmp|part|partial)$/i;

type Address = { address: string; family: number };
export type Lookup = (host: string) => Promise<Address[]>;
export interface ProbeOptions { ownUrls: readonly string[]; lookup?: Lookup; timeoutMs?: number; now?: () => number; ca?: string }
type Outcome = Omit<WatchResult, "checkedAt">;

const nothing = { responseMs: null, certificate: null, newest: null };
const failed = (error: TextError, extra: Partial<Outcome> = {}): Outcome => ({ ...nothing, ...extra, ok: false, reason: error.localized });
// 이름 찾기는 파일 작업과 같은 스레드를 쓴다. 인터넷이 끊겨 답이 늦어도 WAM의 다른 일이 밀리지 않게 둘까지만 함께 찾고, 같은 이름은 결과를 나눠 쓴다.
const MAX_LOOKUPS = 2;
const lookups = new Map<string, Promise<Address[]>>();
const turns: Array<() => void> = [];
let looking = 0;
const resolve: Lookup = (host) => {
  const find = async (): Promise<Address[]> => {
    if (looking >= MAX_LOOKUPS) await new Promise<void>((next) => { turns.push(next); }); else looking += 1;
    try { return await dns.lookup(host, { all: true, verbatim: true }); } finally { const next = turns.shift(); if (next) next(); else looking -= 1; }
  };
  const running = lookups.get(host) ?? find().finally(() => lookups.delete(host));
  lookups.set(host, running);
  return running;
};
const deviceUrl = (target: string): URL => new URL(/^https?:\/\//i.test(target) ? target : `http://${target}`);

// 클라우드 서버의 내부 주소와 WAM 자신은 확인하지 않는다. 집이나 회사 안의 장비는 확인해야 하므로 막지 않는다.
function assertAllowed(url: string, ownUrls: readonly string[]): void {
  if (isMetadataPage(url)) throw new TextError("클라우드 서버의 내부 주소는 넣을 수 없습니다.");
  if (isOwnPage(url, ownUrls)) throw new TextError("WAM 자신의 주소는 넣을 수 없습니다. 이 컴퓨터가 꺼졌는지는 외부 감시로 확인해 주세요.");
}

// 이름을 실제 주소로 풀고, 하나라도 막은 주소면 멈춘다. 푼 주소로만 연결해 그사이 이름이 바뀌어도 속지 않는다.
async function allowedAddresses(url: URL, options: ProbeOptions): Promise<Address[]> {
  assertAllowed(url.href, options.ownUrls);
  const host = hostOf(url.href).replace(/^\[|\]$/g, "");
  const family = net.isIP(host);
  const addresses = family ? [{ address: host, family }] : await (options.lookup ?? resolve)(host).catch(() => []);
  if (!addresses.length) throw new TextError("주소를 찾지 못했습니다. 이름이 맞는지 확인해 주세요.");
  for (const { address } of addresses) assertAllowed(`${url.protocol}//${address.includes(":") ? `[${address.split("%", 1)[0]}]` : address}${url.port ? `:${url.port}` : ""}/`, options.ownUrls);
  return addresses;
}

// 정한 시간이 지나면 기다리지 않는다.
function before<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((done, reject) => {
    const stop = (): void => reject(new DOMException("timeout", "TimeoutError"));
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    work.then(done, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

// 넣은 주소나 경로를 확인해 저장할 모양으로 바꾼다. shown은 물음표 뒤를 뺀, 화면과 알림에 적을 주소다.
export async function normalizeTarget(kind: WatchKind, input: unknown, options: ProbeOptions): Promise<{ target: string; shown: string }> {
  const text = typeof input === "string" ? input.trim() : "";
  const usable = text !== "" && text.length <= MAX_TARGET && !/[\0\r\n]/.test(text);
  if (kind === "backup") {
    if (!usable) throw new TextError("백업 파일이나 폴더의 경로를 넣어 주세요.");
    const file = /^~(?=$|[\\/])/.test(text) ? path.join(os.homedir(), text.slice(1)) : text;
    if (!path.isAbsolute(file)) throw new TextError("경로를 처음부터 모두 적어 주세요. 예: /backup/db");
    const target = path.normalize(file);
    return { target, shown: target };
  }
  if (!usable) throw new TextError("주소를 넣어 주세요.");
  let url: URL;
  try { url = kind === "device" ? deviceUrl(text) : new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`); } catch { throw new TextError("주소가 올바르지 않습니다."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new TextError("http나 https 주소를 넣어 주세요.");
  if (url.username || url.password) throw new TextError("주소에 아이디나 비밀번호를 넣지 마세요.");
  url.hash = "";
  // 이름을 못 찾는 것은 지금 꺼져 있는 장비일 수 있으므로 여기서는 막힌 주소만 거절한다.
  assertAllowed(url.href, options.ownUrls);
  const host = hostOf(url.href).replace(/^\[|\]$/g, "");
  if (!net.isIP(host) && (await (options.lookup ?? resolve)(host).catch(() => [])).length) await allowedAddresses(url, options);
  if (kind === "device") {
    // 포트를 적지 않으면 어느 포트로든 답하기만 하면 된다.
    const port = url.port || (/^https?:\/\//i.test(text) ? (url.protocol === "https:" ? "443" : "80") : /:80(?:\/|$)/.test(text) ? "80" : "");
    const target = `${url.hostname}${port ? `:${port}` : ""}`;
    return { target, shown: target };
  }
  return { target: url.href, shown: `${url.origin}${url.pathname}` };
}

// 검사한 주소로만 연결한다. https면 인증서를 읽은 채로 돌려주고, 믿을 수 있는지는 부른 쪽이 본다.
function connect(url: URL, port: number, addresses: Address[], signal: AbortSignal, ca?: string): Promise<net.Socket> {
  const host = hostOf(url.href).replace(/^\[|\]$/g, "");
  const lookup = ((_host: string, options: { all?: boolean }, callback: (...values: unknown[]) => void) => (options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family))) as unknown as net.LookupFunction;
  return new Promise((done, reject) => {
    const secure = url.protocol === "https:";
    const socket = secure
      ? tls.connect({ host, port, lookup, rejectUnauthorized: false, ...(net.isIP(host) ? {} : { servername: host }), ...(ca ? { ca } : {}) } as tls.ConnectionOptions)
      : net.connect({ host, port, lookup });
    const stop = (): void => { socket.destroy(new DOMException("timeout", "TimeoutError")); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    socket.once("close", () => signal.removeEventListener("abort", stop));
    // 연결된 뒤에 끊겨도 처리하지 않은 오류로 서버가 멈추지 않게 계속 듣는다.
    socket.on("error", reject);
    socket.once(secure ? "secureConnect" : "connect", () => done(socket));
  });
}

// 연결하지 못한 까닭을 사용자가 고칠 수 있는 말로 바꾼다.
function connectFailure(error: unknown): TextError {
  if (error instanceof TextError) return error;
  const { name, code, errors } = error as { name?: string; code?: string; errors?: Array<{ code?: string }> };
  const reason = code ?? errors?.[0]?.code;
  if (name === "TimeoutError" || name === "AbortError" || reason === "ETIMEDOUT") return new TextError("정한 시간 안에 답하지 않았습니다.");
  if (reason === "ECONNREFUSED") return new TextError("연결을 거절했습니다. 서비스가 꺼져 있을 수 있습니다.");
  if (reason === "EHOSTUNREACH" || reason === "ENETUNREACH" || reason === "EHOSTDOWN") return new TextError("그 주소까지 닿지 못했습니다. 전원이나 네트워크를 확인해 주세요.");
  return new TextError("연결이 도중에 끊겼습니다.");
}

function certificateFailure(code: string): TextError {
  if (code === "CERT_HAS_EXPIRED") return new TextError("인증서 기간이 끝났습니다.");
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return new TextError("인증서의 이름이 이 주소와 다릅니다.");
  return new TextError("믿을 수 없는 인증서입니다. 직접 만든 인증서를 쓰는 곳이면 장비로 등록해 주세요.");
}

// 요청 하나를 보내 응답 코드만 받는다. 본문은 읽지 않고 끊는다.
function requestStatus(url: URL, socket: net.Socket, signal: AbortSignal): Promise<number> {
  return new Promise((done, reject) => {
    const request = http.request({ createConnection: () => socket, method: "GET", host: url.hostname, path: `${url.pathname}${url.search}`, headers: { host: url.host, "user-agent": "web-agent-manager-watch/1", accept: "*/*", connection: "close" }, signal });
    request.once("response", (response) => { response.on("error", () => undefined); done(response.statusCode ?? 0); });
    request.on("error", reject);
    request.end();
  });
}

// 웹사이트가 정상으로 답하는지와 인증서 만료일을 본다. 다른 주소로 넘기는 답(3xx)은 따라가지 않고 정상으로 본다.
export async function probeWeb(target: string, options: ProbeOptions): Promise<Outcome> {
  const url = new URL(target);
  const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  const startedAt = performance.now();
  let socket: net.Socket | undefined;
  let certificate: WatchResult["certificate"] = null;
  try {
    const addresses = await before(signal, allowedAddresses(url, options));
    socket = await connect(url, Number(url.port) || (url.protocol === "https:" ? 443 : 80), addresses, signal, options.ca);
    if (socket instanceof tls.TLSSocket) {
      const { valid_from: from, valid_to: to } = socket.getPeerCertificate();
      if (Number.isFinite(Date.parse(from)) && Number.isFinite(Date.parse(to))) certificate = { issuedAt: new Date(from).toISOString(), expiresAt: new Date(to).toISOString() };
      // 주소에 비밀값이 있을 수 있어 믿을 수 없는 상대에게는 요청을 보내지 않는다.
      if (!socket.authorized) return failed(certificateFailure(String(socket.authorizationError)), { certificate });
    }
    const status = await requestStatus(url, socket, signal);
    const responseMs = Math.round(performance.now() - startedAt);
    // 로그인을 요구하는 401은 살아 있다는 뜻이다.
    if (status >= 400 && status !== 401) return failed(new TextError("오류 {status}로 답했습니다.", { status }), { certificate, responseMs });
    return { ...nothing, ok: true, reason: null, certificate, responseMs };
  } catch (error) { return failed(connectFailure(error), { certificate }); } finally { socket?.destroy(); }
}

// WAM을 설치하지 않은 장비가 켜져 있는지 연결만 해 본다. 포트를 적지 않았으면 거절도 살아 있다는 답으로 본다.
export async function probeDevice(target: string, options: ProbeOptions): Promise<Outcome> {
  const url = deviceUrl(target);
  const anyPort = !/:\d+$/.test(target);
  const startedAt = performance.now();
  const alive = (): Outcome => ({ ...nothing, ok: true, reason: null, responseMs: Math.round(performance.now() - startedAt) });
  const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  let socket: net.Socket | undefined;
  try {
    const addresses = await before(signal, allowedAddresses(url, options));
    socket = await connect(url, Number(url.port) || 80, addresses, signal);
    return alive();
  } catch (error) {
    const { code, errors } = error as { code?: string; errors?: Array<{ code?: string }> };
    if (anyPort && [code, ...(errors ?? []).map((item) => item.code)].includes("ECONNREFUSED")) return alive();
    return failed(connectFailure(error));
  } finally { socket?.destroy(); }
}

// 폴더 안에서 가장 최근에 바뀐 파일을 찾는다. 새 폴더부터 보아 파일이 아주 많아도 최근 것을 먼저 만난다.
async function newestFile(root: string, now: number): Promise<{ newest: WatchResult["newest"]; partial: boolean }> {
  let newest: WatchResult["newest"] = null;
  const consider = (name: string, stat: fs.Stats): void => {
    if (stat.size > 0 && stat.mtimeMs <= now + FUTURE_MS && (!newest || stat.mtimeMs > Date.parse(newest.at))) newest = { name, at: stat.mtime.toISOString(), bytes: stat.size };
  };
  const top = await fs.promises.stat(root);
  if (!top.isDirectory()) { consider(path.basename(root), top); return { newest, partial: false }; }
  let seen = 0;
  const waiting = [{ folder: root, at: top.mtimeMs }];
  while (waiting.length) {
    const { folder } = waiting.pop()!;
    // 맨 위 폴더를 못 읽으면 알려야 하고, 안쪽의 못 읽는 폴더는 건너뛴다.
    const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch((error) => { if (folder === root) throw error; return []; });
    for (const entry of entries) {
      if (++seen > MAX_SCANNED) return { newest, partial: true };
      const full = path.join(folder, entry.name);
      if (!entry.isDirectory() && (!entry.isFile() || IGNORED_FILE.test(entry.name))) continue;
      const stat = await fs.promises.stat(full).catch(() => null);
      if (!stat) continue;
      if (entry.isDirectory()) waiting.push({ folder: full, at: stat.mtimeMs });
      else consider(path.relative(root, full), stat);
    }
    waiting.sort((a, b) => a.at - b.at);
  }
  return { newest, partial: false };
}

const scans = new Map<string, ReturnType<typeof newestFile>>();

// 백업 폴더에 새 파일이 생기고 있는지 날짜만 본다. 되돌릴 수 있는 백업인지는 알 수 없다.
export async function probeBackup(target: string, maxAgeDays: number, options: Pick<ProbeOptions, "now" | "timeoutMs"> = {}): Promise<Outcome> {
  const now = (options.now ?? Date.now)();
  const slow = (): Outcome => failed(new TextError("폴더가 답하지 않습니다. 네트워크 드라이브가 끊겼는지 확인해 주세요."));
  // 같은 폴더를 이미 보고 있으면 그 결과를 함께 기다린다.
  if (!scans.has(target) && scans.size >= MAX_SCANS) return failed(new TextError("답하지 않는 다른 폴더 때문에 확인하지 못했습니다."));
  const scan = scans.get(target) ?? newestFile(target, now).finally(() => scans.delete(target));
  scans.set(target, scan);
  let timer: NodeJS.Timeout | undefined;
  try {
    const found = await Promise.race([scan, new Promise<null>((done) => { timer = setTimeout(() => done(null), options.timeoutMs ?? SCAN_TIMEOUT_MS); })]);
    if (!found) { scan.catch(() => undefined); return slow(); }
    const { newest, partial } = found;
    if (newest && now - Date.parse(newest.at) <= maxAgeDays * DAY_MS) return { ...nothing, ok: true, reason: null, newest };
    if (partial) return failed(new TextError("파일이 너무 많아 최근 백업을 찾지 못했습니다. 더 안쪽 폴더를 골라 주세요."), { newest });
    if (!newest) return failed(new TextError("내용이 있는 파일이 없습니다."));
    return failed(new TextError("{days}일 안에 새로 생긴 파일이 없습니다.", { days: maxAgeDays }), { newest });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return failed(new TextError("이 컴퓨터에 그 파일이나 폴더가 없습니다."));
    if (code === "EACCES" || code === "EPERM") return failed(new TextError("WAM에게 이 폴더를 읽을 권한이 없습니다."));
    return failed(new TextError("폴더를 읽지 못했습니다."));
  } finally { clearTimeout(timer); }
}

