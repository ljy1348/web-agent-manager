import type { ApprovalHintOption, QuestionStep } from "./provider";
import { moveCursor, readHeading, readNumberedOptions, type ScreenQuestion } from "./screen-question";

const FOOTER = /\besc to (?:cancel|close|exit|go back|skip|dismiss|decline)\b/i;
const CURSOR = /^(\s*)[❯›>]\s+(\S.*)$/;

// Claude가 훅을 거치지 않고 화면에만 띄우는 확인 창을 읽는다(#227). 설치본에는 물음표로 끝나는 창 제목이 수십 가지라
// 제목을 하나씩 적지 않고 "질문 + 선택지 + esc 안내가 화면 맨 아래에 있다"는 모양으로 판단한다.
export function readClaudeQuestion(lines: string[]): ScreenQuestion | null {
  const footer = lines.length - 1;
  if (footer < 3 || !FOOTER.test(lines[footer])) return null;
  const start = Math.max(0, footer - 24);
  const numbered = readNumberedOptions(lines, start, footer, "description");
  // 여러 개를 고르는 질문은 AskUserQuestion 훅이 카드로 받는다. 화면에서는 제출 버튼 위치가 달라 건드리지 않는다.
  if (numbered?.question.multiSelect) return null;
  const found = numbered && numbered.question.cursor >= 0 ? numbered : readPlainOptions(lines, start, footer);
  if (!found || found.question.options.length < 2) return null;
  const heading = readDialog(lines, found.first) ?? readHeading(lines, found.first);
  return /\?\s*$/m.test(heading) ? { ...found.question, question: heading } : null;
}

// 창의 위쪽 실선부터 선택지까지를 읽는다. 승인 창은 명령이 점선 안에 있어, 질문 줄만 보이면 무엇을 허용하는지 알 수 없다.
function readDialog(lines: string[], first: number): string | null {
  let top = first - 1;
  while (top >= Math.max(0, first - 40) && !/^\s*[─▔]{8,}\s*$/.test(lines[top])) top -= 1;
  if (top < Math.max(0, first - 40)) return null;
  return lines.slice(top + 1, first).map((line) => line.trim()).filter((line) => line && !/^╌+$/.test(line)).join("\n") || null;
}

// 번호 없는 선택지를 읽는다. 커서와 같은 칸에서 시작하는 이어진 줄만 선택지로 본다.
function readPlainOptions(lines: string[], start: number, footer: number): { first: number; question: Omit<ScreenQuestion, "question"> } | null {
  let cursorLine = -1;
  for (let index = footer - 1; index >= start; index -= 1) if (CURSOR.test(lines[index])) { cursorLine = index; break; }
  if (cursorLine < 0) return null;
  const column = lines[cursorLine].indexOf(CURSOR.exec(lines[cursorLine])![2]);
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  // ‹ › 로 값을 바꾸는 설정 줄이 섞여 있으면 고르기만 하는 창이 아니다.
  if (/‹.*›/.test(lines.slice(start, footer).join("\n"))) return null;
  let first = cursorLine;
  while (first > start && lines[first - 1].trim() && indentOf(lines[first - 1]) >= column) first -= 1;
  const options: ApprovalHintOption[] = [];
  let cursor = -1;
  for (let index = first; index < footer && lines[index].trim(); index += 1) {
    const isCursor = index === cursorLine;
    const text = isCursor ? lines[index].slice(column).trim() : lines[index].trim();
    if (!isCursor && indentOf(lines[index]) > column) {
      const last = options.at(-1);
      if (!last) return null;
      last.description = last.description ? `${last.description} ${text}` : text;
      continue;
    }
    if (isCursor) cursor = options.length;
    options.push({ index: String(options.length + 1), label: text });
  }
  return { first, question: { options, cursor } };
}

// 고른 선택지로 커서를 옮겨 Enter로 확정한다. 번호가 없는 창도 같은 방법으로 답한다.
export function answerClaudeQuestion(lines: string[], selected: string[]): QuestionStep[] | null {
  const question = readClaudeQuestion(lines);
  const move = question && selected[0] ? moveCursor(question, selected[0]) : null;
  return move && [...move, { press: "Enter" }];
}
