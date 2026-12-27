import { api, ApiError } from "../api";

// 채팅 번호만 보내 삭제를 맡긴다. 서버가 목록에서 바로 숨기고 백업과 정리는 뒤에서 마무리한다(#112).
export async function requestChatDeletion(chatIds: number[], backup: boolean): Promise<number[]> {
  try {
    return (await api("/chats/delete", { method: "POST", body: JSON.stringify({ chatIds, backup }) })).deletedIds;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  // TODO(#112): 연결된 컴퓨터가 일괄 삭제 API를 모르는 예전 버전일 때 한 건씩 지운다. 모든 컴퓨터가 업데이트되면 제거한다.
  const deleted: number[] = [];
  let failure: unknown;
  for (const id of chatIds) {
    try {
      await api(`/chats/${id}${backup ? "" : "?backup=0"}`, { method: "DELETE" });
      deleted.push(id);
    } catch (error) { failure = error; }
  }
  if (!deleted.length && failure) throw failure;
  return deleted;
}
