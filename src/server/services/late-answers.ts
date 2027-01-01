import { TextError } from "../core/text-error";
import type { AppDatabase } from "../core/database";
import type { ChatPromptQueueService } from "./chat-prompt-queue";

const KEY = "late-answer:";
// 이보다 오래된 요청은 이어 가지 않는다.
const KEEP_MS = 7 * 24 * 60 * 60_000;

// 제때 답을 받지 못한 요청 하나. kind와 id가 같으면 한 번만 보낸다. since는 더 기다리지 않기로 한 때다(DB에 적힌 모양, UTC).
// asked는 묻기 시작한 때(밀리초)다. 기다리는 동안 한 말과 멈춤까지 본다.
export interface LateRequest { kind: string; id: string; chatId: number; since: string; asked?: number }
// open은 다시 물을 수 있음, waiting은 채팅이 쉬기를 기다림, failed는 보냈는지 모름, closed는 이미 다른 일로 넘어감이다.
export type LateState = "open" | "waiting" | "sent" | "failed" | "closed";

// 대기열의 글이 늦은 답을 알리는 글인지 본다. 사용자가 고쳐 쓴 것은 사용자의 글이므로 뺀다.
export function isLateAnswer(row: { idempotency_key: string | null; written_at: number }): boolean {
  return Boolean(row.idempotency_key?.startsWith(KEY)) && !row.written_at;
}

// 그때 뒤로 사용자가 다른 말을 했거나 일을 멈췄거나 채팅을 지웠는지 본다. 그랬으면 그 까닭을, 아니면 null을 돌려준다.
// 글을 보낸 기록은 전달을 확인한 뒤에 적혀, 묻기 시작한 때부터 보면 그 물음을 낳은 글까지 센다. 그래서 그것만 since부터 본다.
export function movedOn(database: AppDatabase, chatId: number, since: string, asked = Date.parse(`${since.replace(" ", "T")}Z`)): TextError | null {
  const at = new Date(`${since.replace(" ", "T")}Z`); const from = new Date(asked); const askedText = from.toISOString().slice(0, 19).replace("T", " ");
  const chat = database.prepare("SELECT delete_requested_at, user_wrote_at FROM chats WHERE id = ?").get(chatId) as { delete_requested_at: string | null; user_wrote_at: number } | undefined;
  if (!chat || chat.delete_requested_at) return new TextError("지운 채팅이라 이어서 하지 않습니다.");
  const spoke = new TextError("그 뒤에 다른 말을 해서 이어서 하지 않습니다. 필요하면 채팅에 직접 적어 주세요.");
  const stopped = new TextError("그 뒤에 작업을 멈춰서 이어서 하지 않습니다. 필요하면 채팅에 직접 적어 주세요.");
  if (chat.user_wrote_at >= asked
    || database.prepare("SELECT 1 FROM chat_prompt_queue WHERE chat_id = ? AND status IN ('queued', 'sending') AND written_at >= ?").get(chatId, asked)) return spoke;
  // CLI 화면에서 직접 멈춘 것은 WAM이 적지 않으므로 턴의 끝도 본다. agy는 한도에 걸려도 멈춤으로 적으므로, 확인이 끝난 결과만 본다(#400).
  if (database.prepare("SELECT 1 FROM turn_results WHERE chat_id = ? AND ended_at >= ? AND state = 'stopped'").get(chatId, from.toISOString())) return stopped;
  // 기록은 시각으로 찾는 색인이 없어, 번호를 뒤에서부터 더듬어 그때 뒤의 것만 본다.
  const before = (database.prepare("SELECT id FROM audit_logs WHERE created_at < datetime(?, '-60 seconds') ORDER BY id DESC LIMIT 1").get(askedText) as { id: number } | undefined)?.id ?? 0;
  const act = database.prepare(`SELECT action FROM audit_logs WHERE id > ? AND target_type = 'chat' AND target_id = ?
    AND (created_at >= ? AND (action = 'chat.interrupt' OR action = 'terminal.stop' AND user_id IS NOT NULL) OR created_at >= ? AND action = 'chat.prompt' AND user_id IS NOT NULL) LIMIT 1`).get(before, String(chatId), askedText, since) as { action: string } | undefined;
  if (act) return act.action === "chat.prompt" ? spoke : stopped;
  // WAM이 보낸 기록이 없는 턴은 사용자가 CLI에 직접 친 글로 시작한 것이다.
  const turns = database.prepare("SELECT asked_at FROM turn_results WHERE chat_id = ? AND asked_at >= ?").all(chatId, at.toISOString()) as Array<{ asked_at: string }>;
  const sent = database.prepare(`SELECT 1 FROM audit_logs WHERE id > ? AND target_type = 'chat' AND target_id = ? AND action = 'chat.prompt'
    AND created_at BETWEEN datetime(?, '-60 seconds') AND datetime(?, '+60 seconds')`);
  return turns.some((turn) => !sent.get(before, String(chatId), turn.asked_at, turn.asked_at)) ? spoke : null;
}

// 늦은 답을 채팅에 글로 보내 이어서 하게 한다(#432, #449). 이 글 자체는 아무것도 허용하지 않는다.
// 보내는 일은 채팅 대기열이 맡는다. 대기열은 채팅이 쉴 때 차례로 보내고, 다시 시작해도 한 번만 보낸다.
export class LateAnswerService {
  // 다른 일로 넘어간 요청. 목록을 볼 때마다 다시 확인하지 않는다.
  private readonly closed = new Set<string>();

  constructor(private readonly database: AppDatabase, private readonly queue: Pick<ChatPromptQueueService, "enqueueIdempotent" | "scheduleDrain" | "withdrawLateAnswer">) {}

  // 이 요청을 다시 물을 수 있는지, 이미 어디까지 했는지 본다.
  state(request: LateRequest): LateState {
    const sent = this.database.prepare("SELECT status FROM chat_prompt_queue WHERE idempotency_key = ?").get(this.key(request)) as { status: string } | undefined;
    if (sent?.status === "sent" || sent?.status === "failed") return sent.status;
    if (sent && sent.status !== "cancelled") return "waiting";
    // 같은 요청을 다시 물었으면 그 앞에 한 말은 상관없으므로 때까지 함께 적는다.
    const asking = `${this.key(request)} ${request.since}`;
    if (this.closed.has(asking)) return "closed";
    const old = Date.parse(`${request.since.replace(" ", "T")}Z`) < Date.now() - KEEP_MS;
    if (!old && !movedOn(this.database, request.chatId, request.since, request.asked)) return "open";
    this.closed.add(asking);
    return "closed";
  }

  // 지금 이 요청을 이어서 할 수 있는지 본다. 아니면 까닭을 던진다.
  assertCanContinue(request: LateRequest): void {
    const state = this.state(request);
    if (state === "closed") throw movedOn(this.database, request.chatId, request.since, request.asked) ?? new TextError("오래된 요청이라 다시 물을 수 없습니다.");
    if (state !== "open") throw new TextError("이미 다시 묻기로 한 요청입니다.", {}, 409);
    if ((this.database.prepare("SELECT status FROM chats WHERE id = ?").get(request.chatId) as { status: string }).status !== "running") {
      throw new TextError("채팅이 꺼져 있습니다. 채팅을 시작한 뒤 다시 눌러 주세요.", {}, 409);
    }
  }

  // 채팅에 text를 보내 이어 가게 한다. 지금 작업 중이면 쉴 때 보내고, 그 사이 사용자가 다른 말을 하면 보내지 않는다.
  continueChat(request: LateRequest, text: string): void {
    this.assertCanContinue(request);
    // 보내기 전에 취소한 것만 다시 시킬 수 있다.
    this.database.prepare("DELETE FROM chat_prompt_queue WHERE idempotency_key = ? AND status = 'cancelled'").run(this.key(request));
    this.queue.enqueueIdempotent(request.chatId, text, null, this.key(request));
    this.queue.scheduleDrain(request.chatId);
  }

  // 채팅이 답을 스스로 받아 갔거나 필요 없어졌다. 아직 들어가지 않은 글을 거둔다.
  withdraw(request: LateRequest): void { this.queue.withdrawLateAnswer(this.key(request)); }

  // 대기열에서 요청마다 하나뿐인 이름을 만든다.
  private key(request: LateRequest): string { return `${KEY}${request.kind}:${request.id}`; }
}
