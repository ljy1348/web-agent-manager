import { fullestDisk, memoryUsedPercent } from "../../shared/computer-status";
import { HISTORY_POINTS, HISTORY_STEP_MS, type HistoryPoint } from "../../shared/host-services";
import type { AppDatabase } from "../core/database";
import type { SystemMetricsService } from "./system-metrics";

const round = (value: number): number => Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;

// 이 컴퓨터의 CPU·메모리·디스크를 5분마다 하나씩 24시간만 남긴다(#276).
export class MetricHistory {
  private timer?: NodeJS.Timeout;

  constructor(private readonly database: AppDatabase, private readonly metrics: Pick<SystemMetricsService, "snapshot" | "disks">, private readonly now: () => number = Date.now) {}

  // 5분이 끝날 때마다 남긴다. 매번 다음 경계까지 다시 재므로 시각이 밀리지 않는다.
  start(): void {
    if (this.timer) return;
    const next = (): void => {
      this.timer = setTimeout(() => { this.record(); next(); }, HISTORY_STEP_MS - (this.now() % HISTORY_STEP_MS));
      this.timer.unref();
    };
    next();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  // 멈추고 남긴 값도 지운다.
  clear(): void {
    this.stop();
    this.database.prepare("DELETE FROM metric_history").run();
  }

  // 방금 끝난 5분의 값을 남기고 오래된 것을 지운다. CPU와 메모리는 그동안의 평균이다.
  record(): void {
    // 타이머가 조금 일찍 울려도 방금 끝난 구간을 가리킨다.
    const at = Math.round(this.now() / HISTORY_STEP_MS) * HISTORY_STEP_MS - HISTORY_STEP_MS;
    const samples = this.metrics.snapshot().recent.filter((item) => Date.parse(item.timestamp) >= at);
    const average = (values: Array<number | null>): number | null => {
      const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
      return known.length ? round(known.reduce((sum, value) => sum + value, 0) / known.length) : null;
    };
    const cpu = average(samples.map((item) => item.cpuPercent));
    const memory = average(samples.map((item) => memoryUsedPercent(item.memory)));
    const disk = samples.length ? fullestDisk(this.metrics.disks()) : null;
    this.database.transaction(() => {
      if (cpu !== null || memory !== null) this.database.prepare("INSERT OR REPLACE INTO metric_history(at, cpu, memory, disk) VALUES (?, ?, ?, ?)").run(at, cpu, memory, disk && round(disk.usePercent));
      // 시계를 되돌려 앞날이 된 값도 지운다.
      this.database.prepare("DELETE FROM metric_history WHERE at > ? OR at <= ?").run(at, at - HISTORY_POINTS * HISTORY_STEP_MS);
    })();
  }

  list(): HistoryPoint[] {
    return this.database.prepare("SELECT at, cpu, memory, disk FROM metric_history ORDER BY at DESC LIMIT ?").all(HISTORY_POINTS).reverse() as HistoryPoint[];
  }
}
