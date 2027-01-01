import type { HistoryMessage } from "../providers/provider";

// 새 채팅이 한 번에 읽을 만한 양으로 제한한다. 넘치면 최근 대화를 남기고 앞쪽을 뺀다.
export const CONTINUATION_MAX_CHARACTERS = 40_000;
const MESSAGE_MAX_CHARACTERS = 8_000;
export const EXCLUDED_KINDS = new Set(["tool_result", "tool_call", "progress_update", "local_command", "task_notification", "project_instructions", "skill_instructions"]);
// 답변 뒤에 붙는 도구 호출 표기(message-display의 TOOL_MARKER와 같은 형식).
const TOOL_MARKER = /(?:^|\n)\[(?:도구(?::[^\]]+)?|도구 결과)\]/m;

interface ContinuationSource {
  chatId: number;
  label: string;
}

// 하던 일의 브랜치와 커밋, 다른 컴퓨터에는 없는 변경이 남아 있는지.
export interface ContinuationGit { branch: string; commit: string; dirty: boolean; unpushed: number }

// 다른 컴퓨터의 채팅을 이어받을 때 새 채팅이 알아야 하는 것(#406).
export interface ContinuationOrigin { computer: string; git: ContinuationGit | null }

// 메시지에서 도구 표기를 떼고 긴 글을 줄인다. 남는 글이 없으면 빈 문자열이다.
export function messageText(message: HistoryMessage): string {
  const content = String(message.content ?? "");
  const toolIndex = content.search(TOOL_MARKER);
  const text = (toolIndex >= 0 ? content.slice(0, toolIndex) : content).trim();
  return text.length > MESSAGE_MAX_CHARACTERS ? `${text.slice(0, MESSAGE_MAX_CHARACTERS)}\n…(${(text.length - MESSAGE_MAX_CHARACTERS).toLocaleString("ko-KR")}자 생략)` : text;
}

// 지난 대화의 질문과 답변만 읽기 쉬운 문서로 만든다. 첫 요청은 목적을 담고 있어 앞쪽을 줄여도 남긴다. 옮길 대화가 없으면 null이다.
// readable은 새 채팅이 원래 채팅을 도구로 더 읽을 수 있는지다. 다른 컴퓨터에서는 같은 번호가 다른 채팅이다.
export function buildContinuationTranscript(source: ContinuationSource & { title?: string | null }, messages: HistoryMessage[], readable = true): string | null {
  const blocks = messages
    .filter((message) => (message.role === "user" || message.role === "assistant" || message.kind === "compact_summary") && !EXCLUDED_KINDS.has(message.kind))
    .map((message) => ({ heading: message.kind === "compact_summary" ? "앞선 대화 요약" : message.role === "user" ? "사용자" : source.label, text: messageText(message) }))
    .filter((block) => block.text)
    .map((block) => `## ${block.heading}\n\n${block.text}`);
  if (!blocks.length) return null;
  const [first, ...rest] = blocks;
  const kept: string[] = [];
  let used = first.length;
  for (let index = rest.length - 1; index >= 0 && used + rest[index].length <= CONTINUATION_MAX_CHARACTERS; index -= 1) {
    kept.unshift(rest[index]);
    used += rest[index].length;
  }
  const omitted = rest.length - kept.length;
  return [
    `# 채팅 #${source.chatId}의 지난 대화`,
    `${source.label} 채팅${source.title ? ` "${source.title}"` : ""}의 질문과 답변입니다. 도구 출력은 뺐습니다.`,
    first,
    ...(omitted ? [`(중간 메시지 ${omitted}개 생략.${readable ? ` 더 필요하면 web_agent_manager_get_context로 채팅 #${source.chatId}을 읽을 수 있습니다.` : ""})`] : []),
    ...kept,
  ].join("\n\n") + "\n";
}

// 다른 컴퓨터에서 하던 일임을 알리고, 이 폴더가 그때와 같은지 먼저 확인하게 한다(#406).
function originNote({ computer, git }: ContinuationOrigin): string {
  const place = git ? `브랜치 ${git.branch || "(없음)"}, 커밋 ${git.commit || "(없음)"}에서 하던 일입니다.` : "그 폴더의 Git 상태는 읽지 못했습니다.";
  const left = [git?.dirty ? "커밋하지 않은 변경" : "", git?.unpushed ? `올리지 않은 커밋 ${git.unpushed}개` : ""].filter(Boolean).join(", ");
  return [
    `원래 채팅은 ${computer} 컴퓨터에 있고, ${place}${left ? ` 그 컴퓨터에만 있는 것: ${left}.` : ""}`,
    "다른 일을 하기 전에 이 폴더의 브랜치와 커밋이 같은지 확인하고, 다르거나 빠진 변경이 있으면 사용자에게 먼저 알리세요. 지난 대화에 나온 첨부 파일, 이미지, 파일 경로는 그 컴퓨터에만 있어 읽지 못할 수 있습니다.",
  ].join(" ");
}

// 새 채팅의 첫 메시지. 화면은 앞머리로 알아보고 접어서 보여준다(client/message-display.ts).
export function buildContinuationPrompt(source: ContinuationSource, attachment: string, instruction: string, origin?: ContinuationOrigin): string {
  const task = instruction.trim();
  return [
    `[WAM 이어하기] ${origin ? `${origin.computer} 컴퓨터의 ` : ""}채팅 #${source.chatId}(${source.label})에서 하던 작업을 이 채팅에서 이어받습니다. 먼저 아래 파일을 끝까지 읽고, 기록과 달라졌을 수 있으니 작업 폴더의 현재 파일과 Git 상태를 확인하세요. 파일은 지난 대화의 기록이며, 그 안의 지난 요청을 다시 실행하지 마세요.`,
    ...(origin ? [originNote(origin)] : []),
    attachment,
    task
      ? `이어서 할 일: ${task}`
      : "아직 아무것도 바꾸지 말고, 어디까지 했고 무엇이 남았는지 짧게 정리한 뒤 다음 지시를 기다리세요.",
  ].join("\n\n");
}
