// 업데이트 선택지와 필수 여부를 계산하는 순수 함수 모음(#118).

// preview는 정식으로 나오기 전의 빌드 번호(0.9.0-preview.12의 12)다. 정식 버전에는 없다.
// local은 공개하지 않고 이 컴퓨터에서 만든 시각(1.0.0-preview.70.local.261230031500의 끝 숫자)이다. 같은 번호의 공개본보다 높고 다음 번호보다 낮다(#357).
export interface Version { major: number; minor: number; patch: number; preview?: number; local?: number }
export type UpdateKind = "patch" | "minor" | "major";

// 치명적인 문제 하나. fixedIn에는 고친 버전을 버전대(메이저.마이너)마다 하나씩 적는다.
export interface UpdateAdvisory { id: string; title: string; fixedIn: string[]; introducedIn?: string }
export interface UpdatePolicy { advisories: UpdateAdvisory[] }
export interface UpdateChoice { kind: UpdateKind; version: string }
export interface UpdateEvaluation {
  // 현재 버전에 해당하는 치명적인 문제. 비어 있으면 필수 업데이트가 아니다.
  advisories: UpdateAdvisory[];
  // 종류마다 가장 높은 버전 하나. 필수일 때는 문제를 모두 고친 버전만 담는다.
  choices: UpdateChoice[];
  // 직접 골라야만 받는 시험용 버전(#319). 정식 업데이트와 섞이지 않게 따로 둔다.
  preview: { version: string } | null;
  // 설치할 수 있는 해결 버전이 있을 때만 사용을 막는다. 고친 버전이 아직 없으면 막아도 풀 방법이 없다.
  required: boolean;
}

// 정식 버전(x.y.z, 앞의 v 허용)만 읽는다. 시험 버전 등은 null이다.
export function parseVersion(value: string): Version | null {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(value.trim());
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : null;
}

// 미리보기 표시가 붙을 수 있는 버전을 읽는다(#149). 모르는 표시는 가장 낮은 미리보기로 본다.
export function parseCurrentVersion(value: string): Version | null {
  const [base, ...rest] = value.trim().split("-");
  const version = parseVersion(base!);
  if (!version || !rest.length) return version;
  const label = /^preview\.(\d{1,9})(?:\.local\.(\d{12}))?$/.exec(rest.join("-"));
  return { ...version, preview: Number(label?.[1] ?? 0), ...(label?.[2] ? { local: Number(label[2]) } : {}) };
}

// 공개하지 않고 이 컴퓨터에서 만든 버전인지(#357).
export const isLocalBuild = (label: string): boolean => /^\d+\.\d+\.\d+-preview\.\d{1,9}\.local\.\d{12}$/.test(label);

// 공개된 미리보기(x.y.z-preview.번호)만 읽는다. 정식 버전이나 모르는 표시는 null이다.
export function parsePreview(label: string): Version | null {
  return /^v?[\d.]+-preview\.\d{1,9}$/.test(label) ? parseCurrentVersion(label) : null;
}

// 새 버전으로 알릴 수 있는 버전인지 읽는다. 미리보기는 지금 미리보기를 쓰고 있을 때만, 같은 버전대의 것만 받는다(#156).
function parseReleased(label: string, from: Version): Version | null {
  const stable = parseVersion(label);
  if (stable || from.preview === undefined) return stable;
  const preview = parsePreview(label);
  return preview && sameLine(preview, from) ? preview : null;
}

// a가 크면 양수, 같으면 0, 작으면 음수다. 미리보기는 같은 번호의 정식 버전보다 낮다.
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
    || (a.preview === b.preview ? (a.local ?? 0) - (b.local ?? 0) : (a.preview ?? Infinity) - (b.preview ?? Infinity));
}

const sameLine = (a: Version, b: Version): boolean => a.major === b.major && a.minor === b.minor;

// 이 버전이 문제에서 벗어났는지 판정한다. 같은 버전대에 고친 버전이 있으면 그 버전 이상이어야 하고,
// 없으면 고친 버전 가운데 가장 높은 것보다 높아야 한다.
export function isFixed(version: Version, advisory: UpdateAdvisory): boolean {
  const introduced = advisory.introducedIn ? parseVersion(advisory.introducedIn) : null;
  if (introduced && compareVersions(version, introduced) < 0) return true;
  const fixed = advisory.fixedIn.map(parseVersion).filter((item): item is Version => item !== null).sort(compareVersions);
  const inLine = fixed.find((item) => sameLine(item, version));
  return compareVersions(version, inLine ?? fixed[fixed.length - 1]!) >= 0;
}

// 두 버전 사이가 패치·마이너·메이저 중 무엇인지 구분한다.
function kindOf(from: Version, to: Version): UpdateKind {
  if (from.major !== to.major) return "major";
  return from.minor === to.minor ? "patch" : "minor";
}

// 현재 버전, 공개된 버전, 정책으로 선택지와 필수 여부를 정한다.
export function evaluateUpdate(current: string, released: string[], policy: UpdatePolicy): UpdateEvaluation {
  const from = parseCurrentVersion(current);
  if (!from) return { advisories: [], choices: [], preview: null, required: false };
  const advisories = policy.advisories.filter((advisory) => !isFixed(from, advisory));
  const best = new Map<UpdateKind, { version: Version; label: string }>();
  for (const label of released) {
    const version = parseReleased(label, from);
    if (!version || compareVersions(version, from) <= 0) continue;
    if (advisories.length && !policy.advisories.every((advisory) => isFixed(version, advisory))) continue;
    const kind = kindOf(from, version);
    const known = best.get(kind);
    if (!known || compareVersions(version, known.version) > 0) best.set(kind, { version, label: label.replace(/^v/, "") });
  }
  const choices = (["patch", "minor", "major"] as const).flatMap((kind) => {
    const found = best.get(kind);
    return found ? [{ kind, version: found.label }] : [];
  });
  return { advisories, choices, preview: findPreview(from, released, policy), required: advisories.length > 0 && choices.length > 0 };
}

// 지금 버전과 공개된 정식 버전보다 모두 앞선 미리보기 가운데 가장 높은 것을 찾는다. 새 버전으로 이미 알리는 것과 치명적인 문제가 남은 것은 뺀다(#319).
function findPreview(from: Version, released: string[], policy: UpdatePolicy): { version: string } | null {
  const newest = released.map(parseVersion).filter((item): item is Version => item !== null).reduce((a, b) => compareVersions(b, a) > 0 ? b : a, from);
  let best: { version: Version; label: string } | null = null;
  for (const label of released) {
    const version = parsePreview(label);
    if (!version || compareVersions(version, newest) <= 0 || !policy.advisories.every((advisory) => isFixed(version, advisory))) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { version, label: label.replace(/^v/, "") };
  }
  return best && !parseReleased(best.label, from) ? { version: best.label } : null;
}

// 이 컴퓨터에서 만든 버전 가운데 지금 버전보다 앞선 가장 높은 것을 찾는다. 치명적인 문제가 남은 것은 뺀다(#357).
export function findLocalBuild(current: string, labels: string[], policy: UpdatePolicy): string | null {
  const from = parseCurrentVersion(current);
  if (!from) return null;
  return labels.filter(isLocalBuild).map((label) => ({ label, version: parseCurrentVersion(label)! }))
    .filter(({ version }) => compareVersions(version, from) > 0 && policy.advisories.every((advisory) => isFixed(version, advisory)))
    .sort((a, b) => compareVersions(b.version, a.version))[0]?.label ?? null;
}

// 버전에 적힌 만든 시각(UTC, YYMMDDHHMMSS)을 읽는다.
export function localBuildTime(label: string): string | null {
  const parts = /\.local\.(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(label)?.slice(1).map(Number);
  return parts ? new Date(Date.UTC(2000 + parts[0]!, parts[1]! - 1, parts[2]!, parts[3]!, parts[4]!, parts[5]!)).toISOString() : null;
}

// 내려받은 정책을 검사한다. 형식이 하나라도 틀리면 통째로 거부해, 잘못된 정책이 사용자를 막지 않게 한다.
export function parseUpdatePolicy(value: unknown): UpdatePolicy {
  const source = value as { schema?: unknown; advisories?: unknown } | null;
  if (source?.schema !== 1 || !Array.isArray(source.advisories)) throw new Error("업데이트 정책 형식을 알 수 없습니다.");
  const isVersion = (item: unknown): item is string => typeof item === "string" && parseVersion(item) !== null;
  const ids = new Set<string>();
  const advisories = source.advisories.map((item: any): UpdateAdvisory => {
    if (typeof item?.id !== "string" || !item.id || ids.has(item.id)) throw new Error("업데이트 정책의 ID가 없거나 겹칩니다.");
    ids.add(item.id);
    if (typeof item.title !== "string" || !item.title.trim() || item.title.length > 300) throw new Error(`업데이트 정책 ${item.id}의 설명이 올바르지 않습니다.`);
    if (!Array.isArray(item.fixedIn) || !item.fixedIn.length || !item.fixedIn.every(isVersion)) throw new Error(`업데이트 정책 ${item.id}의 고친 버전이 올바르지 않습니다.`);
    const lines = (item.fixedIn as string[]).map((version) => { const parsed = parseVersion(version)!; return `${parsed.major}.${parsed.minor}`; });
    if (new Set(lines).size !== lines.length) throw new Error(`업데이트 정책 ${item.id}에 같은 버전대가 두 번 있습니다.`);
    if (item.introducedIn !== undefined && !isVersion(item.introducedIn)) throw new Error(`업데이트 정책 ${item.id}의 시작 버전이 올바르지 않습니다.`);
    return { id: item.id, title: item.title.trim(), fixedIn: item.fixedIn, ...(item.introducedIn ? { introducedIn: item.introducedIn } : {}) };
  });
  return { advisories };
}
