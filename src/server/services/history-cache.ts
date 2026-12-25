import fs from "node:fs";
import v8 from "node:v8";
import { currentRolloutFile } from "../providers/codex-rollout-file";
import type { ProviderAdapter, HistorySession } from "../providers/provider";

interface CacheEntry {
  mtimeMs: number;
  size: number;
  session: HistorySession | null;
  // 메모리에 남는 크기의 추정값.
  cost: number;
}

// 글 하나를 보관할 때 본문 말고 더 드는 메모리(실측 기반 어림값).
const MESSAGE_OVERHEAD = 400;

// 보관한 대화가 메모리를 얼마나 쓰는지 어림한다. 기록 파일에는 버리는 도구 결과가 많아 파일 크기로 재면
// 실제의 6배로 잡혀, 큰 채팅 하나가 한도를 채우고 다른 채팅을 열 때마다 밀려났다(#209).
export function sessionMemoryCost(session: HistorySession | null): number {
  return session ? session.messages.reduce((sum, message) => sum + message.content.length * 2 + MESSAGE_OVERHEAD, 0) : 0;
}

// 보관할 기록의 크기 한도. Node가 쓸 수 있는 메모리는 서버 사양에 따라 정해지므로 그 일부로 잡는다(#198).
function defaultBudget(): number {
  return v8.getHeapStatistics().heap_size_limit / 8;
}

// 파일 mtime이 그대로면 다시 파싱하지 않고 마지막 결과를 재사용한다.
// 메시지를 DB에 미러링하지 않고 매 요청 JSONL을 신뢰 가능한 단일 소스로 쓰기 위한 캐시다.
export class HistoryCache {
  // 오래 쓰지 않은 것이 앞에 온다.
  private readonly entries = new Map<string, CacheEntry>();
  private bytes = 0;

  constructor(private readonly budget = defaultBudget()) {}

  // 결과를 가장 최근 것으로 보관하고, 한도를 넘으면 오래 쓰지 않은 것부터 비운다. 방금 읽은 것은 커도 남긴다.
  private store(file: string, stat: fs.Stats, session: HistorySession | null): void {
    this.invalidate(file);
    const cost = sessionMemoryCost(session);
    this.entries.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, session, cost });
    this.bytes += cost;
    for (const oldest of this.entries.keys()) {
      if (this.bytes <= this.budget || oldest === file) break;
      this.invalidate(oldest);
    }
  }

  // 한 번만 볼 옛 기록을 보관하지 않고 읽는다. 보관하면 열어 둔 큰 채팅이 밀려나 조회할 때마다 다시 읽게 된다(#202).
  readOnce(adapter: ProviderAdapter, requested: string): HistorySession | null {
    const file = currentRolloutFile(requested);
    return this.entries.has(file) ? this.get(adapter, file) : adapter.parseHistoryFile(file);
  }

  get(adapter: ProviderAdapter, requested: string): HistorySession | null {
    const file = currentRolloutFile(requested);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      this.invalidate(file);
      return null;
    }
    const cached = this.entries.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      this.entries.delete(file);
      this.entries.set(file, cached);
      return cached.session;
    }
    if (cached?.session && adapter.appendHistoryLines && stat.size > cached.size) {
      const descriptor = fs.openSync(file, "r");
      try {
        const appended = Buffer.allocUnsafe(stat.size - cached.size);
        fs.readSync(descriptor, appended, 0, appended.length, cached.size);
        const lines = appended.toString("utf8").split("\n").filter(Boolean);
        const session = adapter.appendHistoryLines(file, cached.session, lines);
        if (session) {
          this.store(file, stat, session);
          return session;
        }
      } finally {
        fs.closeSync(descriptor);
      }
    }
    const session = adapter.parseHistoryFile(file);
    this.store(file, stat, session);
    return session;
  }

  // 기록 파일이 삭제·복원되면 다음 조회에서 반드시 다시 파싱하게 한다.
  invalidate(file: string): void {
    const entry = this.entries.get(file);
    if (entry) this.bytes -= entry.cost;
    this.entries.delete(file);
  }
}
