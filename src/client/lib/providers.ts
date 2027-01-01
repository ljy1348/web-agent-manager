import type { Json } from "../types";
import { tLabel } from "./i18n";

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

// 새 채팅에 쓸 공급자와 인증 계정 하나.
export interface AccountTarget { key: string; provider: string; accountId: number | null; label: string; shortLabel: string }

// 새 채팅을 만들 때 고를 수 있는 공급자와 계정. 인증 계정이 하나뿐인 공급자는 하나로 두고, 여럿이면 계정별로 나눈다.
export function accountTargets(providers: unknown, accounts: unknown): AccountTarget[] {
  return enabledProviders(providers).flatMap((provider: Json): AccountTarget[] => {
    const own = (Array.isArray(accounts) ? accounts : []).filter((account: Json) => account.provider === provider.id);
    const shortName = compactProviderLabel(provider.id, provider.label);
    if (own.length < 2) return [{ key: provider.id, provider: provider.id, accountId: null, label: provider.label, shortLabel: shortName }];
    return own.map((account: Json) => ({ key: `${provider.id}:${account.id}`, provider: provider.id, accountId: account.id as number, label: `${provider.label} · ${tLabel(account.label)}`, shortLabel: `${shortName} · ${tLabel(account.label)}` }));
  });
}
