import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { createLogger } from "../core/logger";
import { createTemporaryCertificate } from "./temporary-certificate";
import { secureMainSide } from "./tunnel-crypto";

// 앱이 메인을 볼 때 인터넷을 돌지 않고 컴퓨터끼리의 직접 연결을 쓰게 한다(#334).
//   앱 화면 → 이 컴퓨터의 WAM(MainRoutes) → 직접 연결 → 메인(acceptVisit)
const log = createLogger("route");
const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_VISITS_PER_NODE = 32;

const visits = new WeakSet<object>();
const openVisits = new Map<string, number>();

// 연결된 컴퓨터의 앱이 직접 연결로 들어온 접속인지. 메인 주소로 온 것과 같은 외부 접속으로 다룬다.
export function isVisitSocket(socket: unknown): boolean {
  return typeof socket === "object" && socket !== null && visits.has(socket);
}

// 메인 쪽: 연결된 컴퓨터가 연 통로를 일반 접속으로 받는다. 로그인은 따로 해야 하며 접속 주소는 그 컴퓨터의 인터넷 주소로 남긴다.
export function acceptVisit(server: Server, nodeId: string, psk: Buffer, stream: Duplex, address: string): void {
  const count = openVisits.get(nodeId) ?? 0;
  if (count >= MAX_VISITS_PER_NODE) { stream.destroy(); return; }
  openVisits.set(nodeId, count + 1);
  stream.once("close", () => { const left = (openVisits.get(nodeId) ?? 1) - 1; if (left > 0) openVisits.set(nodeId, left); else openVisits.delete(nodeId); });
  const secure = secureMainSide(stream, nodeId, psk);
  const timer = setTimeout(() => stream.destroy(), HANDSHAKE_TIMEOUT_MS);
  secure.on("error", () => stream.destroy());
  secure.on("close", () => { clearTimeout(timer); stream.destroy(); });
  stream.on("close", () => secure.destroy());
  secure.once("secure", () => clearTimeout(timer));
  // 미리 열어 둔 통로를 서버가 빈 연결로 보고 끊지 않게, 첫 요청이 왔을 때 넘긴다.
  secure.once("readable", () => {
    const first = secure.read() as Buffer | null;
    if (!first) { stream.destroy(); return; }
    secure.unshift(first);
    visits.add(secure);
    Object.defineProperty(secure, "remoteAddress", { value: address });
    server.emit("connection", secure);
  });
}

export interface MainRoute { origin: string; port: number; fingerprint: string }

// 연결된 컴퓨터 쪽: 앱이 메인 주소로 보내는 접속을 받아 직접 연결로 넘긴다. 직접 연결이 있는 동안만 열어 둔다.
export class MainRoutes {
  private readonly open = new Map<string, { owner: object; route: MainRoute; close(): void }>();

  // announce는 길이 바뀔 때마다 앱에 지금 쓸 수 있는 길 전체를 알린다.
  constructor(private readonly announce: (routes: MainRoute[]) => void) {}

  // 메인으로 가는 길을 연다. owner는 길을 연 직접 연결이고 visit은 그 연결의 새 통로를 준다.
  // 같은 메인에 두 번 연결돼 있으면 나중 것이 길을 이어받는다.
  async start(mainUrl: string, owner: object, visit: () => Promise<Duplex>): Promise<void> {
    this.remove(mainUrl);
    const url = new URL(mainUrl);
    // 앱이 이 컴퓨터를 진짜 메인으로 믿게 하는 길이라 암호화된 주소에만 쓴다. http 주소는 원래 가까운 내부망이다.
    if (url.protocol !== "https:") return;
    const target = `${url.hostname}:${url.port || 443}`;
    const { key, cert, fingerprint } = createTemporaryCertificate(url.hostname);
    const sockets = new Set<Duplex>();
    const track = <T extends Duplex>(socket: T): T => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); return socket; };
    const front = tls.createServer({ key, cert, ALPNProtocols: ["http/1.1"] }, (page) => {
      track(page).on("error", () => page.destroy());
      visit().then((stream) => {
        if (page.destroyed) { stream.destroy(); return; }
        track(stream).on("error", () => stream.destroy());
        stream.on("close", () => page.destroy()); page.on("close", () => stream.destroy());
        page.pipe(stream); stream.pipe(page);
      }, () => page.destroy());
    });
    front.on("tlsClientError", (_error, socket) => socket.destroy());
    // 이 메인으로 가는 요청만 받는다. 다른 주소로 가는 프록시로는 쓸 수 없다.
    const proxy = http.createServer((_request, response) => { response.writeHead(404).end(); });
    proxy.on("connect", (request, socket, head) => {
      track(socket).on("error", () => socket.destroy());
      if (request.url !== target) { socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return; }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.unshift(head);
      front.emit("connection", socket);
    });
    const entry = { owner, route: { origin: url.origin, port: 0, fingerprint }, close: (): void => { proxy.close(); for (const socket of [...sockets]) socket.destroy(); } };
    this.open.set(mainUrl, entry);
    await new Promise<void>((resolve, reject) => { proxy.once("error", reject); proxy.listen(0, "127.0.0.1", resolve); });
    // 여는 사이에 직접 연결이 끊겼으면 알리지 않는다.
    if (this.open.get(mainUrl) !== entry) { entry.close(); return; }
    proxy.unref();
    entry.route.port = (proxy.address() as AddressInfo).port;
    log.info("앱이 메인을 직접 연결로 봅니다", { main: mainUrl });
    this.announce(this.list());
  }

  // 직접 연결이 끝나 길을 닫는다. 다른 연결이 이어받은 길은 건드리지 않는다.
  stop(mainUrl: string, owner: object): void { if (this.open.get(mainUrl)?.owner === owner) this.remove(mainUrl); }

  private remove(mainUrl: string): void {
    const entry = this.open.get(mainUrl);
    if (!entry) return;
    this.open.delete(mainUrl);
    // 앱이 먼저 원래 길로 바꾸게 하고 나서 끊는다.
    if (entry.route.port) this.announce(this.list());
    entry.close();
  }

  close(): void { for (const mainUrl of [...this.open.keys()]) this.remove(mainUrl); }

  private list(): MainRoute[] { return [...this.open.values()].map((entry) => entry.route).filter((route) => route.port); }
}
