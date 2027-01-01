import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import type { AgentAccountRecord, AuthUser, Provider, UsageWindow } from "../../shared/types";
import { isProvider } from "../../shared/providers";
import type { ProviderAdapter } from "../providers/provider";
import type { AgentAccountService } from "./agent-accounts";
import type { ChatPromptQueueService } from "./chat-prompt-queue";
import type { ConversationBranchService } from "./conversation-branch";
import type { Notifier } from "./notifier";
import { disabledProviders } from "./provider-preferences";
import { isRateLimitRecovered } from "./rate-limit-resume";
import { hasUnsettledTurns, settleTurns } from "./turn-results";
import type { RealtimeHub } from "./realtime";
import type { SessionManager } from "./session-manager";
import { listOpenSourceDelegations } from "./history-sync";
import { TextError, errorValue, savedText, storedDetail } from "../core/text-error";
import { joinTexts, phrase, type LocalizedText, type Message } from "../../shared/i18n";

const POLL_MS = 20_000;
const RETRY_MS = 5 * 60_000;
// 곧 풀리는 한도는 새 채팅이 지난 대화를 다시 읽는 것보다 기다리는 편이 빠르다.
const SOON_MS = 10 * 60_000;
// 풀리는 시각을 모르는 계정은 이 시간 동안 다시 고르지 않는다. 두 계정이 서로 넘기기를 되풀이하지 않게 한다.
const UNKNOWN_LIMIT_MS = 60 * 60_000;

export const HANDOVER_INSTRUCTION = "앞 채팅이 사용량 한도에 걸려 멈췄습니다. 마지막 요청에서 끝나지 않은 일을 확인해 이어서 끝까지 진행하세요. 이미 끝난 일은 다시 하지 말고, 남은 일이 없으면 결과만 짧게 알려주세요.";

export interface LimitHandoverView {
  enabled: boolean;
  // provider가 비어 있으면 여유 있는 곳을 알아서 고른다.
  provider: Provider | null;
  accountId: number | null;
  waiting: boolean;
  detail: string;
  detailText?: LocalizedText;
  next: { chatId: number; title: string; label: string } | null;
}

interface HandoverRow { chat_id: number; enabled: number; provider: Provider | null; account_id: number | null; next_chat_id: number | null; detail: string; detail_text: string | null; created_by: number | null }
interface WaitingRow extends HandoverRow { chat_provider: Provider; chat_account_id: number | null; resume_after: string | null; status: string; busy: number; origin: string }
interface UsageRow { provider: string; account_id: number; account_key?: string | null; details_json?: string | null; remaining_percent?: number | null; reset_at?: string | null }

interface Dependencies {
  database: AppDatabase;
  adapters: ProviderAdapter[];
  accounts: Pick<AgentAccountService, "list" | "requireForProvider" | "resolveForChat">;
  usage: { list(): UsageRow[] };
  // 서버를 켠 직후 아직 확인하지 못한 계정은 undefined다(#205).
  isAuthenticated: (provider: Provider, accountId: number) => boolean | undefined;
  branches: Pick<ConversationBranchService, "continueChat" | "continuationProblem">;
  queue: Pick<ChatPromptQueueService, "enqueue" | "deliverFirst" | "moveQueued">;
  sessions: Pick<SessionManager, "stop">;
  notifications: Notifier;
  realtime: Pick<RealtimeHub, "broadcast">;
  // 메신저에서 시킨 일이면 그 답이 갈 곳도 새 채팅으로 옮긴다.
  moveReplies?: (fromChatId: number, toChatId: number, entryId: string) => void;
  // 채팅의 기록을 지금 읽는다. 방금 끝난 턴을 모르고 넘기지 않게 한다(#400).
  syncChat?: (chatId: number) => void;
  now?: () => number;
}

// 한도에 걸린 채팅을 정해 둔 다른 계정이나 AI의 새 채팅으로 넘긴다(#234). 설정은 채팅마다 따로 켠다.
export class LimitHandoverService {
  private timer?: NodeJS.Timeout;
  private closed = false;
  private readonly retryAt = new Map<number, number>();
  private readonly now: () => number;

  constructor(private readonly dependencies: Dependencies) { this.now = dependencies.now ?? Date.now; }

  start(): void { this.timer = setInterval(() => this.tick(), POLL_MS); this.timer.unref(); }
  close(): void { this.closed = true; clearInterval(this.timer); }

  get(chatId: number): LimitHandoverView {
    const { database } = this.dependencies;
    const row = database.prepare("SELECT * FROM limit_handovers WHERE chat_id = ?").get(chatId) as HandoverRow | undefined;
    const next = row?.next_chat_id ? database.prepare("SELECT id, title, provider, account_id FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(row.next_chat_id) as { id: number; title: string | null; provider: Provider; account_id: number | null } | undefined : undefined;
    return {
      enabled: Boolean(row?.enabled), provider: row?.provider ?? null, accountId: row?.account_id ?? null, detail: row?.detail ?? "", detailText: savedText(row?.detail_text, row?.detail),
      waiting: Boolean(database.prepare("SELECT 1 FROM rate_limit_waits WHERE chat_id = ?").get(chatId)),
      next: next ? { chatId: next.id, title: next.title ?? "", label: this.label(next.provider, this.dependencies.accounts.resolveForChat(next.provider, next.account_id)) } : null,
    };
  }

  // 켜고 끄거나 넘길 곳을 바꾼다. 이미 한도에 걸려 있으면 바로 확인한다.
  set(chatId: number, input: { enabled?: unknown; provider?: unknown; accountId?: unknown }, user: AuthUser): LimitHandoverView {
    const { database, accounts } = this.dependencies;
    const chat = database.prepare("SELECT provider, account_id, origin FROM chats WHERE id = ? AND delete_requested_at IS NULL").get(chatId) as { provider: Provider; account_id: number | null; origin: string } | undefined;
    if (!chat) throw new TextError("채팅을 찾을 수 없습니다.", {}, 404);
    if (typeof input.enabled !== "boolean") throw new TextError("켜고 끄는 값이 올바르지 않습니다.");
    if (input.enabled && chat.origin === "delegation") throw new TextError("다른 채팅이 맡긴 작업은 결과를 돌려줘야 해서 넘길 수 없습니다.");
    const provider = input.provider == null || input.provider === "" ? null : input.provider;
    if (provider !== null && !isProvider(provider)) throw new TextError("지원하지 않는 공급자입니다.");
    let accountId: number | null = null;
    if (provider) {
      accountId = accounts.requireForProvider(provider, input.accountId == null ? null : Number(input.accountId)).id;
      if (provider === chat.provider && accountId === accounts.resolveForChat(chat.provider, chat.account_id).id) throw new TextError("지금 쓰는 계정과 다른 곳을 골라주세요.");
    }
    database.prepare(`INSERT INTO limit_handovers(chat_id, enabled, provider, account_id, created_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET enabled = excluded.enabled, provider = excluded.provider, account_id = excluded.account_id, created_by = excluded.created_by, detail = '', detail_text = NULL`)
      .run(chatId, input.enabled ? 1 : 0, provider, accountId, user.id);
    writeAudit(database, user.id, "chat.limit_handover", "chat", chatId, { enabled: input.enabled, provider, accountId });
    this.retryAt.delete(chatId);
    if (input.enabled) this.tick();
    return this.get(chatId);
  }

  // 켜 둔 채팅 가운데 한도에 걸린 것을 넘긴다. 넘길 수 없으면 이유만 남기고 지금처럼 초기화를 기다린다.
  tick(): void {
    if (this.closed) return;
    for (const { chat_id: chatId } of this.waitingRows()) {
      try { this.dependencies.syncChat?.(chatId); } catch (error) { console.warn("[web-agent-manager:limit-handover]", "sync-failed", { chatId, error: String(error) }); }
      // 사용자가 직접 이어서 끝낸 일의 대기는 여기서 지워져, 넘기지 않는다(#400).
      settleTurns(this.dependencies.database, chatId);
    }
    const rows = this.waitingRows();
    // 켠 직후 로그인 확인이 끝나기 전에는 고르지 않는다. 로그인된 계정을 못 쓴다고 적거나 여유 있는 계정을 건너뛰지 않게 한다(#205).
    if (rows.length && this.checkingAccounts()) return;
    for (const row of rows) {
      if ((this.retryAt.get(row.chat_id) ?? 0) > this.now()) continue;
      try {
        const held = this.holdReason(row);
        const target = held ? null : this.pickTarget(row);
        if (target && typeof target !== "string" && "id" in target) this.handOver(row, target);
        else this.setDetail(row, held ?? (target as Message));
      } catch (error) {
        this.retryAt.set(row.chat_id, this.now() + RETRY_MS);
        this.setDetail(row, error instanceof Error ? errorValue(error) : phrase("넘기지 못했습니다."));
        console.warn("[web-agent-manager:limit-handover]", "failed", { chatId: row.chat_id, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  // 넘기기를 켜 둔 채팅 가운데 한도가 풀리기를 기다리는 것
  private waitingRows(): WaitingRow[] {
    return this.dependencies.database.prepare(`
      SELECT h.*, w.resume_after, c.provider AS chat_provider, c.account_id AS chat_account_id, c.status, c.busy, c.origin
      FROM limit_handovers h JOIN rate_limit_waits w ON w.chat_id = h.chat_id JOIN chats c ON c.id = h.chat_id
      WHERE h.enabled = 1 AND c.delete_requested_at IS NULL ORDER BY w.created_at
    `).all() as WaitingRow[];
  }

  // 아직 로그인 여부를 모르는 계정이 있는지 본다.
  private checkingAccounts(): boolean {
    const { adapters, accounts, isAuthenticated } = this.dependencies;
    return adapters.some((adapter) => accounts.list(adapter.id).some((account) => isAuthenticated(adapter.id, account.id) === undefined));
  }

  // 지금 넘기면 안 되는 이유. 결과가 이 채팅으로 돌아와야 하는 작업이 남아 있으면 그대로 기다린다.
  private holdReason(row: WaitingRow): string | null {
    const { database } = this.dependencies;
    const id = row.chat_id;
    const has = (sql: string): boolean => Boolean(database.prepare(sql).get(id));
    // 보내는 중인 글은 옮길 수 없고, 넘기며 채팅을 멈추면 멈춘 채팅에 남는다.
    if (row.status !== "running" || row.busy || hasUnsettledTurns(database, id) || has("SELECT 1 FROM chat_prompt_queue WHERE chat_id = ? AND status = 'sending'")) return phrase("진행 중인 응답이 끝나면 넘깁니다.");
    if (row.resume_after && Date.parse(row.resume_after) - this.now() < SOON_MS) return phrase("한도가 곧 풀려 그대로 기다립니다.");
    if (has("SELECT 1 FROM approvals WHERE chat_id = ? AND status = 'pending'")) return phrase("허용 요청에 답하면 넘깁니다.");
    if (has("SELECT 1 FROM goal_runs WHERE chat_id = ? AND status = 'running'") || has("SELECT 1 FROM assignment_runs WHERE chat_id = ? AND status = 'running'") || has("SELECT 1 FROM security_scans WHERE chat_id = ? AND status = 'running'")) {
      return phrase("목표·과제·취약점 검사가 진행 중이라 그대로 기다립니다.");
    }
    if (listOpenSourceDelegations(database, id).length > 0
      || has("SELECT 1 FROM delegations WHERE target_chat_id = ? AND status IN ('pending', 'sent') AND completed_at IS NULL")
      || has("SELECT 1 FROM remote_delegations WHERE source_chat_id = ? AND status IN ('pending', 'sent')")
      || has("SELECT 1 FROM discussions WHERE source_chat_id = ? AND (status = 'running' OR (status = 'completed' AND reported_at IS NULL))")
      || has("SELECT 1 FROM orchestrations WHERE source_chat_id = ? AND (status = 'running' OR (status = 'completed' AND reported_at IS NULL))")) return phrase("맡긴 작업의 결과를 받은 뒤 넘깁니다.");
    return null;
  }

  // 넘길 계정을 고른다. 정해 둔 곳이 있으면 그곳만 보고, 고를 수 없으면 이유를 돌려준다.
  private pickTarget(row: WaitingRow): AgentAccountRecord | Message {
    const { database, adapters, accounts, isAuthenticated } = this.dependencies;
    const usage = this.dependencies.usage.list();
    const recordOf = (account: AgentAccountRecord): UsageRow | undefined => usage.find((item) => item.provider === account.provider && item.account_id === account.id);
    const current = accounts.resolveForChat(row.chat_provider, row.chat_account_id);
    const currentKey = recordOf(current)?.account_key;
    const limited = this.limitedAccounts();
    const problemOf = (account: AgentAccountRecord): Message | null => {
      const record = recordOf(account);
      if (account.id === current.id || (currentKey && record?.provider === row.chat_provider && record.account_key === currentKey)) return phrase("이 채팅과 같은 계정입니다.");
      if (!isAuthenticated(account.provider, account.id)) return phrase("로그인이 필요합니다.");
      const unsupported = this.dependencies.branches.continuationProblem(row.chat_id, account.provider);
      if (unsupported) return unsupported;
      if (limited.has(account.id) || (this.remaining(account.provider, record) ?? 100) <= 0) return phrase("이곳도 한도가 부족해 그대로 기다립니다.");
      return null;
    };
    const disabled = disabledProviders(database);
    if (row.provider) {
      if (disabled.has(row.provider)) return phrase("넘길 공급자가 꺼져 있습니다.");
      const account = accounts.requireForProvider(row.provider, row.account_id);
      const problem = problemOf(account);
      return problem ? joinTexts([this.label(row.provider, account), problem], ": ") : account;
    }
    // 같은 AI의 다른 계정이 하던 방식을 가장 잘 잇는다. 그다음은 남은 한도가 많은 순서이고, 한도를 모르는 곳은 마지막이다.
    const found = adapters.filter((adapter) => !disabled.has(adapter.id)).flatMap((adapter) => accounts.list(adapter.id))
      .filter((account) => !problemOf(account))
      .map((account) => ({ account, same: account.provider === row.chat_provider ? 1 : 0, remaining: this.remaining(account.provider, recordOf(account)) ?? -1 }))
      .sort((left, right) => right.same - left.same || right.remaining - left.remaining)[0];
    return found?.account ?? phrase("한도가 남은 다른 계정이 없어 그대로 기다립니다.");
  }

  // 지금 한도에 걸렸거나 걸려서 넘긴 계정.
  private limitedAccounts(): Set<number> {
    const { database, accounts } = this.dependencies;
    const waits = database.prepare("SELECT c.provider, c.account_id FROM rate_limit_waits w JOIN chats c ON c.id = w.chat_id").all() as Array<{ provider: Provider; account_id: number | null }>;
    const handed = database.prepare("SELECT c.provider, c.account_id FROM limit_handovers h JOIN chats c ON c.id = h.chat_id WHERE h.limited_until > ?").all(new Date(this.now()).toISOString()) as typeof waits;
    return new Set([...waits, ...handed].map((item) => accounts.resolveForChat(item.provider, item.account_id).id));
  }

  // 계정 전체에 걸리는 창 가운데 가장 적게 남은 비율. 초기화 시각이 지난 옛 값은 다 찬 것으로 본다. 모르면 null이다.
  private remaining(provider: Provider, record: UsageRow | undefined): number | null {
    if (!record) return null;
    const adapter = this.dependencies.adapters.find((item) => item.id === provider);
    const group = provider === "antigravity" ? adapter?.usageWindowId.split("-")[0] : undefined;
    const ids = new Set([adapter?.usageWindowId, ...(adapter?.usageResetWindowIds ?? []).filter((id) => !group || id.startsWith(`${group}-`))]);
    let windows: UsageWindow[] = [];
    try { windows = (JSON.parse(record.details_json || "{}") as { windows?: UsageWindow[] }).windows ?? []; } catch { /* 아래 대표 값을 쓴다. */ }
    const own = windows.filter((window) => ids.has(window.id)).map((window) => ({ percent: window.remainingPercent, resetAt: window.resetAt }));
    const values = (own.length ? own : [{ percent: record.remaining_percent, resetAt: record.reset_at }]).flatMap(({ percent, resetAt }) => percent == null ? []
      : isRateLimitRecovered(resetAt, percent, new Date(this.now())) ? [Math.max(percent, 10)] : [0]);
    return values.length ? Math.min(...values) : null;
  }

  // 새 채팅에 지난 대화를 넘기고 원래 채팅은 멈춘다. 멈추지 않으면 한도가 풀릴 때 두 채팅이 같은 일을 한다.
  private handOver(row: WaitingRow, account: AgentAccountRecord): void {
    const { database, branches, queue, sessions, accounts, notifications, realtime } = this.dependencies;
    const user = row.created_by ? database.prepare("SELECT id, username, role FROM users WHERE id = ?").get(row.created_by) as AuthUser | undefined : undefined;
    if (!user || user.role !== "admin") throw new TextError("이 설정을 켠 관리자를 찾을 수 없습니다. 다시 켜주세요.");
    const from = accounts.resolveForChat(row.chat_provider, row.chat_account_id);
    const { chat, prompt } = branches.continueChat(row.chat_id, user, { provider: account.provider, accountId: account.id, instruction: HANDOVER_INSTRUCTION });
    const nextId = Number(chat.id);
    // 이 뒤에서 실패해도 새 채팅을 또 만들지 않게 먼저 끈다.
    database.prepare("UPDATE limit_handovers SET enabled = 0, next_chat_id = ? WHERE chat_id = ?").run(nextId, row.chat_id);
    const first = queue.enqueue(nextId, prompt, user);
    database.transaction(() => {
      // 새 채팅도 한도에 걸리면 이어서 넘긴다. 넘길 곳을 정해 뒀으면 다음 차례는 원래 계정이다.
      database.prepare("INSERT INTO limit_handovers(chat_id, enabled, provider, account_id, created_by) VALUES (?, 1, ?, ?, ?)")
        .run(nextId, row.provider ? from.provider : null, row.provider ? from.id : null, user.id);
      database.prepare("UPDATE limit_handovers SET limited_until = ?, detail = '', detail_text = NULL WHERE chat_id = ?")
        .run(row.resume_after ?? new Date(this.now() + UNKNOWN_LIMIT_MS).toISOString(), row.chat_id);
      database.prepare("DELETE FROM rate_limit_waits WHERE chat_id = ?").run(row.chat_id);
      database.prepare("UPDATE chats SET (orchestration_enabled, review_models, phone_stopped_at, user_wrote_at) = (SELECT orchestration_enabled, review_models, phone_stopped_at, user_wrote_at FROM chats WHERE id = ?) WHERE id = ?").run(row.chat_id, nextId);
      // PR 리뷰와 메신저 스레드가 멈춘 채팅을 다시 깨우지 않게 함께 옮긴다.
      database.prepare("UPDATE pr_watches SET chat_id = ? WHERE chat_id = ? AND enabled = 1").run(nextId, row.chat_id);
      database.prepare("UPDATE messenger_threads SET chat_id = ? WHERE chat_id = ?").run(nextId, row.chat_id);
      queue.moveQueued(row.chat_id, nextId);
      this.dependencies.moveReplies?.(row.chat_id, nextId, first.id);
    })();
    writeAudit(database, user.id, "chat.limit_handover_done", "chat", row.chat_id, { nextChatId: nextId, provider: account.provider, accountId: account.id });
    void Promise.resolve(sessions.stop(row.chat_id, null)).catch((error) => console.warn("[web-agent-manager:limit-handover]", "stop-failed", { chatId: row.chat_id, error: String(error) }));
    void queue.deliverFirst(nextId, first.id).catch((error) => console.warn("[web-agent-manager:limit-handover]", "deliver-failed", { chatId: nextId, error: String(error) }));
    const label = this.label(account.provider, account);
    void notifications.notify(`limit-handover:${row.chat_id}:${nextId}`, "limit_handover", `한도에 걸려 ${label}에서 이어갑니다.\n채팅 #${row.chat_id} → #${nextId}`,
      { push: { title: "다른 곳에서 이어가는 중", body: `한도에 걸려 ${label} 채팅 #${nextId}에서 이어갑니다.`, chatId: nextId } });
    realtime.broadcast("history_updated", { chatId: nextId });
  }

  private setDetail(row: WaitingRow, message: Message): void {
    const { detail, detail_text } = storedDetail(message);
    if (row.detail !== detail || row.detail_text !== detail_text) this.dependencies.database.prepare("UPDATE limit_handovers SET detail = ?, detail_text = ? WHERE chat_id = ?").run(detail, detail_text, row.chat_id);
  }

  private label(provider: Provider, account: AgentAccountRecord): string {
    const name = this.dependencies.adapters.find((item) => item.id === provider)?.displayLabel ?? provider;
    return account.is_default ? name : `${name} · ${account.label}`;
  }
}
