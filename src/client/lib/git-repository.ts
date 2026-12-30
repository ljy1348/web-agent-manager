// 응답이나 오류가 "Git 저장소가 아님"을 뜻하는지 본다. 예전 버전의 연결된 컴퓨터는 Git의 오류 글을 그대로 준다(#160).
export function isNotRepository(result: unknown): boolean {
  const { repository, message } = (result ?? {}) as { repository?: unknown; message?: unknown };
  return repository === false || (typeof message === "string" && /not a git repository/i.test(message));
}
