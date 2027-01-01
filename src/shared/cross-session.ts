// 다른 Claude 세션이 보낸 메시지. Claude Code가 태그로 감싸 대기열과 기록에 남긴다(#294, #295).
export interface CrossSessionMessage {
  // 보낸 세션의 이름. 이름이 없으면 null이다.
  name: string | null;
  from: string;
  body: string;
}

// 본문에 같은 태그가 적혀 있을 수 있어 마지막 닫는 태그까지 읽는다.
const TAG = /^\s*(Another Claude session sent a message:\s*)?<cross-session-message((?: [a-z-]+="[^"]*")*)>\n?([\s\S]*)<\/cross-session-message>([\s\S]*)$/;

// 태그를 풀어 보낸 곳과 본문을 읽는다. 쉬는 세션이 받은 글은 앞뒤에 안내문이 붙어 있다.
export function parseCrossSessionMessage(text: string): CrossSessionMessage | null {
  const match = TAG.exec(text);
  // 앞의 안내문이 없는데 뒤에 글이 더 있으면 사용자가 태그를 인용한 글이다(#303).
  if (!match || (!match[1] && match[4].trim())) return null;
  const attribute = (name: string): string => new RegExp(` ${name}="([^"]*)"`).exec(match[2])?.[1] ?? "";
  return { name: attribute("from-name") || null, from: attribute("from"), body: match[3].trim() };
}

// 대화를 켜 둔 다른 곳(#296). blocked면 CLI가 이쪽의 입력을 막는다.
export interface OpenElsewhere {
  where: "app" | "editor" | "terminal" | "unknown";
  blocked: boolean;
}
