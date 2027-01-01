import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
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
  // 계정에 생긴 일이면 같은 계정을 쓰는 컴퓨터가 모두 같은 번호를 준다(#393).
  shared_id?: string | null;
}

// 메인 WAM이 앱 푸시로 전할 알림 기록. 메인이 자기 채팅 알림과 똑같이 보여주도록 푸시 제목과 내용도 남긴다(#152).
export class PushEventJournal implements Notifier {
  // 답하면 더 알릴 일이 없는 알림. 메인이 늦게 가져가거나 다시 보낼 때 지난 요청을 알리지 않게 한다(#432).
  private readonly open = new Map<string, () => boolean>();

  constructor(private readonly database: AppDatabase) {}

  async notify(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void> {
    // 메인이 이 컴퓨터를 직접 보고 알리므로 넘기면 같은 알림이 두 번 간다(#272).
    if (eventType === "computer_alert" || eventType === "computer_recovered") return;
    const id = crypto.createHash("sha256").update(eventId).digest("hex");
    if (presentation?.stillNeeded) this.open.set(id, presentation.stillNeeded);
    const title = presentation?.push?.title ?? presentation?.title ?? fcmTitle(eventType);
    this.database.prepare("INSERT OR IGNORE INTO push_event_journal(event_id, event_type, title, body, chat_id, shared_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, eventType.slice(0, 80), title.slice(0, 200), (presentation?.push?.body ?? text).slice(0, 1_000), presentation?.push?.chatId ?? null, presentation?.shared ?? null);
  }

  latest(): number {
    return (this.database.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM push_event_journal").get() as { seq: number }).seq;
  }

  list(after: number, limit = 100): PushEventRow[] {
    for (const [id, stillNeeded] of this.open) {
      if (stillNeeded()) continue;
      this.database.prepare("DELETE FROM push_event_journal WHERE event_id = ?").run(id);
      this.open.delete(id);
    }
    return this.database.prepare("SELECT seq, event_id, event_type, title, body, chat_id, shared_id FROM push_event_journal WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(after, Math.min(Math.max(limit, 1), 100)) as PushEventRow[];
  }

  prune(): void {
    this.database.prepare("DELETE FROM push_event_journal WHERE created_at < datetime('now', '-14 days')").run();
  }
}
