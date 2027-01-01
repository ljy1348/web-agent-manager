import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";

const log = createLogger("notifier");

// 계정에 생긴 일의 번호를 만든다. 계정 비교값을 아직 읽지 못했으면 다른 계정과 섞일 수 있어 만들지 않는다.
// agy는 비교값이 아예 없어 일의 내용(창과 초기화 시각)만으로 견준다.
export function sharedEventId(database: AppDatabase, provider: string, accountId: number, what: string): string | undefined {
  const row = database.prepare("SELECT account_key FROM usage_status WHERE provider = ? AND account_id = ?").get(provider, accountId) as { account_key: string | null } | undefined;
  if (!row?.account_key && provider !== "antigravity") return undefined;
  return crypto.createHash("sha256").update(JSON.stringify([provider, row?.account_key ?? "", what])).digest("hex");
}

export interface NotificationPresentation {
  title?: string;
  // Android 앱 푸시(FCM)에만 쓰는 제목·본문·이동할 채팅. Slack·ntfy는 기존 title·text를 그대로 쓴다.
  push?: { title: string; body: string; chatId?: number };
  // 계정에 생긴 일이면 어느 컴퓨터가 알아채도 같은 번호. 앱 푸시는 이 번호로 기기마다 한 번만 보낸다(#393).
  shared?: string;
  // 아직 알려야 하는지. 실패해서 다시 보내기 직전에 본다. 이미 답한 권한 요청은 다시 알리지 않는다(#432).
  stillNeeded?: () => boolean;
}

// 운영 알림을 보낼 수 있는 채널의 공통 계약(Slack, ntfy 등). 이벤트 ID 기준 중복 전송 방지는
// 각 채널 구현체가 알아서 책임진다(채널마다 전송 성공/실패가 다를 수 있어 공유하지 않는다).
// 상대가 받지 못한 것이 분명하고 다시 보내면 될 실패는 SendLater로 알린다. 다른 실패는 다시 보내지 않는다(#432).
export interface Notifier {
  notify(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void>;
}

// 받지 못한 것이 분명해 나중에 다시 보내도 두 번 가지 않는 실패.
export class SendLater extends Error {}

// 받는 쪽이 잠시 받지 못한 답인지 본다. 504는 이미 넘어갔을 수 있어 뺀다.
export function isTemporaryStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500 && status !== 504;
}

// 연결하기 전에 실패해 상대가 받지 못한 것이 분명한지 본다. 답을 기다리다 끊긴 것은 이미 받았을 수 있다.
export function neverArrived(error: unknown): boolean {
  const { code, syscall, cause, errors } = (error ?? {}) as { code?: string; syscall?: string; cause?: unknown; errors?: unknown[] };
  if (["ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "") || syscall === "connect") return true;
  return errors?.length ? errors.every(neverArrived) : cause !== undefined && neverArrived(cause);
}

// 연결에 걸리는 시간(내장 fetch는 10초)보다 길게 두어, 연결하지 못한 것과 답이 늦은 것을 가른다.
export const SEND_TIMEOUT_MS = 15_000;
// 실패한 알림을 다시 보내기까지 기다리는 시간. 모두 실패하면 그만둔다.
const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];

// 등록된 모든 채널에 동시에 알림을 보낸다. 한 채널이 실패해도(설정 안 됨, 네트워크 오류 등)
// 다른 채널 전송에는 영향을 주지 않는다. 실패한 채널만 간격을 늘려 가며 다시 보내고, 부른 쪽은 기다리지 않는다(#432).
// 이미 받은 기기와 채널은 각 채널의 전송 기록이 걸러 낸다. 다시 보낼 것은 메모리에만 있어 서버를 다시 시작하면 잊는다.
export class NotificationHub implements Notifier {
  constructor(private readonly channels: Notifier[]) {}

  // 다른 서비스가 준비된 뒤에 만들 수 있는 채널을 나중에 붙인다.
  add(channel: Notifier): void { this.channels.push(channel); }

  async notify(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void> {
    await Promise.all(this.channels.map((channel) => this.send(channel, [eventId, eventType, text, presentation], 0)));
  }

  // 한 채널에 보내고, 실패하면 다음에 다시 보내도록 예약한다.
  private async send(channel: Notifier, event: Parameters<Notifier["notify"]>, tried: number): Promise<void> {
    try { await channel.notify(...event); } catch (error) {
      if (!(error instanceof SendLater)) return;
      const delay = RETRY_DELAYS_MS[tried];
      if (delay === undefined) { log.warn("notify_gave_up", { eventType: event[1], tries: tried + 1, error: error.message }); return; }
      setTimeout(() => {
        // 물어보다 실패하면(지운 채팅 등) 보내지 않는다.
        try { if (event[3]?.stillNeeded?.() === false) return; } catch { return; }
        void this.send(channel, event, tried + 1);
      }, delay).unref();
    }
  }
}
