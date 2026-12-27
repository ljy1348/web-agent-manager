export const ADMIN_COMMAND_MESSAGE = "/나 !로 시작하는 명령은 관리자만 보낼 수 있습니다.";

// CLI가 대화가 아니라 명령으로 읽는 글인지 본다. '!'는 승인을 묻지 않는 셸 명령, '/'는 CLI 명령이다.
// CLI는 앞에 있는 보이지 않는 문자를 떼고 읽을 수 있어 같은 기준으로 본다.
export function promptCommandKind(text: string): "shell" | "slash" | null {
  const first = text.replace(/^[\s\p{C}\p{Z}]+/u, "")[0];
  if (first === "!" || first === "！") return "shell";
  return first === "/" || first === "／" ? "slash" : null;
}
