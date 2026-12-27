import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../core/database";

const MAX_RECORD_BYTES = 16 * 1024;
const MIN_AGE_MS = 60 * 60_000;
// 대화가 없어도 Claude가 스스로 적는 항목. 여기 없는 항목이 있으면 지우지 않는다.
const BOOKKEEPING = new Set(["mode", "permission-mode", "session-owner", "derived-from", "cost-state"]);

type RecordEntry = Record<string, unknown>;

// 항목 하나가 /usage를 열고 닫은 흔적인지 본다. 다른 것이면 null이다.
function usageEntry(entry: RecordEntry): "command" | "dismissed" | "bookkeeping" | null {
  if (entry.type === "system" && entry.subtype === "local_command") {
    const content = String(entry.content ?? "").trim();
    if (/^<command-name>\/usage<\/command-name>\s*<command-message>usage<\/command-message>\s*<command-args><\/command-args>$/.test(content)) return "command";
    return content === "<local-command-stdout>Settings dialog dismissed</local-command-stdout>" ? "dismissed" : null;
  }
  if (entry.type === "data-flow-records") return Array.isArray(entry.records) && !entry.records.length ? "bookkeeping" : null;
  // 사람이 쓴 글이 있으면 그 글이 함께 적힌다.
  if (entry.type === "last-prompt") return Object.keys(entry).every((key) => ["type", "leafUuid", "sessionId"].includes(key)) ? "bookkeeping" : null;
  return BOOKKEEPING.has(String(entry.type)) ? "bookkeeping" : null;
}

// 사용량 화면을 열고 닫은 내용만 있는 Claude 기록인지 판정한다. 모르는 내용이 하나라도 있으면 아니라고 본다(#185).
export function isUsageOnlyRecord(text: string): boolean {
  const found = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let kind: string | null;
    try { kind = usageEntry(JSON.parse(line) as RecordEntry); } catch { return false; }
    if (!kind) return false;
    found.add(kind);
  }
  return found.has("command") && found.has("dismissed");
}

// 예전 버전이 사용량을 읽으며 남긴 기록을 지우고 지운 수를 돌려준다. 채팅에 연결된 기록과 방금 쓰인 기록은 남긴다(#185).
export async function removeUsageOnlyRecords(database: AppDatabase, roots: string[], now = Date.now()): Promise<number> {
  const linked = database.prepare("SELECT 1 FROM chats WHERE provider_session_id = ? OR history_file = ? LIMIT 1");
  let removed = 0;
  for (const root of new Set(roots)) {
    const folders = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const directory = path.join(root, folder.name);
      const files = await fs.promises.readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const item of files) {
        if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
        const file = path.join(directory, item.name);
        try {
          const before = await fs.promises.stat(file);
          if (before.size > MAX_RECORD_BYTES || now - before.mtimeMs < MIN_AGE_MS) continue;
          if (!isUsageOnlyRecord(await fs.promises.readFile(file, "utf8"))) continue;
          if (linked.get(path.basename(item.name, ".jsonl"), file)) continue;
          // 읽는 사이 이어서 쓰였으면 대화가 시작된 것일 수 있어 남긴다.
          const after = await fs.promises.stat(file);
          if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) continue;
          await fs.promises.unlink(file);
          removed += 1;
        } catch { /* 다른 프로그램이 지웠거나 읽을 수 없는 파일은 건너뛴다. */ }
      }
    }
  }
  return removed;
}
