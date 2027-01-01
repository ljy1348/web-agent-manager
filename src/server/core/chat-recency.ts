// 마지막으로 대화한 시각을 구하는 SQL. 결과는 항상 같은 형식의 UTC 글자라 그대로 비교할 수 있다(#329).
// updated_at은 형식이 두 가지로 섞여 있고 자동 종료·브랜치 변경에도 바뀌어 정렬에 쓰지 않는다. 대화 시각을 아직 읽지 못한 채팅만 대신 쓴다.
export function chatRecentAt(alias = ""): string {
  const at = (column: string): string => `julianday(${alias ? `${alias}.` : ""}${column})`;
  const history = `${alias ? `${alias}.` : ""}history_file`;
  return `strftime('%Y-%m-%dT%H:%M:%fZ', MAX(COALESCE(${at("created_at")}, 0), COALESCE(${at("last_user_activity_at")}, 0), COALESCE(${at("conversation_at")}, CASE WHEN ${history} IS NOT NULL THEN ${at("updated_at")} END, 0)))`;
}
