import type { ApprovalHint, QuestionStep } from "./provider";
import { questionHint, type ScreenQuestion } from "./screen-question";
import { phrase } from "../../shared/i18n";

// 질문 카드가 열려 있을 때의 맨 아랫줄. Esc로 초점을 대화로 옮기면 Tab 안내만 남는다(1.0.116 실측).
const QUESTION_FOOTER = /Tab:next answer|Enter:submit\s*│\s*Esc:back/;
const PARKED_FOOTER = /Tab(?:\/Space)?:question/;
const NAVIGATION = /↑\/↓ navigate/;
const OPTION = /^([1-9a-fz])\s*(?:\(\s*([●○])\s*\)|\[([ xX✓])\])\s*(.*)$/;
const FREE_LIMIT = /^You hit your free usage limit/i;

export interface GrokQuestion extends ScreenQuestion {
  // 초점이 카드 밖에 있어 답하기 전에 Tab으로 돌려야 한다.
  parked: boolean;
  usageLimit: boolean;
  // 외부 도구(MCP)가 요청한 입력. 선택지 번호 대신 y·d를 쓴다.
  elicitation?: { focused: boolean };
}

// 화면 아래쪽에서 "┃"로 이어진 카드 줄을 뽑는다.
function cardLines(lines: string[]): string[] {
  let end = lines.length - 2;
  while (end >= 0 && !lines[end].trim()) end -= 1;
  let start = end;
  while (start >= 0 && /^\s*┃/.test(lines[start])) start -= 1;
  return lines.slice(start + 1, end + 1).map((line) => line.replace(/^\s*┃\s{0,2}/, "").trimEnd());
}

// Grok이 답을 기다리는 질문 카드를 읽는다(#227).
export function readGrokQuestion(lines: string[]): GrokQuestion | null {
  const footer = lines.at(-1) ?? "";
  const card = cardLines(lines);
  if (!card.length) return null;
  const elicitation = readElicitation(card);
  if (elicitation) return elicitation;
  const parked = PARKED_FOOTER.test(footer);
  const navigation = card.findIndex((line) => NAVIGATION.test(line));
  if ((!parked && !QUESTION_FOOTER.test(footer)) || navigation < 0) return null;
  const options: ScreenQuestion["options"] = [];
  const question: string[] = [];
  let labelColumn = 0;
  let multiSelect = false;
  for (const line of card.slice(0, navigation)) {
    const match = OPTION.exec(line);
    if (!match) {
      const text = line.trim();
      if (!text) continue;
      const last = options.at(-1);
      if (!last) question.push(text);
      // 다음 줄로 밀린 설명은 이름보다 안쪽에서 시작한다.
      else if (line.length - line.trimStart().length > labelColumn) last.description = last.description ? `${last.description} ${text}` : text;
      else last.label += ` ${text}`;
      continue;
    }
    if (match[3] !== undefined) multiSelect = true;
    labelColumn = line.indexOf(match[4]);
    const [label, ...description] = match[4].trim().split(/\s{2,}/);
    options.push(match[1] === "z"
      ? { index: "z", label: phrase("Other (직접 입력)") }
      : { index: match[1], label, ...(description.length ? { description: description.join(" ") } : {}), ...(match[3] !== undefined ? { checked: match[3] !== " " } : {}) });
  }
  if (!question.length || !options.length) return null;
  const text = question.join("\n");
  return { question: text, options, cursor: -1, parked, usageLimit: FREE_LIMIT.test(text), ...(multiSelect ? { multiSelect } : {}) };
}

// MCP 서버가 입력이나 주소 열기를 요청하는 카드. 소스(1.0.45)와 설치본 문구로 확인했다.
function readElicitation(card: string[]): GrokQuestion | null {
  if (!/^MCP “[^”]+” (?:requests your input|wants to open a URL)/.test(card.find((line) => line.trim())?.trim() ?? "")) return null;
  const action = (label: string): RegExpExecArray | undefined => card.map((line) => new RegExp(`^\\s*(?:y|d)?\\s*\\((.)\\)\\s*(?:y|d)?\\s*(${label})\\s*$`).exec(line)).find((match) => match) ?? undefined;
  const accept = action("Accept|Open URL");
  const decline = action("Decline");
  if (!accept || !decline) return null;
  const first = card.findIndex((line) => /(?:Accept|Open URL)\s*$/.test(line));
  return {
    question: card.slice(0, first).map((line) => line.trim()).filter(Boolean).join("\n"),
    options: [{ index: "y", label: accept[2] === "Accept" ? phrase("보내기 (Accept)") : phrase("주소 열기 (Open URL)") }, { index: "d", label: phrase("거절 (Decline)") }],
    cursor: -1, parked: false, usageLimit: false, elicitation: { focused: accept[1] !== "○" || decline[1] !== "○" },
  };
}

export function grokQuestionHint(question: GrokQuestion): ApprovalHint {
  return question.usageLimit ? { requestType: "rate_limit_options", summary: questionHint(question).summary } : questionHint(question);
}

// 고른 답을 Grok 화면의 키로 바꾼다. 번호 키는 하나만 고르는 질문에서 바로 다음으로 넘어간다.
export function answerGrokQuestion(lines: string[], selected: string[], customText: string): QuestionStep[] | null {
  const question = readGrokQuestion(lines);
  if (!question) return null;
  if (question.elicitation) {
    if (selected[0] !== "y" && selected[0] !== "d") return null;
    // 입력 칸에 있으면 한 칸 뒤로 돌아 버튼으로 간 다음 누른다.
    return [...(question.elicitation.focused ? [] : [{ press: "BTab" }]), { press: selected[0] }];
  }
  const focus: QuestionStep[] = question.parked ? [{ press: "Tab" }] : [];
  const write: QuestionStep[] = [{ press: "z" }, { paste: customText }, { press: "Enter" }];
  const known = selected.filter((index) => question.options.some((option) => option.index === index));
  if (question.multiSelect) {
    const toggles = question.options.filter((option) => option.checked !== undefined && option.checked !== known.includes(option.index)).map((option) => ({ press: option.index }));
    if (!known.length && !customText) return null;
    return [...focus, ...toggles, ...(customText ? write : [{ press: "Enter" }])];
  }
  if (!known.length || known[0] === "z") return customText ? [...focus, ...write] : null;
  return [...focus, { press: known[0] }];
}

export interface GrokPlan {
  plan: string;
  // 초점이 아래 입력창에 있으면 단축키가 글자로 들어간다.
  promptFocused: boolean;
}

// 계획 확인 화면을 읽는다. 본문은 화면에 보이는 만큼이며, 전체는 plan.md에서 따로 읽는다(#227).
export function readGrokPlan(lines: string[]): GrokPlan | null {
  const footer = lines.at(-1) ?? "";
  const promptFocused = /Tab:plan\b/.test(footer);
  if (!promptFocused && !/a:approve\b/.test(footer)) return null;
  const actions = lines.findIndex((line) => /\ba approve\b.*\bq quit plan\b/.test(line));
  if (actions < 0) return null;
  const plan = lines.slice(0, actions).flatMap((line) => /^\s*│\s*\d+\s?(.*?)\s*│\s*$/.exec(line)?.[1] ?? []).join("\n").trim();
  return { plan, promptFocused };
}

// 계획에 대한 결정을 키로 바꾼다. 취소는 계획을 버리고 계획 모드를 끈다.
export function answerGrokPlan(lines: string[], decision: "accept" | "decline" | "cancel", feedback: string): QuestionStep[] | null {
  const plan = readGrokPlan(lines);
  if (!plan) return null;
  if (decision === "decline" && feedback) return [{ press: plan.promptFocused ? "C-u" : "s" }, ...(plan.promptFocused ? [] : [{ press: "C-u" }]), { paste: feedback }, { press: "Enter" }];
  return [...(plan.promptFocused ? [{ press: "Escape" }] : []), { press: decision === "accept" ? "a" : "q" }];
}

// 요금제 한도 오류가 마지막으로 나온 쉬는 화면인지 본다. Grok은 풀리는 시각을 알려주지 않는다.
export function readGrokRateLimit(lines: string[]): string | null {
  const notice = lines.reduce((found, line, index) => /^\s*(?:\S\s+)?Rate limited(?: \(\d+\))?(?::|\s*$)/.test(line) && !/Retrying/.test(line) ? index : found, -1);
  if (notice < 0) return null;
  const input = lines.findIndex((line, index) => index > notice && /^\s*[╭┌]─/.test(line));
  if (input < 0) return null;
  const after = lines.slice(notice + 1, input);
  // 뒤에 새 질문이나 답이 이어졌으면 지나간 오류다.
  if (after.some((line) => /^\s*[❯◆◈┃]/.test(line))) return null;
  const text = [lines[notice], ...after.slice(0, 3)].map((line) => line.trim()).join(" ");
  return /limit for your plan|Plan limit reached|over your spending limit|out of credits/i.test(text) ? text : null;
}
