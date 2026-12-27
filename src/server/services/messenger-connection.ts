// Slack·Discord 연결이 함께 쓰는 형식과 작은 도구(#166).

export type MessengerName = "slack" | "discord";
export type MessengerState = "off" | "connecting" | "connected" | "error";

// 스레드를 가리키는 주소. Discord DM처럼 스레드가 없으면 threadId가 빈 문자열이다.
export interface MessengerTarget { channelId: string; threadId: string }

export interface IncomingMessage extends MessengerTarget {
  id: string;
  // 이미 이어지는 대화 안에서 온 글인지. 아니면 새 채팅을 시작한다.
  inThread: boolean;
  direct: boolean;
  userId: string;
  text: string;
  sentAt: number;
  hasFiles: boolean;
}

export interface IncomingAction {
  userId: string;
  value: string;
  // 버튼이 있던 자리(채널이나 스레드)와 메시지. 우리가 올린 버튼인지 확인하는 데 쓴다.
  placeId: string;
  messageId: string;
  // 누른 사람에게만 보이는 안내를 보낸다.
  whisper(text: string): Promise<void>;
  // 버튼이 있던 메시지를 결과로 바꾸고 버튼을 지운다.
  close(text: string): Promise<void>;
}

export interface MessengerHandlers {
  message(message: IncomingMessage): void;
  action(action: IncomingAction): void;
  state(state: MessengerState, error?: string): void;
  // 연결을 새로 맺었다. 끊긴 동안 온 글을 확인할 때다.
  ready(): void;
}

export interface MessengerButton { label: string; value: string; danger?: boolean }

export interface MessengerConnection {
  start(): void;
  stop(): void;
  // 새 요청에 답을 달 자리를 만든다.
  openThread(message: IncomingMessage, title: string): Promise<MessengerTarget>;
  send(target: MessengerTarget, text: string, buttons?: MessengerButton[]): Promise<string>;
  // 보낸 메시지를 고치고 버튼을 지운다.
  replace(target: MessengerTarget, messageId: string, text: string): Promise<void>;
  // 기준 메시지 뒤에 온 글 가운데 이 봇에게 보낸 것만 오래된 순서로 돌려준다.
  missed(target: MessengerTarget, afterId: string, direct: boolean): Promise<IncomingMessage[]>;
}

// 토큰을 메모리에 들고 있지 않고 쓸 때만 꺼낸다.
export type SecretReader = (name: "bot" | "app", use: (secret: string) => Promise<void>) => Promise<void>;

// 다시 연결하기 전에 기다릴 시간. 실패가 이어지면 5분까지 늘리고, 여러 대가 한꺼번에 몰리지 않게 흩는다.
export function reconnectDelay(failures: number): number {
  return Math.min(300_000, 1_000 * 2 ** Math.min(failures, 9)) * (0.75 + Math.random() * 0.5);
}

// 긴 답을 메신저 한도에 맞춰 나눈다. 되도록 줄이나 빈칸에서 자르고, 코드 블록이 끊기면 다시 연다.
export function splitText(text: string, limit: number, maxParts = 5): { parts: string[]; truncated: boolean } {
  const parts: string[] = [];
  let rest = text.trim();
  let fence = "";
  while (rest && parts.length < maxParts) {
    const room = limit - fence.length - 5;
    let cut = rest.length;
    if (cut > room) {
      const lineBreak = rest.lastIndexOf("\n", room);
      const space = rest.lastIndexOf(" ", room);
      cut = lineBreak > room / 2 ? lineBreak : space > room / 2 ? space : room;
      // 그림 문자 한가운데를 자르지 않는다.
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut -= 1;
    }
    const piece = (fence ? `${fence}\n` : "") + rest.slice(0, cut);
    const fences = piece.match(/^```\w*/gm) ?? [];
    fence = fences.length % 2 ? fences[fences.length - 1].slice(0, 20) : "";
    parts.push(fence ? `${piece}\n\`\`\`` : piece);
    rest = rest.slice(cut).replace(/^\n| +/, "");
  }
  return { parts, truncated: rest.length > 0 };
}
