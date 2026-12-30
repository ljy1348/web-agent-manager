// 화면·알림·서버 오류가 함께 쓰는 여러 언어 지원의 바탕(#280).
// 한국어 문장이 그대로 열쇠다. 번역이 없으면 한국어 문장을 보여준다.

export const LANGUAGES = [
  { id: "ko", name: "한국어", locale: "ko-KR" },
  { id: "en", name: "English", locale: "en-US" },
  { id: "ja", name: "日本語", locale: "ja-JP" },
  { id: "zh-CN", name: "简体中文", locale: "zh-CN" },
] as const;

export type Language = typeof LANGUAGES[number]["id"];
export type TextValues = Record<string, string | number>;
// 수에 따라 모양이 바뀌는 언어는 values.count로 one/other를 고른다.
export type Translation = string | { one: string; other: string };
export type Catalog = Record<string, Translation>;
// 문장 대신 틀과 값으로 보내는 문구. 받는 쪽이 자기 언어로 바꾼다.
export interface LocalizedText { text: string; values?: TextValues }

export function isLanguage(value: unknown): value is Language {
  return LANGUAGES.some((language) => language.id === value);
}

// 브라우저·기기가 원하는 언어 순서에서 지원하는 첫 언어를 고른다. 하나도 없으면 영어다.
export function pickLanguage(preferred: readonly string[]): Language {
  for (const tag of preferred) {
    const lower = tag.toLowerCase();
    // 번체를 쓰는 사람에게 간체를 먼저 보이지 않고 다음 순위 언어를 본다.
    if (/^zh\b.*\b(hant|tw|hk|mo)\b/.test(lower)) continue;
    const base = lower.split("-")[0];
    const found = LANGUAGES.find((language) => language.id.toLowerCase().split("-")[0] === base);
    if (found) return found.id;
  }
  return "en";
}

// 서버나 공용 코드에 한국어로 적어 두고 화면에서 바꿔 보일 짧은 이름을 표시한다. 값은 그대로다.
export function phrase<const T extends string>(text: T): T {
  return text;
}

// 문장의 {이름} 자리에 값을 넣는다. 값이 없는 자리는 그대로 남겨 빠뜨린 것이 보이게 한다.
export function fillText(text: string, values: TextValues = {}): string {
  return text.replace(/\{(\w+)\}/g, (slot, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : slot));
}

// 문구 파일에서 번역을 찾아 값을 넣는다. 문구 파일에 없으면 한국어 문장으로 보여준다.
export function translate(catalog: Catalog, language: Language, text: string, values: TextValues = {}): string {
  const entry = Object.hasOwn(catalog, text) ? catalog[text] : text;
  if (typeof entry === "string") return fillText(entry, values);
  const one = new Intl.PluralRules(language).select(Number(values.count)) === "one";
  return fillText(one ? entry.one : entry.other, values);
}

// 다른 컴퓨터나 옛 버전이 보낸 값은 모양이 다를 수 있어 확인하고 쓴다.
export function isLocalizedText(value: unknown): value is LocalizedText {
  if (!value || typeof value !== "object") return false;
  const { text, values } = value as { text?: unknown; values?: unknown };
  if (typeof text !== "string" || !text) return false;
  return values === undefined || (!!values && typeof values === "object" && !Array.isArray(values)
    && Object.values(values).every((item) => typeof item === "string" || typeof item === "number"));
}
