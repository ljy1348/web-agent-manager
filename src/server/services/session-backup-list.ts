import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import type { Provider } from "../../shared/types";
import { currentRolloutFile } from "../providers/codex-rollout-file";
import type { HistorySession, ProviderAdapter } from "../providers/provider";
import type { ChatBackupMetadata } from "./session-backups";
import { restoreCompanions, sessionCompanions } from "./session-companions";

// 백업 폴더의 설명 파일을 읽는다. 망가졌거나 모르는 형식이면 null이다.
export function readBackupMetadata(root: string, id: string): ChatBackupMetadata | null {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(root, id, "metadata.json"), "utf8")) as ChatBackupMetadata;
    return metadata.version === 1 && metadata.id === id ? metadata : null;
  } catch {
    return null;
  }
}

// 채팅과 원본 기록이 모두 있는지 확인한다. 원본만 지워진 채팅은 백업에서 복원할 수 있어야 한다(#112).
export function sessionExists(database: Database.Database, provider: Provider, sessionId: string): boolean {
  const row = database.prepare("SELECT history_file FROM chats WHERE provider = ? AND provider_session_id = ?").get(provider, sessionId) as { history_file: string | null } | undefined;
  return !!row && (!row.history_file || fs.existsSync(currentRolloutFile(row.history_file)));
}

export const sessionKey = (provider: Provider, sessionId: string): string => `${provider}:${sessionId}`;

// 원본이 없어 백업으로만 볼 수 있는 대화와 그 마지막 백업(#405). 원본이 있는 대화는 채팅으로 찾으므로 넣지 않는다.
export function backupOnlySessions(database: Database.Database, root: string): Map<string, ChatBackupMetadata> {
  const latest = new Map<string, ChatBackupMetadata>();
  for (const id of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const metadata = readBackupMetadata(root, id);
    if (!metadata || !fs.existsSync(path.join(root, id, "session.jsonl"))) continue;
    const key = sessionKey(metadata.provider, metadata.providerSessionId);
    if (metadata.backedUpAt > (latest.get(key)?.backedUpAt ?? "")) latest.set(key, metadata);
  }
  for (const [key, metadata] of latest) if (sessionExists(database, metadata.provider, metadata.providerSessionId)) latest.delete(key);
  return latest;
}

// 백업한 대화를 읽는다. Grok과 agy는 정해진 폴더 모양이어야 읽히므로 임시 폴더에 되돌린 모양을 만들어 읽고 지운다.
export function readBackupHistory(root: string, metadata: ChatBackupMetadata, adapter: ProviderAdapter): HistorySession | null {
  const directory = path.join(root, metadata.id);
  const file = path.join(directory, "session.jsonl");
  if (metadata.provider !== "grok" && metadata.provider !== "antigravity") return adapter.parseHistoryFile(file);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "wam-backup-read-"));
  try {
    // agy는 기록이 brain 폴더 아래에 있어야 읽고, 대화 파일은 그 옆에 있다.
    const target = path.resolve(temporary, "brain", metadata.historyRelativePath);
    if (!target.startsWith(path.join(temporary, "brain") + path.sep)) return null;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    restoreCompanions(sessionCompanions(metadata.provider, target, metadata.providerSessionId), path.join(directory, "companions"));
    return adapter.parseHistoryFile(target);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
