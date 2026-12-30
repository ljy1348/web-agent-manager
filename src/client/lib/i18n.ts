import type { Catalog, Language, LocalizedText, TextValues } from "../../shared/i18n";
import { isLanguage, isLocalizedText, LANGUAGES, pickLanguage, plainText, translate } from "../../shared/i18n";

// 이 기기에서 고른 언어. "auto"는 브라우저 언어를 따른다.
export type LanguageChoice = Language | "auto";
const STORAGE_KEY = "web-agent-manager-language";

// TODO(#280): 기존 화면의 번역이 끝나면 true로 바꾸고 이 값과 쓰는 곳을 지운다.
// 그 전에는 고르지 않은 사람에게 한국어를 보여 반만 번역된 화면이 나오지 않게 한다.
export const TRANSLATION_READY = false;

// 저장 공간을 막아 둔 브라우저에서도 화면은 열려야 한다.
export function savedLanguageChoice(): LanguageChoice {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    return isLanguage(saved) ? saved : "auto";
  } catch {
    return "auto";
  }
}

// 고른 값과 브라우저 언어 순서로 실제로 보여줄 언어를 정한다.
export function resolveLanguage(choice: LanguageChoice, preferred: readonly string[], ready = TRANSLATION_READY): Language {
  if (choice !== "auto") return choice;
  return ready ? pickLanguage(preferred) : "ko";
}

// 고른 언어의 문구만 내려받는다. 못 받으면 한국어로라도 화면을 연다.
async function loadCatalog(target: Language): Promise<{ language: Language; catalog: Catalog }> {
  try {
    if (target === "en") return { language: target, catalog: (await import("../../shared/locales/en")).default };
    if (target === "ja") return { language: target, catalog: (await import("../../shared/locales/ja")).default };
    if (target === "zh-CN") return { language: target, catalog: (await import("../../shared/locales/zh-CN")).default };
  } catch (error) {
    console.warn("언어 문구를 받지 못해 한국어로 표시합니다", error);
  }
  return { language: "ko", catalog: {} };
}

// 모듈이 열릴 때 정하므로 파일 맨 위에 둔 문구에도 t()를 쓸 수 있다. 한국어는 내려받을 것이 없어 기다리지 않는다.
const loaded = await loadCatalog(typeof window === "undefined" ? "ko" : resolveLanguage(savedLanguageChoice(), window.navigator?.languages ?? []));
export const language = loaded.language;
export const locale = LANGUAGES.find((item) => item.id === language)!.locale;
if (typeof document !== "undefined" && document.documentElement) document.documentElement.lang = language;

// 한국어 문장을 고른 언어로 바꾼다. 값은 "파일 {count}개"처럼 자리를 두고 넘긴다.
// 같은 말이 뜻에 따라 다르게 번역되면 "수정||바꾼 날짜"처럼 뒤에 뜻을 적는다. 한국어 화면에는 앞부분만 나온다.
export function t(text: string, values?: TextValues): string {
  return translate(loaded.catalog, language, Object.hasOwn(loaded.catalog, text) ? text : text.split("||")[0], values);
}

// 공용 코드나 서버가 한국어로 준 이름(phrase)을 고른 언어로 바꾼다. 번역에 없는 이름은 받은 그대로 보여준다.
export function tLabel(label: string | LocalizedText): string {
  return typeof label === "string" ? t(label) : t(label.text, label.values);
}

// 서버가 보낸 오류를 고른 언어로 바꾼다. 옛 버전 서버나 번역에 없는 문장은 받은 그대로 보여준다.
export function serverText(body: { error?: unknown; errorText?: unknown }): string | null {
  if (isLocalizedText(body.errorText)) return translate(loaded.catalog, language, body.errorText.text, body.errorText.values);
  return typeof body.error === "string" && body.error ? translate(loaded.catalog, language, body.error) : null;
}

// 서버가 보낸 상태나 이유를 고른 언어로 바꾼다. text는 값이 낀 문장의 틀과 값이고, 옛 버전 서버는 보내지 않는다.
// DB에 저장한 JSON 그대로도 받는다. 이때 두 칸이 다른 문장이면 앞의 이유가 남은 것이라 틀을 쓰지 않는다.
export function serverLabel(label: unknown, text?: unknown): string {
  let errorText = text;
  if (typeof text === "string") try {
    errorText = JSON.parse(text);
    if (!isLocalizedText(errorText) || !plainText(errorText).startsWith(String(label ?? ""))) errorText = undefined;
  } catch { errorText = undefined; }
  return serverText({ error: label, errorText }) ?? "";
}

// 서버가 보낸 글 목록을 고른 언어로 바꾼다. texts는 옛 버전 서버와 옛 기록에는 없다.
export function serverLabels(labels: readonly unknown[], texts?: readonly unknown[]): string[] {
  return (texts ?? labels).map((item) => typeof item === "string" ? serverLabel(item) : serverLabel(null, item));
}

// 서버가 보낸 이유 목록을 고른 언어로 바꿔 잇는다. texts는 옛 버전 서버와 옛 기록에는 없다.
export function serverList(labels: readonly unknown[], texts: readonly unknown[] | undefined): string {
  return serverLabels(labels, texts).join(", ");
}

// 언어를 저장하고 화면을 새로 연다. 이미 그려진 문구까지 한 번에 바뀐다.
export function changeLanguage(choice: LanguageChoice): void {
  if (choice === "auto") window.localStorage.removeItem(STORAGE_KEY);
  else window.localStorage.setItem(STORAGE_KEY, choice);
  window.location.reload();
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return value.toLocaleString(locale, options);
}

// 날짜와 시각을 고른 언어의 표기로 적는다.
export function formatDate(value: Date | number, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(locale, options).format(value);
}
