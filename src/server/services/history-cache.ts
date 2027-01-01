import fs from "node:fs";
import v8 from "node:v8";
import { currentRolloutFile, isCompressedRollout } from "../providers/codex-rollout-file";
import type { ProviderAdapter, HistorySession } from "../providers/provider";
import { lostReplyId } from "../providers/claude-lost-records";
import type { AppDatabase } from "../core/database";
import { historyTail, isStoredMessage, type HistoryMessageStore } from "./history-messages";

interface CacheEntry {
  mtimeMs: number;
  size: number;
  // 기록 밖에 적힌 턴의 상태(Antigravity). 기록이 그대로여도 이것이 바뀌면 다시 읽는다(#400).
  turnState?: string;
  session: HistorySession | null;
  // 메모리에 남는 크기의 추정값.
  cost: number;
  // 본문을 DB 사본에 둔 대화면 그 번호와, 읽은 자리 앞 내용의 지문.
  document?: number;
  tail?: string;
}

// 글 하나를 보관할 때 본문 말고 더 드는 메모리(실측 기반 어림값).
const MESSAGE_OVERHEAD = 400;
// 토큰 기록 하나가 쓰는 메모리의 어림값.
const EVENT_COST = 250;
// 이보다 작은 기록은 다시 읽어도 금방이라 DB 사본을 만들지 않는다.
const STORE_FROM_BYTES = 1024 * 1024;

interface LastReply { content: string; at: string }
const plain = (text: string): string => text.replace(/\s+/g, "");

// 보관한 대화가 메모리를 얼마나 쓰는지 어림한다. 기록 파일에는 버리는 도구 결과가 많아 파일 크기로 재면
// 실제의 6배로 잡혀, 큰 채팅 하나가 한도를 채우고 다른 채팅을 열 때마다 밀려났다(#209).
export function sessionMemoryCost(session: HistorySession | null): number {
  if (!session) return 0;
  return session.messages.reduce((sum, message) => sum + (isStoredMessage(message) ? 0 : message.content.length * 2) + MESSAGE_OVERHEAD, 0)
    + (session.tokenEvents?.length ?? 0) * EVENT_COST;
}

// 보관할 기록의 크기 한도. Node가 쓸 수 있는 메모리는 서버 사양에 따라 정해지므로 그 일부로 잡는다(#198).
// 큰 대화를 DB 사본에서 금방 되살릴 수 있으면 적게 들고 있는다(#210).
function defaultBudget(stored: boolean): number {
  return v8.getHeapStatistics().heap_size_limit / (stored ? 32 : 8);
}

// 파일 mtime이 그대로면 다시 파싱하지 않고 마지막 결과를 재사용한다. 원본은 항상 CLI가 쓴 기록 파일이다.
// 큰 대화는 최근 글만 메모리에 두고 옛 글의 본문은 DB 사본에서 꺼낸다(#210).
export class HistoryCache {
  // 오래 쓰지 않은 것이 앞에 온다.
  private readonly entries = new Map<string, CacheEntry>();
  private bytes = 0;
  // CLI가 기록 파일에 쓰지 않은 턴의 마지막 답(#217). 다음 요청이 남으면 기록에서 되살아나므로 그때 지운다.
  private readonly lastReplies = new Map<string, LastReply & { from?: HistorySession; merged?: HistorySession }>();
  private replies: AppDatabase | null = null;

  constructor(private readonly budget?: number, private readonly messages?: HistoryMessageStore) {}

  // 결과를 가장 최근 것으로 보관하고, 한도를 넘으면 오래 쓰지 않은 것부터 비운다. 방금 읽은 것은 커도 남긴다.
  private keep(file: string, entry: CacheEntry): void {
    this.evict(file);
    this.entries.set(file, entry);
    this.bytes += entry.cost;
    const budget = this.budget ?? defaultBudget(Boolean(this.messages?.available));
    for (const oldest of this.entries.keys()) {
      if (this.bytes <= budget || oldest === file) break;
      this.evict(oldest);
    }
  }

  private evict(file: string): void {
    const entry = this.entries.get(file);
    if (entry) this.bytes -= entry.cost;
    this.entries.delete(file);
    // 답을 합쳐 둔 대화도 함께 놓아야 메모리가 비워진다. 답의 글은 남겨 다음에 다시 합친다.
    const reply = this.lastReplies.get(file);
    if (reply) { delete reply.from; delete reply.merged; }
  }

  // DB 사본에 둘 대화인지. 이어 읽지 못하는 공급자(Grok·agy)는 옆 파일이 바뀌어도 결과가 달라져 사본이 맞는지 알 수 없다.
  private storable(adapter: ProviderAdapter, size: number): boolean {
    return size >= STORE_FROM_BYTES && Boolean(adapter.appendHistoryLines && this.messages?.available);
  }

  // 아는 결과에 늘어난 줄만 합치고, 이어지지 않으면 처음부터 읽는다.
  private read(adapter: ProviderAdapter, file: string, stat: fs.Stats, cached: CacheEntry | undefined): CacheEntry {
    const storable = this.storable(adapter, stat.size);
    let base = cached;
    if (!base && storable) {
      const stored = this.messages!.load(file);
      if (stored) base = { ...stored, cost: sessionMemoryCost(stored.session) };
      if (base && base.mtimeMs === stat.mtimeMs && base.size === stat.size) return base;
    }
    let session = base ? this.append(adapter, file, stat, base) : undefined;
    const continued = Boolean(session);
    // 읽는 사이에 늘어난 줄을 다음에 또 합치지 않게 지금 잰 크기까지만 읽는다.
    session ??= adapter.parseHistoryFile(file, isCompressedRollout(file) ? undefined : stat.size) ?? undefined;
    const entry: CacheEntry = { mtimeMs: stat.mtimeMs, size: stat.size, session: session ?? null, cost: 0 };
    if (session && storable) {
      entry.tail = historyTail(file, stat.size);
      const previous = continued && base?.document !== undefined && base.session ? { document: base.document, session: base.session } : undefined;
      entry.document = this.messages!.save(file, { mtimeMs: stat.mtimeMs, size: stat.size, tail: entry.tail }, session, previous) ?? undefined;
      // 사본이 방금 못 쓰게 됐으면 본문이 거기에만 있는 글이 남으므로 원본에서 다시 읽는다.
      if (!this.messages!.available && session.messages.some(isStoredMessage)) entry.session = adapter.parseHistoryFile(file, stat.size);
    }
    entry.cost = sessionMemoryCost(entry.session);
    return entry;
  }

  private append(adapter: ProviderAdapter, file: string, stat: fs.Stats, base: CacheEntry): HistorySession | undefined {
    if (!base.session || !adapter.appendHistoryLines || stat.size <= base.size) return undefined;
    if (base.tail !== undefined && historyTail(file, base.size) !== base.tail) return undefined;
    const descriptor = fs.openSync(file, "r");
    try {
      const appended = Buffer.allocUnsafe(stat.size - base.size);
      fs.readSync(descriptor, appended, 0, appended.length, base.size);
      return adapter.appendHistoryLines(file, base.session, appended.toString("utf8").split("\n").filter(Boolean));
    } finally {
      fs.closeSync(descriptor);
    }
  }

  // 사본을 못 쓰게 됐으면 본문이 거기에만 있던 대화를 비워 원본에서 다시 읽게 한다.
  private current(file: string): CacheEntry | undefined {
    if (this.messages && !this.messages.available) for (const [key, entry] of this.entries) if (entry.document !== undefined) this.evict(key);
    return this.entries.get(file);
  }

  // 한 번만 볼 옛 기록을 보관하지 않고 읽는다. 보관하면 열어 둔 큰 채팅이 밀려나 조회할 때마다 다시 읽게 된다(#202).
  readOnce(adapter: ProviderAdapter, requested: string): HistorySession | null {
    const file = currentRolloutFile(requested);
    if (this.entries.has(file)) return this.get(adapter, file);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { return null; }
    return this.read(adapter, file, stat, undefined).session;
  }

  // 서버를 다시 켜도 빠진 마지막 답이 남게 DB에 둔다.
  useReplyStore(database: AppDatabase): void {
    this.replies = database;
    for (const { file, content, at } of database.prepare("SELECT history_file AS file, content, created_at AS at FROM lost_replies").all() as Array<LastReply & { file: string }>) this.lastReplies.set(file, { content, at });
  }

  // 턴이 끝날 때 받은 마지막 답이 기록에 없으면 기억했다가 함께 보여 준다. 기록에 이미 있으면 false다.
  noteLastReply(adapter: ProviderAdapter, requested: string, content: string, at: string): boolean {
    const file = currentRolloutFile(requested);
    this.forgetReply(file);
    const session = this.get(adapter, file);
    if (!content.trim() || !session || this.hasReply(session, content, at)) return false;
    this.lastReplies.set(file, { content, at });
    this.replies?.prepare("INSERT INTO lost_replies(history_file, content, created_at) VALUES (?, ?, ?) ON CONFLICT(history_file) DO UPDATE SET content = excluded.content, created_at = excluded.created_at").run(file, content, at);
    return true;
  }

  private forgetReply(file: string): void {
    if (this.lastReplies.delete(file)) this.replies?.prepare("DELETE FROM lost_replies WHERE history_file = ?").run(file);
  }

  // 그 답이 나온 턴에 같은 글이 있는지 본다. 앞선 턴의 똑같은 답은 세지 않는다. 한 답이 여러 줄로 나뉘어 있을 수 있어 이어 붙여 견준다.
  private hasReply(session: HistorySession, content: string, at: string): boolean {
    const { messages } = session;
    // 답이 끝난 순간에 보낸 다음 말을 그 턴의 시작으로 보지 않게 1초 여유를 둔다.
    const before = new Date(Date.parse(at) - 1_000).toISOString();
    let start = messages.length;
    while (start > 0 && !(messages[start - 1].role === "user" && messages[start - 1].createdAt <= before)) start -= 1;
    start ||= Math.max(0, messages.length - 60);
    const next = messages.findIndex((message, order) => order >= start && message.role === "user");
    const turn = messages.slice(start, next < 0 ? undefined : next).filter((message) => message.role === "assistant");
    return turn.map((message) => plain(message.content)).join("").includes(plain(content));
  }

  private withLastReply(file: string, session: HistorySession | null): HistorySession | null {
    const reply = this.lastReplies.get(file);
    if (!reply || !session) return session;
    if (reply.from === session) return reply.merged!;
    if (this.hasReply(session, reply.content, reply.at)) { this.forgetReply(file); return session; }
    const same = lostReplyId(reply.content);
    // 앞선 턴에서 되살린 똑같은 답이 있으면 번호가 겹치지 않게 한다.
    const id = session.messages.some((message) => message.id === same) ? `${same}-${Date.parse(reply.at)}` : same;
    const last = session.messages.at(-1);
    // 새 말이 먼저 기록됐으면 그 앞에 둔다.
    const index = last && last.createdAt > reply.at ? session.messages.findIndex((message, order) => order >= session.messages.length - 60 && message.createdAt > reply.at) : session.messages.length;
    const messages = [...session.messages];
    messages.splice(index, 0, { id, role: "assistant", kind: "turn_end", content: reply.content, createdAt: reply.at });
    const merged = { ...session, messages };
    // 보관한 대화일 때만 기억한다. 비울 때 함께 지워지지 않으면 메모리에 계속 남는다.
    if (this.entries.get(file)?.session === session) { reply.from = session; reply.merged = merged; }
    return merged;
  }

  get(adapter: ProviderAdapter, requested: string): HistorySession | null {
    const file = currentRolloutFile(requested);
    return this.withLastReply(file, this.recorded(adapter, file));
  }

  private recorded(adapter: ProviderAdapter, file: string): HistorySession | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      this.invalidate(file);
      return adapter.readUnwrittenHistory?.(file) ?? null;
    }
    // 읽는 사이에 바뀐 것을 놓치지 않게 먼저 읽어 둔다.
    const turnState = adapter.turnState?.(file);
    const cached = this.current(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.turnState === turnState) {
      this.entries.delete(file);
      this.entries.set(file, cached);
      return cached.session;
    }
    const entry = this.read(adapter, file, stat, cached);
    entry.turnState = turnState;
    this.keep(file, entry);
    return entry.session;
  }

  // 기록 파일이 삭제·복원되면 다음 조회에서 반드시 다시 파싱하게 한다.
  invalidate(file: string): void {
    this.evict(file);
    this.messages?.forget(file);
  }
}
