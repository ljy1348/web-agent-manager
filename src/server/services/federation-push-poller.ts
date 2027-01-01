import { canManage } from "../../shared/computer-status";
import { REMOTE_CHAT_LINK_BASE } from "../../shared/remote-chat-link";
import type { AppDatabase } from "../core/database";
import type { FederationService } from "./federation";
import { fcmTitle, type FcmNotifier } from "./fcm";
import type { PushEventRow } from "./push-event-journal";

// 연결된 컴퓨터의 알림에 컴퓨터 이름을 붙인다. 채팅 번호는 이 컴퓨터의 번호와 헷갈리므로 뺀다.
// 제목·내용을 보내지 않는 예전 버전이면 알림 종류만 보여준다(#152).
export function remotePushMessage(computer: string, event: PushEventRow): { title: string; body: string } {
  const title = typeof event.title === "string" && event.title ? event.title.replace(/(^|· )#\d+ · /, "$1") : fcmTitle(event.event_type);
  const body = typeof event.body === "string" && event.body ? event.body : "내용을 보려면 이 컴퓨터의 WAM을 업데이트하세요.";
  // 계정에 생긴 일은 어느 컴퓨터가 알려도 같다.
  return { title: (event.shared_id ? title : `${computer} · ${title}`).slice(0, 250), body: body.slice(0, 1_000) };
}

// 연결된 컴퓨터의 채팅을 가리키는 번호를 만든다. 같은 채팅은 늘 같은 번호다(#155).
export function remoteChatLink(database: AppDatabase, nodeId: string, chatId: unknown): number | undefined {
  if (!Number.isSafeInteger(chatId) || Number(chatId) <= 0) return undefined;
  database.prepare("INSERT OR IGNORE INTO federation_chat_links(node_id, chat_id) VALUES (?, ?)").run(nodeId, chatId);
  const row = database.prepare("SELECT id FROM federation_chat_links WHERE node_id = ? AND chat_id = ?").get(nodeId, chatId) as { id: number };
  return REMOTE_CHAT_LINK_BASE + row.id;
}

// 알림에 실었던 번호가 어느 컴퓨터의 어느 채팅인지 찾는다.
export function resolveRemoteChatLink(database: AppDatabase, link: number): { nodeId: string; chatId: number } | null {
  return database.prepare("SELECT node_id AS nodeId, chat_id AS chatId FROM federation_chat_links WHERE id = ?")
    .get(link - REMOTE_CHAT_LINK_BASE) as { nodeId: string; chatId: number } | undefined ?? null;
}

// 중앙 WAM만 원격 이벤트의 커서를 가진다. 연결이 끊기면 커서를 유지해 복귀 뒤 재개한다.
export class FederationPushPoller {
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(private readonly database: AppDatabase, private readonly federation: FederationService, private readonly fcm: FcmNotifier) {}

  start(): void {
    if (!this.fcm.status().enabled || this.timer) return;
    void this.poll().catch(() => undefined);
    this.timer = setInterval(() => { void this.poll().catch(() => undefined); }, 15_000);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  async poll(): Promise<void> {
    if (this.busy || !this.fcm.status().enabled) return;
    this.busy = true;
    try {
      for (const node of this.federation.list().filter(canManage)) {
        try { await this.pollNode(node.id, node.name); } catch { /* 오프라인 노드는 다음 주기에 같은 커서에서 재시도 */ }
      }
    } finally { this.busy = false; }
  }

  private async pollNode(nodeId: string, computer: string): Promise<void> {
    const row = this.database.prepare("SELECT last_seq FROM federation_push_cursors WHERE node_id = ?")
      .get(nodeId) as { last_seq: number } | undefined;
    const after = row?.last_seq ?? 0;
    const result = await this.federation.request(nodeId, `/federation/push-events?after=${after}`, "GET", undefined, 10_000);
    if (result.status !== 200) throw new Error(`원격 알림 조회 실패 (${result.status})`);
    const decoded = JSON.parse(Buffer.from(result.body).toString("utf8")) as { latest?: number; events?: PushEventRow[] };
    if (!Number.isSafeInteger(decoded.latest) || !Array.isArray(decoded.events)) throw new Error("원격 알림 응답 형식 오류");
    // 새 연결의 과거 이벤트는 알림으로 재생하지 않는다. 이후에는 DB 커서로 정확히 이어간다.
    if (!row) {
      this.database.prepare("INSERT OR IGNORE INTO federation_push_cursors(node_id, last_seq) VALUES (?, ?)")
        .run(nodeId, decoded.latest);
      return;
    }
    for (const event of decoded.events) {
      if (!Number.isSafeInteger(event.seq) || event.seq <= after || typeof event.event_id !== "string" || typeof event.event_type !== "string") {
        throw new Error("원격 알림 이벤트 형식 오류");
      }
      const shared = typeof event.shared_id === "string" && /^[0-9a-f]{64}$/.test(event.shared_id) ? event.shared_id : undefined;
      const eventId = shared ?? `remote:${nodeId}:${event.event_id}`;
      const push = { ...remotePushMessage(computer, event), chatId: remoteChatLink(this.database, nodeId, event.chat_id) };
      try {
        await this.fcm.notify(eventId, event.event_type, push.body, { push, shared });
      } catch (error) {
        // 한 대라도 받았으면 다음 알림으로 넘어간다. 계속 실패하는 기기 하나가 다른 기기의 이후 알림까지 막지 않게 한다(#110).
        if (!this.database.prepare("SELECT 1 FROM fcm_deliveries WHERE event_id = ? AND status = 'sent' LIMIT 1").get(eventId)) throw error;
      }
      this.database.prepare("UPDATE federation_push_cursors SET last_seq = ?, updated_at = CURRENT_TIMESTAMP WHERE node_id = ?")
        .run(event.seq, nodeId);
    }
  }
}
