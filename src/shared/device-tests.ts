// 연결된 컴퓨터에서 돌리는 프로젝트 시험(#306). 서버와 화면이 함께 쓴다.
export type DeviceTestStatus = "sending" | "running" | "passed" | "failed" | "stopped";
export interface DeviceTestStep { command: string; status: "pending" | "running" | "passed" | "failed" | "skipped"; seconds: number | null }

// 준비 명령이 실패하면 시험하지 않는다. 시험 명령은 하나가 실패해도 나머지를 돌려 실패를 한 번에 본다.
export interface DeviceTestCommands { prepare: string; tests: string[] }

// 시험하는 컴퓨터가 알려 주는 상태
export interface DeviceTestReport { id: string; status: Exclude<DeviceTestStatus, "sending">; steps: DeviceTestStep[]; failures: string[]; tail: string; error: string | null }

export interface DeviceTestRun extends Omit<DeviceTestReport, "status"> {
  status: DeviceTestStatus;
  // 빈 글이면 이 컴퓨터다.
  place: string;
  name: string;
  // 아직 정하지 않았으면 null, 커밋이 없는 폴더면 빈 글이다.
  commit: string | null;
  // 멈추라고 했지만 그 컴퓨터의 확인을 기다린다.
  stopping: boolean;
  offline: boolean;
  createdAt: string;
  finishedAt: string | null;
}

export interface DeviceTestState {
  commands: DeviceTestCommands;
  // 저장한 명령인지. 아니면 프로젝트를 보고 고른 추천이다.
  saved: boolean;
  // 에이전트가 저장된 명령으로 시험을 시작해도 되는지
  agentAllowed: boolean;
  computers: Array<{ id: string; name: string; online: boolean }>;
  runs: DeviceTestRun[];
}

export const isDeviceTestActive = (status: DeviceTestStatus): boolean => status === "sending" || status === "running";

const MAX_COMMAND = 500;
const MAX_TESTS = 10;

// 저장하거나 받은 명령을 확인한다. 한 줄에 명령 하나다.
export function parseDeviceTestCommands(value: unknown): DeviceTestCommands {
  const input = (value ?? {}) as { prepare?: unknown; tests?: unknown };
  const line = (item: unknown): string => {
    const text = typeof item === "string" ? item.trim() : "";
    if (text.length > MAX_COMMAND || /[\r\n\0]/.test(text)) throw new Error(`명령은 한 줄에 ${MAX_COMMAND}자까지 적을 수 있습니다.`);
    return text;
  };
  const tests = (Array.isArray(input.tests) ? input.tests : []).map(line).filter(Boolean);
  if (!tests.length) throw new Error("실행할 시험 명령을 하나 이상 적어 주세요.");
  if (tests.length > MAX_TESTS) throw new Error(`시험 명령은 ${MAX_TESTS}개까지 적을 수 있습니다.`);
  return { prepare: line(input.prepare ?? ""), tests };
}
