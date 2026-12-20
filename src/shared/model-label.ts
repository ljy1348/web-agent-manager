// Claude 모델 id("claude-opus-5-5", "claude-haiku-4-5-20251001")를 화면 표시 이름("Opus 5.5", "Haiku 4.5")으로 바꾼다.
// 연속된 숫자 조각은 버전이라 점으로 잇고, 끝의 8자리 날짜 접미사는 뺀다.
export function formatClaudeModelId(id: string): string {
  const parts = id.replace(/^claude-/, "").replace(/-\d{8}$/, "").split("-").filter(Boolean);
  const words: string[] = [];
  for (const part of parts) {
    const previous = words[words.length - 1];
    if (/^\d+$/.test(part) && previous !== undefined && /^\d+(?:\.\d+)*$/.test(previous)) words[words.length - 1] = `${previous}.${part}`;
    else words.push(/^\d+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1));
  }
  return words.join(" ");
}

// 예전 형식으로 저장된 표시 이름("Opus 5 5", "Haiku 4 5 20251001")을 새 형식으로 바꾼다. 해당하지 않으면 그대로 둔다.
export function normalizeClaudeModelLabel(label: string): string {
  return /^[A-Za-z]+(?: \d+)+$/.test(label) ? formatClaudeModelId(label.replace(/ /g, "-")) : label;
}
