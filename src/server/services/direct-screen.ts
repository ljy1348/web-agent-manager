import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";

// 한 번에 받는 글의 최대 크기. 넘으면 화면이 아니라고 보고 끊는다.
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

// 이만큼 쌓이면 화면이 따라오지 못하는 것이다. 끊어서 원래 연결로 돌아가 지금 화면을 새로 받게 한다.
const MAX_BACKLOG_BYTES = 4 * 1024 * 1024;

// 화면의 장면과 입력이 오가는 연결. ws의 WebSocket도 이 모양을 따른다.
export interface ScreenSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(text: string): void;
  terminate(): void;
}

// 직접 연결의 통로를 WebSocket처럼 쓴다(#367). 글마다 앞에 길이 4바이트를 붙인다.
export class PeerScreen extends EventEmitter implements ScreenSocket {
  private parts: Buffer[] = [];
  private size = 0;
  private need = 0;

  constructor(private readonly stream: Duplex) {
    super();
    stream.on("data", (chunk: Buffer) => this.read(chunk));
    stream.on("error", () => stream.destroy());
    stream.on("end", () => stream.destroy());
    stream.on("close", () => this.emit("close"));
    stream.resume();
  }

  get readyState(): number { return this.stream.destroyed ? 3 : 1; }
  get bufferedAmount(): number { return this.stream.writableLength; }

  send(text: string): void { this.write(Buffer.from(text)); }

  // 장면을 사진 그대로 보낸다. 0, 설명의 길이 4바이트, 설명, 사진의 순서다. 글은 0으로 시작하지 않는다.
  sendFrame(about: object, picture: Buffer): void {
    const text = Buffer.from(JSON.stringify(about)); const head = Buffer.alloc(5);
    head.writeUInt32BE(text.length, 1); this.write(head, text, picture);
  }

  private write(...body: Buffer[]): void {
    if (this.stream.destroyed) return;
    if (this.stream.writableLength > MAX_BACKLOG_BYTES) { this.stream.destroy(); return; }
    const head = Buffer.alloc(4); head.writeUInt32BE(body.reduce((sum, part) => sum + part.length, 0));
    this.stream.write(Buffer.concat([head, ...body]));
  }

  terminate(): void { this.stream.destroy(); }

  // 나뉘어 온 조각을 모아 글 하나가 다 차면 알린다.
  private read(chunk: Buffer): void {
    this.parts.push(chunk); this.size += chunk.length;
    while (!this.stream.destroyed) {
      if (!this.need) {
        if (this.size < 4) return;
        const head = this.take(4).readUInt32BE();
        if (!head || head > MAX_MESSAGE_BYTES) { this.stream.destroy(); return; }
        this.need = head;
      }
      if (this.size < this.need) return;
      const body = this.take(this.need);
      this.need = 0;
      this.emit("message", body);
    }
  }

  private take(length: number): Buffer {
    const all = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    this.parts = all.length > length ? [all.subarray(length)] : [];
    this.size -= length;
    return all.subarray(0, length);
  }
}
