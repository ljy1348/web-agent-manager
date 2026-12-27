import os from "node:os";
import { redact } from "../../../electron/problem-report.cjs";
import type { AppDatabase } from "../core/database";
import type { HistoryMessage } from "../providers/provider";
import { EXCLUDED_KINDS, messageText } from "./chat-continuation";

const MAX_CHARACTERS = 400_000;

// 과제를 시작한 뒤의 질문과 답변을 제출할 수 있는 글로 만든다(#211). 비밀값, 주소, 폴더, 다른 이름을 가리고 도구 출력은 뺀다.
export function buildAssignmentTranscript(database: AppDatabase, chat: { id: number }, label: string, messages: HistoryMessage[], since: string): string | null {
  // CLI와 서버의 시각이 조금 달라도 첫 글이 빠지지 않게 여유를 둔다.
  const from = Date.parse(since) - 60_000;
  const blocks = messages
    .filter((message) => (message.role === "user" || message.role === "assistant") && !EXCLUDED_KINDS.has(message.kind) && Date.parse(message.createdAt) >= from)
    .map((message) => ({ heading: message.role === "user" ? "요청" : label, text: messageText(message) })).filter((block) => block.text)
    .map((block) => `## ${block.heading}\n\n${block.text}`);
  if (!blocks.length) return null;
  const column = (sql: string, ...values: unknown[]): string[] => (database.prepare(sql).pluck().all(...values) as unknown[]).filter((item): item is string => typeof item === "string");
  // 이 과제의 프로젝트 이름은 제출물에 어차피 나오므로 가리지 않는다.
  const names = [os.hostname(), os.userInfo().username, ...column("SELECT username FROM users"), ...column("SELECT name FROM federation_nodes"),
    ...column("SELECT name FROM projects WHERE id <> (SELECT project_id FROM chats WHERE id = ?)", chat.id)];
  const text = redact(blocks.join("\n\n"), names);
  return `# AI 대화 기록\n\n${label}에 보낸 요청과 답변입니다. 도구 출력은 뺐고 비밀값과 개인정보는 가렸습니다. 요청 가운데 \`[WAM 과제\`로 시작하는 글은 작업 관리 도구가 자동으로 보낸 것입니다.\n\n${text.length > MAX_CHARACTERS ? `${text.slice(0, MAX_CHARACTERS)}\n\n(길어서 뒤쪽 ${(text.length - MAX_CHARACTERS).toLocaleString("ko-KR")}자는 뺐습니다.)` : text}\n`;
}
