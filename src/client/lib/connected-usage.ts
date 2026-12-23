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

const RESET_TOLERANCE_MS = 120_000;

// 아직 지나지 않은 초기화 시각을 창 ID별로 모은다. 0%인 창은 초기화 시각이 계속 밀려 계정을 가려낼 수 없으므로 뺀다.
function resetTimes(item: Json, now: number): Map<string, number> {
  return new Map(usageWindows(item).filter((window) => window.usedPercent > 0 && Date.parse(window.resetAt) > now)
    .map((window) => [String(window.id), Date.parse(window.resetAt)]));
}

// 두 사용량이 같은 계정인지 본다. 이전 버전이나 agy처럼 계정 비교값이 없으면, 주간 창을 포함해 겹치는 창의 초기화 시각이 모두 같은지로 판단한다(#135).
function sameAccount(left: Json, right: Json, now: number): boolean {
  if (left.provider !== right.provider) return false;
  if (left.account_key && right.account_key) return left.account_key === right.account_key;
  const rightTimes = resetTimes(right, now);
  const shared = [...resetTimes(left, now)].filter(([id]) => rightTimes.has(id));
  return shared.some(([id]) => id.includes("weekly")) && shared.every(([id, time]) => Math.abs(time - rightTimes.get(id)!) <= RESET_TOLERANCE_MS);
}

// 연결된 컴퓨터의 사용량에서 대시보드에 따로 보여줄 카드만 고른다(#121). 메인과 같은 계정은 빼고, 메인에 없는 계정을 여러
// 컴퓨터가 쓰면 가장 최근 값 하나로 묶는다. 계정을 알 수 없으면 컴퓨터별로 따로 둔다.
export function connectedUsageCards(mainUsage: Json[], computers: ComputerUsage[], now = Date.now()): ConnectedUsageCard[] {
  const cards: ConnectedUsageCard[] = [];
  computers.forEach((computer, index) => {
    for (const item of computer.usage) {
      // 로그인하지 않은 공급자처럼 보여줄 숫자가 없는 항목은 카드만 늘리므로 뺀다.
      if (!usageWindows(item).length || mainUsage.some((main) => sameAccount(main, item, now))) continue;
      const existing = cards.find((card) => sameAccount(card.item, item, now));
      if (!existing) cards.push({ key: `${index}:${item.provider}:${item.account_id}`, computers: [computer.name], item });
      else {
        if (!existing.computers.includes(computer.name)) existing.computers.push(computer.name);
        if (String(item.last_success_at ?? "") > String(existing.item.last_success_at ?? "")) existing.item = item;
      }
    }
  });
  return cards;
}
