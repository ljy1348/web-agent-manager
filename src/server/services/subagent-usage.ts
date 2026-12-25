import fs from "node:fs";
import type { ChatRecord, Provider } from "../../shared/types";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import type { ProviderAdapter } from "../providers/provider";
import type { NativeSubagentService } from "./native-subagents";
import { tokenUsageSnapshotForChat, type TokenUsageLedger } from "./token-usage-ledger";

const log = createLogger("subagent-usage");
const TICK_MS = 60_000;
// 지난 채팅을 훑을 때 채팅 하나를 읽고 쉬는 시간. 파일 읽기가 요청 처리를 막지 않게 나눈다.
const BACKFILL_PAUSE_MS = 100;
const BACKFILL = "backfill";
// Grok은 부모 턴 사용량에 자식 호출이 이미 들어 있다(부모 호출 67 = 부모 턴 21 + 자식 13·15·18). 더하면 두 번 세게 된다.
const INCLUDED_IN_PARENT = new Set<Provider>(["grok"]);

// 공급자가 안에서 띄운 서브에이전트는 부모 대화 기록에 사용량이 없다. 자식 기록을 읽어 원래 채팅에 합친다(#238).
export class SubagentUsageService {
  private timer: NodeJS.Timeout | null = null;
  private backfillTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly database: AppDatabase,
    private readonly subagents: Pick<NativeSubagentService, "transcriptsForChat">,
    private readonly adapters: ProviderAdapter[],
    private readonly ledger: TokenUsageLedger,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    this.scheduleBackfill();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.backfillTimer) clearTimeout(this.backfillTimer);
    this.timer = this.backfillTimer = null;
  }

  // 실행 중이거나 방금 움직인 채팅의 자식 기록을 다시 본다.
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const since = new Date(Date.now() - 10 * TICK_MS).toISOString();
      const chats = this.database.prepare("SELECT * FROM chats WHERE history_file IS NOT NULL AND (status = 'running' OR datetime(updated_at) >= datetime(?))").all(since) as ChatRecord[];
      for (const chat of chats) {
        this.recordChat(chat);
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      this.running = false;
    }
  }

  // 한 채팅의 자식 기록 가운데 바뀐 파일만 읽어 합치고, 저장한 응답 수를 돌려준다.
  recordChat(chat: ChatRecord): number {
    let recorded = 0;
    try {
      const adapter = this.adapters.find((item) => item.id === chat.provider as Provider);
      if (!adapter || !chat.provider_session_id || INCLUDED_IN_PARENT.has(chat.provider as Provider)) return 0;
      for (const { file, sessionId } of this.subagents.transcriptsForChat(chat)) {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        const signature = `${stat.size}:${Math.round(stat.mtimeMs)}`;
        const known = this.database.prepare("SELECT signature FROM subagent_usage_files WHERE file = ?").get(file) as { signature: string } | undefined;
        if (known?.signature === signature) continue;
        const session = adapter.parseHistoryFile(file);
        const snapshot = tokenUsageSnapshotForChat(this.database, chat.id);
        if (session && snapshot) recorded += this.ledger.recordSubagent(session, sessionId, chat.provider_session_id, snapshot);
        this.remember(file, signature);
      }
    } catch (error) {
      log.warn("서브에이전트 사용량을 합치지 못했습니다", { chatId: chat.id, error });
    }
    return recorded;
  }

  // 이 기능이 생기기 전의 채팅을 최근 것부터 한 번만 훑는다. 재시작하면 멈춘 곳에서 이어간다.
  private scheduleBackfill(): void {
    this.backfillTimer = setTimeout(() => { if (this.backfillNext()) this.scheduleBackfill(); }, BACKFILL_PAUSE_MS);
    this.backfillTimer.unref();
  }

  // 채팅 하나를 훑고, 더 남았으면 true를 돌려준다.
  backfillNext(): boolean {
    const done = this.database.prepare("SELECT signature FROM subagent_usage_files WHERE file = ?").get(BACKFILL) as { signature: string } | undefined;
    const before = done ? Number(done.signature) : Number.MAX_SAFE_INTEGER;
    if (before <= 0) return false;
    const chat = this.database.prepare("SELECT * FROM chats WHERE id < ? AND history_file IS NOT NULL ORDER BY id DESC LIMIT 1").get(before) as ChatRecord | undefined;
    if (chat) this.recordChat(chat);
    this.remember(BACKFILL, String(chat?.id ?? 0));
    return !!chat;
  }

  private remember(file: string, signature: string): void {
    this.database.prepare("INSERT INTO subagent_usage_files(file, signature) VALUES (?, ?) ON CONFLICT(file) DO UPDATE SET signature = excluded.signature").run(file, signature);
  }
}
