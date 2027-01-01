import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FederationService } from "./federation";
import { CHUNK_BYTES } from "./project-transfer";
import { OUTDATED_COMPUTER } from "./verification-tasks";
import { TextError } from "../core/text-error";

// 코드 묶음을 컴퓨터끼리 주고받는 단 하나의 길(#397). 시험, 취약점 검사, 과제 확인, 나눠 맡긴 작업이 모두 이것을 쓴다.
// 파일을 조각으로 나눠 보내므로 크기를 제한하지 않고, 받는 쪽은 디스크 공간만 확인한다.
export const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 10 * 60_000;
// 나눠 받지 못하는 옛 버전에 본문으로 한 번에 보낼 수 있는 크기. 옛 버전이 이보다 큰 것을 거절한다.
const LEGACY_BYTES = 40 * 1024 * 1024;
// 다음 조각이 이만큼 없으면 보내는 쪽이 사라진 것으로 본다.
const RECEIVE_IDLE_MS = 60_000;
// 아무도 가져가지 않은 묶음을 버리는 시간
const ABANDONED_MS = 10 * 60_000;
const LEFTOVER_MS = 24 * 60 * 60_000;
const BUNDLE_ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;

type Peer = Pick<FederationService, "request" | "upload">;
interface Reply { status: number; body: Uint8Array }
interface Item { slot?: string; next: number; bytes: number; at: number; busy: boolean; chunk: { abort: AbortController; done: Promise<void> } | null; timer: NodeJS.Timeout | null }
// 요청에 담는 코드. upload는 나눠 보낸 묶음의 번호고, bundle은 옛 버전이 쓰는 본문(base64)이다.
export type SentBundle = { upload: string } | { bundle: string };

// 상대 컴퓨터가 이유를 알려 주고 거절한 것
export class Refusal extends Error {}
// 나눠 받는 기능이 없는 버전이라 거절한 것
class OutdatedReceiver extends Refusal { constructor() { super(OUTDATED_COMPUTER); } }

// 답을 JSON으로 읽는다. 프록시나 옛 버전이 준 화면 HTML이면 null이다.
export function readJson<Value>(body: Uint8Array): Value | null { try { return JSON.parse(Buffer.from(body).toString("utf8")) as Value; } catch { return null; } }

// 답을 읽는다. WAM이 이유를 적어 거절한 것(Refusal)과, 중간의 프록시가 답했거나 알 수 없는 것을 구분한다. 모르는 답으로는 아무것도 정하지 않는다.
export function readAnswer<Value extends { error?: string; missing?: boolean }>(reply: Reply): Value {
  const body = readJson<Value>(reply.body);
  if (body && (reply.status < 300 || body.missing)) return body;
  // 507은 디스크가 부족할 때 쓴다. 나머지 5xx는 프록시도 같은 모양으로 답할 수 있다.
  if (body?.error && (reply.status < 500 || reply.status === 507)) throw new Refusal(body.error);
  throw new TextError("그 컴퓨터가 HTTP {status}(으)로 답했습니다.", { status: reply.status });
}

// 이 폴더에 쓸 자리가 남는지 본다. 이 컴퓨터가 부탁한 일이면 mine으로 어느 컴퓨터를 비워야 하는지 바로 알린다.
export async function requireSpace(folder: string, bytes: number, mine = false): Promise<void> {
  const { bavail, bsize } = await fs.promises.statfs(folder);
  if (bavail * bsize < bytes && mine) throw new TextError("이 컴퓨터의 디스크 공간이 부족합니다.", {}, 507);
  if (bavail * bsize < bytes) throw new TextError("그 컴퓨터의 디스크 공간이 부족합니다.", {}, 507);
}

// 묶음 파일 하나를 쓸 임시 자리를 주고, 끝나면 지운다. 서버가 꺼져 남은 것은 하루가 지나면 여기서 치운다.
export async function withBundleFile<Result>(work: (file: string) => Promise<Result>): Promise<Result> {
  for (const name of fs.readdirSync(os.tmpdir())) if (name.startsWith("wam-bundle-")) {
    const left = path.join(os.tmpdir(), name);
    try { if (Date.now() - fs.statSync(left).mtimeMs > LEFTOVER_MS) fs.rmSync(left, { recursive: true, force: true }); } catch { /* 다른 계정의 것이거나 방금 지워졌다. */ }
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wam-bundle-"));
  try { return await work(path.join(directory, "code.bundle")); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

// 주고받는 중인 묶음을 두는 곳. 가져가지 않은 것은 저절로 버린다.
export class BundleStore {
  private readonly items = new Map<string, Item>();
  // 만들고 있는 묶음. 기다리다 지친 쪽이 다시 부탁해도 큰 저장소를 겹쳐 묶지 않는다.
  private readonly making = new Map<string, Promise<unknown>>();

  constructor(private readonly folder: string) {}

  // 조각을 순서대로 이어 붙인다. 실패하면 받은 것을 모두 버린다.
  async receive(id: unknown, index: number, body: Readable): Promise<{ bytes: number }> {
    if (typeof id !== "string" || !BUNDLE_ID.test(id)) throw new TextError("코드를 받는 순서가 맞지 않습니다. 처음부터 다시 시작해 주세요.", {}, 409);
    const item = this.items.get(id) ?? (index === 0 ? this.create(id) : null);
    if (!item || item.busy || item.chunk || index !== item.next) throw new TextError("코드를 받는 순서가 맞지 않습니다. 처음부터 다시 시작해 주세요.", {}, 409);
    this.hold(item);
    const abort = new AbortController(); const done = this.append(id, item, body, abort.signal);
    item.chunk = { abort, done };
    try { await done; } catch (error) { this.remove(id); throw error; } finally { item.chunk = null; }
    this.release(id, item);
    return { bytes: item.bytes };
  }

  private async append(id: string, item: Item, body: Readable, signal: AbortSignal): Promise<void> {
    await requireSpace(this.folder, item.bytes * 2 + MAX_CHUNK_BYTES);
    let size = 0;
    await pipeline(body, async function* (source) { for await (const chunk of source as AsyncIterable<Buffer>) { size += chunk.length; if (size > MAX_CHUNK_BYTES) throw new TextError("조각이 너무 큽니다.", {}, 413); yield chunk; } }, fs.createWriteStream(this.path(id), { flags: "a", mode: 0o600 }), { signal });
    item.next += 1; item.bytes += size;
  }

  // 다른 컴퓨터가 가져갈 묶음을 만들어 둔다. 담을 것이 없으면 null이다. 가져가다 실패하면 처음부터 다시 부탁하므로, 같은 것(slot)은 하나만 둔다.
  async offer(slot: string, write: (file: string) => Promise<boolean>): Promise<{ upload: string; size: number } | null> {
    const made = (this.making.get(slot) ?? Promise.resolve()).catch(() => undefined).then(() => this.make(slot, write)); this.making.set(slot, made);
    try { return await made; } finally { if (this.making.get(slot) === made) this.making.delete(slot); }
  }

  private async make(slot: string, write: (file: string) => Promise<boolean>): Promise<{ upload: string; size: number } | null> {
    for (const [other, item] of this.items) if (item.slot === slot) this.remove(other);
    const id = crypto.randomUUID(); const item = this.create(id); item.slot = slot;
    try {
      if (!await write(this.path(id))) { this.remove(id); return null; }
      item.bytes = fs.statSync(this.path(id)).size;
    } catch (error) { this.remove(id); throw error; }
    this.release(id, item);
    return { upload: id, size: item.bytes };
  }

  // 만들어 둔 묶음의 조각을 읽는다. 마지막 조각까지 읽으면 버린다.
  async read(id: string, index: number): Promise<Buffer> {
    const item = this.items.get(id); const from = index * CHUNK_BYTES;
    if (!item || item.busy || item.chunk || !Number.isInteger(index) || index < 0 || from >= item.bytes) throw new TextError("받은 코드가 없습니다. 처음부터 다시 시작해 주세요.", {}, 409);
    this.hold(item);
    const size = Math.min(CHUNK_BYTES, item.bytes - from); const data = Buffer.alloc(size); const file = await fs.promises.open(this.path(id), "r");
    try { for (let at = 0; at < size;) { const { bytesRead } = await file.read(data, at, size - at, from + at); if (!bytesRead) throw new Error("코드 묶음을 읽지 못했습니다."); at += bytesRead; } } finally { await file.close(); }
    item.next = index + 1;
    if (from + size >= item.bytes) this.remove(id); else this.release(id, item);
    return data;
  }

  // 다 받은 묶음을 쓰고 버린다.
  async use<Result>(id: string, work: (file: string) => Promise<Result>): Promise<Result> {
    if (!this.has(id)) throw new TextError("받은 코드가 없습니다. 처음부터 다시 시작해 주세요.", {}, 409);
    const item = this.items.get(id)!; this.hold(item); item.busy = true;
    try { return await work(this.path(id)); } finally { this.remove(id); }
  }

  // 묶거나 주고받거나 쓰는 중인지. 이때 서버를 다시 켜면 처음부터 다시 보내야 한다. 만들어 두기만 하고 가져가지 않는 것은 세지 않는다.
  busy(): boolean { return this.making.size > 0 || [...this.items.values()].some((item) => item.busy || item.chunk !== null || item.next > 0 && Date.now() - item.at < RECEIVE_IDLE_MS); }

  // 쓸 수 있게 다 받은 묶음이 있는지
  has(id: string): boolean { const item = this.items.get(id); return Boolean(item && !item.busy && !item.chunk); }

  // 받는 중인지. 다음 조각이 오랫동안 없으면 보내는 쪽이 사라진 것으로 본다.
  receiving(id: string): boolean { const item = this.items.get(id); return Boolean(item && !item.busy && (item.chunk || Date.now() - item.at < RECEIVE_IDLE_MS)); }

  // 받는 중이면 끊고, 받던 것을 다 버린 뒤에 끝난다.
  async cancel(id: string): Promise<void> { const chunk = this.items.get(id)?.chunk; chunk?.abort.abort(); await chunk?.done.catch(() => undefined); this.remove(id); }

  remove(id: string): void {
    const item = this.items.get(id); if (!item) return;
    this.hold(item); this.items.delete(id); fs.rmSync(this.path(id), { force: true });
  }

  private path(id: string): string { return path.join(this.folder, `${id}.bundle`); }

  // 새 자리를 만든다. 서버가 꺼져 남은 파일은 이때 치운다.
  private create(id: string): Item {
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(this.folder)) if (/\.bundle(\.lock)?$/.test(name) && !this.items.has(name.split(".")[0])) fs.rmSync(path.join(this.folder, name), { force: true });
    const item: Item = { next: 0, bytes: 0, at: Date.now(), busy: false, chunk: null, timer: null };
    this.items.set(id, item);
    return item;
  }

  private hold(item: Item): void { if (item.timer) clearTimeout(item.timer); item.timer = null; }
  private release(id: string, item: Item): void { this.hold(item); item.at = Date.now(); item.timer = setTimeout(() => this.remove(id), ABANDONED_MS).unref(); }
}

// 파일을 조각으로 나눠 차례로 보낸다. 그만두라고 하면 false다. 답이 없는 것은 이 컴퓨터가 바로 받은 것이다.
export async function sendChunks(file: string, send: (index: number, body: Readable) => Promise<Reply | null>, stopped: () => boolean = () => false): Promise<boolean> {
  let index = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: CHUNK_BYTES })) {
    const reply = await send(index, Readable.from([chunk]));
    // 이 기능이 없는 버전은 주소를 몰라 화면 HTML이나 404로 답한다. 첫 조각을 받았으면 이 기능이 있는 것이다.
    if (reply && index === 0 && (reply.status === 404 || (reply.status < 300 && !readJson(reply.body)))) throw new OutdatedReceiver();
    if (reply) readAnswer(reply);
    index += 1;
    if (stopped()) return false;
  }
  return true;
}

// 조각 하나를 다른 컴퓨터의 주소로 올린다.
export const uploadChunk = (peer: Pick<Peer, "upload">, place: string, route: string, body: Readable): Promise<Reply> => peer.upload(place, route, body, { "Content-Type": "application/octet-stream" }, CHUNK_TIMEOUT_MS);

// 이 컴퓨터가 보내거나 가져오는 중인 수
let moving = 0;
export const movingBundles = (): boolean => moving > 0;

// 묶음을 다른 컴퓨터로 보내고, 이어지는 요청에 담을 값을 돌려준다. 나눠 받지 못하는 옛 버전에는 전처럼 본문에 담는다.
export async function sendBundle(peer: Pick<Peer, "upload">, place: string, file: string, stopped?: () => boolean): Promise<SentBundle> {
  const upload = crypto.randomUUID(); moving += 1;
  try {
    if (!await sendChunks(file, (index, body) => uploadChunk(peer, place, `/agent-delegations/bundles/${upload}/chunks/${index}`, body), stopped)) throw new TextError("그사이 멈춘 작업이라 맡기지 않았습니다.");
    return { upload };
  } catch (error) { if (!(error instanceof OutdatedReceiver)) throw error; } finally { moving -= 1; }
  return { bundle: legacyBundle(file) };
}

// 옛 버전이 읽는 모양으로 바꾼다. 옛 버전이 받지 못하는 크기면 할 일을 알린다.
export function legacyBundle(file: string): string {
  if (fs.statSync(file).size > LEGACY_BYTES) throw tooBigForLegacy();
  return fs.readFileSync(file).toString("base64");
}

// 옛 버전과는 주고받을 수 없는 크기일 때의 안내
export const tooBigForLegacy = (): TextError => new TextError("코드를 주고받는 다른 컴퓨터의 WAM이 옛 버전이라 {max}MB까지만 보낼 수 있습니다. 그 컴퓨터의 앱을 먼저 업데이트해주세요.", { max: LEGACY_BYTES / 1024 / 1024 });

// 다른 컴퓨터가 만들어 둔 묶음을 이 파일로 가져온다.
export async function fetchBundle(peer: Pick<Peer, "request">, place: string, { upload, size }: { upload: string; size: number }, file: string): Promise<void> {
  await requireSpace(path.dirname(file), size * 2, true);
  let bytes = 0; moving += 1;
  try {
    for (let index = 0; bytes < size; index += 1) {
      const reply = await peer.request(place, `/agent-delegations/bundles/${upload}/chunks/${index}`, "GET", undefined, CHUNK_TIMEOUT_MS);
      if (reply.status !== 200) readAnswer(reply);
      if (!reply.body.length || reply.status !== 200) throw new TextError("그 컴퓨터가 HTTP {status}(으)로 답했습니다.", { status: reply.status });
      await fs.promises.appendFile(file, reply.body, { mode: 0o600 }); bytes += reply.body.length;
    }
  } finally { moving -= 1; }
  if (bytes !== size) throw new TextError("코드를 받는 순서가 맞지 않습니다. 처음부터 다시 시작해 주세요.");
}

// 코드를 보낸 뒤 그 컴퓨터가 풀 때까지 기다리는 시간. 큰 코드는 푸는 데도 오래 걸린다(1초에 1MB로 넉넉히 잡는다).
export const unpackTimeout = (file: string, base: number): number => base + Math.ceil(fs.statSync(file).size / 1024);
