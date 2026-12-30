import { apiOn, ApiError, getActiveFederationNode } from "../api";
import { createClientUuid } from "./client-uuid";
import { t } from "./i18n";

const ATTEMPTS = 3;
const SLOW_MS = 5_000;
const TIMEOUT_MS = 15_000;
const RETRY_PAUSE_MS = 1_000;
// 예전 버전은 백업과 정리를 마친 뒤에 답하므로 더 기다린다.
const LEGACY_TIMEOUT_MS = 60_000;
const UNCONFIRMED = t("연결이 불안정해 삭제됐는지 확인하지 못했습니다. 채팅이 목록에 남아 있으면 다시 삭제해 주세요.");

// 채팅 번호만 보내 삭제를 맡긴다. 서버가 목록에서 바로 숨기고 백업과 정리는 뒤에서 마무리한다(#112).
// 답이 없으면 onSlow로 알리고 다시 보낸다. 이미 삭제 중인 채팅은 서버가 건너뛰어 여러 번 도착해도 안전하다(#307).
export async function requestChatDeletion(chatIds: number[], backup: boolean, onSlow?: () => void): Promise<number[]> {
  // 기다리는 사이 다른 컴퓨터로 바꿔도 번호가 같은 다른 채팅을 지우지 않게 처음 누른 컴퓨터로만 보낸다.
  const nodeId = getActiveFederationNode();
  // 다시 보낸 요청이 같은 요청임을 서버가 알게 한다. 뒤늦게 도착해도 한 번만 처리한다(#308).
  const requestId = createClientUuid();
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { deletedIds } = await apiOn(nodeId, "/chats/delete", { method: "POST", body: JSON.stringify({ chatIds, backup, requestId }), replyLimit: { slowMs: SLOW_MS, timeoutMs: TIMEOUT_MS, onSlow } });
      // 다시 보낸 요청에서 빠진 번호는 답을 못 받은 앞 요청이 이미 지운 것이다.
      return attempt === 1 ? deletedIds : chatIds;
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status !== 404) throw error;
        break;
      }
      if (attempt >= ATTEMPTS) throw new Error(UNCONFIRMED);
      onSlow?.();
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
  }
  // TODO(#112): 연결된 컴퓨터가 일괄 삭제 API를 모르는 예전 버전일 때 한 건씩 지운다. 모든 컴퓨터가 업데이트되면 제거한다.
  const deleted: number[] = [];
  let failure: unknown;
  for (const id of chatIds) {
    try {
      await apiOn(nodeId, `/chats/${id}${backup ? "" : "?backup=0"}`, { method: "DELETE", replyLimit: { slowMs: SLOW_MS, timeoutMs: LEGACY_TIMEOUT_MS, onSlow } });
      deleted.push(id);
    } catch (error) { failure = error instanceof ApiError ? error : new Error(UNCONFIRMED); }
  }
  if (!deleted.length && failure) throw failure;
  return deleted;
}
