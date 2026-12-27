// 앱에서 답변이 끝난 대화를 '앱 완료'로 보여주는 시간(#197). 쉬는 채팅을 자동으로 닫는 기본 시간과 같다.
export const EXTERNAL_DONE_VISIBLE_MS = 24 * 60 * 60_000;

// 앱에서 최근에 답변이 끝났는지 본다.
export function recentlyDoneInApp(doneAt: unknown, now = Date.now()): boolean {
  const at = typeof doneAt === "string" ? Date.parse(doneAt) : Number.NaN;
  return Number.isFinite(at) && now - at < EXTERNAL_DONE_VISIBLE_MS;
}
