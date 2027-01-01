import { LOCAL_COMPUTER_ID, parseSystemSummary, type ComputerMode, type ComputerState, type ComputerStatus, type SystemSummary } from "../../shared/computer-status";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import type { FederationService } from "./federation";

const CHECK_INTERVAL_MS = 60_000;
const CHECK_TIMEOUT_MS = 5_000;
const CONCURRENCY = 2;
const log = createLogger("computer-status");

interface Checked { state: ComputerState; checkedAt: string; summary: SystemSummary | null }

// 메인 WAM이 연결된 모든 컴퓨터의 상태를 주기적으로 모은다. 화면과 이상 알림은 이 결과만 읽는다(#271).
export class ComputerStatusService {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private running?: Promise<void>;
  private readonly checked = new Map<string, Checked>();

  constructor(
    private readonly database: AppDatabase,
    private readonly federation: Pick<FederationService, "list" | "request">,
    private readonly readLocal: () => SystemSummary | null,
    private readonly now: () => number = Date.now,
  ) {}

  // onChecked는 1분마다의 확인 뒤에만 부른다. 화면에서 누른 새로고침은 세지 않는다(#272).
  start(onChecked: (computers: ComputerStatus[]) => Promise<void> = async () => undefined): void {
    if (this.timer) return;
    const tick = async (): Promise<void> => {
      if (this.ticking) return;
      this.ticking = true;
      try { await this.refresh(); await onChecked(this.list()); } catch (error) { log.warn("컴퓨터 상태를 확인하지 못했습니다", { error }); } finally { this.ticking = false; }
    };
    void tick();
    this.timer = setInterval(() => void tick(), CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // 모든 컴퓨터에 한 번 묻는다. 이미 묻는 중이면 그 결과를 함께 기다린다.
  refresh(): Promise<void> {
    this.running ??= this.collect().finally(() => { this.running = undefined; });
    return this.running;
  }

  // 이 컴퓨터가 맨 앞이고 나머지는 이름순이라 상태가 바뀌어도 자리가 움직이지 않는다.
  list(): ComputerStatus[] {
    const rows = new Map((this.database.prepare("SELECT computer_id AS id, mode, last_response_at AS lastResponseAt FROM computer_watch").all() as Array<{ id: string; mode: ComputerMode | null; lastResponseAt: string | null }>).map((row) => [row.id, row]));
    const local = this.readLocal();
    const measured = local?.measuredAt ?? null;
    return [
      { id: LOCAL_COMPUTER_ID, name: "", access: "full", mode: rows.get(LOCAL_COMPUTER_ID)?.mode ?? "always", state: local ? "online" : "checking", checkedAt: measured, lastResponseAt: measured, summary: local },
      ...this.federation.list().map((node): ComputerStatus => {
        const row = rows.get(node.id);
        return { id: node.id, name: node.name, access: node.access, mode: row?.mode ?? "sometimes", lastResponseAt: row?.lastResponseAt ?? null, ...(this.checked.get(node.id) ?? { state: "checking", checkedAt: null, summary: null }) };
      }),
    ];
  }

  // 상시·수시를 바꾼다. 없는 컴퓨터면 false다.
  setMode(id: string, mode: ComputerMode): boolean {
    if (id !== LOCAL_COMPUTER_ID && !this.federation.list().some((node) => node.id === id)) return false;
    this.database.prepare(`INSERT INTO computer_watch(computer_id, mode) VALUES (?, ?)
      ON CONFLICT(computer_id) DO UPDATE SET mode = excluded.mode, updated_at = CURRENT_TIMESTAMP`).run(id, mode);
    return true;
  }

  private async collect(): Promise<void> {
    const waiting = this.federation.list().map((node) => node.id);
    const known = new Set(waiting);
    for (const id of this.checked.keys()) if (!known.has(id)) this.checked.delete(id);
    this.database.prepare("DELETE FROM computer_watch WHERE computer_id <> ? AND computer_id NOT IN (SELECT id FROM federation_nodes)").run(LOCAL_COMPUTER_ID);
    const worker = async (): Promise<void> => {
      for (let id = waiting.shift(); id; id = waiting.shift()) await this.check(id);
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }

  private async check(id: string): Promise<void> {
    let state: ComputerState = "offline";
    let summary: SystemSummary | null = null;
    try {
      const reply = await this.federation.request(id, "/system/summary", "GET", undefined, CHECK_TIMEOUT_MS);
      if (reply.status === 401 || reply.status === 403) state = "denied";
      else if (reply.status < 500) {
        // 옛 버전은 404나 화면 파일로 답한다. 살아 있지만 값을 줄 수 없다.
        try { summary = parseSystemSummary(JSON.parse(Buffer.from(reply.body).toString("utf8"))); } catch { /* 요약이 아닌 응답 */ }
        state = summary && reply.status === 200 ? "online" : "outdated";
        if (state === "outdated") summary = null;
      }
    } catch { /* 꺼져 있거나 제한 시간 안에 답하지 않음 */ }
    const checkedAt = new Date(this.now()).toISOString();
    this.checked.set(id, { state, checkedAt, summary });
    // 묻는 사이에 연결을 지웠으면 기록을 남기지 않는다.
    if (state !== "offline" && this.federation.list().some((node) => node.id === id)) {
      this.database.prepare(`INSERT INTO computer_watch(computer_id, last_response_at) VALUES (?, ?)
        ON CONFLICT(computer_id) DO UPDATE SET last_response_at = excluded.last_response_at`).run(id, checkedAt);
    }
  }
}
