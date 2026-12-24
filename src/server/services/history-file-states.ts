import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppDatabase } from "../core/database";

// 기록 파일을 마지막으로 읽었을 때의 결과(#198). 바뀌지 않은 파일은 서버를 다시 켜도 이 값으로 이어 간다.
export interface HistoryFileState {
  outcome: "chat" | "hidden" | "empty" | "blocked";
  chatId: number | null;
  historyFile: string | null;
  sessionId: string | null;
  // 허용되지 않은 폴더의 대화면 그 폴더. 나중에 허용되면 다시 읽는다.
  cwd: string | null;
  lastMessageId: string | null;
  turnEndedAt: string | null;
  // 마지막 질문의 답변이 끝나지 않은 기록인지(#151).
  unfinished: boolean;
}

// 기록을 읽는 코드의 지문. 읽는 방법이 바뀐 버전으로 올리면 모든 기록을 한 번 다시 읽는다.
export function historyReaderFingerprint(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const hash = crypto.createHash("sha256");
  const files = [path.join(here, "../providers"), path.join(here, "../../shared")]
    .flatMap((directory) => fs.readdirSync(directory).sort().map((name) => path.join(directory, name)))
    .concat(fs.readdirSync(here).filter((name) => /^(?:history-|command-runs|projectless)/.test(name)).sort().map((name) => path.join(here, name)));
  for (const file of files) if (/\.[jt]s$/.test(file)) hash.update(path.basename(file)).update(fs.readFileSync(file));
  return hash.digest("hex").slice(0, 16);
}

// 기록 파일별로 마지막에 읽은 결과를 데이터베이스에 보관한다.
export class HistoryFileStates {
  constructor(private readonly database: AppDatabase, private readonly reader = historyReaderFingerprint()) {}

  // 파일이 그대로이고 읽는 방법도 같을 때만 지난 결과를 돌려준다.
  unchanged(file: string, stat: fs.Stats): HistoryFileState | null {
    const row = this.database.prepare(`
      SELECT outcome, chat_id AS chatId, history_file AS historyFile, session_id AS sessionId, cwd,
        last_message_id AS lastMessageId, turn_ended_at AS turnEndedAt, unfinished
      FROM history_file_states WHERE file = ? AND mtime_ms = ? AND size = ? AND reader = ?
    `).get(file, stat.mtimeMs, stat.size, this.reader) as (Omit<HistoryFileState, "unfinished"> & { unfinished: number }) | undefined;
    return row ? { ...row, unfinished: row.unfinished === 1 } : null;
  }

  // 방금 읽은 결과를 남긴다. 읽기 전에 잰 크기를 써야 읽는 사이에 늘어난 파일을 다음에 다시 읽는다.
  save(file: string, stat: fs.Stats, state: Partial<HistoryFileState> & Pick<HistoryFileState, "outcome">): void {
    this.database.prepare(`
      INSERT OR REPLACE INTO history_file_states(file, mtime_ms, size, reader, outcome, chat_id, history_file, session_id, cwd, last_message_id, turn_ended_at, unfinished)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(file, stat.mtimeMs, stat.size, this.reader, state.outcome, state.chatId ?? null, state.historyFile ?? null, state.sessionId ?? null,
      state.cwd ?? null, state.lastMessageId ?? null, state.turnEndedAt ?? null, state.unfinished ? 1 : 0);
  }

  // 채팅으로 등록하지 못한 기록은 다음에 켤 때 다시 확인하도록 지난 결과를 지운다.
  forget(file: string): void {
    this.database.prepare("DELETE FROM history_file_states WHERE file = ?").run(file);
  }

  // 사라진 기록 파일의 결과를 지운다.
  prune(existing: Set<string>): void {
    const files = this.database.prepare("SELECT file FROM history_file_states").all() as Array<{ file: string }>;
    this.database.transaction(() => { for (const { file } of files) if (!existing.has(file)) this.forget(file); })();
  }
}
