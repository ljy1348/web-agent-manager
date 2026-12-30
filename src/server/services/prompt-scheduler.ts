import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import { createLogger } from "../core/logger";
import type { ProviderAdapter } from "../providers/provider";
import type { AuthUser, Provider } from "../../shared/types";
import { TextError } from "../core/text-error";

export type PromptScheduleMode = "new_chat" | "existing_chat";

export interface PromptScheduleInput {
  name: string;
  projectId: number;
  mode: PromptScheduleMode;
  provider?: Provider | null;
  accountId?: number | null;
  chatId?: number | null;
  prompt: string;
  dailyTime: string;
  timezone: string;
  // 지정하면 이 현지 날짜(YYYY-MM-DD)에 한 번만 실행한다(#99). 비우면 매일 반복한다.
  runDate?: string | null;
  // 매주 실행할 요일(0=일요일). 비우면 매일이다(#161).
  weekdays?: number[] | null;
  // 지정하면 시각 대신 이 간격(분)마다 실행한다(#161).
  intervalMinutes?: number | null;
  enabled?: boolean;
}

interface PromptScheduleRow {
  id: number;
  name: string;
  project_id: number;
  mode: PromptScheduleMode;
  provider: Provider | null;
  account_id: number | null;
  chat_id: number | null;
  prompt: string;
  daily_time: string;
  timezone: string;
  run_date: string | null;
  weekdays: string | null;
  interval_minutes: number | null;
  next_run_at: string | null;
  enabled: number;
  last_run_date: string | null;
}

interface ScheduleSessionRuntime {
  start(chatId: number, resume: boolean): void;
  sendPrompt(chatId: number, text: string, user: AuthUser | null, options?: { userAuthored?: boolean }): Promise<string>;
}

interface ScheduleAccountRuntime {
  requireForProvider(provider: Provider, accountId?: number | null): { id: number };
}

const log = createLogger("prompt-scheduler");
const TICK_MS = 15_000;
// 간격 예약이 사용량을 빠르게 쓰지 않도록 15분보다 짧게는 받지 않는다. 상한은 7일이다.
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;

function assertTimezone(timezone: string): string {
  const value = timezone.trim();
  if (!value || value.length > 100) throw new TextError("유효한 시간대가 필요합니다.");
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date()); } catch { throw new TextError("유효한 IANA 시간대가 필요합니다."); }
  return value;
}

function assertDailyTime(time: string): string {
  const value = time.trim();
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new TextError("매일 실행 시각은 HH:MM 형식이어야 합니다.");
  return value;
}

// 1회 실행 날짜를 검증한다. 달력에 없는 날짜(2026-02-30 등)도 거부한다.
function assertRunDate(date: string): string {
  const value = date.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const parsed = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!parsed || parsed.toISOString().slice(0, 10) !== value) throw new TextError("1회 실행 날짜는 YYYY-MM-DD 형식이어야 합니다.");
  return value;
}

// 요일 목록을 검증해 중복 없이 정렬한다. 7일 모두 고르면 매일과 같으므로 비운다.
function normalizeWeekdays(value: unknown): number[] | null {
  if (value == null || (Array.isArray(value) && !value.length)) return null;
  if (!Array.isArray(value) || value.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) throw new TextError("요일은 0(일요일)부터 6(토요일)까지여야 합니다.");
  const days = [...new Set(value as number[])].sort();
  return days.length === 7 ? null : days;
}

function normalizeInterval(value: unknown): number | null {
  if (value == null) return null;
  if (!Number.isInteger(value) || (value as number) < MIN_INTERVAL_MINUTES || (value as number) > MAX_INTERVAL_MINUTES) throw new TextError("실행 간격은 15분 이상 7일 이하여야 합니다.");
  return value as number;
}

// 현지 날짜(YYYY-MM-DD)가 고른 요일인지 본다. 고른 요일이 없으면 매일이다.
function matchesWeekday(weekdays: string | null | undefined, date: string): boolean {
  return !weekdays || weekdays.split(",").includes(String(new Date(`${date}T00:00:00Z`).getUTCDay()));
}

// 예약이 지금 실행할 때가 됐는지 본다. 1회 예약은 지정 날짜의 시각이 지났으면(서버가 그날 꺼져 있었다면
// 이후 첫 확인 때라도) 한 번 실행하고, 매일 예약은 오늘 시각이 지났고 오늘 아직 안 돌았을 때만 실행한다.
export function isScheduleDue(schedule: { daily_time: string; run_date: string | null; last_run_date: string | null; weekdays?: string | null }, stamp: { date: string; time: string }): boolean {
  if (schedule.run_date) {
    if (schedule.last_run_date) return false;
    return stamp.date > schedule.run_date || (stamp.date === schedule.run_date && stamp.time >= schedule.daily_time);
  }
  return matchesWeekday(schedule.weekdays, stamp.date) && stamp.time >= schedule.daily_time && schedule.last_run_date !== stamp.date;
}

// 한 시각을 지정 시간대의 YYYY-MM-DD와 HH:MM으로 바꿔 일일 중복 방지와 실행 판정에 함께 쓴다.
export function localScheduleStamp(now: Date, timezone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: assertTimezone(timezone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "";
  return { date: `${value("year")}-${value("month")}-${value("day")}`, time: `${value("hour")}:${value("minute")}` };
}

// WAM 서버가 살아 있는 동안 DB 일정을 감시하되, 실행일을 먼저 원자 선점해 재시작·겹친 tick에서도 한 번만 보낸다.
export class PromptScheduler {
  private readonly adapters: Map<string, ProviderAdapter>;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private readonly running = new Set<number>();

  constructor(
    private readonly database: AppDatabase,
    private readonly sessions: ScheduleSessionRuntime,
    adapters: ProviderAdapter[],
    private readonly accounts: ScheduleAccountRuntime,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  list(): Array<Record<string, unknown>> {
    return this.database.prepare(`
      SELECT s.*, p.name AS project_name, c.title AS chat_title, lc.title AS last_chat_title,
             a.label AS account_label
      FROM prompt_schedules s
      JOIN projects p ON p.id = s.project_id
      LEFT JOIN chats c ON c.id = s.chat_id
      LEFT JOIN chats lc ON lc.id = s.last_chat_id
      LEFT JOIN agent_accounts a ON a.id = s.account_id
      ORDER BY s.enabled DESC, s.daily_time, s.id
    `).all() as Array<Record<string, unknown>>;
  }

  create(input: PromptScheduleInput, userId: number): Record<string, unknown> {
    const normalized = this.validate(input);
    const lastRunDate = this.initialLastRunDate(normalized.enabled, normalized.dailyTime, normalized.timezone, normalized.runDate);
    const result = this.database.prepare(`
      INSERT INTO prompt_schedules(name, project_id, mode, provider, account_id, chat_id, prompt, daily_time, timezone, run_date, weekdays, interval_minutes, next_run_at, enabled, last_run_date, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      normalized.name, normalized.projectId, normalized.mode, normalized.provider, normalized.accountId,
      normalized.chatId, normalized.prompt, normalized.dailyTime, normalized.timezone, normalized.runDate,
      normalized.weekdays?.join(",") ?? null, normalized.intervalMinutes, this.nextRunAt(normalized.enabled, normalized.intervalMinutes),
      normalized.enabled ? 1 : 0, lastRunDate, userId,
    );
    const id = Number(result.lastInsertRowid);
    writeAudit(this.database, userId, "prompt_schedule.create", "prompt_schedule", id, { mode: normalized.mode, dailyTime: normalized.dailyTime, timezone: normalized.timezone, runDate: normalized.runDate, weekdays: normalized.weekdays, intervalMinutes: normalized.intervalMinutes });
    return this.get(id);
  }

  update(id: number, input: PromptScheduleInput, userId: number): Record<string, unknown> {
    this.require(id);
    const normalized = this.validate(input);
    const lastRunDate = this.initialLastRunDate(normalized.enabled, normalized.dailyTime, normalized.timezone, normalized.runDate);
    this.database.prepare(`
      UPDATE prompt_schedules SET name = ?, project_id = ?, mode = ?, provider = ?, account_id = ?, chat_id = ?,
        prompt = ?, daily_time = ?, timezone = ?, run_date = ?, weekdays = ?, interval_minutes = ?, next_run_at = ?, enabled = ?, last_run_date = ?, last_status = NULL,
        last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(
      normalized.name, normalized.projectId, normalized.mode, normalized.provider, normalized.accountId,
      normalized.chatId, normalized.prompt, normalized.dailyTime, normalized.timezone, normalized.runDate,
      normalized.weekdays?.join(",") ?? null, normalized.intervalMinutes, this.nextRunAt(normalized.enabled, normalized.intervalMinutes),
      normalized.enabled ? 1 : 0, lastRunDate, id,
    );
    writeAudit(this.database, userId, "prompt_schedule.update", "prompt_schedule", id, { mode: normalized.mode, dailyTime: normalized.dailyTime, timezone: normalized.timezone, runDate: normalized.runDate, weekdays: normalized.weekdays, intervalMinutes: normalized.intervalMinutes });
    return this.get(id);
  }

  // 저장·활성화 직후의 last_run_date를 정한다. 매일 예약은 오늘 시각이 이미 지났으면 저장 직후의 뜻밖의
  // 즉시 실행을 막고 다음 날부터 시작한다. 1회 예약은 지난 시각이면 곧바로 실행되므로 저장 자체를 거부한다.
  private initialLastRunDate(enabled: boolean, dailyTime: string, timezone: string, runDate: string | null): string | null {
    const stamp = localScheduleStamp(this.now(), timezone);
    if (runDate) {
      if (enabled && (runDate < stamp.date || (runDate === stamp.date && dailyTime <= stamp.time))) {
        throw new TextError("이미 지난 1회 실행 시각입니다. 앞으로의 날짜·시각을 지정해주세요.");
      }
      return null;
    }
    return enabled && stamp.time >= dailyTime ? stamp.date : null;
  }

  // 간격 예약의 다음 실행 시각. 저장하거나 다시 켠 때부터 간격을 센다. 간격 예약이 아니거나 꺼져 있으면 null이다.
  private nextRunAt(enabled: boolean, intervalMinutes: number | null): string | null {
    return enabled && intervalMinutes ? new Date(this.now().getTime() + intervalMinutes * 60_000).toISOString() : null;
  }

  setEnabled(id: number, enabled: boolean, userId: number): Record<string, unknown> {
    const schedule = this.require(id);
    const lastRunDate = this.initialLastRunDate(enabled, schedule.daily_time, schedule.timezone, schedule.run_date);
    this.database.prepare("UPDATE prompt_schedules SET enabled = ?, last_run_date = ?, next_run_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(enabled ? 1 : 0, lastRunDate, this.nextRunAt(enabled, schedule.interval_minutes), id);
    writeAudit(this.database, userId, enabled ? "prompt_schedule.enable" : "prompt_schedule.disable", "prompt_schedule", id);
    return this.get(id);
  }

  delete(id: number, userId: number): void {
    this.require(id);
    if (this.running.has(id)) throw new TextError("실행 중인 일정은 삭제할 수 없습니다.");
    this.database.prepare("DELETE FROM prompt_schedules WHERE id = ?").run(id);
    writeAudit(this.database, userId, "prompt_schedule.delete", "prompt_schedule", id);
  }

  async runNow(id: number, userId: number): Promise<Record<string, unknown>> {
    const schedule = this.require(id);
    if (this.running.has(id)) throw new TextError("이미 실행 중인 일정입니다.");
    const stamp = localScheduleStamp(this.now(), schedule.timezone);
    // 1회 예약을 즉시 실행하면 그 한 번을 쓴 것으로 보고 끈다. 매일 예약은 오늘 몫을 쓴 것으로 치지 않아 정해진 시각에도 실행한다(#110).
    this.database.prepare(`
      UPDATE prompt_schedules SET last_run_date = CASE WHEN run_date IS NULL THEN last_run_date ELSE ? END, last_run_at = CURRENT_TIMESTAMP, last_status = 'running', last_error = NULL,
        enabled = CASE WHEN run_date IS NULL THEN enabled ELSE 0 END, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(stamp.date, id);
    writeAudit(this.database, userId, "prompt_schedule.run", "prompt_schedule", id);
    await this.execute({ ...schedule, last_run_date: stamp.date });
    return this.get(id);
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const schedules = this.database.prepare("SELECT * FROM prompt_schedules WHERE enabled = 1").all() as PromptScheduleRow[];
      const executions: Promise<void>[] = [];
      for (const schedule of schedules) {
        if (this.running.has(schedule.id)) continue;
        if (schedule.interval_minutes) {
          if (this.claimInterval(schedule)) executions.push(this.execute(schedule));
          continue;
        }
        let stamp: { date: string; time: string };
        try { stamp = localScheduleStamp(this.now(), schedule.timezone); } catch (error) {
          this.markError(schedule.id, error);
          continue;
        }
        if (!isScheduleDue(schedule, stamp)) continue;
        // 1회 예약은 선점과 같은 UPDATE에서 끈다. 겹친 tick·재시작에서도 두 번 실행되지 않는다.
        const claimed = this.database.prepare(`
          UPDATE prompt_schedules SET last_run_date = ?, last_run_at = CURRENT_TIMESTAMP, last_status = 'running', last_error = NULL,
            enabled = CASE WHEN run_date IS NULL THEN 1 ELSE 0 END, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND enabled = 1 AND (last_run_date IS NULL OR last_run_date <> ?)
        `).run(stamp.date, schedule.id, stamp.date);
        if (!claimed.changes) continue;
        executions.push(this.execute({ ...schedule, last_run_date: stamp.date }));
      }
      await Promise.allSettled(executions);
    } finally {
      this.ticking = false;
    }
  }

  // 간격 예약의 이번 실행을 선점하고 다음 시각을 정한다. 꺼져 있던 동안 밀린 횟수는 한 번으로 합치고,
  // 지정 채팅이 아직 작업 중이면 같은 요청이 쌓이지 않게 끝날 때까지 미룬다(#161).
  private claimInterval(schedule: PromptScheduleRow): boolean {
    const now = this.now().toISOString();
    if (schedule.next_run_at && schedule.next_run_at > now) return false;
    if (schedule.mode === "existing_chat" && schedule.chat_id) {
      const chat = this.database.prepare("SELECT busy FROM chats WHERE id = ?").get(schedule.chat_id) as { busy: number } | undefined;
      if (chat?.busy) return false;
    }
    return this.database.prepare(`
      UPDATE prompt_schedules SET next_run_at = ?, last_run_at = CURRENT_TIMESTAMP, last_status = 'running', last_error = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND enabled = 1 AND next_run_at IS ?
    `).run(this.nextRunAt(true, schedule.interval_minutes), schedule.id, schedule.next_run_at).changes > 0;
  }

  private async execute(schedule: PromptScheduleRow): Promise<void> {
    this.running.add(schedule.id);
    let chatId: number | null = null;
    try {
      chatId = schedule.mode === "new_chat" ? this.createChat(schedule) : this.requireTargetChat(schedule);
      await this.sessions.sendPrompt(chatId, schedule.prompt, null, { userAuthored: true });
      this.database.prepare("UPDATE prompt_schedules SET last_status = 'success', last_error = NULL, last_chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(chatId, schedule.id);
      writeAudit(this.database, null, "prompt_schedule.success", "prompt_schedule", schedule.id, { chatId });
    } catch (error) {
      this.markError(schedule.id, error, chatId);
      log.error("예약 프롬프트 실행 실패", { scheduleId: schedule.id, chatId, error });
    } finally {
      this.running.delete(schedule.id);
    }
  }

  private createChat(schedule: PromptScheduleRow): number {
    if (!schedule.provider) throw new TextError("새 채팅 일정의 공급자가 없습니다.");
    const adapter = this.adapters.get(schedule.provider);
    if (!adapter) throw new TextError("지원하지 않는 공급자입니다.");
    const project = this.database.prepare("SELECT id FROM projects WHERE id = ? AND active = 1").get(schedule.project_id);
    if (!project) throw new TextError("프로젝트가 없거나 비활성 상태입니다.");
    const account = this.accounts.requireForProvider(schedule.provider, schedule.account_id);
    const placeholder = `pending_${crypto.randomUUID().replaceAll("-", "")}`;
    const result = this.database.prepare(`
      INSERT INTO chats(project_id, provider, account_id, tmux_name, status, title, title_source, origin)
      VALUES (?, ?, ?, ?, 'starting', ?, 'manual', 'user')
    `).run(schedule.project_id, schedule.provider, account.id, placeholder, `예약 · ${schedule.name}`.slice(0, 200));
    const chatId = Number(result.lastInsertRowid);
    this.database.prepare("UPDATE chats SET tmux_name = ? WHERE id = ?").run(`web_agent_manager_chat_${chatId}`, chatId);
    this.sessions.start(chatId, false);
    return chatId;
  }

  private requireTargetChat(schedule: PromptScheduleRow): number {
    if (!schedule.chat_id) throw new TextError("지정된 기존 채팅이 삭제되었습니다.");
    const chat = this.database.prepare(`
      SELECT c.id FROM chats c JOIN projects p ON p.id = c.project_id
      WHERE c.id = ? AND c.project_id = ? AND p.active = 1 AND c.delete_requested_at IS NULL
    `).get(schedule.chat_id, schedule.project_id) as { id: number } | undefined;
    if (!chat) throw new TextError("지정된 채팅 또는 프로젝트를 사용할 수 없습니다.");
    return chat.id;
  }

  private validate(input: PromptScheduleInput): Required<Omit<PromptScheduleInput, "provider" | "accountId" | "chatId" | "runDate" | "weekdays" | "intervalMinutes">> & { provider: Provider | null; accountId: number | null; chatId: number | null; runDate: string | null; weekdays: number[] | null; intervalMinutes: number | null } {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name || name.length > 120) throw new TextError("일정 이름은 1자 이상 120자 이하여야 합니다.");
    if (!prompt || prompt.length > 100_000) throw new TextError("입력 문구는 1자 이상 100,000자 이하여야 합니다.");
    if (!Number.isInteger(input.projectId) || input.projectId <= 0) throw new TextError("프로젝트가 필요합니다.");
    const project = this.database.prepare("SELECT id FROM projects WHERE id = ? AND active = 1").get(input.projectId);
    if (!project) throw new TextError("프로젝트를 찾을 수 없습니다.");
    if (!(["new_chat", "existing_chat"] as string[]).includes(input.mode)) throw new TextError("유효한 실행 방식이 필요합니다.");

    let provider: Provider | null = null;
    let accountId: number | null = null;
    let chatId: number | null = null;
    if (input.mode === "new_chat") {
      if (!input.provider || !this.adapters.has(input.provider)) throw new TextError("새 채팅에 사용할 공급자가 필요합니다.");
      provider = input.provider;
      const account = this.accounts.requireForProvider(provider, input.accountId);
      accountId = account.id;
    } else {
      chatId = Number(input.chatId);
      const chat = this.database.prepare("SELECT id FROM chats WHERE id = ? AND project_id = ? AND delete_requested_at IS NULL").get(chatId, input.projectId);
      if (!chat) throw new TextError("선택한 프로젝트의 기존 채팅이 필요합니다.");
    }
    const runDate = input.runDate && input.runDate.trim() ? assertRunDate(input.runDate) : null;
    const weekdays = normalizeWeekdays(input.weekdays);
    const intervalMinutes = normalizeInterval(input.intervalMinutes);
    if ([runDate, input.weekdays?.length, intervalMinutes].filter(Boolean).length > 1) throw new TextError("날짜, 요일, 간격 가운데 하나만 지정할 수 있습니다.");
    return {
      name,
      projectId: input.projectId,
      mode: input.mode,
      provider,
      accountId,
      chatId,
      prompt,
      dailyTime: assertDailyTime(intervalMinutes ? input.dailyTime || "00:00" : input.dailyTime),
      timezone: assertTimezone(input.timezone),
      runDate,
      weekdays,
      intervalMinutes,
      enabled: input.enabled !== false,
    };
  }

  private require(id: number): PromptScheduleRow {
    if (!Number.isInteger(id) || id <= 0) throw new TextError("유효한 일정 ID가 필요합니다.");
    const schedule = this.database.prepare("SELECT * FROM prompt_schedules WHERE id = ?").get(id) as PromptScheduleRow | undefined;
    if (!schedule) throw new TextError("일정을 찾을 수 없습니다.");
    return schedule;
  }

  private get(id: number): Record<string, unknown> {
    return this.list().find((schedule) => schedule.id === id) ?? this.require(id) as unknown as Record<string, unknown>;
  }

  private markError(id: number, error: unknown, chatId: number | null = null): void {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
    this.database.prepare("UPDATE prompt_schedules SET last_status = 'error', last_error = ?, last_chat_id = COALESCE(?, last_chat_id), updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(message, chatId, id);
    writeAudit(this.database, null, "prompt_schedule.error", "prompt_schedule", id, { chatId, message });
  }
}
