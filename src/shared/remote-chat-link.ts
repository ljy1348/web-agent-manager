// Android 앱은 알림에서 12자리 이하 숫자만 받으므로, 연결된 컴퓨터의 채팅은 실제 채팅 번호와 겹치지 않는 큰 번호로 가리킨다(#155).
export const REMOTE_CHAT_LINK_BASE = 900_000_000_000;

// 연결된 컴퓨터의 채팅을 가리키는 번호인지 본다.
export function isRemoteChatLink(value: number): boolean {
  return Number.isSafeInteger(value) && value > REMOTE_CHAT_LINK_BASE && value < 1_000_000_000_000;
}
