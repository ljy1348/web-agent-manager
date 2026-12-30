import { awaitsDeviceTests } from "./device-tests";
import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import { TextError } from "../core/text-error";

const CHECK_INTERVAL_MS = 10 * 60_000;
// 위임으로 만든 서브에이전트 채팅은 사람이 쓰는 채팅과 달리 다시 볼 일이 드물어 24시간을 기다리지 않는다.
// 다만 부모가 결과를 검토하고 같은 자식에게 이어서 시키는 일이 많아 30분은 열어 둔다(#100). 닫힌 뒤에도
// 다시 시키면 대화는 이어진다. 위임 완료 시점에는 닫지 않으므로 자식 터미널 정리는 여기서만 한다.
const DELEGATION_IDLE_GRACE_MS = 30 * 60_000;
// 기록 파일에서 마지막 시각을 찾을 때 읽는 끝부분 크기. 긴 도구 출력 한 줄보다 넉넉하게 잡는다.
const TAIL_BYTES = 256 * 1024;
const MIN_TIMEOUT_HOURS = 1;
const MAX_TIMEOUT_HOURS = 24 * 30;

export interface IdleChatSettings {
  enabled: boolean;
  timeoutHours: number;
}

interface IdleCandidate {
  id: number;
  title: string;
  provider: string;
  origin: string;
  status: string;
  updatedAt: string | null;
  historyFile: string | null;
  lastUserActivityAt: string | null;
}

// 자동 종료가 실제로 호출할 종료 동작. SessionManager.stop을 그대로 받아 쓴다.
type StopChat = (chatId: number) => Promise<void>;
// error 상태 채팅의 CLI 터미널이 실제로 살아 있는지 확인한다. SessionManager.hasLiveTerminal을 받아 쓴다.
type IsTerminalAlive = (chatId: number) => boolean;

// chats.updated_at에는 history-sync가 넣는 ISO 문자열과 SQLite CURRENT_TIMESTAMP 기본값이 섞여 있다.
// 후자는 "YYYY-MM-DD HH:MM:SS" UTC라 그대로 Date.parse하면 로컬 시각으로 오해돼 유휴 판정이 시간대만큼
// 어긋난다 — 그 형식일 때만 UTC임을 명시해 파싱한다.
export function parseTimestamp(value: string | null): number {
  if (!value) return Number.NaN;
  const trimmed = value.trim();
  const sqliteUtc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed);
  return Date.parse(sqliteUtc ? `${trimmed.replace(" ", "T")}Z` : trimmed);
}

// 기록 파일 끝부분 각 줄의 timestamp(Claude·Codex)·ts(Grok events)·created_at(Antigravity transcript) 중 가장 최근 시각을 읽는다.
// 전체를 읽으면 수십 MB라 끝 일부만 본다. Grok chat_history.jsonl에는 시각이 없어 같은 폴더 events.jsonl로 대체한다.
export function lastRecordedAt(historyFile: string): number {
  const own = latestTimestampInTail(historyFile);
  if (!Number.isNaN(own) || path.basename(historyFile) !== "chat_history.jsonl") return own;
  return latestTimestampInTail(path.join(path.dirname(historyFile), "events.jsonl"));
}

// 파일 끝 TAIL_BYTES 안의 JSON 줄에서 timestamp/ts/created_at 최댓값을 찾는다. 파일이 없거나 시각이 없으면 NaN.
function latestTimestampInTail(file: string): number {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    // 잘린 첫 줄은 파싱되지 않으므로 그대로 건너뛴다.
    let latest = Number.NaN;
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry: { timestamp?: unknown; ts?: unknown; created_at?: unknown };
      try {
        entry = JSON.parse(line) as { timestamp?: unknown; ts?: unknown; created_at?: unknown };
      } catch {
        continue;
      }
      const raw = typeof entry.timestamp === "string" ? entry.timestamp : typeof entry.ts === "string" ? entry.ts : typeof entry.created_at === "string" ? entry.created_at : null;
      const value = raw ? Date.parse(raw) : Number.NaN;
      if (!Number.isNaN(value) && (Number.isNaN(latest) || value > latest)) latest = value;
    }
    return latest;
  } catch {
    return Number.NaN;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// 나눠 맡긴 작업(#170)의 결과를 기다리는 부모 채팅은 닫지 않는다. 닫히면 결과를 받지 못한다.
// 목표를 반복하거나(#164) 과제를 진행하는(#211) 채팅도 결과를 기다리는 중이라 닫지 않는다.
// 막혔다고 이미 알렸거나, 오케스트레이션이 꺼져 시작할 작업만 남은 묶음은 끝없이 열어 두지 않도록 제외한다.
const NOT_AWAITING_ORCHESTRATION = `NOT EXISTS (
          SELECT 1 FROM orchestrations o WHERE o.source_chat_id = c.id AND (
            (o.status = 'completed' AND o.reported_at IS NULL)
            OR (o.status = 'running' AND o.stall_notified_at IS NULL AND (
              c.orchestration_enabled = 1
              OR EXISTS (SELECT 1 FROM orchestration_tasks t WHERE t.orchestration_id = o.id AND t.status = 'running')
            ))
          )
        )
        AND NOT EXISTS (SELECT 1 FROM goal_runs g WHERE g.chat_id = c.id AND g.status = 'running')
        AND NOT EXISTS (SELECT 1 FROM assignment_runs a WHERE a.chat_id = c.id AND a.status = 'running')`;

// 하루 넘게 아무 활동이 없는 채팅 터미널을 주기적으로 종료한다.
// 되돌릴 수 없는 동작이라 "정말 노는 중"이라는 근거가 뚜렷한 채팅만 고른다 — 작업 중이거나 리밋 재개를
// 기다리거나 사용자의 승인 응답을 기다리는 채팅은 유휴 시간이 아무리 길어도 손대지 않는다.
export class IdleChatReaper {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly database: AppDatabase,
    private readonly stopChat: StopChat,
    private readonly now: () => number = Date.now,
    private readonly isTerminalAlive: IsTerminalAlive = () => false,
  ) {}

  start(): void {
    if (this.timer) return;
    // 서버가 막 뜬 직후에도 한 번 훑는다. 주기만 걸어두면 재시작할 때마다 첫 정리가 10분씩 밀린다.
    // 다만 restore()가 tmux를 다시 붙이는 중에 끼어들지 않도록 잠깐 뒤로 미룬다.
    setTimeout(() => void this.sweep(), 30_000).unref();
    this.timer = setInterval(() => void this.sweep(), CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // 저장된 정책을 읽는다. 행이 없으면 기본값(켜짐·24시간)으로 동작한다.
  settings(): IdleChatSettings {
    const row = this.database.prepare("SELECT enabled, timeout_hours AS timeoutHours FROM idle_chat_settings WHERE id = 1")
      .get() as { enabled: number; timeoutHours: number } | undefined;
    if (!row) return { enabled: true, timeoutHours: 24 };
    return { enabled: !!row.enabled, timeoutHours: row.timeoutHours };
  }

  // 관리자가 정한 정책을 저장한다. 너무 짧은 값은 실제 작업 중인 세션을 끊을 수 있어 하한을 둔다.
  updateSettings(enabled: boolean, timeoutHours: number): IdleChatSettings {
    const hours = Math.round(Number(timeoutHours));
    if (!Number.isFinite(hours) || hours < MIN_TIMEOUT_HOURS || hours > MAX_TIMEOUT_HOURS) {
      throw new TextError("자동 종료 기준 시간은 {min}~{max}시간 사이여야 합니다.", { min: MIN_TIMEOUT_HOURS, max: MAX_TIMEOUT_HOURS });
    }
    this.database.prepare(`
      INSERT INTO idle_chat_settings(id, enabled, timeout_hours, updated_at) VALUES (1, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, timeout_hours = excluded.timeout_hours, updated_at = CURRENT_TIMESTAMP
    `).run(enabled ? 1 : 0, hours);
    return this.settings();
  }

  // 마지막 활동 시각은 기록 파일 안에 남은 마지막 항목 시각과 웹 질문 접수 시각 중 더 최근 값을 본다.
  // chats.updated_at은 서버 재시작 때 restore()가 현재 시각으로 덮어써(실측: 27시간 논 채팅이 재시작 직후
  // "21분 전") 재시작만 반복하면 자동 종료가 발동하지 않았다. 파일 수정 시각도 실행 중 Claude가 새 줄 없이
  // 계속 갱신해 3~11일 논 채팅이 살아 있는 것으로 보였다(#175). 기록 시각을 못 읽을 때만 DB 시각으로 대체한다.
  private lastActivityAt(candidate: IdleCandidate): number {
    let conversationActivity = candidate.historyFile ? lastRecordedAt(candidate.historyFile) : Number.NaN;
    if (Number.isNaN(conversationActivity)) conversationActivity = parseTimestamp(candidate.updatedAt);
    const userActivity = parseTimestamp(candidate.lastUserActivityAt);
    const candidates = [conversationActivity, userActivity].filter((value) => !Number.isNaN(value));
    return candidates.length ? Math.max(...candidates) : 0;
  }

  // 입력 준비 시간 초과 등으로 error가 된 채팅도 CLI가 살아 있으면 계속 자원을 쓰므로 대상에 넣는다(#172).
  // 터미널이 이미 없는 error 채팅은 종료할 것이 없어 건너뛴다(잘못된 자동 종료 기록 방지).
  // 다른 컴퓨터의 시험 결과를 기다리는 채팅(#306)은 닫으면 결과를 받지 못해 남겨 둔다.
  private aliveRow(row: IdleCandidate): boolean {
    return (row.status !== "error" || this.isTerminalAlive(row.id)) && !awaitsDeviceTests(this.database, row.id, null, this.now());
  }

  private currentCandidate(chatId: number): IdleCandidate | undefined {
    const row = this.database.prepare(`
      SELECT c.id, c.title, c.provider, c.origin, c.status, c.updated_at AS updatedAt,
             c.history_file AS historyFile, c.last_user_activity_at AS lastUserActivityAt
      FROM chats c
      WHERE c.id = ?
        AND c.status IN ('running', 'error')
        AND COALESCE(c.busy, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM rate_limit_waits w WHERE w.chat_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = c.id AND a.status = 'pending')
        AND ${NOT_AWAITING_ORCHESTRATION}
    `).get(chatId) as IdleCandidate | undefined;
    return row && this.aliveRow(row) ? row : undefined;
  }

  // 종료해도 되는 채팅만 골라낸다. 판단 근거가 없는 채팅(활동 시각을 못 읽는 경우)은 남겨 둔다.
  private candidates(timeoutHours: number): IdleCandidate[] {
    const rows = this.database.prepare(`
      SELECT c.id, c.title, c.provider, c.origin, c.status, c.updated_at AS updatedAt,
             c.history_file AS historyFile, c.last_user_activity_at AS lastUserActivityAt
      FROM chats c
      WHERE c.status IN ('running', 'error')
        AND COALESCE(c.busy, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM rate_limit_waits w WHERE w.chat_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = c.id AND a.status = 'pending')
        AND ${NOT_AWAITING_ORCHESTRATION}
    `).all() as IdleCandidate[];
    const threshold = this.now() - timeoutHours * 3_600_000;
    return rows.filter((row) => {
      if (!this.aliveRow(row)) return false;
      const lastActivity = this.lastActivityAt(row);
      return lastActivity > 0 && lastActivity < threshold;
    });
  }

  // 위임 전용 채팅은 짧은 유예 후 정리한다. 미확정 위임은 대상이 실제로 일하는 중(starting·busy)일
  // 때만 막는다. completed_at이 비어 있는 것만 보면 fire-and-forget 위임이 정리를 영영 막는다.
  // 진행 중인 토론의 참가자는 다른 참가자의 답을 기다리는 중이라 남겨 둔다.
  private delegationCandidates(): IdleCandidate[] {
    const rows = this.database.prepare(`
      SELECT c.id, c.title, c.provider, c.origin, c.status, c.updated_at AS updatedAt,
             c.history_file AS historyFile, c.last_user_activity_at AS lastUserActivityAt
      FROM chats c
      WHERE c.origin = 'delegation'
        AND c.status IN ('running', 'error')
        AND COALESCE(c.busy, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM rate_limit_waits w WHERE w.chat_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = c.id AND a.status = 'pending')
        AND ${NOT_AWAITING_ORCHESTRATION}
        AND NOT EXISTS (
          SELECT 1 FROM delegations d
          WHERE d.target_chat_id = c.id
            AND d.completed_at IS NULL
            AND d.status != 'failed'
            AND (c.status = 'starting' OR COALESCE(c.busy, 0) = 1)
        )
        AND NOT EXISTS (
          SELECT 1 FROM discussion_participants p JOIN discussions s ON s.id = p.discussion_id
          WHERE p.chat_id = c.id AND s.status = 'running'
        )
    `).all() as IdleCandidate[];
    const threshold = this.now() - DELEGATION_IDLE_GRACE_MS;
    return rows.filter((row) => {
      if (!this.aliveRow(row)) return false;
      const lastActivity = this.lastActivityAt(row);
      return lastActivity > 0 && lastActivity < threshold;
    });
  }

  // 한 주기 분의 정리를 수행하고 종료한 채팅 수를 돌려준다.
  async sweep(): Promise<number> {
    const { enabled, timeoutHours } = this.settings();
    if (!enabled) return 0;
    let stopped = 0;
    // 같은 채팅이 양쪽 목록에 들어가도 한 번만 종료한다.
    const seen = new Set<number>();
    const queued = [
      ...this.delegationCandidates().map((candidate) => ({ candidate, idleMs: DELEGATION_IDLE_GRACE_MS, delegationOnly: true })),
      ...this.candidates(timeoutHours).map((candidate) => ({ candidate, idleMs: timeoutHours * 3_600_000, delegationOnly: false })),
    ];
    for (const { candidate, idleMs, delegationOnly } of queued) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      try {
        // 후보 목록을 만든 뒤 종료하기 전 사이에 웹 질문·작업 시작·승인이 들어올 수 있다. 실제 stop 직전
        // 현재 행과 활동 시각을 다시 읽어, 막 입력한 질문을 오래된 후보 스냅샷으로 종료하지 않는다.
        const current = this.currentCandidate(candidate.id);
        if (!current || (delegationOnly && current.origin !== "delegation")) continue;
        const lastActivity = this.lastActivityAt(current);
        if (lastActivity <= 0 || lastActivity >= this.now() - idleMs) continue;
        await this.stopChat(current.id);
        writeAudit(this.database, null, "chat.idle_auto_stop", "chat", candidate.id, {
          provider: current.provider,
          title: current.title,
          timeoutHours,
          // stop()이 /exit로 기록에 새 항목을 남기기 전에 판정에 실제 사용한 값을 남긴다.
          lastActivityAt: new Date(lastActivity).toISOString(),
        });
        console.info("[web-agent-manager:idle]", "auto-stop", { chatId: current.id, provider: current.provider, timeoutHours });
        stopped += 1;
      } catch (error) {
        console.warn("[web-agent-manager:idle]", "auto-stop-failed", { chatId: candidate.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return stopped;
  }
}
