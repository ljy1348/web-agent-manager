export interface NotificationPresentation {
  title?: string;
  // Android 앱 푸시(FCM)에만 쓰는 제목·본문·이동할 채팅. Slack·ntfy는 기존 title·text를 그대로 쓴다.
  push?: { title: string; body: string; chatId?: number };
  // 채팅이나 컴퓨터가 아니라 계정에 생긴 일이면 그 계정. 같은 계정을 쓰는 컴퓨터가 여럿이면 한 대만 알린다(#393).
  account?: { provider: string; id: number };
}

// 운영 알림을 보낼 수 있는 채널의 공통 계약(Slack, ntfy 등). 이벤트 ID 기준 중복 전송 방지는
// 각 채널 구현체가 알아서 책임진다(채널마다 전송 성공/실패가 다를 수 있어 공유하지 않는다).
export interface Notifier {
  notify(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void>;
}

// 등록된 모든 채널에 동시에 알림을 보낸다. 한 채널이 실패해도(설정 안 됨, 네트워크 오류 등)
// 다른 채널 전송에는 영향을 주지 않는다.
export class NotificationHub implements Notifier {
  constructor(private readonly channels: Notifier[]) {}

  // 다른 서비스가 준비된 뒤에 만들 수 있는 채널을 나중에 붙인다.
  add(channel: Notifier): void { this.channels.push(channel); }

  async notify(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void> {
    await Promise.all(this.channels.map((channel) => channel.notify(eventId, eventType, text, presentation).catch(() => undefined)));
  }
}
