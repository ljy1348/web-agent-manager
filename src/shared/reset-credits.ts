import { phrase, type LocalizedText } from "./i18n";

// 사용량 초기화권을 종류별로 다루는 공용 코드(#352). 종류마다 채워 주는 한도가 다르다.

const NAME_LENGTH = 200;

export interface ResetCreditKind {
  // 쓸 종류를 고를 때 주고받는 값. 아는 종류는 KNOWN_KINDS의 이름, 모르는 종류는 받은 이름으로 만든다.
  id: string;
  // 공급자가 준 이름 그대로
  label: string | null;
  count: number;
  // 이 종류에서 가장 이른 만료
  expiresAt: string | null;
  // 이 종류를 고르면 실제로 쓰이는 것. 위의 이름이나 기한과 다를 때만 있다.
  next?: { label: string | null; expiresAt: string | null };
  // 한도에 걸린 동안만 쓸 수 있는 주 1회 초기화. 부여받은 초기화권의 개수(availableCount)에는 넣지 않는다(#222).
  limitOnly?: true;
}

export interface ResetCredits {
  availableCount: number;
  expiresAt: string | null;
  // Claude가 한도에 걸린 동안에만 내주는 주 1회 초기화만 있을 때. 한도가 풀리면 쓰지 않아도 0개로 보인다(#222).
  limitOnly?: true;
  // 옛 버전이 저장했거나 공급자가 개수만 준 값에는 없다.
  kinds?: ResetCreditKind[];
}

// 이름과 채워지는 한도를 아는 종류
const KNOWN_KINDS: Record<string, { name: string; refills: string }> = {
  full: { name: phrase("전체 한도 초기화"), refills: phrase("5시간·주간 등 모든 한도") },
  fable: { name: phrase("Fable 사용량 초기화"), refills: phrase("주간 한도 중 이번 주 Fable로 쓴 만큼") },
  five_hour: { name: phrase("5시간 한도 초기화"), refills: phrase("5시간 한도") },
  unnamed: { name: phrase("종류를 확인하지 못한 초기화권"), refills: phrase("확인할 수 없음") },
  weekly_five_hour: { name: phrase("주 1회 5시간 한도 초기화"), refills: phrase("5시간 한도") },
};

// 이름을 모르는 종류의 ID. 아는 종류와 겹치지 않게 앞에 표시를 붙인다.
export function otherResetCreditId(name: string): string {
  return `other:${name.slice(0, NAME_LENGTH)}`;
}

// 종류의 이름. 모르는 종류는 받은 이름 그대로다.
export function resetCreditName(kind: Pick<ResetCreditKind, "id" | "label">): string {
  return Object.hasOwn(KNOWN_KINDS, kind.id) ? KNOWN_KINDS[kind.id].name : kind.label ?? kind.id.replace(/^other:/, "");
}

// 이 종류가 채워 주는 한도. 모르면 모른다고 적는다.
export function resetCreditRefills(id: string): string {
  return Object.hasOwn(KNOWN_KINDS, id) ? KNOWN_KINDS[id].refills : phrase("확인할 수 없음");
}

// 알림에 넣을 "이름(채워지는 한도: …)" 문장.
export function resetCreditSummary(kind: ResetCreditKind): LocalizedText {
  return phrase("{name}(채워지는 한도: {limits})", { name: { text: resetCreditName(kind) }, limits: { text: resetCreditRefills(kind.id) } });
}

// 고를 것 가운데 가장 먼저 만료되는 것. 기한이 적힌 것이 없으면 맨 앞이다.
export function firstToUse<T extends { expiresAt: string | null }>(items: readonly T[]): T | undefined {
  return items.filter(({ expiresAt }) => expiresAt).sort((a, b) => Date.parse(a.expiresAt!) - Date.parse(b.expiresAt!))[0] ?? items[0];
}

// 낱개 초기화권을 종류별로 묶는다. 받은 순서를 지킨다. turn은 공급자가 다음 차례로 정한 것이다.
export function groupResetCredits(items: readonly ResetCreditKind[], turn?: ResetCreditKind): ResetCreditKind[] {
  const groups = new Map<string, ResetCreditKind>();
  for (const { id, label, count, expiresAt, limitOnly } of items) {
    const group = groups.get(id);
    if (!group) {
      groups.set(id, { id, label: label?.slice(0, NAME_LENGTH) ?? null, count, expiresAt, ...(limitOnly ? { limitOnly } : {}) });
      continue;
    }
    group.count += count;
    if (expiresAt && (!group.expiresAt || Date.parse(expiresAt) < Date.parse(group.expiresAt))) group.expiresAt = expiresAt;
  }
  for (const group of groups.values()) {
    const next = turn?.id === group.id ? turn : firstToUse(items.filter(({ id }) => id === group.id))!;
    if (next.label !== group.label || next.expiresAt !== group.expiresAt) group.next = { label: next.label?.slice(0, NAME_LENGTH) ?? null, expiresAt: next.expiresAt };
  }
  return [...groups.values()];
}

const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;

// 저장했거나 다른 컴퓨터가 보낸 초기화권 값을 확인하고 읽는다. 옛 버전의 값에는 종류가 없다.
export function readResetCredits(value: unknown): ResetCredits | null {
  if (!value || typeof value !== "object") return null;
  const credits = value as Partial<ResetCredits>;
  if (!isCount(credits.availableCount)) return null;
  const kinds = (Array.isArray(credits.kinds) ? credits.kinds as Array<Partial<ResetCreditKind> | null> : []).flatMap((kind) => (
    kind && typeof kind.id === "string" && kind.id && isCount(kind.count) && kind.count > 0 ? [{
      id: kind.id,
      label: typeof kind.label === "string" ? kind.label : null,
      count: kind.count,
      expiresAt: typeof kind.expiresAt === "string" ? kind.expiresAt : null,
      ...(kind.next && typeof kind.next === "object" ? { next: { label: typeof kind.next.label === "string" ? kind.next.label : null, expiresAt: typeof kind.next.expiresAt === "string" ? kind.next.expiresAt : null } } : {}),
      ...(kind.limitOnly === true ? { limitOnly: true as const } : {}),
    }] : []
  ));
  return {
    availableCount: credits.availableCount,
    expiresAt: typeof credits.expiresAt === "string" ? credits.expiresAt : null,
    ...(credits.limitOnly === true ? { limitOnly: true as const } : {}),
    ...(kinds.length ? { kinds } : {}),
  };
}

// 상세에 모든 초기화권이 들어 있는지. 공급자가 일부를 빠뜨리면 종류별 개수를 믿을 수 없다.
function hasEveryKind({ kinds, availableCount, limitOnly }: ResetCredits): boolean {
  return (kinds ?? []).reduce((sum, kind) => sum + (kind.limitOnly && !limitOnly ? 0 : kind.count), 0) >= availableCount;
}

// 사용자가 확인 창에서 보고 사용하기로 한 것. label은 종류를 골랐을 때만 있다.
export interface ConfirmedResetCredit { label?: string | null; expiresAt: string | null }

// 이제 쓰려는 것이 사용자가 확인한 그것인지. 이름과 기한이 같으면 사용자에게는 같은 것이다. 같은 기한도 조회할 때마다 조금씩 다르게 올 수 있다.
export function isConfirmedResetCredit(chosen: Pick<ResetCreditKind, "label" | "expiresAt">, confirmed: ConfirmedResetCredit): boolean {
  const apart = Math.abs(Date.parse(chosen.expiresAt ?? "") - Date.parse(confirmed.expiresAt ?? ""));
  return (chosen.expiresAt === confirmed.expiresAt || apart < 60_000) && (confirmed.label === undefined || (chosen.label?.slice(0, NAME_LENGTH) ?? null) === confirmed.label);
}

// 고른 종류를 실제로 썼는지 본다. 다른 종류가 줄었거나 상세가 모자라 가릴 수 없으면 썼다고 하지 않는다.
export function wasResetCreditSpent(before: ResetCredits, after: ResetCredits, kindId: string | null): boolean {
  const count = (credits: ResetCredits): number => credits.kinds?.find((kind) => kind.id === kindId)?.count ?? 0;
  const fewer = after.availableCount < before.availableCount;
  if (!kindId || !before.kinds) return fewer;
  if (count(after) >= count(before)) return false;
  // 그 종류뿐이었으면 상세 없이 개수만 와도 줄어든 것이 그 종류다.
  return hasEveryKind(after) || fewer && count(before) >= before.availableCount;
}

// 잔여량을 다시 읽지 못했을 때 고른 종류에서 하나를 뺀 값을 만든다. 남은 것의 기한은 다음 조회에서 채운다.
export function spendResetCredit(credits: ResetCredits, kindId: string | null): ResetCredits {
  const used = credits.kinds?.find((kind) => kind.id === kindId);
  const kinds = credits.kinds?.map((kind) => kind === used ? { ...kind, count: kind.count - 1, expiresAt: null, next: undefined } : kind).filter((kind) => kind.count > 0);
  const weekly = kinds?.find((kind) => kind.limitOnly); const left = credits.availableCount - (used?.limitOnly && !credits.limitOnly ? 0 : 1);
  // 부여받은 것을 다 쓰고 주 1회 초기화만 남았으면, 처음부터 그것만 있을 때와 같은 값으로 만든다.
  if (used && weekly && left <= 0) return { availableCount: 1, expiresAt: weekly.expiresAt, limitOnly: true, kinds: [weekly] };
  return {
    availableCount: Math.max(0, left),
    expiresAt: null,
    // 어느 종류를 썼는지 모르면 종류별 개수도 믿을 수 없다.
    ...(used && kinds?.length ? { kinds } : {}),
  };
}

// 부여받은 초기화권의 종류별 개수가 달라졌는지 본다. 한쪽이라도 종류를 모르면 달라졌다고 하지 않는다.
export function resetCreditKindsChanged(previous: ResetCredits, current: ResetCredits): boolean {
  if (!previous.kinds || !current.kinds) return false;
  return resetCreditCounts(previous) !== resetCreditCounts(current);
}

// 부여받은 초기화권의 종류별 개수를 비교할 수 있는 글로 만든다.
export function resetCreditCounts(credits: ResetCredits): string {
  return (credits.kinds ?? []).filter((kind) => !kind.limitOnly).map((kind) => `${kind.id}×${kind.count}`).sort().join(",");
}
