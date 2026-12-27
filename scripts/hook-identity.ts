import process from "node:process";

// 훅을 보낸 채팅을 서버가 확인할 헤더를 만든다. WAM 채팅이 아니면 null이다.
// TODO: 공용 토큰은 이전 버전에서 시작한 채팅의 환경에만 있다. 그런 채팅이 없어지면 지운다.
export function hookIdentity(): Record<string, string> | null {
  const ref = process.env.WEB_AGENT_MANAGER_CHAT_REF;
  if (ref) return { "X-WAM-Chat-Ref": ref };
  const token = process.env.WEB_AGENT_MANAGER_HOOK_TOKEN ?? process.env.MYAGENT_HOOK_TOKEN;
  const chatId = process.env.WEB_AGENT_MANAGER_CHAT_ID;
  return token && chatId ? { Authorization: `Bearer ${token}`, "X-WAM-Chat-Id": chatId } : null;
}
