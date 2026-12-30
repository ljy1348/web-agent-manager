import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import type { AuthUser } from "../../shared/types";
import { createLogger } from "../core/logger";
import type { GitWorkspaceService } from "./git-workspaces";
import type { RealtimeHub } from "./realtime";
import type { SessionBackupService } from "./session-backups";
import type { SessionManager } from "./session-manager";
import { TextError } from "../core/text-error";

const log = createLogger("chat-deletion");
const MAX_CHATS_PER_REQUEST = 1_000;

interface PendingChat { id: number; provider: string; provider_session_id: string | null; title: string; status: string; delete_backup: number; delete_requested_by: number | null }

// 삭제 요청을 DB에 표시해 목록에서 바로 숨기고, 백업·기록 삭제·작업공간 정리는 뒤에서 한 건씩 마무리한다(#112).
// 표시가 DB에 남으므로 앱을 끄거나 서버가 재시작돼도 이어서 처리한다.
export class ChatDeletionService {
  private draining: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly database: AppDatabase,
    private readonly backups: Pick<SessionBackupService, "backupForDeletion" | "deleteAutoBackups" | "deleteChat">,
    private readonly sessions: Pick<SessionManager, "stop">,
    private readonly gitWorkspaces: Pick<GitWorkspaceService, "removeChatWorktree"> | undefined,
    private readonly realtime: Pick<RealtimeHub, "broadcast">,
    private readonly onDeleted: (chatId: number) => void = () => undefined,
  ) {}

  // 삭제할 채팅을 표시하고 바로 돌려준다. 이미 삭제 중이거나 없는 번호는 건너뛴다.
  request(chatIds: unknown, backup: boolean, user: AuthUser, requestId?: unknown): number[] {
    if (!Array.isArray(chatIds) || !chatIds.length || chatIds.length > MAX_CHATS_PER_REQUEST || !chatIds.every((id) => Number.isInteger(id) && id > 0)) {
      throw new TextError("삭제할 채팅 번호가 올바르지 않습니다.");
    }
    const key = typeof requestId === "string" && requestId && requestId.length <= 100 ? `${user.id}:${requestId}` : null;
    // 늦게 도착한 같은 요청이 되돌아온 채팅을 다시 지우지 않게, 받은 요청의 결과를 서버를 다시 켜도 남겨 둔다(#308).
    const before = key === null ? undefined : this.database.prepare("SELECT accepted_json AS accepted FROM chat_delete_requests WHERE id = ?").get(key) as { accepted: string } | undefined;
    if (before) return JSON.parse(before.accepted) as number[];
    const mark = this.database.prepare(`UPDATE chats SET delete_requested_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), delete_backup = ?,
      delete_requested_by = ?, delete_error = NULL WHERE id = ? AND delete_requested_at IS NULL`);
    const accepted = this.database.transaction(() => {
      const marked = [...new Set(chatIds as number[])].filter((id) => mark.run(backup ? 1 : 0, user.id, id).changes > 0);
      if (key !== null) {
        this.database.prepare("INSERT INTO chat_delete_requests(id, accepted_json) VALUES (?, ?)").run(key, JSON.stringify(marked));
        this.database.prepare("DELETE FROM chat_delete_requests WHERE created_at < datetime('now', '-7 days')").run();
      }
      return marked;
    })();
    for (const chatId of accepted) this.realtime.broadcast("chat_deleted", { chatId, reason: "delete_requested" });
    this.drain();
    return accepted;
  }

  // 남은 삭제를 처리한다. 이미 처리 중이면 그 흐름이 새 요청까지 이어서 가져간다.
  drain(): void {
    if (this.draining || this.closed) return;
    this.draining = this.run().catch((error) => log.error("채팅 삭제 처리를 중단했습니다", { error })).finally(() => { this.draining = null; });
  }

  // 처리 중인 삭제가 모두 끝날 때까지 기다린다.
  async settled(): Promise<void> {
    while (this.draining) await this.draining;
  }

  close(): void {
    this.closed = true;
  }

  // 같은 작업공간을 쓰는 채팅의 정리가 겹치지 않게 한 건씩 처리하고, 사이마다 다른 요청이 처리될 틈을 준다.
  private async run(): Promise<void> {
    let processed = 0;
    while (!this.closed) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.closed) return;
      const chat = this.database.prepare(`SELECT id, provider, provider_session_id, title, status, delete_backup, delete_requested_by FROM chats
        WHERE delete_requested_at IS NOT NULL ORDER BY delete_requested_at, id LIMIT 1`).get() as PendingChat | undefined;
      if (!chat) {
        // 새로 생긴 백업이 화면의 백업 목록에 보이게 한다.
        if (processed) this.realtime.broadcast("session_backups_updated", { processed });
        return;
      }
      processed += 1;
      try {
        await this.finish(chat);
      } catch (error) {
        this.restoreToList(chat, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async finish(chat: PendingChat): Promise<void> {
    if (chat.status !== "stopped") await this.sessions.stop(chat.id, null);
    // 내용이 없는 채팅은 종료하면서 이미 지워질 수 있다.
    if (!this.exists(chat.id)) return;
    if (chat.delete_backup) this.backups.backupForDeletion(chat.id, chat.delete_requested_by);
    await this.gitWorkspaces?.removeChatWorktree(chat.id);
    if (!this.exists(chat.id)) return;
    this.backups.deleteChat(chat.id, chat.delete_requested_by);
    this.onDeleted(chat.id);
    // 백업 없이 지우기로 했으면 자동으로 만들어 둔 사본도 남기지 않는다.
    if (!chat.delete_backup && chat.provider_session_id) this.backups.deleteAutoBackups(chat.provider, chat.provider_session_id);
  }

  // 끝내 지우지 못한 채팅(예: 커밋하지 않은 변경이 있는 작업공간)은 이유와 함께 목록에 되돌린다.
  private restoreToList(chat: PendingChat, message: string): void {
    log.warn("채팅을 삭제하지 못해 목록에 되돌립니다", { chatId: chat.id, message });
    this.database.prepare("UPDATE chats SET delete_requested_at = NULL, delete_error = ? WHERE id = ?").run(message.slice(0, 500), chat.id);
    writeAudit(this.database, chat.delete_requested_by, "chat.delete_failed", "chat", chat.id, { message: message.slice(0, 500) });
    this.realtime.broadcast("chat_delete_failed", { chatId: chat.id, title: chat.title, message });
  }

  private exists(chatId: number): boolean {
    return !!this.database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId);
  }
}
