// Android 앱은 알림에서 12자리 이하 숫자만 받으므로, 연결된 컴퓨터의 채팅은 실제 채팅 번호와 겹치지 않는 큰 번호로 가리킨다(#155).
export const REMOTE_CHAT_LINK_BASE = 900_000_000_000;

// 연결된 컴퓨터의 채팅을 가리키는 번호인지 본다.
export function isRemoteChatLink(value: number): boolean {
  return Number.isSafeInteger(value) && value > REMOTE_CHAT_LINK_BASE && value < 1_000_000_000_000;
}

// 컴퓨터 이상 알림을 가리키는 번호(#273). 앱을 새로 깔지 않아도 알림을 눌러 그 컴퓨터를 열 수 있게 같은 자리에 싣는다.
export const COMPUTER_ALERT_LINK_BASE = 800_000_000_000;

// 웹사이트·백업 확인과 받은 알림을 가리키는 번호(#278).
export const WATCH_LINK = 700_000_000_000;

// 채팅 번호가 아니라 알림이 가리키는 번호인지 확인한다.
export function isNotificationLink(value: number): boolean {
  return isRemoteChatLink(value) || isComputerAlertLink(value) || value === WATCH_LINK;
}

export function isComputerAlertLink(value: number): boolean {
  return Number.isSafeInteger(value) && value > COMPUTER_ALERT_LINK_BASE && value < REMOTE_CHAT_LINK_BASE;
}
