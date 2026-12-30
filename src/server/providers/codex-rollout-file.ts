import fs from "node:fs";
import zlib from "node:zlib";
import { TextError } from "../core/text-error";

const COMPRESSED_SUFFIX = ".zst";
const MAX_ROLLOUT_BYTES = 512 * 1024 * 1024;
const MAX_CACHED_BYTES = 64 * 1024 * 1024;

// 파일 하나를 읽는 동안 첫 줄·첫 질문·본문을 따로 읽으므로 마지막으로 푼 내용만 재사용한다.
let lastDecoded: { file: string; mtimeMs: number; size: number; content: Buffer } | null = null;

// Codex가 7일 넘은 대화를 압축해 둔 기록인지 본다(#146).
export function isCompressedRollout(file: string): boolean {
  return file.endsWith(`.jsonl${COMPRESSED_SUFFIX}`);
}

// 압축 여부와 상관없이 같은 기록을 가리키는 `.jsonl` 경로를 돌려준다.
export function plainRolloutPath(file: string): string {
  return isCompressedRollout(file) ? file.slice(0, -COMPRESSED_SUFFIX.length) : file;
}

// Codex가 기록을 압축하거나 다시 풀면 파일 이름이 바뀐다. 알던 경로가 없으면 바뀐 이름의 파일을 돌려준다.
export function currentRolloutFile(file: string): string {
  const plain = plainRolloutPath(file);
  if (!plain.endsWith(".jsonl") || fs.existsSync(file)) return file;
  const other = file === plain ? `${plain}${COMPRESSED_SUFFIX}` : plain;
  return fs.existsSync(other) ? other : file;
}

// 기록 내용을 읽는다. 압축된 기록은 풀어서 돌려주고 원본은 건드리지 않는다.
export function readRollout(file: string): Buffer {
  if (!isCompressedRollout(file)) return fs.readFileSync(file);
  const { mtimeMs, size } = fs.statSync(file);
  if (lastDecoded?.file === file && lastDecoded.mtimeMs === mtimeMs && lastDecoded.size === size) return lastDecoded.content;
  // Node 22.15보다 낮으면 이 함수가 없다. 그때는 호출부가 읽을 수 없는 기록으로 처리한다.
  if (typeof zlib.zstdDecompressSync !== "function") throw new TextError("압축된 Codex 기록을 읽으려면 Node.js 22.15 이상이 필요합니다.");
  const content = zlib.zstdDecompressSync(fs.readFileSync(file), { maxOutputLength: MAX_ROLLOUT_BYTES });
  lastDecoded = content.length <= MAX_CACHED_BYTES ? { file, mtimeMs, size, content } : null;
  return content;
}

const FIRST_LINE_CHUNK = 64 * 1024;
const MAX_FIRST_LINE_BYTES = 8 * 1024 * 1024;

// 기록의 첫 줄만 읽는다. 큰 기록을 끝까지 읽지 않게 줄바꿈이 나올 때까지만 조금씩 읽는다(#230).
// 아직 다 쓰이지 않은 첫 줄이면 null을 돌려준다.
export function readRolloutFirstLine(file: string): string | null {
  if (isCompressedRollout(file)) {
    const content = readRollout(file);
    const end = content.indexOf(10);
    return end < 0 ? null : content.subarray(0, end).toString("utf8");
  }
  const fd = fs.openSync(file, "r");
  try {
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < MAX_FIRST_LINE_BYTES;) {
      const chunk = Buffer.allocUnsafe(FIRST_LINE_CHUNK);
      const length = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (!length) return null;
      const end = chunk.subarray(0, length).indexOf(10);
      chunks.push(chunk.subarray(0, end < 0 ? length : end));
      if (end >= 0) return Buffer.concat(chunks).toString("utf8");
      offset += length;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

const LAST_LINE_CHUNK = 64 * 1024;

// 기록에 마지막으로 쓴 시각(ms)을 돌려준다. 윈도우에서는 Codex가 기록을 열어 둔 동안 내용이 늘어도
// 파일 수정 시각이 처음 연 때에 멈춰 있어(실측), 끝부분에 적힌 시각도 함께 본다(#246).
export function rolloutWrittenAt(file: string, platform: NodeJS.Platform = process.platform): number {
  const stat = fs.statSync(file);
  if (platform !== "win32" || !plainRolloutPath(file).endsWith(".jsonl") || isCompressedRollout(file)) return stat.mtimeMs;
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(Math.min(LAST_LINE_CHUNK, stat.size));
    fs.readSync(fd, chunk, 0, chunk.length, stat.size - chunk.length);
    const written = [...chunk.toString("utf8").matchAll(/^\{"timestamp":"([^"]+)"/gm)].map((match) => Date.parse(match[1])).filter(Number.isFinite);
    return Math.max(stat.mtimeMs, ...written);
  } finally {
    fs.closeSync(fd);
  }
}

// 압축을 푼 기준의 기록 크기를 돌려준다.
export function rolloutSize(file: string): number {
  return isCompressedRollout(file) ? readRollout(file).length : fs.statSync(file).size;
}
