import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import type { UsageAccountRow } from "../../shared/usage-account";
import { fcmTitle } from "./fcm";
import type { NotificationPresentation, Notifier } from "./notifier";

export interface PushEventRow {
  seq: number;
  event_id: string;
  event_type: string;
  // 이 값을 남기기 전에 생긴 이벤트와 예전 버전 WAM에는 없다.
  title?: string | null;
  body?: string | null;
  chat_id?: number | null;
}

// 메인 WAM이 앱 푸시로 전할 알림 기록. 메인이 자기 채팅 알림과 똑같이 보여주도록 푸시 제목과 내용도 남긴다(#152).
export class PushEventJournal implements Notifier {
  // mainWatches는 메인이 그 계정의 사용량을 직접 보고 있는지 알려 준다.
  constructor(private readonly database: AppDatabase, private readonly mainWatches: (row: UsageAccountRow) => boolean = () => false) {}

  async notify(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void> {
    // 메인이 이 컴퓨터를 직접 보고 알리므로 넘기면 같은 알림이 두 번 간다(#272).
    if (eventType === "computer_alert" || eventType === "computer_recovered") return;
    // 메인도 같은 계정의 초기화를 직접 알아채 알린다(#393).
    const account = presentation?.account;
    const usage = account && this.database.prepare("SELECT provider, account_key, details_json FROM usage_status WHERE provider = ? AND account_id = ?").get(account.provider, account.id) as UsageAccountRow | undefined;
    if (usage && this.mainWatches(usage)) return;
    const title = presentation?.push?.title ?? presentation?.title ?? fcmTitle(eventType);
    this.database.prepare("INSERT OR IGNORE INTO push_event_journal(event_id, event_type, title, body, chat_id) VALUES (?, ?, ?, ?, ?)")
      .run(crypto.createHash("sha256").update(eventId).digest("hex"), eventType.slice(0, 80), title.slice(0, 200), (presentation?.push?.body ?? text).slice(0, 1_000), presentation?.push?.chatId ?? null);
  }

  latest(): number {
    return (this.database.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM push_event_journal").get() as { seq: number }).seq;
  }

  list(after: number, limit = 100): PushEventRow[] {
    return this.database.prepare("SELECT seq, event_id, event_type, title, body, chat_id FROM push_event_journal WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(after, Math.min(Math.max(limit, 1), 100)) as PushEventRow[];
  }

  prune(): void {
    this.database.prepare("DELETE FROM push_event_journal WHERE created_at < datetime('now', '-14 days')").run();
  }
}
