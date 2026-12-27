// CLI는 받은 글의 탭·줄바꿈·연속 공백을 다르게 기록하기도 한다. 같은 글인지 견주기 전에 공백을 하나로 줄인다(#246).
export function normalizePrompt(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
