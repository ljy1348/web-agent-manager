import type { Json } from "../types";

// 새 채팅·예약처럼 새로 만드는 화면에 보여줄 공급자만 고른다. 관리자가 끈 공급자는 빼고,
// 기존 채팅의 라벨 표시는 전체 목록을 계속 쓴다(#194). enabled가 없는 옛 서버 응답은 사용 중으로 본다.
export function enabledProviders(providers: unknown): Json[] {
  return (Array.isArray(providers) ? providers : []).filter((provider: Json) => provider?.enabled !== false);
}
