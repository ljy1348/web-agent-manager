// CLI가 초기화 시각 뒤에 붙이는 안내("· 2h 2m of 5h", "· day 4 of 7")와 연도를 떼고 시각만 남긴다. ISO 시각은 그대로 둔다(#321).
export function plainResetText(value: string): string {
  return value.replace(/\s+·.*$/s, "").replace(/^([A-Za-z]{3,9}\.?\s+\d{1,2}),?\s+\d{4},\s*/, "$1, ").trim();
}
