import crypto from "node:crypto";
import type { AuthUser, CliQueueState, QueuedPromptItem } from "../../shared/types";
import type { AppDatabase } from "../core/database";
import { onChatIdle } from "../core/chat-busy";
import type { RealtimeHub } from "./realtime";
import { isLateAnswer, movedOn } from "./late-answers";
import { hasUnsettledTurns, settleTurns } from "./turn-results";
import { IdempotencyConflictError, requestFingerprint } from "./task-command-service";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

interface QueueRow {
  id: string;
  chat_id: number;
  user_id: number | null;
  text: string;
  status: "queued" | "sending" | "sent" | "cancelled" | "failed";
  error: string | null;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  created_at: string;
  updated_at: string;
  written_at: number;
}

const MAX_PROMPT_LENGTH = 100_000;
const AUTO_DRAIN_DELAY_MS = 350;
// 앞 턴이 한도로 끝났는지 확인하는 동안 다시 살펴보는 간격
const HOLD_RETRY_MS = 1_000;

function toItem(row: QueueRow): QueuedPromptItem {
  return {
    id: row.id,
    chatId: row.chat_id,
    text: row.text,
    status: row.status === "sending" ? "sending" : row.status === "failed" ? "failed" : "queued",
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type PromptQueueDispatcher = (
  chatId: number,
  text: string,
  user: AuthUser | null,
  dispatchKey: string,
  // 사용자가 직접 쓴 글이면 쓴 때(밀리초), 아니면 0
  writtenAt: number,
) => Promise<unknown>;

function isDeliveryUnknownResult(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const command = (result as { command?: { state?: unknown } }).command;
  return command?.state === "delivery_unknown";
}

// 작업 중인 채팅의 후속 요청을 수정·취소·즉시 전송할 수 있게 서버 측 대기열로 관리한다.
export class ChatPromptQueueService {
  private readonly drainingChats = new Set<number>();
  private readonly pendingDrainChats = new Set<number>();
  private readonly drainTimers = new Map<number, NodeJS.Timeout>();
  private readonly autoDrainDelayMs: number;
  private readonly unsubscribeIdle: (() => void) | null = null;

  constructor(
    private readonly database: AppDatabase,
    private readonly realtime: Pick<RealtimeHub, "broadcast">,
    private readonly dispatch: PromptQueueDispatcher,
    private readonly options: { autoDrainDelayMs?: number; subscribeIdle?: boolean; autoRecoverDrains?: boolean; cliQueue?: (chatId: number) => CliQueueState;
      // 채팅이 쉬고 있고 allowed가 참일 때만 보낸다. 보내지 않았으면 false다.
      sendIfAllowed?: (chatId: number, text: string, allowed: () => boolean) => Promise<boolean>;
      // 채팅의 기록을 지금 읽는다. 앞 턴의 끝을 놓치지 않게 보내기 전에 부른다.
      syncChat?: (chatId: number) => void } = {},
  ) {
    const delayMs = options.autoDrainDelayMs ?? AUTO_DRAIN_DELAY_MS;
    this.autoDrainDelayMs = delayMs;
    // 비정상 종료 당시 'sending' 상태로 남은 항목은 이미 tmux 세션에 전달됐을 수 있으므로
    // 자동 재실행 대상('queued')으로 되돌리지 않고 확인 필요('failed') 상태로 보존한다.
    this.database.prepare(`
      UPDATE chat_prompt_queue
      SET status = 'failed',
          error = COALESCE(NULLIF(error, ''), '서버 재시작 중 전송 상태를 확정하지 못했습니다. 대화 내역을 확인한 뒤 다시 보내거나 취소하세요.'),
          updated_at = CURRENT_TIMESTAMP
      WHERE status = 'sending'
    `).run();
    if (options.subscribeIdle !== false) {
      this.unsubscribeIdle = onChatIdle((chatId) => {
        if (this.isAutoDrainPaused(chatId)) return;
        this.scheduleDrain(chatId, delayMs);
      });
      if (options.autoRecoverDrains !== false) {
        this.scheduleRecoveryDrains(delayMs);
      }
    }
  }

  private isAutoDrainPaused(chatId: number): boolean {
    return Boolean(this.database.prepare("SELECT 1 FROM chat_prompt_queue_pauses WHERE chat_id = ?").get(chatId));
  }

  // 서버 재시작 전 유휴(busy=0)로 전환됐지만 지연 배출 타이머가 사라져 남아 있는 queued 항목을 복구 예약한다.
  // 단, 수동 중단으로 일시 정지된 채팅은 사용자가 명시적으로 재개할 때까지 자동 발사하지 않는다.
  scheduleRecoveryDrains(delayMs = this.autoDrainDelayMs): number {
    const rows = this.database.prepare(`
      SELECT DISTINCT q.chat_id
      FROM chat_prompt_queue q
      JOIN chats c ON c.id = q.chat_id
      WHERE q.status = 'queued' AND c.status = 'running' AND c.busy = 0
        AND NOT EXISTS (SELECT 1 FROM chat_prompt_queue_pauses p WHERE p.chat_id = q.chat_id)
    `).all() as Array<{ chat_id: number }>;
    let scheduled = 0;
    for (const row of rows) {
      this.scheduleDrain(row.chat_id, delayMs);
      scheduled += 1;
    }
    return scheduled;
  }

  close(): void {
    this.unsubscribeIdle?.();
    for (const timer of this.drainTimers.values()) clearTimeout(timer);
    this.drainTimers.clear();
  }

  list(chatId: number): QueuedPromptItem[] {
    const rows = this.database.prepare(`
      SELECT id, chat_id, user_id, text, status, error, created_at, updated_at
      FROM chat_prompt_queue
      WHERE chat_id = ? AND status IN ('queued', 'sending', 'failed')
      ORDER BY created_at ASC, rowid ASC
    `).all(chatId) as QueueRow[];
    return rows.map(toItem);
  }

  // CLI로 넘어간 요청이 말풍선으로 잠깐 떴다 사라지지 않게 CLI 대기열도 같은 알림에 싣는다(#184).
  private broadcast(chatId: number, dispatched?: { id: string; text: string; sentAt: string }): void {
    let cliQueue: CliQueueState | undefined;
    // 화면 표시용 값이라 읽지 못해도 요청 전달을 실패로 만들지 않는다.
    try { cliQueue = this.options.cliQueue?.(chatId); } catch { cliQueue = undefined; }
    this.realtime.broadcast("chat_queue_updated", {
      chatId,
      queuedPrompts: this.list(chatId),
      ...(cliQueue ? { cliQueue } : {}),
      ...(dispatched ? { dispatched } : {}),
    }, { skipTemporary: true });
  }

  // 수동 중단(interrupt) 직후에는 다음 대기 요청이 의도치 않게 자동 발사되지 않도록 DB에 영속 일시 정지한다.
  noteManualInterrupt(chatId: number): void {
    this.database.prepare(`
      INSERT OR REPLACE INTO chat_prompt_queue_pauses(chat_id, paused_at)
      VALUES (?, CURRENT_TIMESTAMP)
    `).run(chatId);
    this.pendingDrainChats.delete(chatId);
    const existing = this.drainTimers.get(chatId);
    if (existing) {
      clearTimeout(existing);
      this.drainTimers.delete(chatId);
    }
  }

  // 사용자가 새 요청을 보내거나 즉시 보내기를 누르면 자동 배출 일시 정지를 해제한다.
  resumeAutoDrain(chatId: number): void {
    this.database.prepare("DELETE FROM chat_prompt_queue_pauses WHERE chat_id = ?").run(chatId);
  }

  findByIdempotencyKey(chatId: number, rawText: string, user: AuthUser | null, idempotencyKey: string): QueuedPromptItem | null {
    const existing = this.database.prepare(
      "SELECT * FROM chat_prompt_queue WHERE idempotency_key = ?",
    ).get(idempotencyKey) as QueueRow | undefined;
    if (!existing) return null;
    const fingerprint = requestFingerprint(chatId, rawText.trim(), user?.id ?? null);
    if (existing.request_fingerprint && existing.request_fingerprint !== fingerprint) {
      throw new IdempotencyConflictError();
    }
    if (!existing.request_fingerprint && (existing.chat_id !== chatId || existing.text !== rawText.trim())) {
      throw new IdempotencyConflictError();
    }
    return toItem(existing);
  }

  // keepPaused면 사용자가 멈춰 둔 채팅을 다시 움직이지 않고 대기열에만 넣는다. writtenAt은 사용자가 직접 쓴 글일 때만 준다.
  enqueueIdempotent(chatId: number, rawText: string, user: AuthUser | null, idempotencyKey: string, keepPaused = false, writtenAt = 0): { item: QueuedPromptItem; replayed: boolean } {
    const text = rawText.trim();
    if (!text || text.length > MAX_PROMPT_LENGTH) {
      throw new TextError("메시지는 1자 이상 100,000자 이하여야 합니다.");
    }
    const fingerprint = requestFingerprint(chatId, text, user?.id ?? null);
    const result = this.database.transaction(() => {
      const existing = this.database.prepare(
        "SELECT * FROM chat_prompt_queue WHERE idempotency_key = ?",
      ).get(idempotencyKey) as QueueRow | undefined;
      if (existing) {
        if (existing.request_fingerprint && existing.request_fingerprint !== fingerprint) {
          throw new IdempotencyConflictError();
        }
        return { item: toItem(existing), replayed: true };
      }
      const id = crypto.randomUUID();
      this.database.prepare(`
        INSERT INTO chat_prompt_queue(id, chat_id, user_id, text, status, idempotency_key, request_fingerprint, written_at)
        VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)
      `).run(id, chatId, user?.id ?? null, text, idempotencyKey, fingerprint, writtenAt);
      const created = this.database.prepare("SELECT * FROM chat_prompt_queue WHERE id = ?").get(id) as QueueRow;
      return { item: toItem(created), replayed: false };
    })();
    if (!result.replayed) {
      if (!keepPaused) this.resumeAutoDrain(chatId);
      this.broadcast(chatId);
    }
    return result;
  }

  enqueue(chatId: number, rawText: string, user: AuthUser | null): QueuedPromptItem {
    const text = rawText.trim();
    if (!text || text.length > MAX_PROMPT_LENGTH) {
      throw new TextError("메시지는 1자 이상 100,000자 이하여야 합니다.");
    }
    this.resumeAutoDrain(chatId);
    const id = crypto.randomUUID();
    this.database.prepare(`
      INSERT INTO chat_prompt_queue(id, chat_id, user_id, text, status)
      VALUES (?, ?, ?, ?, 'queued')
    `).run(id, chatId, user?.id ?? null, text);
    const created = this.database.prepare("SELECT * FROM chat_prompt_queue WHERE id = ?").get(id) as QueueRow;
    this.broadcast(chatId);
    return toItem(created);
  }

  // 다른 채팅이 일을 이어받으면 아직 보내지 않은 요청도 옮긴다(#234). 이어받는 첫 요청보다 뒤에 나가게 시각을 미룬다.
  // 늦은 답은 원래 채팅이 물은 것의 답이라 옮기지 않고 거둔다. 이어받은 채팅은 필요하면 다시 묻는다.
  moveQueued(fromChatId: number, toChatId: number): void {
    const late = (this.database.prepare("SELECT * FROM chat_prompt_queue WHERE chat_id = ? AND status = 'queued'").all(fromChatId) as QueueRow[]).filter(isLateAnswer);
    for (const row of late) this.database.prepare("UPDATE chat_prompt_queue SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'queued'").run(row.id);
    if (late.length) this.broadcast(fromChatId);
    this.database.prepare(`UPDATE messenger_prompts SET chat_id = ?
      WHERE chat_id = ? AND entry_id IN (SELECT id FROM chat_prompt_queue WHERE chat_id = ? AND status = 'queued')`).run(toChatId, fromChatId, fromChatId);
    const moved = this.database.prepare(`UPDATE chat_prompt_queue SET chat_id = ?, created_at = datetime('now', '+1 second'), updated_at = CURRENT_TIMESTAMP
      WHERE chat_id = ? AND status = 'queued'`).run(toChatId, fromChatId);
    if (moved.changes) { this.broadcast(fromChatId); this.broadcast(toChatId); }
  }

  update(chatId: number, entryId: string, rawText: string): QueuedPromptItem {
    const text = rawText.trim();
    if (!text || text.length > MAX_PROMPT_LENGTH) {
      throw new TextError("메시지는 1자 이상 100,000자 이하여야 합니다.");
    }
    const existing = this.database.prepare(
      "SELECT * FROM chat_prompt_queue WHERE id = ? AND chat_id = ?",
    ).get(entryId, chatId) as QueueRow | undefined;
    if (!existing || !["queued", "sending", "failed"].includes(existing.status)) {
      throw new TextError("대기 중인 요청을 찾을 수 없습니다.", {}, 404);
    }
    if (existing.status === "sending") {
      throw new TextError("이미 전송 중인 요청은 수정할 수 없습니다.", {}, 409);
    }
    this.database.prepare(`
      UPDATE chat_prompt_queue SET text = ?, status = 'queued', error = NULL, updated_at = CURRENT_TIMESTAMP, written_at = ?
      WHERE id = ? AND chat_id = ? AND status IN ('queued', 'failed')
    `).run(text, Date.now(), entryId, chatId);
    const updated = this.database.prepare("SELECT * FROM chat_prompt_queue WHERE id = ?").get(entryId) as QueueRow;
    this.broadcast(chatId);
    return toItem(updated);
  }

  cancel(chatId: number, entryId: string): void {
    const existing = this.database.prepare(
      "SELECT * FROM chat_prompt_queue WHERE id = ? AND chat_id = ?",
    ).get(entryId, chatId) as QueueRow | undefined;
    if (!existing || !["queued", "sending", "failed"].includes(existing.status)) {
      throw new TextError("대기 중인 요청을 찾을 수 없습니다.", {}, 404);
    }
    if (existing.status === "sending") {
      throw new TextError("이미 전송 중인 요청은 취소할 수 없습니다.", {}, 409);
    }
    this.database.prepare(`
      UPDATE chat_prompt_queue SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND chat_id = ? AND status IN ('queued', 'failed')
    `).run(entryId, chatId);
    this.broadcast(chatId);
  }

  private lookupUser(userId: number | null): AuthUser | null {
    if (!userId) return null;
    const row = this.database.prepare("SELECT id, username, role FROM users WHERE id = ?").get(userId) as AuthUser | undefined;
    return row ?? null;
  }

  // 대기 중인 항목을 현재 실행 중 여부와 무관하게 즉시 CLI로 전달한다.
  async sendNow(chatId: number, entryId: string, actor: AuthUser | null): Promise<{ id: string; text: string; sentAt: string } | null> {
    this.resumeAutoDrain(chatId);
    const claimed = this.database.transaction(() => {
      const row = this.database.prepare(
        "SELECT * FROM chat_prompt_queue WHERE id = ? AND chat_id = ?",
      ).get(entryId, chatId) as QueueRow | undefined;
      if (!row || !["queued", "sending", "failed"].includes(row.status)) {
        throw new TextError("대기 중인 요청을 찾을 수 없습니다.", {}, 404);
      }
      if (row.status === "sending") {
        throw new TextError("이미 전송 중인 요청입니다.", {}, 409);
      }
      if (row.status === "failed" && isLateAnswer(row)) throw new TextError("전달됐는지 확인하지 못한 요청이라 다시 보내지 않습니다. 대화를 확인한 뒤 직접 적어 주세요.", {}, 409);
      this.database.prepare(
        "UPDATE chat_prompt_queue SET status = 'sending', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(entryId);
      return row;
    })();

    this.broadcast(chatId);
    let dispatched: { id: string; text: string; sentAt: string } | undefined;
    const sentAt = new Date().toISOString();
    if (isLateAnswer(claimed)) {
      if (await this.sendLateAnswer(claimed)) dispatched = { id: entryId, text: claimed.text, sentAt };
      this.broadcast(chatId, dispatched);
      if (!dispatched) throw new TextError("이 글은 채팅이 쉬고 있을 때만 보냅니다. 그 사이 다른 말을 했거나 작업을 멈췄으면 보내지 않습니다.", {}, 409);
      return dispatched;
    }
    const dispatchKey = `queue-dispatch:${entryId}:${crypto.randomUUID().slice(0, 8)}`;
    try {
      const result = await this.dispatch(chatId, claimed.text, actor ?? this.lookupUser(claimed.user_id), dispatchKey, actor ? Date.now() : claimed.written_at);
      if (isDeliveryUnknownResult(result)) {
        this.database.prepare(
          "UPDATE chat_prompt_queue SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        ).run(phrase("전달 여부를 확정하지 못했습니다. 대화 내역을 확인한 뒤 다시 보내거나 취소하세요."), entryId);
        return null;
      }
      this.database.prepare(
        "UPDATE chat_prompt_queue SET status = 'sent', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(entryId);
      dispatched = { id: entryId, text: claimed.text, sentAt };
      return dispatched;
    } catch (error) {
      const message = error instanceof Error ? error.message : phrase("대기 요청 전송에 실패했습니다.");
      const fallbackStatus = claimed.status === "failed" ? "failed" : "queued";
      this.database.prepare(
        "UPDATE chat_prompt_queue SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(fallbackStatus, message, entryId);
      throw error;
    } finally {
      this.broadcast(chatId, dispatched);
    }
  }

  // 채팅이 답을 스스로 받아 갔으면 아직 들어가지 않은 늦은 답을 거둔다(#449). 보내는 중이면 넣기 직전의 확인에서 멈춘다. 사용자가 고쳐 쓴 글은 두고 그대로 보낸다.
  withdrawLateAnswer(idempotencyKey: string): void {
    const row = this.database.prepare(`UPDATE chat_prompt_queue SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
      WHERE idempotency_key = ? AND status IN ('queued', 'sending') AND written_at = 0 RETURNING chat_id`).get(idempotencyKey) as { chat_id: number } | undefined;
    if (row) this.broadcast(row.chat_id);
  }

  // 저절로 보내면 안 되는지 본다. 한도에 걸린 채팅에 넣으면 답을 받지 못하고 사라지므로, 한도가 풀리기를 기다리거나 앞 턴의 결과를 확인하는 동안은 대기열에 둔다(#400).
  private held(chatId: number): "limit" | "checking" | null {
    settleTurns(this.database, chatId);
    if (hasUnsettledTurns(this.database, chatId)) return "checking";
    return this.database.prepare("SELECT 1 FROM rate_limit_waits WHERE chat_id = ?").get(chatId) ? "limit" : null;
  }

  // 늦은 답(#432)을 보낸다. 채팅이 쉬지 않으면 대기열에 그대로 두고, 그 사이 사용자가 다른 말을 했거나 멈췄으면 버린다.
  // 글을 넣기 직전에 다시 확인하고, 보내다 실패하면 이미 들어갔을 수 있어 다시 보내지 않는다.
  private async sendLateAnswer(row: QueueRow): Promise<boolean> {
    const settle = (status: QueueRow["status"], error: string | null): void => {
      this.database.prepare("UPDATE chat_prompt_queue SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'sending'").run(status, error, row.id);
    };
    const wanted = (): boolean => Boolean(this.database.prepare("SELECT 1 FROM chat_prompt_queue WHERE id = ? AND status = 'sending'").get(row.id));
    const allowed = (): boolean => wanted() && !this.isAutoDrainPaused(row.chat_id) && !this.held(row.chat_id) && !movedOn(this.database, row.chat_id, row.created_at);
    try {
      const sent = allowed() && await this.options.sendIfAllowed?.(row.chat_id, row.text, allowed) === true;
      const moved = sent ? null : movedOn(this.database, row.chat_id, row.created_at);
      settle(sent ? "sent" : moved ? "cancelled" : "queued", moved?.message ?? null);
      return sent;
    } catch (error) {
      settle("failed", error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  scheduleDrain(chatId: number, delayMs = AUTO_DRAIN_DELAY_MS): void {
    if (this.drainTimers.has(chatId)) return;
    const timer = setTimeout(() => {
      this.drainTimers.delete(chatId);
      void this.drainNext(chatId);
    }, delayMs);
    this.drainTimers.set(chatId, timer);
  }

  // 막 만든 채팅은 유휴 신호가 없어 자동 전달이 시작되지 않는다. 입력을 받을 수 있을 때까지 살펴 첫 요청을 보낸다(#127).
  // 폴더 신뢰 확인처럼 사용자가 골라야 하는 화면이 떠 있으면 요청은 대기열에 남아 있다가 확인한 뒤 나간다.
  async deliverFirst(chatId: number, entryId: string, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<boolean> {
    const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
    while (Date.now() < deadline) {
      const row = this.database.prepare("SELECT status FROM chat_prompt_queue WHERE id = ? AND chat_id = ?").get(entryId, chatId) as { status: string } | undefined;
      if (row?.status === "sent") return true;
      // 실패했거나 사용자가 취소한 요청은 더 시도하지 않는다.
      if (row?.status !== "queued" && row?.status !== "sending") return false;
      if (row.status === "queued") await this.drainNext(chatId);
      await new Promise<void>((resolve) => { setTimeout(resolve, options.intervalMs ?? 2_000).unref(); });
    }
    return false;
  }

  // 현재 턴이 유휴가 됐을 때 가장 오래된 대기 요청 1건을 꺼내 자동 전달한다.
  async drainNext(chatId: number): Promise<boolean> {
    if (this.isAutoDrainPaused(chatId)) return false;
    if (this.drainingChats.has(chatId)) {
      this.pendingDrainChats.add(chatId);
      return false;
    }
    if (!this.database.prepare("SELECT 1 FROM chat_prompt_queue WHERE chat_id = ? AND status = 'queued'").get(chatId)) return false;
    try { this.options.syncChat?.(chatId); } catch (error) { console.warn("[web-agent-manager:queue]", "sync-failed", { chatId, error: String(error) }); }
    const chat = this.database.prepare("SELECT status, busy FROM chats WHERE id = ?").get(chatId) as { status: string; busy: number } | undefined;
    if (!chat || chat.status !== "running" || chat.busy === 1) return false;
    const pendingApproval = this.database.prepare("SELECT 1 FROM approvals WHERE chat_id = ? AND status = 'pending'").get(chatId);
    if (pendingApproval) return false;
    const held = this.held(chatId);
    // 확인이 끝나도 쉰다는 신호는 다시 오지 않으므로 스스로 다시 살펴본다. 한도가 풀리면 이어서 한 턴이 끝날 때 보낸다.
    if (held === "checking") this.scheduleDrain(chatId, HOLD_RETRY_MS);
    if (held) return false;

    const claimed = this.database.transaction(() => {
      const next = this.database.prepare(`
        SELECT * FROM chat_prompt_queue
        WHERE chat_id = ? AND status = 'queued'
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1
      `).get(chatId) as QueueRow | undefined;
      if (!next) return null;
      this.database.prepare(
        "UPDATE chat_prompt_queue SET status = 'sending', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(next.id);
      return next;
    })();
    if (!claimed) return false;

    this.drainingChats.add(chatId);
    this.broadcast(chatId);
    let dispatched: { id: string; text: string; sentAt: string } | undefined;
    const sentAt = new Date().toISOString();
    const dispatchKey = `queue-dispatch:${claimed.id}:${crypto.randomUUID().slice(0, 8)}`;
    try {
      if (isLateAnswer(claimed)) {
        if (!await this.sendLateAnswer(claimed)) {
          // 보내기 직전에 새 턴의 확인이 시작됐으면 확인이 끝난 뒤에 다시 살펴본다.
          if (this.held(chatId) === "checking") this.scheduleDrain(chatId, HOLD_RETRY_MS);
          return false;
        }
        dispatched = { id: claimed.id, text: claimed.text, sentAt };
        return true;
      }
      const result = await this.dispatch(chatId, claimed.text, this.lookupUser(claimed.user_id), dispatchKey, claimed.written_at);
      if (isDeliveryUnknownResult(result)) {
        this.database.prepare(
          "UPDATE chat_prompt_queue SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        ).run(phrase("전달 여부를 확정하지 못했습니다. 대화 내역을 확인한 뒤 다시 보내거나 취소하세요."), claimed.id);
        return false;
      }
      this.database.prepare(
        "UPDATE chat_prompt_queue SET status = 'sent', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(claimed.id);
      dispatched = { id: claimed.id, text: claimed.text, sentAt };
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : phrase("대기 요청 자동 전송에 실패했습니다.");
      this.database.prepare(
        "UPDATE chat_prompt_queue SET status = 'queued', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(message, claimed.id);
      return false;
    } finally {
      this.drainingChats.delete(chatId);
      this.broadcast(chatId, dispatched);
      if (this.pendingDrainChats.delete(chatId) && !this.isAutoDrainPaused(chatId)) {
        this.scheduleDrain(chatId, this.autoDrainDelayMs);
      }
    }
  }
}
