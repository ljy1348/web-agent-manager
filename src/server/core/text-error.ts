import { fillText, isLocalizedText, plainText, type LocalizedText, type Message, type TextValues } from "../../shared/i18n";

const DETAIL_LENGTH = 500;

// 화면이 자기 언어로 바꿀 수 있게 문장 틀과 값을 함께 갖는 오류(#280). message에는 지금처럼 한국어 문장이 들어간다.
export class TextError extends Error {
  readonly localized: LocalizedText;

  constructor(text: string, values: TextValues = {}, readonly statusCode = 400) {
    super(fillText(text, values));
    this.name = "TextError";
    this.localized = { text, values };
  }

  // 이미 틀과 값으로 받은 문장을 오류로 만든다.
  static from({ text, values }: LocalizedText, statusCode = 400): TextError {
    return new this(text, values, statusCode);
  }
}

// 다른 오류의 이유를 문장에 끼울 때 쓴다. 번역할 수 있는 오류면 틀과 값을 그대로 넘긴다.
export function errorValue(error: unknown): Message {
  return error instanceof TextError ? error.localized : error instanceof Error ? error.message : String(error);
}

// 값마다 글을 detail만큼만 남긴다. 긴 오류 원문이 통째로 저장되거나 화면에 나가지 않는다.
function shorten(text: LocalizedText): LocalizedText {
  return { text: text.text.slice(0, DETAIL_LENGTH), values: Object.fromEntries(Object.entries(text.values ?? {}).map(([name, value]) => [name, typeof value === "string" ? value.slice(0, DETAIL_LENGTH) : typeof value === "object" ? shorten(value) : value])) };
}

// 이유를 저장할 두 칸. detail은 한국어 문장이고, detail_text는 값이 낀 문장의 틀과 값이다.
export function storedDetail(message: Message): { detail: string; detail_text: string | null } {
  return { detail: plainText(message).slice(0, DETAIL_LENGTH), detail_text: typeof message === "string" ? null : JSON.stringify(shorten(message)) };
}

// 저장해 둔 틀과 값을 읽는다. 함께 저장한 한국어 문장(saved)과 다르면 앞의 이유가 남은 것이라 쓰지 않는다. 한쪽만 비우거나 옛 버전이 고친 때다.
export function savedText(json: string | null | undefined, saved: string | null | undefined): LocalizedText | undefined {
  if (!json || !saved) return undefined;
  try { const value: unknown = JSON.parse(json); return isLocalizedText(value) && plainText(value).slice(0, Math.max(saved.length, DETAIL_LENGTH)) === saved ? value : undefined; } catch { return undefined; }
}

// 다른 WAM이 오류로 답한 본문에서 이유를 꺼낸다. 이유가 없으면 fallback을 쓴다.
export function replyReason(body: unknown, fallback: string | number): string | number | LocalizedText {
  const { error, errorText } = (body ?? {}) as { error?: unknown; errorText?: unknown };
  if (isLocalizedText(errorText)) return errorText;
  return typeof error === "string" && error ? error : fallback;
}

// 다른 WAM이 오류로 답한 본문을 이 WAM의 오류로 바꾼다. 이유가 없으면 fallback을 쓴다.
export function replyError(body: unknown, fallback: LocalizedText, statusCode = 400): Error {
  const { error, errorText } = (body ?? {}) as { error?: unknown; errorText?: unknown };
  if (isLocalizedText(errorText)) return TextError.from(errorText, statusCode);
  return typeof error === "string" && error ? Object.assign(new Error(error), { statusCode }) : TextError.from(fallback, statusCode);
}

// 오류 응답 본문을 만든다. error는 옛 버전 화면도 읽는 한국어 문장이고, errorText는 번역에 쓴다.
export function errorBody(error: unknown): { error: string; errorText?: LocalizedText } {
  const message = error instanceof Error ? error.message : "서버 오류가 발생했습니다.";
  return error instanceof TextError ? { error: message, errorText: error.localized } : { error: message };
}
