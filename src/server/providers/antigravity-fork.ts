import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { TextError } from "../core/text-error";

// agy 대화를 분기한 위치. 원래 대화의 lastStep 단계까지가 새 대화에 이어진다.
export interface AgyForkOrigin {
  conversationId: string;
  lastStep: number;
}

const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// 분기 정보는 대화를 만들 때 한 번 적히고 바뀌지 않는다. 아직 못 읽은 결과(null)는 기억하지 않는다.
const origins = new Map<string, AgyForkOrigin>();

// 대화 기록 파일의 자리에서 agy의 데이터 폴더를 찾는다. <폴더>/brain/<ID>/.system_generated/logs/transcript.jsonl
export function agyAppDataDir(transcriptFile: string): string {
  return path.resolve(path.dirname(transcriptFile), "../../../..");
}

export function agyTranscriptFile(appDataDir: string, conversationId: string): string {
  return path.join(appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

function conversationDatabase(appDataDir: string, conversationId: string): string {
  return path.join(appDataDir, "conversations", `${conversationId}.db`);
}

// protobuf에서 필요한 두 값만 꺼낸다. 실측(agy 1.6.4): 2번이 원래 대화의 마지막 단계, 6번이 원래 대화 ID다.
export function parseForkReference(data: Buffer): AgyForkOrigin | null {
  let offset = 0;
  let lastStep: number | null = null;
  let conversationId = "";
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 49; shift += 7) {
      if (offset >= data.length) throw new Error("잘린 값");
      const byte = data[offset++];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("너무 긴 값");
  };
  try {
    while (offset < data.length) {
      const tag = varint();
      const field = Math.floor(tag / 8);
      const wire = tag % 8;
      if (wire === 0) {
        const value = varint();
        if (field === 2) lastStep = value;
      } else if (wire === 2) {
        const length = varint();
        if (offset + length > data.length) return null;
        if (field === 6) conversationId = data.toString("utf8", offset, offset + length);
        offset += length;
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }
  // protobuf는 0을 적지 않으므로 값이 없으면 첫 단계(0)다.
  return CONVERSATION_ID.test(conversationId) ? { conversationId, lastStep: lastStep ?? 0 } : null;
}

// 이 대화가 다른 대화에서 분기됐으면 원래 대화와 분기한 단계를 돌려준다.
export function agyForkOrigin(appDataDir: string, conversationId: string): AgyForkOrigin | null {
  if (!CONVERSATION_ID.test(conversationId)) return null;
  const file = conversationDatabase(appDataDir, conversationId);
  const known = origins.get(file);
  if (known) return known;
  let database: Database.Database | null = null;
  try {
    database = new Database(file, { readonly: true, fileMustExist: true });
    const row = database.prepare("SELECT data FROM parent_references ORDER BY idx DESC LIMIT 1").get() as { data: unknown } | undefined;
    const origin = Buffer.isBuffer(row?.data) ? parseForkReference(row.data) : null;
    if (origin) origins.set(file, origin);
    return origin;
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

const workspaces = new Map<string, string>();

// 대화 파일에 적힌 작업 폴더 URI. 백업을 새 컴퓨터에 되돌리면 agy의 대화 목록에는 아직 없다(#247).
export function agyWorkspaceUri(appDataDir: string, conversationId: string): string {
  if (!CONVERSATION_ID.test(conversationId)) return "";
  const file = conversationDatabase(appDataDir, conversationId);
  const known = workspaces.get(file);
  if (known) return known;
  let database: Database.Database | null = null;
  try {
    database = new Database(file, { readonly: true, fileMustExist: true });
    const row = database.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").get() as { data: unknown } | undefined;
    // 실측(agy 1.6.4): 1번 안의 1번이 작업 폴더 URI다. 앞의 바이트가 길이라 그만큼만 읽는다.
    const data = Buffer.isBuffer(row?.data) ? row.data : Buffer.alloc(0);
    const start = data.indexOf("file://");
    const length = start < 2 ? 0 : data[start - 1] < 0x80 ? data[start - 1] : (data[start - 1] << 7) + (data[start - 2] & 0x7f);
    const uri = data.toString("utf8", start, start + length);
    if (length && uri.length === length) workspaces.set(file, uri);
    return workspaces.get(file) ?? "";
  } catch {
    return "";
  } finally {
    database?.close();
  }
}

// 최상위와 1번 항목 안에서 이전 폴더 URI와 똑같은 문자열만 새 URI로 바꾼다. 길이도 함께 고쳐 적는다.
export function replaceWorkspaceUri(data: Buffer, from: string, to: string, nested = false): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  const read = (): number => {
    let value = 0;
    for (let shift = 0; shift < 49; shift += 7) {
      if (offset >= data.length) throw new Error("잘린 값");
      const byte = data[offset++];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    // 큰 정수는 값이 필요 없어 끝까지 건너뛰기만 한다.
    while (offset < data.length && data[offset++] >= 0x80);
    return value;
  };
  const write = (value: number): Buffer => {
    const bytes: number[] = [];
    for (; value > 0x7f; value = Math.floor(value / 128)) bytes.push(value % 128 | 0x80);
    return Buffer.from([...bytes, value]);
  };
  while (offset < data.length) {
    const start = offset;
    const tag = read();
    const wire = tag % 8;
    if (wire === 0) read();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = read();
      if (offset + length > data.length) throw new Error("잘린 값");
      let body = data.subarray(offset, offset + length);
      offset += length;
      if (body.equals(Buffer.from(from))) body = Buffer.from(to);
      else if (!nested && Math.floor(tag / 8) === 1) body = replaceWorkspaceUri(body, from, to, true);
      parts.push(write(tag), write(body.length), body);
      continue;
    } else throw new Error("모르는 값");
    if (offset > data.length) throw new Error("잘린 값");
    parts.push(data.subarray(start, offset));
  }
  return Buffer.concat(parts);
}

// agy는 대화 파일에 적힌 폴더에서 일한다(1.6.4 실측). 꺼진 대화의 폴더를 바꿔, 이어 켜면 새 폴더에서 일하게 한다(#267).
export function relocateAgyWorkspace(appDataDir: string, conversationId: string, from: string, to: string): void {
  if (!CONVERSATION_ID.test(conversationId)) throw new TextError("agy 대화 ID가 올바르지 않습니다.");
  const file = conversationDatabase(appDataDir, conversationId);
  // 한글이나 빈칸을 바꿔 적었는지는 저장된 모양을 따른다.
  const forms = [[pathToFileURL(from).href, pathToFileURL(to).href], [`file://${from}`, `file://${to}`]];
  const database = new Database(file, { fileMustExist: true });
  try {
    database.transaction(() => {
      const rows = database.prepare("SELECT id, data FROM trajectory_metadata_blob").all() as Array<{ id: string; data: Buffer }>;
      let changed = false;
      for (const row of rows) {
        const next = forms.reduce((data, [source, target]) => replaceWorkspaceUri(data, source, target), row.data);
        if (next.equals(row.data)) continue;
        database.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?").run(next, row.id);
        changed = true;
      }
      if (!changed) throw new TextError("agy 대화에서 작업 폴더를 찾지 못했습니다.");
    })();
  } finally {
    database.close();
  }
  workspaces.delete(file);
}

// 이 대화에서 분기한 대화가 남아 있는지 본다. 분기한 대화는 앞부분을 이 대화에서 읽는다(#402). 폴더가 없을 때만 없다고 하고, 읽지 못하면 있다고 본다.
export function hasAgyFork(appDataDir: string, sourceId: string): boolean {
  let names: string[];
  try { names = fs.readdirSync(path.join(appDataDir, "conversations")); } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  return names.some((name) => name.endsWith(".db") && name !== `${sourceId}.db` && mentionsAgySource(path.join(appDataDir, "conversations", name), sourceId));
}

// 분기 정보에 원래 대화 ID가 있는지 본다. 원본을 지울지 정하는 데 쓰므로, 형식을 몰라도 ID가 있거나 지금 읽을 수 없으면 있다고 본다.
function mentionsAgySource(file: string, sourceId: string): boolean {
  let database: Database.Database | null = null;
  try {
    database = new Database(file, { readonly: true, fileMustExist: true });
    return (database.prepare("SELECT data FROM parent_references").all() as Array<{ data: unknown }>).some(({ data }) => Buffer.isBuffer(data) ? data.includes(sourceId) : String(data).includes(sourceId));
  } catch (error) {
    // 깨졌거나 분기를 모르는 옛 파일이면 분기한 대화가 아니다. 잠겼거나 열지 못한 것은 알 수 없다.
    return !/^SQLITE_(?:ERROR|NOTADB|CORRUPT)/.test((error as { code?: string }).code ?? "");
  } finally {
    database?.close();
  }
}

// `/fork`를 보낸 뒤 새로 생긴 대화를 찾는다. 같은 원본에서 갈라졌고 since 뒤에 만들어진 것만 인정한다.
export function findAgyFork(appDataDir: string, sourceId: string, since: number): string | null {
  let names: string[];
  try { names = fs.readdirSync(path.join(appDataDir, "conversations")); } catch { return null; }
  const found: Array<{ id: string; createdAt: number }> = [];
  for (const name of names) {
    if (!name.endsWith(".db")) continue;
    const id = name.slice(0, -3);
    if (id === sourceId) continue;
    try {
      const stat = fs.statSync(path.join(appDataDir, "conversations", name));
      const createdAt = stat.birthtimeMs || stat.mtimeMs;
      if (createdAt >= since && agyForkOrigin(appDataDir, id)?.conversationId === sourceId) found.push({ id, createdAt });
    } catch { /* 막 지워진 파일은 건너뛴다. */ }
  }
  return found.sort((left, right) => left.createdAt - right.createdAt)[0]?.id ?? null;
}
