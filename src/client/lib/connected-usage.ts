import type { Json } from "../types";
import { usageWindows } from "./format";

export interface ComputerUsage {
  name: string;
  usage: Json[];
}

export interface ConnectedUsageCard {
  key: string;
  computers: string[];
  item: Json;
}

// 연결된 컴퓨터의 사용량에서 대시보드에 따로 보여줄 카드만 고른다(#121). 메인과 같은 계정은 빼고, 메인에 없는 계정을 여러
// 컴퓨터가 쓰면 가장 최근 값 하나로 묶는다. 계정을 알 수 없으면 컴퓨터별로 따로 둔다.
export function connectedUsageCards(mainUsage: Json[], computers: ComputerUsage[]): ConnectedUsageCard[] {
  const accountOf = (item: Json): string | null => (item.account_key ? `${item.provider}:${item.account_key}` : null);
  const mainAccounts = new Set(mainUsage.map(accountOf).filter(Boolean));
  const cards = new Map<string, ConnectedUsageCard>();
  computers.forEach((computer, index) => {
    for (const item of computer.usage) {
      const account = accountOf(item);
      // 로그인하지 않은 공급자처럼 보여줄 숫자가 없는 항목은 카드만 늘리므로 뺀다.
      if (!usageWindows(item).length || (account && mainAccounts.has(account))) continue;
      const key = account ?? `${index}:${item.provider}:${item.account_id}`;
      const existing = cards.get(key);
      if (!existing) cards.set(key, { key, computers: [computer.name], item });
      else {
        if (!existing.computers.includes(computer.name)) existing.computers.push(computer.name);
        if (String(item.last_success_at ?? "") > String(existing.item.last_success_at ?? "")) existing.item = item;
      }
    }
  });
  return [...cards.values()];
}
