import type { QuestionStep } from "./provider";
import { moveCursor, readHeading, readNumberedOptions, type ScreenQuestion } from "./screen-question";
import { phrase } from "../../shared/i18n";

type CodexQuestionKind = "user_input" | "async" | "elicitation" | "menu";

export interface CodexQuestion extends ScreenQuestion {
  kind: CodexQuestionKind;
  // MCP 도구 실행 승인. 일반 질문과 달리 명령 승인과 같은 정책을 따른다.
  toolApproval: boolean;
}

const FOOTERS: Array<[CodexQuestionKind, RegExp]> = [
  ["user_input", /\bto submit (?:answer|all)\b/],
  ["elicitation", /\bto submit\b.*\bto cancel\b/],
  ["async", /^\s*\S+(?: enter)? submit\b(?:.*(?:skip|main prompt|prev question|next question))?/],
  ["menu", /\benter (?:select|confirm|continue)\b|\bpress enter to confirm\b/i],
];
// 물음표 없이도 사용자의 결정을 기다리는 화면. 사용자가 직접 연 메뉴(/model 등)는 여기에 넣지 않는다.
const WAITING_TITLES = /^(?:Hooks need review|Working directory\b|Codex cannot display this form\b|Your organization requires\b)/im;
// 앱 연결·외부 사이트 확인 화면은 이 안내로만 끝난다.
const LINK_FOOTER = /↑ ↓ move · enter select · esc close/;
const USER_INPUT_HEADER = /^\s*Question \d+\/\d+\b/;
const FIELD_HEADER = /^\s*Field \d+\/\d+\b/;

// 설치된 Codex(0.180.0)의 화면 견본을 기준으로, AI나 Codex가 스스로 띄워 답을 기다리는 화면을 읽는다(#227).
export function readCodexQuestion(screen: string): CodexQuestion | null {
  const lines = screen.replace(/\r/g, "").trimEnd().split("\n").map((line) => line.trimEnd());
  // 푸터는 좁은 화면에서 몇 줄로 나뉜다. 그 아래에 다른 내용이 있으면 이미 지나간 화면이다.
  for (let footer = lines.length - 1; footer >= Math.max(0, lines.length - 3); footer -= 1) {
    const kind = FOOTERS.find(([, pattern]) => pattern.test(lines[footer]))?.[0];
    if (!kind || !lines.slice(footer + 1).every((line) => !line.trim() || /\b(?:esc|skip|prompt|navigate|cancel|question|back)\b/.test(line))) continue;
    const question = readBlock(lines, footer, kind);
    if (question) return question;
  }
  return null;
}

// 푸터 위에서 질문과 선택지를 읽는다.
function readBlock(lines: string[], footer: number, kind: CodexQuestionKind): CodexQuestion | null {
  const header = kind === "user_input" ? USER_INPUT_HEADER : kind === "elicitation" ? FIELD_HEADER : null;
  let start = Math.max(0, footer - 24);
  if (header) {
    start = footer - 1;
    while (start >= 0 && !header.test(lines[start])) start -= 1;
    if (start < 0) return null;
    start += 1;
  }
  // 메모나 글 답변을 적는 줄. 일반 메뉴에서는 뒤에 가려진 입력창일 뿐이다.
  const notes = !header ? -1 : lines.slice(start, footer).findIndex((line) => /^\s*[›❯]\s+(?!\d+[.)])\S/.test(line));
  const end = notes < 0 ? footer : start + notes;
  const found = readNumberedOptions(lines, start, end, "label");
  if (!found) {
    // 선택지 없이 글로만 답하는 질문
    const text = lines.slice(start, end).map((line) => line.trim()).filter(Boolean).join("\n");
    return header && notes >= 0 && text ? { kind, toolApproval: false, question: text, options: [], cursor: -1 } : null;
  }
  if (found.question.cursor < 0 || (kind !== "async" && found.question.options.length < 2)) return null;
  const heading = header ? lines.slice(start, found.first).map((line) => line.trim()).filter(Boolean).join("\n") : readHeading(lines, found.first, Math.max(0, lines[found.first].search(/\S/)));
  if (!heading) return null;
  if (kind === "async" && !/^Other\b/i.test(found.question.options.at(-1)?.label ?? "")) return null;
  // 의견 남기기는 사용자가 직접 연 창이다.
  if (kind === "menu" && /^How was this\?$/m.test(heading)) return null;
  if (kind === "menu" && !LINK_FOOTER.test(lines[footer]) && !/\?\s*$/m.test(heading) && !/\? /.test(heading) && !WAITING_TITLES.test(heading)) return null;
  const options = found.question.options.map((option) => kind === "user_input" && /^None of the above/i.test(option.label)
    ? { ...option, label: phrase("Other (직접 입력)"), description: phrase("선택지에 없는 답을 아래에 적습니다") } : option);
  const toolApproval = kind === "elicitation" && options.some((option) => option.label === "Allow" && /^Run the tool\b/.test(option.description ?? ""));
  return { ...found.question, options, question: heading, kind, toolApproval };
}

// 고른 답을 Codex 화면의 키로 바꾼다. 번호 키는 누르는 즉시 제출되므로 Enter를 덧붙이지 않는다.
export function answerCodexQuestion(screen: string, selected: string[], customText: string): QuestionStep[] | null {
  const question = readCodexQuestion(screen);
  if (!question) return null;
  if (!question.options.length) return customText ? [{ press: "C-u" }, { paste: customText }, { press: "Enter" }] : null;
  const index = selected[0] ?? question.options.find((option) => /^Other\b/i.test(option.label))?.index;
  const option = question.options.find((candidate) => candidate.index === index);
  if (!option) return null;
  const other = /^Other\b/i.test(option.label);
  if (question.kind === "async" && other) return customText ? [{ press: option.index }, { paste: customText }, { press: "Enter" }] : null;
  if (question.kind === "user_input" && customText) {
    // 덧붙이는 글은 커서가 있는 선택지의 메모로 들어간다.
    const move = moveCursor(question, option.index);
    return move && [...move, { press: "Tab" }, { paste: customText }, { press: "Enter" }];
  }
  // 훅 검토처럼 번호 키가 없는 메뉴도 있어, 일반 메뉴는 커서를 옮겨 고른다.
  if (question.kind === "menu") {
    const move = moveCursor(question, option.index);
    return move && [...move, { press: "Enter" }];
  }
  return [{ press: option.index }];
}
