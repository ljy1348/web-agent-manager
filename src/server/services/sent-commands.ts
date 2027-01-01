import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";

// 보낸 명령의 결과와 기록을 두는 시간. 작업 번호를 받은 에이전트가 늦게 와도 다시 실행하지 않게 넉넉히 둔다.
export const RESULT_LIFE_MS = 24 * 60 * 60_000;
const hashOf = (text: string): string => crypto.createHash("sha256").update(text).digest("base64url");

// 다른 컴퓨터와 터미널에 보낸 명령을 결과를 전할 때까지 적어 둔다(#387, #449). 서버를 다시 켜도 같은 명령을 말없이 되풀이하지 않는다.
// 명령에는 비밀값이 있을 수 있어 알아볼 수 없는 값으로 적는다.
export class SentCommands {
  constructor(private readonly database: AppDatabase) {}

  // 보내기 바로 앞에 적는다.
  remember(chatId: number, signature: string, run: string): void {
    this.database.prepare("DELETE FROM computer_runs WHERE ran_at < ?").run(Date.now() - RESULT_LIFE_MS);
    this.database.prepare("INSERT OR REPLACE INTO computer_runs(chat_id, signature, run, ran_at) VALUES (?, ?, ?, ?)").run(chatId, hashOf(signature), run, Date.now());
  }

  // 보냈는데 결과를 전하지 못한 채 남아 있는 같은 명령의 실행 번호
  unanswered(chatId: number, signature: string): string | null {
    const row = this.database.prepare("SELECT run FROM computer_runs WHERE chat_id = ? AND signature = ? AND ran_at >= ?").get(chatId, hashOf(signature), Date.now() - RESULT_LIFE_MS) as { run: string } | undefined;
    return row?.run ?? null;
  }

  // 결과나 경고를 전한 그 실행의 기록만 지운다.
  forget(run: string): void { this.database.prepare("DELETE FROM computer_runs WHERE run = ?").run(run); }
}
