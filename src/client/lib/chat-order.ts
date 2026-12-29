import type { Json } from "../types";

// 서버가 준 시각을 숫자로 바꾼다. 시간대 표시가 없는 SQLite 형식은 UTC다.
function timeOf(value: unknown): number {
  const text = String(value ?? "");
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(" ", "T")}Z` : text) || 0;
}

// 최근에 대화한 채팅을 위에 둔다. 컴퓨터가 달라도 같은 기준으로 비교한다(#329). 옛 버전 컴퓨터는 recent_at을 주지 않는다.
export function byRecentChat(left: Json, right: Json): number {
  return timeOf(right.recent_at ?? right.updated_at) - timeOf(left.recent_at ?? left.updated_at);
}

// 작업 중인 채팅은 답이 올 때마다 자리가 바뀌지 않게, 사용자가 마지막으로 보낸 시각으로 늘어놓는다.
export function byLastRequest(left: Json, right: Json): number {
  return timeOf(right.last_user_activity_at ?? right.created_at) - timeOf(left.last_user_activity_at ?? left.created_at);
}
