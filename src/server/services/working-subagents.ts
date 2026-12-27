import type { AppDatabase } from "../core/database";
import type { ChatRecord } from "../../shared/types";
import type { NativeSubagentService } from "./native-subagents";

// 다른 컴퓨터에 맡겨 지금 일하고 있는 작업 수. 판정은 화면의 remoteDelegationActivity와 같다(#261).
export function remoteWorkingCounts(database: AppDatabase, chatIds: unknown[]): Record<number, number> {
  const rows = database.prepare(`
    SELECT source_chat_id AS id, COUNT(*) AS count FROM remote_delegations
    WHERE source_chat_id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'sent')
      AND stop_requested_at IS NULL AND offline_since IS NULL AND COALESCE(question, '') = ''
    GROUP BY source_chat_id
  `).all(JSON.stringify(chatIds)) as Array<{ id: number; count: number }>;
  return Object.fromEntries(rows.map(({ id, count }) => [id, count]));
}

// 채팅마다 지금 일하고 있는 서브 에이전트 수(WAM으로 맡긴 채팅 + 다른 컴퓨터에 맡긴 작업 + CLI 자체 서브 에이전트)를 센다(#229).
// 진행 중 판정은 화면의 delegationActivity와 같다. 닫힌 채팅은 상태를 바꾸지 않으므로 세지 않는다.
export function workingSubagentCounts(database: AppDatabase, native: Pick<NativeSubagentService, "workingCountsForChats">, chats: Array<Record<string, unknown>>): Record<number, number> {
  const open = chats.filter((chat) => chat.status === "running");
  if (!open.length) return {};
  const counts = { ...native.workingCountsForChats(open as unknown as ChatRecord[]) };
  const delegated = database.prepare(`
    SELECT d.source_chat_id AS id, COUNT(*) AS count FROM delegations d JOIN chats target ON target.id = d.target_chat_id
    WHERE d.source_chat_id IN (SELECT value FROM json_each(?)) AND target.delete_requested_at IS NULL AND target.status <> 'error'
      AND ((d.idempotency_key LIKE 'command:%' AND target.external_busy = 1)
        OR (d.completed_at IS NULL AND d.status NOT IN ('failed', 'completed')
          AND (target.busy = 1 OR target.external_busy = 1
            OR (target.status IN ('starting', 'resuming') AND NOT EXISTS (SELECT 1 FROM delegation_questions q WHERE q.delegation_id = d.id AND q.status = 'open')))))
    GROUP BY d.source_chat_id
  `).all(JSON.stringify(open.map((chat) => chat.id))) as Array<{ id: number; count: number }>;
  for (const { id, count } of delegated) counts[id] = (counts[id] ?? 0) + count;
  for (const [id, count] of Object.entries(remoteWorkingCounts(database, open.map((chat) => chat.id)))) counts[Number(id)] = (counts[Number(id)] ?? 0) + count;
  return counts;
}
