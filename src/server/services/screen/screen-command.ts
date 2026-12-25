import type { ScreenElement, ScreenStep } from "./screen-helper";

// 쉬운 명령을 AI 없이 바로 실행할 동작으로 바꾼다(#216). 확실하지 않으면 null을 돌려 AI에게 맡긴다.
export type ScreenCommand =
  | { kind: "steps"; steps: ScreenStep[]; did: string }
  | { kind: "target"; target: string; button?: "right"; count?: 2; text?: string };

const POLITE = /\s*(?:해\s*)?(?:줘요?|주세요|줄래|봐|요)?[.!~\s]*$/;
const KEYS: Array<[RegExp, string, string]> = [
  [/^(?:엔터|enter)$/i, "enter", "엔터"], [/^(?:탭\s*키|tab)$/i, "tab", "탭"], [/^(?:이스케이프|esc|escape)$/i, "esc", "Esc"], [/^(?:스페이스(?:바)?|space)$/i, "space", "스페이스"], [/^(?:백스페이스|backspace)$/i, "backspace", "백스페이스"],
];
// 되돌리기 어려운 것(창 닫기, 인쇄, 삭제)은 넣지 않는다.
const SHORTCUTS: Array<[RegExp, string, string]> = [
  [/^저장(?:하기)?$/, "s", "저장 단축키"], [/^복사(?:하기)?$/, "c", "복사 단축키"], [/^붙여\s*넣(?:기|어)$/, "v", "붙여넣기 단축키"], [/^(?:실행\s*취소|되돌려|되돌리기)$/, "z", "실행 취소 단축키"],
  [/^(?:전체|모두|전부)\s*선택$/, "a", "전체 선택 단축키"], [/^새로\s*고침$/, "r", "새로고침 단축키"], [/^새\s*탭(?:\s*(?:열어|열기))?$/, "t", "새 탭 단축키"], [/^(?:찾기|검색창\s*(?:열어|열기))$/, "f", "찾기 단축키"],
];
const COMBO = /^f\d{1,2}$|^(?:(?:ctrl|cmd|alt|shift|win)[\s+]+)+(?:[a-z0-9]|f\d{1,2}|enter|tab|space|left|right|up|down|home|end|pageup|pagedown|delete)$/i;

export function parseScreenCommand(said: string, mac: boolean): ScreenCommand | null {
  const text = said.normalize("NFC").trim();
  if (!text || text.length > 300 || text.includes("\n")) return null;

  // 글 입력. 따옴표가 없으면 "~에 ~ 입력해"처럼 그대로 적으라는 뜻이 분명할 때만 받는다. "보고서 써 줘"는 AI가 할 일이다.
  const quoted = /^(?:(.+?)에(?:다가?)?\s*)?["“'‘](.+)["”'’]\s*(?:이?라고\s*)?(?:입력|써|적어|쳐|타이핑)/.exec(text);
  const plain = quoted ?? /^(?:(.+?)에(?:다가?)?\s+)?(.+?)\s*(?:을|를)?\s+입력(?=\s*(?:해|$))/.exec(text) ?? /^(?:(.+?)에(?:다가?)?\s+)?(.+?)\s*이?라고\s*(?:입력|써|적어|쳐)/.exec(text);
  if (plain) return plain[1] ? { kind: "target", target: plain[1].trim(), text: plain[2]! } : { kind: "steps", steps: [{ type: "text", text: plain[2]! }], did: "글을 입력했습니다" };

  const scroll = /^(?:화면\s*)?(?:(맨|제일|조금|더|많이)\s*)?(아래|밑|위)(?:으?로|쪽으로)?\s*(조금|더|많이)?\s*(?:스크롤|내려|올려|이동|가)/.exec(text) ?? /^(?:(?:화면|스크롤)(?:을|를)?\s*)?()(내려|올려)()(?=\s*(?:줘|주세요|봐|$))/.exec(text);
  if (scroll) {
    const up = /위|올려/.test(scroll[2]!); const much = `${scroll[1] ?? ""}${scroll[3] ?? ""}`;
    if (/맨|제일/.test(much)) return { kind: "steps", steps: [{ type: "key", keys: mac ? (up ? "cmd up" : "cmd down") : up ? "ctrl home" : "ctrl end" }], did: up ? "맨 위로 갔습니다" : "맨 아래로 갔습니다" };
    const amount = much.includes("조금") ? 2 : much.includes("많이") ? 15 : 6;
    return { kind: "steps", steps: [{ type: "scroll", amount: up ? -amount : amount }], did: up ? "위로 올렸습니다" : "아래로 내렸습니다" };
  }

  const bare = text.replace(/\s*(?:키\s*)?(?:좀\s*)?(?:눌러|누르기|클릭|선택|열어|들어가|체크|골라)(?=[\s.!~해줘주봐요]|$).*$/, "").trim();
  const pressed = bare !== text; const core = (pressed ? bare : text.replace(POLITE, "")).replace(/(?:을|를|좀)$/, "").trim();
  if (!core) return null;
  const key = KEYS.find(([pattern]) => pattern.test(core));
  if (key) return { kind: "steps", steps: [{ type: "key", keys: key[1] }], did: `${key[2]}를 눌렀습니다` };
  if (COMBO.test(core)) { const keys = core.toLowerCase().split(/[\s+]+/).join(" "); return { kind: "steps", steps: [{ type: "key", keys }], did: `${keys}를 눌렀습니다` }; }
  if (!pressed || /(?:전체|모두|전부)\s*선택/.test(text)) {
    const plainText = text.replace(POLITE, "").trim();
    const shortcut = SHORTCUTS.find(([pattern]) => pattern.test(plainText));
    if (shortcut) return { kind: "steps", steps: [{ type: "key", keys: `${mac ? "cmd" : "ctrl"} ${shortcut[1]}` }], did: `${shortcut[2]}를 눌렀습니다` };
    if (!pressed) return null;
  }
  const twice = /\s*(?:두\s*번|더블)$/.test(core); const right = /\s*(?:오른쪽|우)\s*(?:버튼(?:으로)?)?$/.test(core);
  const target = core.replace(/\s*(?:두\s*번|더블|(?:오른쪽|우)\s*(?:버튼(?:으로)?)?)$/, "").replace(/(?:을|를)$/, "").trim();
  return target ? { kind: "target", target, ...(right ? { button: "right" as const } : {}), ...(twice ? { count: 2 as const } : {}) } : null;
}

const KIND = /\s*(?:버튼|아이콘|탭|메뉴|링크|입력칸|입력창|칸|체크박스|항목)$/;
const plainName = (value: string): string => value.normalize("NFC").toLowerCase().replace(/&(?=\w)/g, "").replace(/\([a-z]\)/g, "").replace(/[\s….:*'"“”‘’]/g, "");

export function targetCandidates(elements: ScreenElement[], typing: boolean): ScreenElement[] {
  return elements.filter((element) => element.action && element.enabled && element.name.trim() && (!typing || element.role === "edit" || element.role === "document" || element.role === "combobox"));
}

// 말한 것이 화면에 있는 이름 그대로이거나 "저장해 줘"처럼 말끝만 붙은 때 그것을 준다. "눌러"라고 하지 않아도 된다.
export function namedElement(said: string, candidates: ScreenElement[]): ScreenElement | null {
  const text = said.normalize("NFC").trim(); const short = text.replace(/\s*(?:(?:해|하기|하고|할래|할게|로\s*가|열어|열기)?\s*(?:좀\s*)?(?:줘요?|주세요|줄래요?|봐)?|이요?|요)[.!?\s]*$/, "");
  for (const wanted of new Set([text, short, text.replace(KIND, ""), short.replace(KIND, "")].map(plainName))) {
    const same = wanted ? candidates.filter((element) => plainName(element.name) === wanted) : [];
    if (same.length) return same.length === 1 ? same[0]! : null;
  }
  return null;
}

// "이름 저장 확인"처럼 이름을 이어 말했으면 첫 이름과 나머지로 나눈다. 모두 화면에 있는 이름일 때만 나눈다.
export function splitNames(said: string, candidates: ScreenElement[]): { first: ScreenElement; rest: string } | null {
  const words = said.trim().split(/\s+/); if (words.length < 2 || words.length > 12) return null;
  const covers = (from: number): boolean => from === words.length || words.some((_, index) => index >= from && namedElement(words.slice(from, index + 1).join(" "), candidates) !== null && covers(index + 1));
  for (let size = words.length - 1; size > 0; size -= 1) { const first = namedElement(words.slice(0, size).join(" "), candidates); if (first && covers(size)) return { first, rest: words.slice(size).join(" ") }; }
  return null;
}

// 말한 이름과 맞는 것이 딱 하나일 때만 고른다. 여럿이면 null이다.
export function matchTarget(target: string, candidates: ScreenElement[]): ScreenElement | null {
  for (const wanted of new Set([plainName(target), plainName(target.replace(KIND, ""))])) {
    if (!wanted) continue;
    const exact = candidates.filter((element) => plainName(element.name) === wanted);
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) return null;
    const partial = wanted.length > 1 ? candidates.filter((element) => plainName(element.name).includes(wanted)) : [];
    if (partial.length === 1) return partial[0]!;
  }
  return null;
}
