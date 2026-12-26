// 공유기 뒤의 두 컴퓨터가 직접 이어지는지 확인하는 프로그램(#167). check-direct-nat.sh가 격리한 망 안에서 역할별로 실행한다.
import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import type { Socket } from "node:net";
import path from "node:path";
import { DirectTransport } from "../src/server/services/direct-transport";

const [role, directory, stun = ""] = process.argv.slice(2);
const TOTAL = 20 * 1024 * 1024;
const file = (name: string): string => path.join(directory, name);
// 두 컴퓨터는 파일로 접속 정보를 주고받는다. 실제로는 메인 주소를 거치는 통로가 하는 일이다.
const put = (name: string, value: string): void => { fs.writeFileSync(`${file(name)}.tmp`, value); fs.renameSync(`${file(name)}.tmp`, file(name)); };
async function take(name: string): Promise<string> { while (!fs.existsSync(file(name))) await new Promise((resolve) => setTimeout(resolve, 50)); return fs.readFileSync(file(name), "utf8"); }

// 보낸 쪽의 바깥 주소를 알려 주는 최소한의 STUN 서버.
function serveStun(): void {
  const socket = dgram.createSocket("udp4");
  socket.on("message", (request, from) => {
    if (request.length < 20 || request.readUInt16BE(0) !== 1) return;
    const value = Buffer.alloc(12);
    value.writeUInt16BE(0x0020, 0); value.writeUInt16BE(8, 2); value[5] = 1; value.writeUInt16BE(from.port ^ 0x2112, 6);
    from.address.split(".").forEach((part, index) => { value[8 + index] = Number(part) ^ request[4 + index]; });
    const header = Buffer.alloc(20); header.writeUInt16BE(0x0101, 0); header.writeUInt16BE(value.length, 2); request.copy(header, 4, 4, 20);
    socket.send(Buffer.concat([header, value]), from.port, from.address);
  });
  socket.bind(3478, () => put("stun-ready", "1"));
}

async function run(): Promise<void> {
  const transport = new DirectTransport(path.resolve("."));
  let done = false;
  const finish = (result: string): void => { if (done) return; done = true; put(`result-${role}`, result); transport.close(); setTimeout(() => process.exit(0), 200); };
  const handlers = {
    opened: (via: string) => { put(`via-${role}`, via); if (role === "main") transport.openStream("main"); },
    closed: (reason: string) => finish(`실패: ${reason}`),
    stream: (socket: Socket) => {
      socket.resume();
      if (role === "main") { const body = crypto.randomBytes(TOTAL); put("hash", crypto.createHash("sha256").update(body).digest("hex")); socket.end(body); socket.on("close", () => finish("성공")); return; }
      const hash = crypto.createHash("sha256"); let bytes = 0;
      socket.on("data", (chunk: Buffer) => { hash.update(chunk); bytes += chunk.length; if (bytes === TOTAL) { put("received", hash.digest("hex")); socket.end(); setTimeout(() => finish("성공"), 1_000); } });
    },
  };
  if (role === "main") { put("offer", await transport.start(role, handlers, [stun])); transport.answer(role, await take("answer")); }
  else put("answer", await transport.start(role, handlers, [stun], await take("offer")));
  setTimeout(() => finish("실패: 시간 초과"), 40_000);
}

if (role === "stun") serveStun(); else void run();
