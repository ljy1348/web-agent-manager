import type { ApprovalHint, ApprovalHintOption, QuestionStep } from "./provider";

// CLI가 화면에 띄운 질문. 카드로 보여줄 내용과 지금 커서·체크 상태를 함께 담는다(#227).
export interface ScreenQuestion {
  question: string;
  options: ApprovalHintOption[];
  // 커서가 놓인 선택지의 순서. 커서가 없으면 -1이다.
  cursor: number;
  multiSelect?: boolean;
}

const OPTION_LINE = /^(\s*)([›❯>]\s*)?(\d+)[.)]\s+(?:\[([ xX✓✔])\]\s*)?(\S.*)$/;

// 화면 줄에서 번호 선택지를 읽는다. 다음 줄로 밀린 글은 들여쓰기로 이름과 설명을 나눠 붙인다.
export function readNumberedOptions(lines: string[], start: number, end: number, wrapped: "label" | "description"): { first: number; question: Omit<ScreenQuestion, "question"> } | null {
  const options: ApprovalHintOption[] = [];
  let first = -1;
  let cursor = -1;
  let labelColumn = 0;
  let multiSelect = false;
  for (let index = start; index < end; index += 1) {
    const match = OPTION_LINE.exec(lines[index]);
    // 1번이 다시 나오면 앞의 것은 본문에 있던 번호 목록이다.
    if (match && match[3] === "1") { options.length = 0; first = index; cursor = -1; multiSelect = false; }
    if (match && Number(match[3]) === options.length + 1 && first >= 0) {
      const [label, ...description] = match[5].trim().split(/\s{2,}/);
      if (match[2]) cursor = options.length;
      if (match[4] !== undefined) multiSelect = true;
      labelColumn = lines[index].indexOf(match[5]);
      options.push({ index: match[3], label, ...(description.length ? { description: description.join(" ") } : {}), ...(match[4] !== undefined ? { checked: match[4] !== " " } : {}) });
      continue;
    }
    const text = lines[index].trim();
    const last = options.at(-1);
    if (!text || !last) continue;
    const indent = lines[index].length - lines[index].trimStart().length;
    if (indent < labelColumn) return null;
    const parts = text.split(/\s{2,}/);
    const append = (key: "label" | "description", value: string): void => { last[key] = last[key] ? `${last[key]} ${value}` : value; };
    if (parts.length > 1) { append("label", parts[0]); append("description", parts.slice(1).join(" ")); }
    else append(indent > labelColumn + 3 || (wrapped === "description") ? "description" : "label", text);
  }
  return options.length ? { first, question: { options, cursor, ...(multiSelect ? { multiSelect } : {}) } } : null;
}

// 선택지 바로 위에서 질문 글을 모은다. 지난 대화 줄이나 빈 줄이 이어지면 멈춘다.
// column은 화면 가운데에 뜬 창의 왼쪽 끝이다. 그보다 왼쪽에는 가려진 입력창 조각이 남아 있어 잘라낸다.
export function readHeading(lines: string[], first: number, column = 0, maxLines = 12): string {
  const heading: string[] = [];
  let blanks = 0;
  for (let index = first - 1; index >= Math.max(0, first - maxLines); index -= 1) {
    const text = lines[index].slice(column).trim();
    if (!text) { blanks += 1; if (blanks > 1 && heading.length) break; continue; }
    if (/^[•■⏺●❯›⎿✻◆↳]\s/.test(text) || /^[─━▔╌═]{8,}$/.test(text)) break;
    blanks = 0;
    heading.unshift(text);
  }
  return heading.join("\n");
}

// 질문을 승인 힌트로 바꾼다. 커서나 체크가 바뀌어도 같은 질문으로 보도록 요약에는 글만 넣는다.
export function questionHint(question: ScreenQuestion): ApprovalHint {
  return {
    requestType: "tool_permission_prompt",
    summary: [question.question, ...question.options.map((option) => `${option.index}. ${option.label}`)].join("\n"),
    question: question.question,
    options: question.options,
    ...(question.multiSelect ? { multiSelect: true } : {}),
  };
}

// 커서를 원하는 선택지로 옮기는 키를 만든다. 번호 키를 받지 않는 메뉴에 쓴다.
export function moveCursor(question: ScreenQuestion, index: string): QuestionStep[] | null {
  const target = question.options.findIndex((option) => option.index === index);
  if (target < 0 || question.cursor < 0) return null;
  const distance = target - question.cursor;
  return Array.from({ length: Math.abs(distance) }, () => ({ press: distance > 0 ? "Down" as const : "Up" as const }));
}
