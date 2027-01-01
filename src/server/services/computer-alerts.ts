import { DISK_LIMITS, DISK_WARN_PERCENT, diskAlertLevel, diskLimit, LOCAL_COMPUTER_ID, MEMORY_LOW_AVAILABLE_PERCENT, memoryUsedPercent, tightestMemory, type AlertKind, type AlertLevel, type AlertLimits, type AssistProblem, type ComputerAlert, type ComputerStatus, type SummaryDisk, type WatchedComputer } from "../../shared/computer-status";
import { COMPUTER_ALERT_LINK_BASE } from "../../shared/remote-chat-link";
import type { AppDatabase } from "../core/database";
import type { Notifier } from "./notifier";
import { formatResetMoment } from "./usage-reset-notifier";

// 확인은 1분마다 한 번이다.
const OFFLINE_AFTER = 3;
const ONLINE_AFTER = 2;
const MEMORY_AFTER = 10;
const MEMORY_RECOVER_PERCENT = 15;
const MEMORY_RECOVER_AFTER = 2;
const DISK_GONE_AFTER = 3;
// 기준에서 이만큼 내려가야 풀린 것으로 본다. 경계에서 오르내릴 때마다 알리지 않기 위해서다.
const DISK_RECOVER_GAP = 5;
// 보내지 못한 채널이 있을 수 있어 몇 번 더 부른다. 이미 보낸 채널은 같은 번호를 다시 보내지 않는다.
const MAX_SENDS = 5;
const HISTORY_DAYS = 30;
const HISTORY_SHOWN = 10;

interface AlertRow { id: number; computer_id: string; computer_name: string; kind: AlertKind; target: string; level: AlertLevel; percent: number | null; opened_at: string; closed_at: string | null; title: string; body: string; sends: number }
interface Problem { level: AlertLevel; percent: number | null; openedAt: string; title: string; body: string }

const gib = (value: number): string => `${(value / 1024 ** 3).toFixed(1)} GiB`;

// 걸린 시간을 "12분", "3시간 5분"처럼 적는다.
export function durationLabel(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}분`;
  if (minutes < 1_440) return minutes % 60 ? `${Math.floor(minutes / 60)}시간 ${minutes % 60}분` : `${minutes / 60}시간`;
  const hours = Math.floor((minutes % 1_440) / 60);
  return hours ? `${Math.floor(minutes / 1_440)}일 ${hours}시간` : `${Math.floor(minutes / 1_440)}일`;
}

// 모아 둔 컴퓨터 상태에서 꺼짐·디스크·메모리 이상을 찾아 한 번씩 알린다(#272).
export class ComputerAlertService {
  // 연속 횟수는 다시 시작하면 0부터 센다. 이미 알린 일은 DB에 있어 다시 알리지 않는다.
  private readonly streaks = new Map<string, { count: number; since: string }>();

  constructor(private readonly database: AppDatabase, private readonly notifications: Notifier, private readonly now: () => number = Date.now) {}

  // 1분마다 확인이 끝나면 부른다. 화면에서 누른 새로고침으로는 부르지 않는다.
  async evaluate(computers: ComputerStatus[]): Promise<void> {
    const ids = new Set(computers.map((computer) => computer.id));
    this.database.transaction(() => {
      for (const row of this.open()) if (!ids.has(row.computer_id)) this.close(row, null);
      for (const key of this.streaks.keys()) if (!ids.has(key.split("\n")[0])) this.streaks.delete(key);
      for (const computer of computers) {
        const name = computer.name || (computers.length > 1 ? "메인 컴퓨터" : "이 컴퓨터");
        const { mutedUntil, limits } = this.settings(computer.id);
        this.checkOffline(computer, name, mutedUntil !== null);
        this.checkMemory(computer, name, mutedUntil !== null, limits);
        this.checkDisks(computer, name, mutedUntil !== null, limits);
      }
      this.database.prepare("DELETE FROM computer_alerts WHERE closed_at < ?").run(new Date(this.now() - HISTORY_DAYS * 86_400_000).toISOString());
    })();
    await this.deliver();
  }

  // 화면에 줄 알림 설정과 최근 이력을 붙인다.
  describe(computers: ComputerStatus[]): WatchedComputer[] {
    const recent = this.database.prepare(`SELECT id, kind, target, level, percent, opened_at AS openedAt, closed_at AS closedAt FROM computer_alerts
      WHERE computer_id = ? ORDER BY closed_at IS NOT NULL, opened_at DESC, id DESC LIMIT ?`);
    return computers.map((computer) => ({ ...computer, ...this.settings(computer.id), alerts: recent.all(computer.id, HISTORY_SHOWN) as ComputerAlert[] }));
  }

  // 휴대폰 알림에 실은 번호가 어느 컴퓨터의 일인지 찾는다(#273).
  computerOf(link: number): string | null {
    return (this.database.prepare("SELECT computer_id AS id FROM computer_alerts WHERE id = ?").get(link - COMPUTER_ALERT_LINK_BASE) as { id: string } | undefined)?.id ?? null;
  }

  // 아직 이어지는 문제. AI에게 맡길 때 함께 전한다.
  problems(id: string): AssistProblem[] {
    return this.open(id).map(({ kind, target }) => ({ kind, target }));
  }

  // 점검하는 동안 이 컴퓨터의 알림을 멈춘다. 0이면 바로 다시 보낸다.
  mute(id: string, hours: number): void {
    this.save(id, "muted_until", hours > 0 ? new Date(this.now() + hours * 3_600_000).toISOString() : null);
  }

  // 메모리 알림과 볼륨별 기준을 바꾼다. 기본값과 같으면 지운다.
  setLimits(id: string, change: { memory?: boolean; disk?: AlertLimits["disks"][number] }): void {
    const { limits } = this.settings(id);
    if (change.memory !== undefined) limits.memory = change.memory;
    if (change.disk) {
      limits.disks = limits.disks.filter((item) => item.mount !== change.disk!.mount);
      if (change.disk.limit !== DISK_WARN_PERCENT) limits.disks.push(change.disk);
      // 기준을 높였으면 새 기준에 못 미치는 알림은 끝난 일이다.
      const row = this.open(id, "disk").find((item) => item.target === change.disk!.mount);
      if (row && diskAlertLevel(row.percent ?? 0, change.disk.limit) === null) this.close(row, null);
    }
    this.save(id, "alert_limits", limits.memory && !limits.disks.length ? null : JSON.stringify(limits));
  }

  private save(id: string, column: "muted_until" | "alert_limits", value: string | null): void {
    this.database.prepare(`INSERT INTO computer_watch(computer_id, ${column}) VALUES (?, ?)
      ON CONFLICT(computer_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = CURRENT_TIMESTAMP`).run(id, value);
  }

  private settings(id: string): { mutedUntil: string | null; limits: AlertLimits } {
    const row = this.database.prepare("SELECT muted_until AS mutedUntil, alert_limits AS limits FROM computer_watch WHERE computer_id = ?").get(id) as { mutedUntil: string | null; limits: string | null } | undefined;
    const limits: AlertLimits = { memory: true, disks: [] };
    try {
      const saved = JSON.parse(row?.limits ?? "{}") as Partial<AlertLimits>;
      limits.memory = saved.memory !== false;
      if (Array.isArray(saved.disks)) limits.disks = saved.disks.filter((item) => typeof item?.mount === "string" && DISK_LIMITS.includes(item.limit));
    } catch { /* 읽을 수 없으면 기본값을 쓴다 */ }
    return { mutedUntil: row?.mutedUntil && Date.parse(row.mutedUntil) > this.now() ? row.mutedUntil : null, limits };
  }

  // 수시 컴퓨터는 꺼져도 정상이라 보지 않는다. 옛 버전이거나 연결을 거절해도 켜져 있는 것이다.
  private checkOffline(computer: ComputerStatus, name: string, muted: boolean): void {
    if (computer.state === "checking") return;
    const down = this.key(computer.id, "down"); const up = this.key(computer.id, "up");
    const [open] = this.open(computer.id, "offline");
    if (computer.mode !== "always" || computer.id === LOCAL_COMPUTER_ID) {
      this.streaks.delete(down); this.streaks.delete(up);
      if (open) this.close(open, null);
      return;
    }
    if (computer.state !== "offline") {
      this.streaks.delete(down);
      const streak = this.count(up);
      if (open && streak.count >= ONLINE_AFTER) this.close(open, muted ? null : { title: `${name} 다시 응답함`, body: `응답이 없던 시간은 약 ${durationLabel(Date.parse(streak.since) - Date.parse(open.opened_at))}입니다.` });
      return;
    }
    this.streaks.delete(up);
    const streak = this.count(down);
    if (open || muted || streak.count < OFFLINE_AFTER) return;
    const last = computer.lastResponseAt ? ` 마지막 응답은 ${formatResetMoment(computer.lastResponseAt)}입니다.` : "";
    this.raise(computer.id, name, "offline", "", { level: "danger", percent: null, openedAt: streak.since, title: `${name} 응답 없음`, body: `컴퓨터가 꺼졌거나 인터넷이 끊겼습니다.${last}` });
  }

  private checkMemory(computer: ComputerStatus, name: string, muted: boolean, limits: AlertLimits): void {
    const low = this.key(computer.id, "low"); const enough = this.key(computer.id, "enough");
    const [open] = this.open(computer.id, "memory");
    if (!limits.memory) {
      this.streaks.delete(low); this.streaks.delete(enough);
      if (open) this.close(open, null);
      return;
    }
    const memory = computer.summary ? tightestMemory(computer.summary) : null;
    const used = memory ? memoryUsedPercent(memory) : null;
    // 꺼져 있는 동안은 이어진 것으로 세지 않되, 이미 알린 일은 그대로 둔다.
    if (!memory || used === null) { this.streaks.delete(low); this.streaks.delete(enough); return; }
    const free = 100 - used;
    if (free <= MEMORY_LOW_AVAILABLE_PERCENT) {
      const streak = this.count(low);
      if (!open && !muted && streak.count >= MEMORY_AFTER) this.raise(computer.id, name, "memory", "", { level: "warn", percent: used, openedAt: streak.since, title: `${name} 메모리 부족`, body: `${durationLabel(this.now() - Date.parse(streak.since))}째 메모리가 거의 없습니다. ${gib(memory.total)} 중 ${gib(memory.available)} 남았습니다.` });
    } else this.streaks.delete(low);
    if (free < MEMORY_RECOVER_PERCENT) this.streaks.delete(enough);
    else if (this.count(enough).count >= MEMORY_RECOVER_AFTER && open) this.close(open, muted ? null : { title: `${name} 메모리 여유 회복`, body: `${gib(memory.total)} 중 ${gib(memory.available)} 남았습니다.` });
  }

  private checkDisks(computer: ComputerStatus, name: string, muted: boolean, limits: AlertLimits): void {
    const disks = computer.summary?.disks;
    if (!disks) return;
    const open = new Map(this.open(computer.id, "disk").map((row) => [row.target, row]));
    const usage = (disk: SummaryDisk): string => `${disk.mount}: ${gib(disk.size)} 중 ${gib(disk.used)} 사용`;
    for (const disk of disks) {
      const limit = diskLimit(limits, disk.mount);
      const level = diskAlertLevel(disk.usePercent, limit);
      const row = open.get(disk.mount);
      open.delete(disk.mount);
      this.streaks.delete(this.key(computer.id, `gone:${disk.mount}`));
      // 주의로 알린 뒤 위험이 되면 한 번 더 알린다. 다시 주의로 내려온 것은 알리지 않는다.
      if (level && !muted && (!row || (level === "danger" && row.level === "warn"))) {
        const problem: Problem = { level, percent: disk.usePercent, openedAt: this.stamp(), title: `${name} 디스크 ${Math.round(disk.usePercent)}% 사용`, body: usage(disk) };
        if (row) this.database.prepare("UPDATE computer_alerts SET level = ?, percent = ?, title = ?, body = ?, sends = 0 WHERE id = ?").run(level, problem.percent, problem.title, problem.body, row.id);
        else this.raise(computer.id, name, "disk", disk.mount, problem);
      } else if (row && limit === 0) this.close(row, null);
      else if (row && disk.usePercent < limit - DISK_RECOVER_GAP) this.close(row, muted ? null : { title: `${name} 디스크 여유 회복`, body: usage(disk) });
    }
    // 외장 디스크를 뽑는 등으로 볼륨이 사라지면 조용히 끝낸다. 잠깐 못 잰 것일 수 있어 몇 번 더 본다.
    for (const row of open.values()) {
      const key = this.key(computer.id, `gone:${row.target}`);
      if (this.count(key).count >= DISK_GONE_AFTER) { this.streaks.delete(key); this.close(row, null); }
    }
  }

  private key(id: string, name: string): string { return `${id}\n${name}`; }
  private stamp(): string { return new Date(this.now()).toISOString(); }

  // 같은 일이 몇 번 이어졌는지, 언제 시작됐는지 센다.
  private count(key: string): { count: number; since: string } {
    const streak = this.streaks.get(key) ?? { count: 0, since: this.stamp() };
    streak.count += 1;
    this.streaks.set(key, streak);
    return streak;
  }

  private open(id?: string, kind?: AlertKind): AlertRow[] {
    return this.database.prepare("SELECT * FROM computer_alerts WHERE closed_at IS NULL AND computer_id = COALESCE(?, computer_id) AND kind = COALESCE(?, kind)").all(id ?? null, kind ?? null) as AlertRow[];
  }

  private raise(id: string, name: string, kind: AlertKind, target: string, problem: Problem): void {
    this.database.prepare("INSERT INTO computer_alerts(computer_id, computer_name, kind, target, level, percent, opened_at, title, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, name, kind, target, problem.level, problem.percent, problem.openedAt, problem.title, problem.body);
  }

  // 알릴 말이 없으면(점검 중, 설정을 끔, 연결을 지움) 이력에만 남기고 조용히 끝낸다.
  private close(row: AlertRow, message: { title: string; body: string } | null): void {
    this.database.prepare("UPDATE computer_alerts SET closed_at = ?, title = ?, body = ?, sends = ? WHERE id = ?")
      .run(this.stamp(), message?.title ?? row.title, message?.body ?? row.body, message ? 0 : MAX_SENDS, row.id);
  }

  private async deliver(): Promise<void> {
    const rows = this.database.prepare("SELECT * FROM computer_alerts WHERE sends < ? ORDER BY id").all(MAX_SENDS) as AlertRow[];
    for (const row of rows) {
      if (this.settings(row.computer_id).mutedUntil) continue;
      this.database.prepare("UPDATE computer_alerts SET sends = sends + 1 WHERE id = ?").run(row.id);
      await this.notifications.notify(`computer-alert:${row.id}:${row.closed_at ? "closed" : row.level}`, row.closed_at ? "computer_recovered" : "computer_alert", row.body, { title: row.title, push: { title: row.title, body: row.body, chatId: COMPUTER_ALERT_LINK_BASE + row.id } });
    }
  }
}
