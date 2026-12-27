import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const MAX_TOTAL_BYTES = 512 * 1024 * 1024;

// 릴리스 ZIP을 빈 폴더에 푼다. 폴더 밖 경로, 링크, 암호화·ZIP64 항목은 거부한다(#118).
export function extractZip(archivePath: string, targetDir: string): void {
  const data = fs.readFileSync(archivePath);
  let end = -1;
  for (let index = data.length - 22; index >= Math.max(0, data.length - 65_557); index -= 1) {
    if (data.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw new Error("ZIP 파일이 아니거나 손상됐습니다.");
  const count = data.readUInt16LE(end + 10);
  let cursor = data.readUInt32LE(end + 16);
  if (count === 0xffff || cursor === 0xffffffff) throw new Error("지원하지 않는 ZIP 형식입니다.");
  const root = path.resolve(targetDir);
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (data.readUInt32LE(cursor) !== 0x02014b50) throw new Error("ZIP 목록이 손상됐습니다.");
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const crc = data.readUInt32LE(cursor + 16);
    const compressed = data.readUInt32LE(cursor + 20);
    const size = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const mode = data.readUInt32LE(cursor + 38) >>> 16;
    const offset = data.readUInt32LE(cursor + 42);
    const name = data.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + data.readUInt16LE(cursor + 30) + data.readUInt16LE(cursor + 32);

    if (flags & 1) throw new Error(`암호화된 항목이 있습니다: ${name}`);
    if ((mode & 0o170000) === 0o120000) throw new Error(`링크가 들어 있습니다: ${name}`);
    if (name.includes("\\") || name.includes("\0") || path.posix.isAbsolute(name) || /^[a-z]:/i.test(name) || name.split("/").includes("..")) {
      throw new Error(`폴더 밖을 가리키는 항목이 있습니다: ${name}`);
    }
    const target = path.join(root, name);
    if (name.endsWith("/")) { fs.mkdirSync(target, { recursive: true }); continue; }
    total += size;
    if (total > MAX_TOTAL_BYTES) throw new Error("압축을 푼 크기가 너무 큽니다.");
    const start = offset + 30 + data.readUInt16LE(offset + 26) + data.readUInt16LE(offset + 28);
    const body = data.subarray(start, start + compressed);
    if (method !== 0 && method !== 8) throw new Error(`지원하지 않는 압축 방식입니다: ${name}`);
    const content = method === 0 ? body : zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, size) });
    // Node 22.2 미만에는 crc32가 없다. 전체 파일은 SHA-256으로 이미 확인하므로 그때는 크기만 본다.
    if (content.length !== size || (typeof zlib.crc32 === "function" && zlib.crc32(content) !== crc)) throw new Error(`파일이 손상됐습니다: ${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { flag: "wx", mode: mode & 0o111 ? 0o755 : 0o644 });
  }
}
