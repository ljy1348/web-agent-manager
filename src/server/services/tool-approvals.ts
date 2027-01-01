import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import type { LateAnswerService, LateRequest } from "./late-answers";
import type { NotificationPresentation, Notifier } from "./notifier";

const log = createLogger("tool-approvals");
// 공급자의 도구 제한 시간보다 짧게 기다린다. 그 뒤에 온 답은 채팅에 글로 알린다.
export const APPROVAL_WAIT_MS = 25_000;
// AI가 마지막으로 물은 때와 사용자가 답한 때부터 이만큼 쓸 수 있다.
export const APPROVAL_LIFE_MS = 10 * 60_000;
const SWEEP_MS = 60_000;
// 끝난 요청을 이만큼 기억해, 남아 있던 카드를 눌러도 까닭을 알린다.
const KEEP_MS = 24 * 60 * 60_000;

// 도구마다 AI에게 보내는 글에 쓸 이름과, 허용받은 뒤에 할 일
const TOOLS = {
  browser: { name: "브라우저 승인", next: () => "화면을 다시 읽어 대상과 금액이 그대로인지 보고, 같은 요청을 한 번만 다시 부르세요. 바뀌었으면 사용자에게 다시 묻습니다." },
  phone: { name: "휴대폰 승인", next: () => "휴대폰 화면을 다시 읽어 대상과 금액이 그대로인지 보고, 같은 요청을 한 번만 다시 부르세요. 바뀌었으면 사용자에게 다시 묻습니다." },
  computer: { name: "다른 컴퓨터의 명령", next: (id: string) => `명령은 이미 차례에 넣었으니 새로 요청하지 말고, job에 ${id}를 넣어 불러 결과를 받으세요.` },
  update: { name: "다른 컴퓨터의 업데이트", next: () => "설치는 이미 시작하게 했으니, 같은 요청을 한 번만 다시 불러 그 결과를 받으세요. 두 번 설치하지 않습니다. 새 버전으로 바뀌었는지는 computer_read의 view update로 봅니다." },
  terminal: { name: "터미널 입력", next: () => "허용한 때 터미널에 이미 넣었습니다. 같은 요청을 다시 부르면 또 넣지 않고 결과만 줍니다." },
};
export type ApprovalTool = keyof typeof TOOLS;
// 화면을 누르는 도구가 답을 기다리는 동안 AI에게 주는 글
export const waitingText = (what: string): string => `사용자의 승인을 기다립니다(${what}). 사용자에게 WAM의 이 채팅에서 확인해 달라고 알리고 차례를 마치세요. 사용자가 답하면 이 채팅에 새 메시지로 알립니다. 그때 화면을 다시 읽고 같은 요청을 다시 부르세요.`;

// 사용자의 답을 기다리는 요청 하나. 네 도구가 저마다의 내용을 더해 쓴다.
export interface Ticket {
  id: string;
  chatId: number;
  tool: ApprovalTool;
  expiresAt: number;
  // AI가 마지막으로 묻기 시작한 때와 그 기다림을 끝낸 때
  askedAt: number;
  waitedAt: number;
  decision?: "allow" | "deny";
  decidedAt: number;
  // 답을 받을 수 없게 됐다.
  closed: boolean;
  // 다른 컴퓨터의 채팅이 부탁한 것이면, 그 채팅이 있는 컴퓨터가 글을 보낸다(#396).
  remote: boolean;
  // 카드가 다른 컴퓨터에 떠 있으면 그쪽의 번호. 같은 카드를 다시 물을 수 있어 이 요청의 번호와 따로 둔다.
  remoteId?: string;
  // 지금 답을 기다리는 도구 호출. 비어 있으면 AI는 이미 돌아갔다.
  settle: Array<() => void>;
}

const stamp = (at: number): string => new Date(at).toISOString().slice(0, 19).replace("T", " ");

// 브라우저, 휴대폰, 다른 컴퓨터의 명령, 터미널 입력이 사용자에게 묻고 답을 받는 일을 함께 한다(#449).
// AI가 기다리는 중이면 그 호출이 답을 받아 가고, 이미 돌아갔으면 채팅에 글로 알려 이어서 하게 한다. 둘 다 하지는 않는다.
// 무엇을 허용했는지와 지금도 그대로인지는 도구가 본다.
export class ToolApprovals {
  private readonly tickets = new Map<string, Ticket>();
  private late?: LateAnswerService;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly database: AppDatabase, private readonly notifications?: Notifier) {}

  // 늦은 답을 채팅에 보낼 곳을 잇는다. 잇지 않으면 글을 보내지 않는다.
  connect(late: LateAnswerService): void {
    this.late = late; this.timer = setInterval(() => { try { this.prune(); this.askLost(); } catch (error) { log.warn("승인 요청을 정리하지 못했습니다", { error }); } }, SWEEP_MS); this.timer.unref();
  }

  // 서버를 끄기 시작했다. 기다리던 요청은 적어 둔 채로 두어 다시 켠 뒤에 알린다.
  close(): void { this.stopped = true; clearInterval(this.timer); }

  // 서버를 다시 켜 없어진 요청을 채팅이 다시 묻게 한다. 아직 켜지지 않은 채팅에는 켜진 뒤에 알린다.
  askLost(): void {
    this.database.prepare("DELETE FROM tool_requests WHERE waited_at < ?").run(Date.now() - KEEP_MS);
    const rows = this.database.prepare(`SELECT t.id, t.chat_id AS chatId, t.tool, t.asked_at AS askedAt, t.waited_at AS waitedAt FROM tool_requests t
      JOIN chats c ON c.id = t.chat_id AND c.status = 'running' ORDER BY t.asked_at`).all() as Array<Pick<Ticket, "id" | "chatId" | "tool" | "askedAt" | "waitedAt">>;
    for (const row of rows) {
      if (this.tickets.has(row.id)) continue;
      const ticket: Ticket = { ...this.blank(row.tool, row.chatId, row.id), ...row };
      this.tickets.set(ticket.id, ticket); this.fail(ticket, "서버가 다시 켜져 없어졌고 실행하지 않았습니다.");
    }
  }

  // 새 요청을 만든다. 사용자가 답할 카드의 내용은 도구가 fields에 둔다.
  open<T extends object>(tool: ApprovalTool, chatId: number, fields: T, options: { id?: string; remote?: boolean } = {}): T & Ticket {
    this.prune();
    const ticket = { ...fields, ...this.blank(tool, chatId, options.id), remote: options.remote === true };
    this.tickets.set(ticket.id, ticket);
    return ticket;
  }

  // 다른 컴퓨터에 떠 있는 카드의 답을 여기에서 기다린다(#396). askedAt은 그쪽에 부탁한 때다. 그쪽의 카드보다 먼저 끝나지 않는다.
  // 앞서 기다리던 것이 같은 카드이고 아직 답할 수 있을 때만 이어서 쓴다. 이미 끝난 물음이면 거두고 새로 묻는다.
  adopt(tool: ApprovalTool, chatId: number, remoteId: string, askedAt: number, before: Ticket | null): Ticket {
    const same = before?.remoteId === remoteId && this.isOpen(before);
    if (before && !same) this.drop(before);
    const ticket = before && same ? before : this.open(tool, chatId, { remoteId });
    Object.assign(ticket, { askedAt, waitedAt: Date.now(), expiresAt: Date.now() + APPROVAL_LIFE_MS });
    this.save(ticket);
    return ticket;
  }

  // 아직 답할 수 있는 요청인지
  isOpen(ticket: Ticket): boolean { return !ticket.decision && !ticket.closed && ticket.expiresAt > Date.now(); }

  // 승인이 필요하다고 알린다. 보내지 못해 다시 보낼 때, 이미 답했거나 끝난 요청이면 보내지 않는다.
  announce(ticket: Ticket, event: string, text: string, title: string, body: string): void {
    void this.notify(`${event}:${ticket.id}`, text, { push: { title, body, chatId: ticket.chatId }, stillNeeded: () => this.isOpen(ticket) }).catch(() => undefined);
  }

  // 승인 알림을 보낸다. 다른 컴퓨터에 뜬 카드는 부탁한 쪽이 이것으로 알린다(#396).
  async notify(key: string, text: string, shown: NotificationPresentation): Promise<void> { await this.notifications?.notify(key, "approval_requested", text, shown); }

  // 답이 오거나, 시간이 다 되거나, 도구가 끊길 때까지 기다린다. 어떻게 끝났는지는 요청의 상태로 본다.
  wait(ticket: Ticket, signal?: AbortSignal, ms = APPROVAL_WAIT_MS): Promise<void> {
    if (ticket.decision || ticket.closed) return Promise.resolve();
    const now = Date.now(); Object.assign(ticket, { askedAt: now, waitedAt: now, expiresAt: now + APPROVAL_LIFE_MS });
    // 기다리는 중에 서버가 꺼져도 다시 켠 뒤에 알리도록 먼저 적는다.
    this.save(ticket);
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer); signal?.removeEventListener("abort", left);
        const at = ticket.settle.indexOf(done); if (at >= 0) ticket.settle.splice(at, 1);
        resolve();
      };
      // 답 없이 돌아간다. 이 순간부터 온 답은 채팅에 글로 알린다. 도구가 끊겼으면 사용자가 멈춘 것일 수 있어 물은 때부터 살핀다.
      const left = (): void => { done(); if (!signal?.aborted) ticket.waitedAt = Date.now(); if (!ticket.settle.length) this.save(ticket); };
      const timer = setTimeout(left, ms); ticket.settle.push(done); signal?.addEventListener("abort", left, { once: true });
      if (signal?.aborted) left();
    });
  }

  // AI가 돌아간 뒤에 온 허용으로 이 채팅이 이어서 할 수 있는지 본다. 아니면 까닭을 던진다.
  assertCanContinue(ticket: Ticket): void { this.late?.assertCanContinue(this.request(ticket)); }

  // 다른 컴퓨터의 화면에서 이미 누른 허용을 쓰지 않았다고 알린다. 누른 사람은 허용된 것으로 알고 있다.
  tellUnused(ticket: Ticket, why: unknown): void {
    const reason = why instanceof Error ? why.message : String(why);
    void this.notifications?.notify(`approval-unused:${ticket.id}`, "approval_unused", `허용했지만 실행하지 않았습니다. ${reason}`, { push: { title: "허용했지만 실행하지 않음", body: reason, chatId: ticket.chatId } }).catch(() => undefined);
  }

  // 사용자의 답을 적는다. apply는 기록을 남기고 허용을 저장하거나 실행하는 일이다. 허용은 그것을 마쳐야 허용한 것이 되고, 거절은 먼저 막고 나서 적는다.
  // AI가 이미 돌아갔고 이어서 할 수 없으면(다른 말을 함, 멈춤, 지움, 꺼짐) 까닭을 던지고 아무것도 허용하지 않는다.
  answer(ticket: Ticket, allow: boolean, apply: () => void = () => undefined): void {
    const late = !ticket.settle.length && !ticket.remote;
    if (allow && late) this.assertCanContinue(ticket);
    if (allow) apply();
    const now = Date.now(); Object.assign(ticket, { decision: allow ? "allow" : "deny", decidedAt: now, expiresAt: now + APPROVAL_LIFE_MS });
    this.wake(ticket); this.forget(ticket);
    if (late) {
      const { name, next } = TOOLS[ticket.tool];
      this.tell(ticket, `[WAM] 앞에서 물은 ${name} 요청을 사용자가 ${allow ? `허용했습니다. ${next(ticket.id)}` : "거절했습니다. 다른 방법으로 우회하지 말고 사용자에게 어떻게 할지 물어보세요."}`);
    }
    if (!allow) apply();
  }

  // 자동 허용을 켜서 더 물을 것이 없다. 이어서 할 수 없는 채팅이면 카드만 거둔다.
  allowByRule(ticket: Ticket): void {
    if (ticket.decision) return;
    try { this.answer(ticket, true); } catch { this.drop(ticket); }
  }

  // 답할 수 없는 요청에 답이 왔다. 시간이 지난 것이면 채팅이 다시 묻게 한다.
  reject(chatId: number, id: unknown, allow: boolean): never {
    const ticket = this.tickets.get(String(id));
    if (allow && ticket && ticket.chatId === chatId && !ticket.remote && !ticket.decision && !ticket.closed && !ticket.settle.length) {
      this.assertCanContinue(ticket);
      this.shut(ticket);
      if (this.askAgain(ticket, "답이 늦었거나 그사이 상태가 바뀌어 실행하지 않았습니다.")) throw new TextError("시간이 지났거나 상태가 바뀌어 실행하지 않았습니다. AI에게 다시 묻게 했습니다.", {}, 409);
    }
    throw new TextError("이미 끝난 승인 요청입니다.");
  }

  // 카드를 거둔다. 남아 있던 카드를 누르면 채팅이 다시 묻게 한다.
  expire(ticket: Ticket): void { ticket.expiresAt = Math.min(ticket.expiresAt, Date.now()); this.wake(ticket); this.forget(ticket); }

  // 브라우저가 닫힌 것처럼 더 답할 수 없게 됐다. AI가 이미 돌아갔으면 까닭을 알려 다시 묻게 하고, 알렸는지 돌려준다.
  fail(ticket: Ticket, why: string): boolean {
    const late = this.isOpen(ticket) && !ticket.remote && !ticket.settle.length;
    this.shut(ticket);
    return late && this.askAgain(ticket, why);
  }

  // AI가 답을 스스로 받아 갔다. 아직 보내지 않은 글은 보내지 않는다.
  taken(ticket: Ticket): void { if (ticket.decision) { this.withdraw(ticket); this.tickets.delete(ticket.id); } }

  // 이 채팅이 그 도구의 답 가운데 matches에 맞는 것을 받아 갔다.
  takenBy(tool: ApprovalTool, chatId: number, matches: (ticket: Ticket) => boolean = () => true): void { for (const ticket of [...this.tickets.values()]) if (ticket.tool === tool && ticket.chatId === chatId && matches(ticket)) this.taken(ticket); }

  // 다른 컴퓨터의 채팅이 부탁한 것 가운데, 사용자가 답했고 아직 받아 가지 않은 것(#396)
  answersOf(tool: ApprovalTool, chatId: number): Array<{ id: string; allow: boolean }> {
    return [...this.tickets.values()].filter((ticket) => ticket.remote && ticket.tool === tool && ticket.chatId === chatId && ticket.decision && ticket.expiresAt > Date.now()).map(({ id, decision }) => ({ id, allow: decision === "allow" }));
  }

  // 거절한 뒤에 사용자가 그 채팅에 새로 말했는지. 그랬으면 지난 거절이라 다시 물을 수 있다.
  overruled({ decision, chatId, decidedAt }: Ticket): boolean {
    return decision === "deny" && Boolean(this.database.prepare("SELECT 1 FROM chats WHERE id = ? AND user_wrote_at > ?").get(chatId, decidedAt));
  }

  // 새 요청으로 바뀌었거나 사용자가 멈춰 거둔다. 다시 묻게 하지 않는다.
  drop(ticket: Ticket): void { this.shut(ticket); this.withdraw(ticket); this.tickets.delete(ticket.id); }

  // 기다리던 도구를 모두 깨운다.
  wake(ticket: Ticket): void { for (const done of ticket.settle.splice(0)) done(); }

  private shut(ticket: Ticket): void { ticket.closed = true; this.wake(ticket); this.forget(ticket); }

  private blank(tool: ApprovalTool, chatId: number, id: string = crypto.randomUUID()): Ticket {
    const now = Date.now();
    return { id, chatId, tool, expiresAt: now + APPROVAL_LIFE_MS, askedAt: now, waitedAt: now, decidedAt: 0, closed: false, remote: false, settle: [] };
  }

  private request({ id, chatId, askedAt, waitedAt }: Ticket): LateRequest { return { kind: "tool", id, chatId, since: stamp(waitedAt), asked: askedAt }; }

  private askAgain(ticket: Ticket, why: string): boolean {
    return this.tell(ticket, `[WAM] 앞에서 물은 ${TOOLS[ticket.tool].name} 요청은 ${why} 이 글은 허용이 아닙니다. 지금 상태를 먼저 확인하고, 아직 필요하면 다시 요청해 사용자의 답을 받으세요. 필요 없어졌으면 그 까닭을 알려 주세요.`);
  }

  // 채팅에 글을 보낸다. 채팅이 쉴 때까지 기다리고, 그 사이 사용자가 다른 말을 하면 보내지 않는 일은 대기열이 한다.
  private tell(ticket: Ticket, text: string): boolean {
    if (!this.late || this.stopped) return false;
    try { this.late.continueChat(this.request(ticket), text); return true; } catch (error) {
      log.info("늦은 답을 채팅에 보내지 않았습니다", { chatId: ticket.chatId, tool: ticket.tool, reason: error instanceof Error ? error.message : String(error) }); return false;
    }
  }

  private withdraw(ticket: Ticket): void { if (!this.stopped && !ticket.remote) this.late?.withdraw(this.request(ticket)); }

  // AI가 돌아간 뒤에도 답을 기다리는 요청을 적어 둔다. 서버가 꺼지면 이것을 보고 다시 묻게 한다.
  private save({ id, chatId, tool, askedAt, waitedAt, remote, decision, closed }: Ticket): void {
    if (!this.late || this.stopped || remote || decision || closed) return;
    try { this.database.prepare("INSERT OR REPLACE INTO tool_requests(id, chat_id, tool, asked_at, waited_at) VALUES (?, ?, ?, ?, ?)").run(id, chatId, tool, askedAt, waitedAt); } catch (error) { log.warn("기다리는 승인 요청을 적지 못했습니다", { chatId, tool, error }); }
  }

  private forget({ id }: Ticket): void { if (this.late && !this.stopped) this.database.prepare("DELETE FROM tool_requests WHERE id = ?").run(id); }

  // 답 없이 시간이 지난 요청은 적어 둔 것을 지우고, 오래된 것은 잊는다.
  private prune(): void {
    const now = Date.now();
    for (const ticket of [...this.tickets.values()]) {
      if (ticket.expiresAt > now) continue;
      if (!ticket.decision) this.forget(ticket);
      if (ticket.expiresAt + KEEP_MS < now) this.tickets.delete(ticket.id);
    }
  }
}
