// 두 컴퓨터의 사용량이 같은 계정인지 가려내는 데 쓰는 값.
export interface UsageAccountRow {
  provider: string;
  account_key?: string | null;
  details_json?: string | null;
}

const RESET_TOLERANCE_MS = 120_000;

// 아직 지나지 않은 초기화 시각을 창 ID별로 모은다. 0%인 창은 초기화 시각이 계속 밀려 계정을 가려낼 수 없으므로 뺀다.
function resetTimes(item: UsageAccountRow, now: number): Map<string, number> {
  let windows: Array<{ id?: unknown; usedPercent?: unknown; resetAt?: unknown }> = [];
  try { windows = JSON.parse(item.details_json || "{}").windows || []; } catch { /* 읽을 수 없으면 비교할 창이 없는 것으로 본다 */ }
  return new Map(windows.filter((window) => Number(window.usedPercent) > 0 && Date.parse(String(window.resetAt)) > now)
    .map((window) => [String(window.id), Date.parse(String(window.resetAt))]));
}

// 두 사용량이 같은 계정인지 본다. 이전 버전이나 agy처럼 계정 비교값이 없으면, 주간 창을 포함해 겹치는 창의 초기화 시각이 모두 같은지로 판단한다(#135).
export function isSameUsageAccount(left: UsageAccountRow, right: UsageAccountRow, now: number): boolean {
  if (left.provider !== right.provider) return false;
  if (left.account_key && right.account_key) return left.account_key === right.account_key;
  const rightTimes = resetTimes(right, now);
  const shared = [...resetTimes(left, now)].filter(([id]) => rightTimes.has(id));
  return shared.some(([id]) => id.includes("weekly")) && shared.every(([id, time]) => Math.abs(time - rightTimes.get(id)!) <= RESET_TOLERANCE_MS);
}
