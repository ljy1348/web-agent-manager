import { phrase } from "../../shared/i18n";
import { api, ApiError } from "../api";

// 서버는 지웠거나 볼 수 없는 채팅에 404가 아니라 400과 이 문장으로 답한다.
const GONE = phrase("채팅을 찾을 수 없습니다.");

// 채팅 하나를 물어본 결과. 지워진 것과 받지 못한 것은 할 일이 다르므로 끝까지 나누어 둔다(#377).
export type ChatLookup = { state: "found"; chat: Record<string, any> } | { state: "gone"; message: string } | { state: "failed" };

// 번호로 채팅 하나를 묻는다. 서버가 없다고 답한 때만 지워진 것으로 보고, 그 밖의 오류는 받지 못한 것으로 본다.
export async function lookupChat(chatId: number): Promise<ChatLookup> {
  try { const { chat } = await api(`/chats/${chatId}`); return chat ? { state: "found", chat } : { state: "failed" }; }
  catch (error) { return error instanceof ApiError && error.original === GONE ? { state: "gone", message: error.message } : { state: "failed" }; }
}
