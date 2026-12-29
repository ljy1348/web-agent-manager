// 다른 Claude 세션이 보낸 메시지. Claude Code가 태그로 감싸 대기열과 기록에 남긴다(#294, #295).
export interface CrossSessionMessage {
  // 보낸 세션의 이름. 이름이 없으면 null이다.
  name: string | null;
  from: string;
  body: string;
}

const TAG = /<cross-session-message((?: [a-z-]+="[^"]*")*)>\n?([\s\S]*?)\n?<\/cross-session-message>/;

// 태그를 풀어 보낸 곳과 본문을 읽는다. 쉬는 세션이 받은 글은 앞뒤에 안내문이 붙어 있다.
export function parseCrossSessionMessage(text: string): CrossSessionMessage | null {
  const match = /^\s*(?:Another Claude session sent a message:\s*)?<cross-session-message\b/.test(text) ? TAG.exec(text) : null;
  if (!match) return null;
  const attribute = (name: string): string => new RegExp(` ${name}="([^"]*)"`).exec(match[1])?.[1] ?? "";
  return { name: attribute("from-name") || null, from: attribute("from"), body: match[2].trim() };
}

// 대화를 켜 둔 다른 곳(#296). blocked면 CLI가 이쪽의 입력을 막는다.
export interface OpenElsewhere {
  where: "app" | "editor" | "terminal" | "unknown";
  blocked: boolean;
}
