export const ADMIN_COMMAND_MESSAGE = "/나 !로 시작하는 명령은 관리자만 보낼 수 있습니다.";

// 질문의 선택지 가운데 글을 직접 적는 칸인지 본다. 화면과 서버가 같은 기준을 써야 다른 선택지에 글이 붙지 않는다.
export function isWriteInOption(label: string): boolean {
  return /^(?:(?:other|write[- ]?in|type something)\b|직접\s*입력)/i.test(label.trim());
}

// CLI가 대화가 아니라 명령으로 읽는 글인지 본다. '!'는 승인을 묻지 않는 셸 명령, '/'는 CLI 명령이다.
// CLI는 앞에 있는 보이지 않는 문자를 떼고 읽을 수 있어 같은 기준으로 본다.
export function promptCommandKind(text: string): "shell" | "slash" | null {
  const first = text.replace(/^[\s\p{C}\p{Z}]+/u, "")[0];
  if (first === "!" || first === "！") return "shell";
  return first === "/" || first === "／" ? "slash" : null;
}
