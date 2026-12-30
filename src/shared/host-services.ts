import type { LocalizedText } from "./i18n";
// 도커·서비스 보기(#276)에서 서버와 화면이 함께 쓰는 모양.

// none: 설치돼 있지 않음, off: 설치됐지만 꺼져 있음, denied: 지금 계정에 권한이 없음, error: 읽지 못함.
export type ToolState = "ok" | "none" | "off" | "denied" | "error";
export type TargetKind = "container" | "service";
// failed는 실패로 끝났거나 스스로 비정상이라고 알린 것, missing은 등록했지만 이제 없는 것이다.
export type TargetState = "running" | "changing" | "stopped" | "failed" | "missing" | "unknown";
export type ServiceManagerId = "systemd" | "launchd" | "windows";

// name은 명령에 쓰는 이름, title은 사람이 읽는 이름, detail은 도구가 준 상태 글이다.
// restart는 재시작을 모르는 옛 버전의 응답에는 없다.
export interface HostTarget { kind: TargetKind; name: string; title: string; state: TargetState; detail: string; restart?: RestartInfo }
export interface HostContainer extends HostTarget { image: string; ports: string[]; project: string | null }
// 재시작할 수 없는 이유(#277). wam은 WAM 자신, connection은 WAM에 접속하는 길, system은 컴퓨터가 도는 데 필요한 것, unsure는 WAM이 그 안에 있는지 확인하지 못한 것이다.
export type ProtectReason = "wam" | "connection" | "system" | "unsure";
// denied는 지금 계정에 권한이 없는 것, unknown은 답이 끊겨 되었는지 모르는 것이다.
export type RestartState = "running" | "done" | "failed" | "denied" | "unknown";
export interface RestartRecord { id: string; state: RestartState; error: string; startedAt: string; finishedAt: string | null }
export interface RestartInfo { allowed: boolean; blocked: ProtectReason | null; last: RestartRecord | null }
export interface ToolReport<T extends HostTarget> { state: ToolState; error: string; items: T[] }
// outside는 이 컴퓨터 밖에서 오는 접속도 받는 주소인지다.
export interface OpenPort { port: number; process: string | null; outside: boolean }

export interface HostServices {
  // 이 컴퓨터에서 보기를 허용했는지. 꺼져 있으면 아무것도 조사하지 않는다.
  enabled: boolean;
  // WAM이 컨테이너 안에 있으면 바깥 컴퓨터가 아니라 그 안에서 본 것이다.
  container: boolean;
  checkedAt: string;
  docker: ToolReport<HostContainer>;
  services: ToolReport<HostTarget> & { manager: ServiceManagerId | null };
  ports: OpenPort[] | null;
}

export interface TargetLogs { lines: string[]; note: LocalizedText | null; readAt: string }
// 5분마다 하나. 값은 모두 퍼센트이고 at은 그 5분이 시작한 시각(ms)이다.
export interface HistoryPoint { at: number; cpu: number | null; memory: number | null; disk: number | null }

export const LOG_LINES = 100;
export const HISTORY_STEP_MS = 5 * 60_000;
export const HISTORY_POINTS = 288;

const report = (value: unknown): ToolReport<HostContainer> => {
  const input = (value ?? {}) as Partial<ToolReport<HostContainer>>;
  return { state: input.state ?? "error", error: String(input.error ?? ""), items: (Array.isArray(input.items) ? input.items : []).filter((item) => item && typeof item.name === "string").map((item) => ({ ...item, ports: Array.isArray(item.ports) ? item.ports : [], project: item.project ?? null })) };
};

// 버전이 다른 컴퓨터가 보낸 값은 빠진 칸이 있을 수 있어 채워서 쓴다.
export function parseHostServices(value: unknown): HostServices | null {
  const input = value as Partial<HostServices> | null;
  if (!input || typeof input !== "object" || typeof input.enabled !== "boolean") return null;
  return {
    enabled: input.enabled, container: input.container === true, checkedAt: String(input.checkedAt ?? ""),
    docker: report(input.docker), services: { ...report(input.services), manager: input.services?.manager ?? null },
    ports: Array.isArray(input.ports) ? input.ports : null,
  };
}
