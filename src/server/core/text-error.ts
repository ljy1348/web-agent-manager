import type { LocalizedText, TextValues } from "../../shared/i18n";
import { fillText } from "../../shared/i18n";

// 화면이 자기 언어로 바꿀 수 있게 문장 틀과 값을 함께 갖는 오류(#280). message에는 지금처럼 한국어 문장이 들어간다.
export class TextError extends Error {
  readonly localized: LocalizedText;

  constructor(text: string, values: TextValues = {}, readonly statusCode = 400) {
    super(fillText(text, values));
    this.name = "TextError";
    this.localized = { text, values };
  }
}

// 오류 응답 본문을 만든다. error는 옛 버전 화면도 읽는 한국어 문장이고, errorText는 번역에 쓴다.
export function errorBody(error: unknown): { error: string; errorText?: LocalizedText } {
  const message = error instanceof Error ? error.message : "서버 오류가 발생했습니다.";
  return error instanceof TextError ? { error: message, errorText: error.localized } : { error: message };
}
