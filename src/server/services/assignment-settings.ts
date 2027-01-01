import type { Provider } from "../../shared/types";
import { phrase } from "../../shared/i18n";
import { TextError } from "../core/text-error";

const MAX_CHECKS = 30;
const MAX_CHECK_LENGTH = 300;
const MAX_HOURS = 14 * 24;
const MINUTE = 60_000;

// 제출물. 고른 것만 만들게 한다.
export const DELIVERABLES = [
  { id: "readme", label: phrase("README (실행 방법)") },
  { id: "tests", label: phrase("자동 테스트") },
  { id: "decisions", label: phrase("설계 결정과 이유") },
  { id: "limits", label: phrase("시간 때문에 못한 것") },
  { id: "transcript", label: phrase("AI 대화 기록") },
  { id: "demo", label: phrase("시연 순서") },
] as const;
export type Deliverable = typeof DELIVERABLES[number]["id"];

const COMMON = [phrase("새로 받은 폴더에서 README만 보고 실행된다"), phrase("비밀번호나 키가 커밋에 들어 있지 않다")];
// docker는 도커로 실행하고 확인할지의 기본값이다(#214).
export interface AssignmentType { id: string; label: string; docker: boolean; checks: string[]; deliverables: Deliverable[] }
// 과제 종류마다 처음 채워 주는 값. 화면에서 고칠 수 있다.
export const ASSIGNMENT_TYPES: AssignmentType[] = [
  { id: "backend", label: phrase("백엔드"), docker: true, deliverables: ["readme", "tests", "decisions", "limits"], checks: [COMMON[0], phrase("DB와 초기 데이터가 명령 한 번으로 준비된다"), phrase("요구한 API가 정상 요청과 잘못된 요청에 모두 맞게 응답한다"), phrase("같은 요청이 겹치거나 동시에 들어와도 데이터가 어긋나지 않는다"), phrase("자동 테스트가 모두 통과한다"), COMMON[1]] },
  { id: "web", label: phrase("웹 화면"), docker: false, deliverables: ["readme", "tests", "decisions", "limits"], checks: [COMMON[0], phrase("요구한 화면과 동작이 실제 브라우저에서 된다"), phrase("휴대폰 폭에서도 화면이 깨지지 않는다"), phrase("불러오는 중, 비어 있음, 오류 상태가 보인다"), phrase("빌드와 자동 테스트가 통과한다"), COMMON[1]] },
  { id: "fullstack", label: phrase("풀스택"), docker: true, deliverables: ["readme", "tests", "decisions", "limits"], checks: [COMMON[0], phrase("화면에서 한 일이 서버와 DB에 저장되고 다시 열어도 남아 있다"), phrase("잘못된 입력과 서버 오류를 화면에서 알 수 있다"), phrase("휴대폰 폭에서도 화면이 깨지지 않는다"), phrase("빌드와 자동 테스트가 통과한다"), COMMON[1]] },
  { id: "algorithm", label: phrase("알고리즘"), docker: false, deliverables: ["readme", "tests", "decisions"], checks: [phrase("문제의 예제 입력과 출력이 모두 맞는다"), phrase("빈 값, 최솟값, 최댓값 같은 경계에서도 맞는다"), phrase("가장 큰 입력에서 시간과 메모리 제한을 지킨다"), phrase("시간·공간 복잡도 설명이 코드와 맞는다")] },
  { id: "data", label: phrase("데이터·AI"), docker: false, deliverables: ["readme", "decisions", "limits"], checks: [COMMON[0], phrase("같은 데이터로 다시 돌리면 같은 결과가 나온다"), phrase("학습과 평가 데이터가 섞이지 않는다"), phrase("결과 수치와 설명이 실제 출력과 맞는다"), COMMON[1]] },
  { id: "other", label: phrase("기타"), docker: false, deliverables: ["readme", "limits"], checks: [...COMMON] },
];

export const AI_POLICIES = [
  { id: "allowed", label: phrase("써도 됨") },
  { id: "disclose", label: phrase("써도 되고 사용 내역 제출") },
  { id: "unknown", label: phrase("안내에 없음") },
  { id: "banned", label: phrase("쓰면 안 됨") },
] as const;

export interface AssignmentSettings {
  type: string;
  typeLabel: string;
  checks: string[];
  deliverables: Deliverable[];
  aiPolicy: "allowed" | "disclose" | "unknown";
  judgeProvider: Provider;
  // 확인할 곳. 빈 글은 이 컴퓨터, 나머지는 연결된 컴퓨터 번호다.
  places: string[];
  reviewPlan: boolean;
  docker?: boolean;
}

export interface AssignmentTimes { startedAt: number; deadlineAt: number; wrapUpAt: number }

// 확인 항목과 제출물을 읽는다. 종류별 기본값으로 저장할 때도 쓴다.
export function parseChecklist(input: Record<string, unknown>): { type: AssignmentType; checks: string[]; deliverables: Deliverable[] } {
  const type = ASSIGNMENT_TYPES.find((item) => item.id === (input.type ?? "backend"));
  if (!type) throw new TextError("과제 종류가 올바르지 않습니다.");
  const checks = (Array.isArray(input.checks) ? input.checks : type.checks).map((item) => typeof item === "string" ? item.trim() : "").filter(Boolean);
  if (!checks.length || checks.length > MAX_CHECKS || checks.some((item) => item.length > MAX_CHECK_LENGTH)) throw new TextError("확인 항목을 1~{max}개, 한 줄에 {length}자 이하로 적어주세요.", { max: MAX_CHECKS, length: MAX_CHECK_LENGTH });
  const wanted = Array.isArray(input.deliverables) ? input.deliverables : type.deliverables;
  return { type, checks, deliverables: DELIVERABLES.map((item) => item.id).filter((id) => wanted.includes(id)) };
}

// 마감과 정리 시작 시각을 정한다. 정리 시간을 적지 않으면 전체의 20%를 10분~3시간 안에서 쓴다.
export function parseTimes(input: Record<string, unknown>, now: number): AssignmentTimes {
  const deadlineAt = input.deadline ? Date.parse(String(input.deadline)) : now + Number(input.minutes) * MINUTE;
  const total = (deadlineAt - now) / MINUTE;
  if (!Number.isFinite(total) || total < 15 || total > MAX_HOURS * 60) throw new TextError("남은 시간은 15분에서 14일 사이로 정해주세요.");
  const automatic = Math.min(180, Math.max(Math.min(10, total / 3), total * 0.2));
  const reserve = input.wrapUpMinutes === undefined || input.wrapUpMinutes === null || input.wrapUpMinutes === "" ? automatic : Number(input.wrapUpMinutes);
  if (!Number.isFinite(reserve) || reserve < 5 || reserve > total * 0.7) throw new TextError("정리 시간은 5분 이상, 전체 시간의 70% 이하로 정해주세요.");
  return { startedAt: now, deadlineAt, wrapUpAt: Math.round(deadlineAt - reserve * MINUTE) };
}

// 검증을 더 기다리지 않고 제출 준비로 넘어갈 시각. 전체의 5%(3~10분)를 남기되 정리 시간의 절반을 넘지 않는다.
export function closeTime({ startedAt, deadlineAt, wrapUpAt }: AssignmentTimes): number {
  return deadlineAt - Math.min(10 * MINUTE, Math.max(3 * MINUTE, (deadlineAt - startedAt) * 0.05), (deadlineAt - wrapUpAt) / 2);
}

// AI 사용 규칙을 읽는다. 금지된 과제는 시작하지 않는다.
export function parsePolicy(value: unknown): AssignmentSettings["aiPolicy"] {
  if (value === "banned") throw new TextError("AI를 쓰면 안 되는 과제는 진행할 수 없습니다.");
  if (value !== "allowed" && value !== "disclose" && value !== "unknown") throw new TextError("AI 사용 규칙을 골라주세요.");
  return value;
}
