import fs from "node:fs";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { TextError } from "./text-error";

const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_LARGE_BYTES = 2 * 1024 * 1024 * 1024;
// 끝 표시(22바이트)와 그 뒤에 붙을 수 있는 설명의 최대 길이
const END_BYTES = 65_557;

interface ZipEntry { name: string; target: string; method: number; crc: number; compressed: number; size: number; mode: number; offset: number; link: boolean }

// ZIP 끝의 표시에서 목록의 위치와 항목 수를 읽는다.
function readEnd(tail: Buffer): { count: number; cursor: number } {
  let end = -1;
  for (let index = tail.length - 22; index >= Math.max(0, tail.length - END_BYTES); index -= 1) {
    if (tail.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw new TextError("ZIP 파일이 아니거나 손상됐습니다.");
  const count = tail.readUInt16LE(end + 10);
  const cursor = tail.readUInt32LE(end + 16);
  if (count === 0xffff || cursor === 0xffffffff) throw new TextError("지원하지 않는 ZIP 형식입니다.");
  return { count, cursor };
}

// 목록을 읽으며 폴더 밖 경로, 암호화된 항목, 모르는 압축, 너무 큰 내용을 거부한다. cursor는 list 안에서 목록이 시작하는 곳이다.
function readEntries(list: Buffer, cursor: number, count: number, root: string, limit: number): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (list.readUInt32LE(cursor) !== 0x02014b50) throw new TextError("ZIP 목록이 손상됐습니다.");
    const nameLength = list.readUInt16LE(cursor + 28);
    const mode = list.readUInt32LE(cursor + 38) >>> 16;
    const name = list.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    const entry: ZipEntry = {
      name, target: path.join(root, name), mode, link: (mode & 0o170000) === 0o120000,
      method: list.readUInt16LE(cursor + 10), crc: list.readUInt32LE(cursor + 16),
      compressed: list.readUInt32LE(cursor + 20), size: list.readUInt32LE(cursor + 24), offset: list.readUInt32LE(cursor + 42),
    };
    if (list.readUInt16LE(cursor + 8) & 1) throw new TextError("암호화된 항목이 있습니다: {name}", { name });
    if (name.includes("\\") || name.includes("\0") || path.posix.isAbsolute(name) || /^[a-z]:/i.test(name) || name.split("/").includes("..")) {
      throw new TextError("폴더 밖을 가리키는 항목이 있습니다: {name}", { name });
    }
    if (entry.method !== 0 && entry.method !== 8) throw new TextError("지원하지 않는 압축 방식입니다: {name}", { name });
    total += entry.size;
    if (total > limit) throw new TextError("압축을 푼 크기가 너무 큽니다.");
    entries.push(entry);
    cursor += 46 + nameLength + list.readUInt16LE(cursor + 30) + list.readUInt16LE(cursor + 32);
  }
  return entries;
}

// 릴리스 ZIP을 빈 폴더에 푼다. 폴더 밖 경로, 링크, 암호화·ZIP64 항목은 거부한다(#118).
export function extractZip(archivePath: string, targetDir: string): void {
  const data = fs.readFileSync(archivePath);
  const { count, cursor } = readEnd(data);
  const root = path.resolve(targetDir);
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  for (const { name, target, method, crc, compressed, size, mode, offset, link } of readEntries(data, cursor, count, root, MAX_TOTAL_BYTES)) {
    if (link) throw new TextError("링크가 들어 있습니다: {name}", { name });
    if (name.endsWith("/")) { fs.mkdirSync(target, { recursive: true }); continue; }
    const start = offset + 30 + data.readUInt16LE(offset + 26) + data.readUInt16LE(offset + 28);
    const body = data.subarray(start, start + compressed);
    const content = method === 0 ? body : zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, size) });
    // Node 22.2 미만에는 crc32가 없다. 전체 파일은 SHA-256으로 이미 확인하므로 그때는 크기만 본다.
    if (content.length !== size || (typeof zlib.crc32 === "function" && zlib.crc32(content) !== crc)) throw new TextError("파일이 손상됐습니다: {name}", { name });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { flag: "wx", mode: mode & 0o111 ? 0o755 : 0o644 });
  }
}

// 수백 MB짜리 ZIP을 조금씩 읽어 빈 폴더에 푼다. 서버가 그동안 멈추지 않고, 맥 앱에 필요한 폴더 안쪽 링크는 허용한다(#355).
export async function extractLargeZip(archivePath: string, targetDir: string): Promise<void> {
  const root = path.resolve(targetDir);
  const file = await fs.promises.open(archivePath, "r");
  try {
    const { size: length } = await file.stat();
    const read = async (position: number, bytes: number): Promise<Buffer> => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes), 0, bytes, position);
      if (bytesRead !== bytes) throw new TextError("ZIP 파일이 아니거나 손상됐습니다.");
      return buffer;
    };
    const { count, cursor } = readEnd(await read(Math.max(0, length - END_BYTES), Math.min(length, END_BYTES)));
    if (cursor >= length) throw new TextError("ZIP 목록이 손상됐습니다.");
    const entries = readEntries(await read(cursor, length - cursor), 0, count, root, MAX_LARGE_BYTES);
    await fs.promises.mkdir(root, { recursive: true, mode: 0o755 });
    // 링크를 거쳐 다른 곳에 쓰지 않도록 링크는 파일을 모두 푼 뒤에 만든다.
    const links = entries.filter(({ link }) => link);
    for (const { name, target, method, crc, compressed, size, mode, offset, link } of [...entries.filter((entry) => !entry.link), ...links]) {
      if (name.endsWith("/")) { await fs.promises.mkdir(target, { recursive: true }); continue; }
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      if (!size) { await fs.promises.writeFile(target, "", { flag: "wx" }); continue; }
      const header = await read(offset, 30);
      const start = offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      let written = 0; let sum = 0; let pointsTo = "";
      const check = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          written += chunk.length;
          if (typeof zlib.crc32 === "function") sum = zlib.crc32(chunk, sum);
          done(written > size ? new TextError("파일이 손상됐습니다: {name}", { name }) : null, chunk);
        },
      });
      const output = link
        ? new Writable({ write(chunk: Buffer, _encoding, done) { pointsTo += chunk.toString("latin1"); done(); } })
        : fs.createWriteStream(target, { flags: "wx", mode: mode & 0o111 ? 0o755 : 0o644 });
      await pipeline([fs.createReadStream(archivePath, { start, end: start + compressed - 1 }), ...(method === 8 ? [zlib.createInflateRaw()] : []), check, output]);
      if (written !== size || typeof zlib.crc32 === "function" && sum !== crc) throw new TextError("파일이 손상됐습니다: {name}", { name });
      if (link) await fs.promises.symlink(Buffer.from(pointsTo, "latin1").toString("utf8"), target);
    }
    // 링크가 서로 이어져 폴더 밖으로 나가지 않는지는 실제로 가리키는 곳으로 본다.
    const inside = await fs.promises.realpath(root) + path.sep;
    for (const { name, target } of links) {
      if (!(await fs.promises.realpath(target)).startsWith(inside)) throw new TextError("폴더 밖을 가리키는 항목이 있습니다: {name}", { name });
    }
  } finally { await file.close(); }
}
