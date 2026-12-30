// 응답이나 오류가 "Git 저장소가 아님"을 뜻하는지 본다. 예전 버전의 연결된 컴퓨터는 Git의 오류 글을 그대로 준다(#160).
export function isNotRepository(result: unknown): boolean {
  const { repository, message } = (result ?? {}) as { repository?: unknown; message?: unknown };
  return repository === false || (typeof message === "string" && /not a git repository/i.test(message));
}

// 커밋하지 않은 변경 때문에 작업공간을 정리하지 못한 것인지 본다. 번역한 message가 아니라 서버가 보낸 한국어 문장(original)으로 판단한다.
export function isUncommittedWorkspace(error: unknown): boolean {
  const { original, message } = (error ?? {}) as { original?: unknown; message?: unknown };
  return /미커밋|커밋되지|정리한 뒤/.test(String(original ?? message ?? ""));
}
