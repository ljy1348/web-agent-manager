import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../core/logger";
import type { DirectCommand, DirectEvent } from "./direct-worker";

const log = createLogger("direct");
const LOCAL_TIMEOUT_MS = 15_000;
const STREAM_TIMEOUT_MS = 15_000;
const MAX_SDP = 16 * 1024;

export interface DirectLinkHandlers {
  opened(via: string): void;
  closed(reason: string): void;
  // 상대가 연 새 통로. 아직 암호화하지 않은 상태라 부르는 쪽이 암호화한다.
  stream(socket: net.Socket): void;
}

interface Opening { resolve(socket: net.Socket): void; reject(error: Error): void }
interface Link extends DirectLinkHandlers { role: "main" | "pc"; local?: { resolve(sdp: string): void; reject(error: Error): void }; openings: Opening[] }

// 빌드한 서버에서는 dist의 파일을, 개발 중에는 소스를 바로 쓴다.
function workerFile(rootDir: string): string {
  const source = fileURLToPath(import.meta.url);
  return source.endsWith(".ts") ? path.join(path.dirname(source), "direct-worker.ts") : path.join(rootDir, "dist/server/src/server/services/direct-worker.js");
}

// 직접 연결 프로세스를 필요할 때 켜고, 연결마다 신호와 통로를 나눠 준다(#167).
export class DirectTransport {
  private worker?: ChildProcess;
  private listener?: net.Server;
  private directory = "";
  private readonly secret = crypto.randomBytes(24).toString("base64url");
  private readonly links = new Map<string, Link>();
  private closed = false;

  constructor(private readonly rootDir: string) {}

  // 연결을 시작하고 상대에게 보낼 접속 정보를 돌려준다. offer가 있으면 받은 쪽이다. window는 답을 기다리지 않고 보낼 양이다.
  async start(link: string, handlers: DirectLinkHandlers, stun: string[], offer?: string, window?: number): Promise<string> {
    if (offer !== undefined && (offer.length > MAX_SDP || !offer.startsWith("v=0"))) throw new Error("접속 정보 형식이 올바르지 않습니다.");
    await this.ready();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.drop(link, "접속 정보를 만들지 못했습니다."), LOCAL_TIMEOUT_MS);
      this.links.set(link, { ...handlers, role: offer === undefined ? "main" : "pc", openings: [], local: { resolve: (sdp) => { clearTimeout(timer); resolve(sdp); }, reject: (error) => { clearTimeout(timer); reject(error); } } });
      this.send({ type: "start", link, role: offer === undefined ? "main" : "pc", stun, window, ...(offer === undefined ? {} : { sdp: offer }) });
    });
  }

  answer(link: string, sdp: string): void {
    if (typeof sdp !== "string" || sdp.length > MAX_SDP || !sdp.startsWith("v=0")) throw new Error("접속 정보 형식이 올바르지 않습니다.");
    this.send({ type: "remote", link, sdp });
  }

  // 상대로 가는 통로를 연다. 열리거나, 거절되거나, 시간이 지나거나, 연결이 끊겨 반드시 끝난다.
  openStream(link: string): Promise<net.Socket> {
    const target = this.links.get(link);
    if (!target) return Promise.reject(new Error("직접 연결이 끝났습니다."));
    return new Promise((resolve, reject) => {
      const settle = (): void => { clearTimeout(timer); const index = target.openings.indexOf(opening); if (index >= 0) target.openings.splice(index, 1); };
      const opening: Opening = { resolve: (socket) => { settle(); resolve(socket); }, reject: (error) => { settle(); reject(error); } };
      const timer = setTimeout(() => opening.reject(new Error("통로가 제때 열리지 않았습니다.")), STREAM_TIMEOUT_MS);
      target.openings.push(opening);
      this.send({ type: "channel", link });
    });
  }

  // 연결을 닫는다. 이미 닫힌 연결이면 아무 일도 하지 않는다.
  drop(link: string, reason = "연결을 닫았습니다."): void {
    this.send({ type: "close", link });
    this.finish(link, reason);
  }

  close(): void {
    this.closed = true;
    for (const link of [...this.links.keys()]) this.finish(link, "서버가 종료됐습니다.");
    this.worker?.kill();
    this.worker = undefined;
    this.listener?.close();
    if (this.directory) fs.rmSync(this.directory, { recursive: true, force: true });
  }

  private send(command: DirectCommand): void {
    if (this.worker?.connected) this.worker.send(command, () => undefined);
  }

  private finish(link: string, reason: string): void {
    const handlers = this.links.get(link);
    if (!handlers) return;
    this.links.delete(link);
    handlers.local?.reject(new Error(reason));
    for (const opening of [...handlers.openings]) opening.reject(new Error(reason));
    handlers.closed(reason);
  }

  private async ready(): Promise<void> {
    if (this.closed) throw new Error("서버가 종료 중입니다.");
    const address = await this.listen();
    if (this.worker?.connected) return;
    const file = workerFile(this.rootDir);
    // 이 프로세스에는 필요 없는 환경변수(비밀번호, 토큰 등)를 넘기지 않는다.
    const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot", "USERPROFILE", "LANG"].flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
    const worker = fork(file, [], { env, execArgv: file.endsWith(".ts") ? ["--import", "tsx"] : [], stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true } as ForkOptions);
    this.worker = worker;
    let errorText = "";
    worker.stderr?.on("data", (chunk) => { errorText = `${errorText}${chunk}`.slice(-2_000); });
    worker.on("message", (event: DirectEvent) => this.receive(event));
    worker.on("error", (error) => { errorText ||= error.message; });
    worker.once("exit", (code, signal) => {
      if (this.worker === worker) this.worker = undefined;
      if (this.closed) return;
      if (code !== 0 || signal) log.warn("직접 연결 프로세스가 꺼졌습니다. 메인 주소를 거쳐 계속합니다", { code, signal, detail: errorText.trim() });
      for (const link of [...this.links.keys()]) this.finish(link, "직접 연결 프로세스가 꺼졌습니다.");
    });
    this.send({ type: "listen", path: address, secret: this.secret });
  }

  private receive(event: DirectEvent): void {
    const handlers = this.links.get(event.link);
    if (event.type === "closed") return this.finish(event.link, event.reason);
    if (!handlers) return;
    if (event.type === "local") { handlers.local?.resolve(event.sdp); handlers.local = undefined; }
    // 통로끼리는 차이가 없으므로 먼저 부탁한 쪽부터 끝낸다.
    else if (event.type === "refused") handlers.openings[0]?.reject(new Error("통로를 더 열 수 없습니다."));
    else handlers.opened(event.via);
  }

  // 직접 연결 프로세스가 통로마다 접속해 오는 이 컴퓨터 안의 주소. 다른 사용자가 끼어들지 못하게 비밀 값을 확인한다.
  private async listen(): Promise<string> {
    if (!this.directory && process.platform !== "win32") this.directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-d-"));
    const address = process.platform === "win32" ? `\\\\.\\pipe\\wam-direct-${this.secret.slice(0, 16)}` : path.join(this.directory, "s");
    if (this.listener) return address;
    const listener = net.createServer((socket) => {
      socket.on("error", () => socket.destroy());
      const timer = setTimeout(() => socket.destroy(), 5_000);
      let head = Buffer.alloc(0);
      const read = (chunk: Buffer): void => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf(10);
        if (end < 0) { if (head.length > 200) socket.destroy(); return; }
        clearTimeout(timer);
        socket.off("data", read); socket.pause();
        const [secret, link, direction] = head.subarray(0, end).toString().split(" ");
        const handlers = this.links.get(link);
        if (secret !== this.secret || !handlers) { socket.destroy(); return; }
        if (head.length > end + 1) socket.unshift(head.subarray(end + 1));
        // up은 PC가 메인 쪽으로 연 통로다. 이쪽에서 부탁한 것이면 기다리는 곳에 준다.
        if ((direction === "up") !== (handlers.role === "pc")) handlers.stream(socket);
        else if (handlers.openings[0]) handlers.openings[0].resolve(socket);
        else socket.destroy();
      };
      socket.on("data", read);
    });
    this.listener = listener;
    listener.unref();
    await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(address, () => resolve()); });
    return address;
  }
}
