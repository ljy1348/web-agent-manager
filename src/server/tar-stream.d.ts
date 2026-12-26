// tar-stream에는 형식 선언이 없어 쓰는 부분만 적는다.
declare module "tar-stream" {
  import type { Readable, Writable } from "node:stream";
  export interface Header { name: string; type?: string | null; mode?: number; mtime?: Date; linkname?: string | null }
  export interface Entry extends Readable { header: Header }
  export interface Extract extends Writable, AsyncIterable<Entry> {}
  export interface Pack extends Readable { entry(header: Header, content?: string | Buffer): Writable; finalize(): void }
  export function extract(): Extract;
  export function pack(): Pack;
}
