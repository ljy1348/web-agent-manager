// 실기기 시험에만 쓰는 프로젝트의 active 값(#371). 일반 목록과 작업에는 1인 것만 나오므로 사용자의 작업과 섞이지 않는다.
export const TEST_PROJECT = 2;

// 실기기 시험 접속의 상태(#371). 접속에 쓰는 값은 담지 않는다.
export interface TestAccessState {
  enabled: boolean;
  // 지금 시험의 번호. 끊을 때 보고 있던 시험인지 확인한다.
  run: string | null;
  active: boolean;
  startedAt: number | null;
  last: { at: number; reason: string } | null;
}
