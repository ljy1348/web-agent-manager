import type { LocalizedText } from "./i18n";
// 전체 컴퓨터 현황(#271)에서 서버와 화면이 함께 쓰는 모양.

export interface SummaryDisk { mount: string; size: number; used: number; usePercent: number }
// 값이 컴퓨터 전체 기준인지, 컨테이너에 할당된 만큼을 기준으로 한 것인지.
export type MeasureScope = "computer" | "container";

export interface SystemSummary {
  measuredAt: string;
  version: string;
  platform: string;
  container: boolean;
  uptimeSeconds: number;
  cpu: { percent: number | null; cores: number; scope: MeasureScope };
  memory: { total: number; available: number; scope: MeasureScope };
  disks: SummaryDisk[];
}

// 연결한 메인이 할 수 있는 일(#275). full은 채팅·파일·터미널까지 모두, view는 상태 조회만이다.
export type ConnectionAccess = "full" | "view";
export const parseConnectionAccess = (value: unknown): ConnectionAccess | null => (value === "full" || value === "view" ? value : null);
// 채팅·파일을 다루고 작업을 맡길 수 있는 컴퓨터인지 본다. 옛 서버의 목록에는 값이 없다.
export const canManage = (node: { access?: ConnectionAccess }): boolean => node.access !== "view";

// 상시는 늘 켜 두는 서버, 수시는 껐다 켰다 하는 컴퓨터다.
export type ComputerMode = "always" | "sometimes";
// outdated: 응답은 하지만 요약 API가 없는 옛 버전, denied: 연결 토큰이 거절됨.
export type ComputerState = "checking" | "online" | "offline" | "outdated" | "denied";

export interface ComputerStatus {
  id: string;
  name: string;
  mode: ComputerMode;
  access: ConnectionAccess;
  state: ComputerState;
  checkedAt: string | null;
  lastResponseAt: string | null;
  summary: SystemSummary | null;
}

// 이 WAM이 도는 컴퓨터의 번호. 연결된 컴퓨터는 UUID라 겹치지 않는다.
export const LOCAL_COMPUTER_ID = "local";
export const DISK_WARN_PERCENT = 90;
export const DISK_DANGER_PERCENT = 95;
export const MEMORY_LOW_AVAILABLE_PERCENT = 10;
const MAX_DISKS = 64;

const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const scopeOf = (value: unknown): MeasureScope => (value === "container" ? "container" : "computer");

// 다른 컴퓨터가 보낸 요약을 확인해 쓴다. 모양이 다르면 null이다(버전이 다르거나 다른 프로그램의 응답).
export function parseSystemSummary(value: unknown): SystemSummary | null {
  const input = value as Partial<SystemSummary> | null;
  if (!input || typeof input !== "object" || typeof input.measuredAt !== "string" || Number.isNaN(Date.parse(input.measuredAt))) return null;
  const { cpu, memory, disks } = input;
  if (!cpu || !amount(cpu.cores) || !(cpu.percent === null || amount(cpu.percent)) || !memory || !amount(memory.total) || !amount(memory.available) || !Array.isArray(disks)) return null;
  return {
    measuredAt: input.measuredAt,
    version: String(input.version ?? "").slice(0, 60),
    platform: String(input.platform ?? "").slice(0, 30),
    container: input.container === true,
    uptimeSeconds: amount(input.uptimeSeconds) ? input.uptimeSeconds : 0,
    cpu: { percent: cpu.percent === null ? null : Math.min(100, cpu.percent), cores: cpu.cores, scope: scopeOf(cpu.scope) },
    memory: { total: memory.total, available: Math.min(memory.available, memory.total), scope: scopeOf(memory.scope) },
    disks: disks.slice(0, MAX_DISKS).filter((disk) => disk && typeof disk.mount === "string" && amount(disk.size) && amount(disk.used) && amount(disk.usePercent))
      .map((disk) => ({ mount: disk.mount.slice(0, 200), size: disk.size, used: disk.used, usePercent: Math.min(100, disk.usePercent) })),
  };
}

// 가장 많이 찬 디스크. 카드에는 이것만 보인다.
export function fullestDisk(disks: SummaryDisk[]): SummaryDisk | null {
  return disks.reduce<SummaryDisk | null>((found, disk) => (!found || disk.usePercent > found.usePercent ? disk : found), null);
}

export function memoryUsedPercent(memory: SystemSummary["memory"]): number | null {
  return memory.total > 0 ? ((memory.total - memory.available) / memory.total) * 100 : null;
}

// 이상 알림(#272). 디스크 기준은 고를 수 있는 값만 받고, 0은 그 볼륨을 알리지 않는다는 뜻이다.
export const DISK_LIMITS = [80, 85, 90, 95, 98, 0] as const;
export type DiskLimit = (typeof DISK_LIMITS)[number];
export interface AlertLimits { memory: boolean; disks: Array<{ mount: string; limit: DiskLimit }> }
export type AlertKind = "offline" | "disk" | "memory";
export type AlertLevel = "warn" | "danger";
export const MUTE_HOURS = [1, 4, 24] as const;

export interface ComputerAlert {
  id: number;
  kind: AlertKind;
  // 디스크면 볼륨 경로, 나머지는 빈 문자열.
  target: string;
  level: AlertLevel;
  percent: number | null;
  openedAt: string;
  closedAt: string | null;
}

// 화면에 주는 모양. 상태에 알림 설정과 최근 이력을 더한다.
export interface WatchedComputer extends ComputerStatus {
  mutedUntil: string | null;
  limits: AlertLimits;
  alerts: ComputerAlert[];
}

export function diskLimit(limits: AlertLimits, mount: string): DiskLimit {
  return limits.disks.find((item) => item.mount === mount)?.limit ?? DISK_WARN_PERCENT;
}

// 알릴 만큼 찼는지 본다. 기준을 95%보다 높이면 위험도 그 값부터다.
export function diskAlertLevel(usePercent: number, limit: DiskLimit): AlertLevel | null {
  if (limit === 0 || usePercent < limit) return null;
  return usePercent >= Math.max(DISK_DANGER_PERCENT, limit) ? "danger" : "warn";
}

// AI에게 맡기기(#273). 문제가 있는 컴퓨터가 채팅을 만들고, 메인은 고를 것과 요청을 전달만 한다.
export interface AssistProblem { kind: AlertKind; target: string }
export interface AssistRequest { provider: string; projectId: number | null; problems: AssistProblem[] }
export interface AssistChoices { providers: Array<{ id: string; label: string }>; projects: Array<{ id: number; name: string; path: string }> }

// 이 WAM이 꺼졌을 때 알려 줄 외부 감시의 상태(#274). error는 마지막 신호를 보내지 못한 이유다.
export interface HeartbeatStatus { configured: boolean; host: string | null; lastSuccessAt: string | null; error: LocalizedText | null }
