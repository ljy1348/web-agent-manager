import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Provider } from "../../shared/types";
import { agyAppDataDir, agyForkOrigin, agyTranscriptFile } from "../providers/antigravity-fork";

// 대화를 이어 갈 때 CLI가 기록 파일 말고도 읽는 것들. entries는 base 기준 파일이나 폴더다(#247).
interface SessionCompanions {
  base: string;
  entries: string[];
}

// 공급자마다 대화 맥락을 두는 곳이 다르다. agy는 conversations/<ID>.db, Grok은 세션 폴더 전체가 있어야 이어진다.
// Codex 기록은 백업할 때 한 파일로 합치므로 딸린 것이 없다.
export function sessionCompanions(provider: Provider, historyFile: string, sessionId: string): SessionCompanions | null {
  if (provider === "claude") return { base: path.dirname(historyFile), entries: [sessionId] };
  if (provider === "grok") return { base: path.dirname(path.dirname(historyFile)), entries: [path.basename(path.dirname(historyFile))] };
  if (provider !== "antigravity") return null;
  const base = agyAppDataDir(historyFile);
  const entries: string[] = [];
  // 분기한 대화는 앞부분을 원래 대화에서 읽으므로 원래 대화까지 담는다.
  for (let id: string | undefined = sessionId; id && entries.length < 40; id = agyForkOrigin(base, id)?.conversationId) {
    if (entries.includes(path.join("brain", id))) break;
    entries.push(path.join("brain", id), path.join("conversations", `${id}.db`));
  }
  return { base, entries };
}

// 이 대화만 쓰는 딸린 파일과 폴더. 채팅을 지울 때 함께 지운다(#402). 기록이 든 폴더는 마지막에 둬, 중간에 실패해도 다시 지울 수 있게 한다.
// 기록이 CLI가 정한 자리에 없으면(원본이 있어 따로 되돌린 사본) 딸린 파일은 원본의 것이라 비운다. agy의 분기 원본은 다른 대화라 넣지 않는다.
export function ownedCompanions(provider: Provider, historyFile: string, sessionId: string): string[] {
  if (!/^\w[\w-]*$/.test(sessionId)) return [];
  const directory = path.dirname(historyFile);
  if (provider === "claude") return path.basename(historyFile) === `${sessionId}.jsonl` ? [path.join(directory, sessionId)] : [];
  if (provider === "grok") return path.basename(historyFile) === "chat_history.jsonl" && path.basename(directory) === sessionId ? [directory] : [];
  if (provider !== "antigravity") return [];
  const base = agyAppDataDir(historyFile);
  if (historyFile !== agyTranscriptFile(base, sessionId)) return [];
  return [...["", "-wal", "-shm"].map((suffix) => path.join(base, "conversations", `${sessionId}.db${suffix}`)), path.join(base, "brain", sessionId)];
}

// 폴더 안의 일반 파일을 상대 경로로 나열한다. 심볼릭 링크와 잠금 파일은 뺀다.
function filesUnder(base: string, entry: string): string[] {
  const target = path.join(base, entry);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isFile()) return /\.(lock|db-wal|db-shm)$/.test(entry) ? [] : [entry];
  return stat.isDirectory() ? fs.readdirSync(target).flatMap((name) => filesUnder(base, path.join(entry, name))) : [];
}

// 본문이 없어도 지울 자리에 데이터가 남았으면 백업 없이 지우지 않는다. 비어 있는 폴더는 건너뛴다.
export function hasCompanionData(target: string): boolean {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isDirectory()) return fs.readdirSync(target).some((name) => hasCompanionData(path.join(target, name)));
  return stat.size > 0;
}

// 본문 밖에서 바뀐 파일과 아직 DB에 합쳐지지 않은 새 기록까지 기존 백업에 반영됐는지 본다.
export function companionsBackedUp(companions: SessionCompanions | null, historyFile: string, directory: string, at: number): boolean {
  if (!companions) return true;
  return companions.entries.flatMap((entry) => filesUnder(companions.base, entry)).every((file) => {
    const source = path.join(companions.base, file);
    if (source === historyFile) return true;
    const original = fs.statSync(source);
    const copy = fs.statSync(path.join(directory, file), { throwIfNoEntry: false });
    if (!copy?.isFile() || original.mtimeMs >= at) return false;
    if (!file.endsWith(".db")) return copy.size === original.size;
    const wal = fs.statSync(source + "-wal", { throwIfNoEntry: false });
    return copy.size > 0 && (!wal?.size || wal.mtimeMs < at);
  });
}

// 딸린 파일을 백업 폴더에 복사한다. 쓰는 중인 SQLite는 아직 합쳐지지 않은 내용까지 담아 읽는다.
export function backupCompanions(companions: SessionCompanions | null, historyFile: string, directory: string): void {
  if (!companions) return;
  for (const file of companions.entries.flatMap((entry) => filesUnder(companions.base, entry))) {
    const source = path.join(companions.base, file);
    if (source === historyFile) continue;
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (file.endsWith(".db")) {
      const database = new Database(source, { readonly: true, fileMustExist: true });
      try { fs.writeFileSync(target, database.serialize(), { mode: 0o600 }); } finally { database.close(); }
    } else {
      fs.copyFileSync(source, target);
    }
  }
}

// 백업한 딸린 파일을 되돌리고, 새로 만든 파일 목록을 돌려준다. 남아 있는 파일이 더 최신일 수 있어 덮어쓰지 않는다.
export function restoreCompanions(companions: SessionCompanions | null, directory: string): string[] {
  const created: string[] = [];
  if (!companions) return created;
  for (const file of filesUnder(directory, "")) {
    const target = path.join(companions.base, file);
    if (fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(directory, file), target);
    created.push(target);
  }
  return created;
}

// CLI가 이 대화를 이어 열 수 있는지 본다. 딸린 파일 없이 만든 예전 백업은 글만 보이고 이어지지 않는다.
export function canResumeSession(provider: Provider, historyFile: string, sessionId: string): boolean {
  if (provider === "grok") return fs.existsSync(path.join(path.dirname(historyFile), "summary.json"));
  if (provider !== "antigravity") return true;
  return fs.existsSync(path.join(sessionCompanions(provider, historyFile, sessionId)!.base, "conversations", `${sessionId}.db`));
}
