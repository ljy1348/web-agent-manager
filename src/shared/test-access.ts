// 실기기 시험 접속의 상태(#371). 접속에 쓰는 값은 담지 않는다.
export interface TestAccessState {
  enabled: boolean;
  active: boolean;
  startedAt: number | null;
  last: { at: number; reason: string } | null;
}
