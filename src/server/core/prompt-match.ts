// CLI는 받은 글의 탭·줄바꿈·연속 공백을 다르게 기록하기도 한다. 같은 글인지 견주기 전에 공백을 하나로 줄인다(#246).
export function normalizePrompt(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

// Windows ConPTY 붙여넣기 등에서 줄바꿈이 사라져 앞뒤 줄이 붙어 기록된 경우도 같은 요청으로 인정한다(#340).
export function promptsMatch(recorded: string, expected: string): boolean {
  const content = normalizePrompt(recorded);
  const wanted = normalizePrompt(expected);
  if (!wanted) return false;
  if (content === wanted) return true;
  const joined = normalizePrompt(expected.replace(/\r?\n/g, ""));
  return content === joined;
}
