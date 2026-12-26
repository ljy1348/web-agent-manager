import { stripAnsi } from "../core/security";

const BOX_EDGE = /^[╭╰─━]{1}[─━]{8}/;

// '!'로 시작해 셸 모드로 바뀐 입력창의 글을 '!'까지 붙여 돌려준다. 그런 입력창이 없으면 null(#195).
// 답변 본문의 '!'와 헷갈리지 않게 바로 위와 아래에 입력창 테두리가 있을 때만 인정한다.
// 비어 있는 셸 모드도 "!"로 돌려준다. 빈 입력창으로 보면 다음 글이 셸 명령으로 실행된다.
export function readShellModeDraft(output: string): string | null {
  const lines = stripAnsi(output).replace(/\u00a0/g, " ").split(/\r?\n/)
    .map((line) => line.trim().replace(/^[│|]\s*/, "").replace(/\s*[│|]$/, "").trim()).filter(Boolean);
  for (let index = lines.length - 1; index > 0 && index >= lines.length - 10; index -= 1) {
    if (!/^!(?:\s|$)/.test(lines[index])) continue;
    if (!BOX_EDGE.test(lines[index - 1]) || !lines.slice(index + 1).some((line) => BOX_EDGE.test(line))) continue;
    const typed = lines[index].slice(1).trim();
    return !typed || /^Try\s+"/i.test(typed) ? "!" : `! ${typed}`;
  }
  return null;
}
