import { phrase } from "../../shared/i18n";
import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";

const NAMES = { goal: phrase("목표 반복"), assignment: phrase("과제"), fix: phrase("취약점 고치기") };

// 채팅에 스스로 글을 이어 보내는 기능과 그 채팅. 한 채팅에서는 하나만 돈다. 새 반복 기능을 만들면 여기에만 더한다(#403).
// 취약점 검사는 다른 채팅이 하므로 넣지 않고, 이 채팅에 고치라고 보내는 동안만 넣는다.
export const RUNNING_LOOPS = `SELECT chat_id, 'goal' AS loop FROM goal_runs WHERE status = 'running'
  UNION ALL SELECT chat_id, 'assignment' FROM assignment_runs WHERE status = 'running'
  UNION ALL SELECT chat_id, 'fix' FROM security_scans WHERE status = 'running' AND (phase = 'fix' OR (phase = 'retest' AND repeat = 1))`;

// 이 채팅에서 돌고 있는 반복. 없으면 null이다.
export function runningLoop(database: AppDatabase, chatId: number): keyof typeof NAMES | null {
  return (database.prepare(`SELECT loop FROM (${RUNNING_LOOPS}) WHERE chat_id = ? LIMIT 1`).get(chatId) as { loop: keyof typeof NAMES } | undefined)?.loop ?? null;
}

// 다른 반복이 돌고 있으면 새로 시작하지 않는다.
export function assertNoLoop(database: AppDatabase, chatId: number): void {
  const loop = runningLoop(database, chatId);
  if (loop) throw new TextError("이 채팅에서 {name}을(를) 진행하고 있습니다. 끝나거나 멈춘 뒤 시작해 주세요.", { name: { text: NAMES[loop] } }, 409);
}
