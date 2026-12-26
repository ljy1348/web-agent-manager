import type { Json } from "../types";

// 새 채팅·예약처럼 새로 만드는 화면에 보여줄 공급자만 고른다. 관리자가 끈 공급자는 빼고,
// 기존 채팅의 라벨 표시는 전체 목록을 계속 쓴다(#194). enabled가 없는 옛 서버 응답은 사용 중으로 본다.
export function enabledProviders(providers: unknown): Json[] {
  return (Array.isArray(providers) ? providers : []).filter((provider: Json) => provider?.enabled !== false);
}

// 채팅 사이드바·실행 중 목록·서브에이전트 배지처럼 가로 폭이 좁은 자리에서는 긴 공급자 이름을
// 축약해 제목 영역을 확보한다. 전체 이름은 title·aria-label·상세 화면에 유지한다.
export function compactProviderLabel(provider: string | null | undefined, fallbackLabel?: string | null): string {
  if (provider === "antigravity") return "AGY";
  return fallbackLabel || provider || "";
}
