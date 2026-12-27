// 대화 검색에 쓰는 글자 처리(#162). 색인하는 프로세스와 찾는 서버가 같은 규칙을 써야 한다.

// 자모 표현과 대소문자가 달라도 같은 글자로 본다.
export function normalizeSearchText(text: string): string { return text.normalize("NFC").toLowerCase(); }

// 두 글자씩 겹쳐 자른 조각. "테스트" → 테스, 스트. 조각을 이어진 순서로 찾으면 두 글자 단어도 부분 일치로 찾을 수 있다.
// 문장부호도 찾을 수 있게 글자 대신 코드 값으로 적는다.
function wordGrams(word: string): string[] {
  const codes = Array.from(word, (letter) => letter.codePointAt(0)!.toString(36));
  return codes.slice(1).map((code, index) => `${codes[index]}x${code}`);
}

export function searchGrams(text: string): string { return normalizeSearchText(text).split(/\s+/).flatMap(wordGrams).join(" "); }

// 검색어를 낱말로 나눈다. 한 글자는 거의 모든 글에 있어 빼고, 남는 것이 없으면 찾지 않는다.
export function searchTerms(query: string): string[] {
  return [...new Set(normalizeSearchText(query.slice(0, 200)).split(/\s+/).filter((term) => Array.from(term).length >= 2))].slice(0, 10);
}

// 모든 낱말이 들어 있는 글을 찾는 FTS5 식.
export function searchExpression(terms: string[]): string { return terms.map((term) => `"${wordGrams(term).join(" ")}"`).join(" AND "); }

// 처음 맞은 곳 주변만 잘라 보여준다. 줄바꿈은 빈칸으로 바꾼다.
export function searchSnippet(text: string, terms: string[], width = 160): string {
  const flat = text.normalize("NFC").replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const found = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0);
  const start = Math.max(0, (found.length ? Math.min(...found) : 0) - Math.floor(width / 4));
  const piece = Array.from(flat.slice(start, start + width)).join("").replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
  return `${start > 0 ? "…" : ""}${piece}${start + width < flat.length ? "…" : ""}`;
}
