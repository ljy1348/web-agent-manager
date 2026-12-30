// CLI는 받은 글의 탭·줄바꿈·연속 공백을 다르게 기록하기도 한다. 같은 글인지 견주기 전에 공백을 하나로 줄인다(#246).
export function normalizePrompt(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const bare = (value: string): string => value.replace(/\s+/g, "");

// 빈칸과 줄바꿈을 빼고 같은 글인지 본다. 윈도우에서는 붙여넣은 글의 줄바꿈이 전부 또는 일부 사라져 기록된다(#340).
export function promptsMatch(recorded: string, expected: string): boolean {
  return Boolean(bare(expected)) && bare(recorded) === bare(expected);
}

// 입력창에 남아 있던 글 뒤에 붙어 전송된 것(#100)까지 같은 요청으로 본다. 짧은 글은 우연히 겹칠 수 있어 뺀다.
export function deliveredPromptMatches(recorded: string, expected: string): boolean {
  return promptsMatch(recorded, expected) || (normalizePrompt(expected).length >= 40 && bare(recorded).endsWith(bare(expected)));
}
