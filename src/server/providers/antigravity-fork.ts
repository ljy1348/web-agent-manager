import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// agy 대화를 분기한 위치. 원래 대화의 lastStep 단계까지가 새 대화에 이어진다.
export interface AgyForkOrigin {
  conversationId: string;
  lastStep: number;
}

const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// 분기 정보는 대화를 만들 때 한 번 적히고 바뀌지 않는다. 아직 못 읽은 결과(null)는 기억하지 않는다.
const origins = new Map<string, AgyForkOrigin>();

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
