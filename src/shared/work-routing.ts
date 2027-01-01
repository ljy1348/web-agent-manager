import { joinTexts, phrase, plainText, type Message } from "./i18n";
import type { Provider, UsageWindow } from "./types";

// 맡길 작업에 맞는 컴퓨터·모델·계정을 고르는 계산(#169). 서버와 설정 화면이 같은 규칙을 쓰도록 부작용 없이 둔다.

export const WORK_KINDS = [
  { id: "implement", label: phrase("코드 구현") },
  { id: "debug", label: phrase("오류 수정") },
  { id: "ui", label: phrase("화면 개발") },
  { id: "review", label: phrase("코드 검토") },
  { id: "research", label: phrase("조사·분석") },
  { id: "docs", label: phrase("문서·글쓰기") },
] as const;
export const DIFFICULTIES = [
  { id: "easy", label: phrase("쉬움") },
  { id: "medium", label: phrase("보통") },
  { id: "hard", label: phrase("어려움") },
] as const;
export type WorkKind = typeof WORK_KINDS[number]["id"];
export type Difficulty = typeof DIFFICULTIES[number]["id"];
export type RoutingPreference = "quality" | "balanced" | "saver";
// auto는 무거운 작업만 사양으로 고르고, power는 항상 사양, quota는 항상 한도로 고른다.
export type ComputerPreference = "auto" | "power" | "quota";

export interface WorkRequest { kind: WorkKind; difficulty: Difficulty; heavy: boolean; os?: "macos" | "windows" | "linux"; gpu?: boolean; docker?: boolean }
// ready: 쓸 수 있음, stopped: 설치했지만 꺼져 있거나 권한이 없음, missing: 설치하지 않음(#214).
export type DockerState = "ready" | "stopped" | "missing";
export const DOCKER_LABELS: Record<DockerState, string> = { ready: phrase("도커 사용 가능"), stopped: phrase("도커 꺼져 있음"), missing: phrase("도커 없음") };
export interface RoutingRule { provider: Provider; model: string; effort: string | null }
export interface RoutingSettings {
  preference: RoutingPreference;
  computer: ComputerPreference;
  // 남은 한도가 이 값(%)보다 적은 계정은 자동으로 고르지 않는다.
  reservePercent: number;
  // "작업 종류:난이도"마다 직접 정한 모델. 없는 칸은 자동으로 고른다.
  rules: Record<string, RoutingRule>;
}
export const DEFAULT_ROUTING_SETTINGS: RoutingSettings = { preference: "balanced", computer: "auto", reservePercent: 10, rules: {} };

// 코드 리뷰에 쓸 모델(#316). 앞의 것부터 쓰고 한도가 부족하면 다음 것을 쓴다. 비어 있으면 자동으로 고른다.
export const MAX_REVIEW_MODELS = 2;
export interface ReviewModelOptions { provider: Provider; label: string; models: Array<{ id: string; label: string }>; efforts: string[] }
export interface ReviewModelSettings {
  // 설정에서 정한 기본값
  defaults: RoutingRule[];
  // 이 채팅에서 따로 정한 값. null이면 기본값을 따른다.
  chat: RoutingRule[] | null;
  providers: ReviewModelOptions[];
}

export interface BenchmarkRow { benchmark: string; model: string; effort: string | null; score: number; cost: number | null; released: string | null }
export interface BenchmarkData { fetchedAt: string; rows: BenchmarkRow[] }

export interface MachineCapacity {
  os: "macos" | "windows" | "linux"; cpuModel: string | null; cpuCores: number; cpuUsage: number | null;
  totalMemory: number; availableMemory: number; diskFree: number | null; gpu: string | null; busyChats: number;
  // 옛 버전 컴퓨터는 알려 주지 않는다.
  docker?: DockerState;
}
export interface RoutingAccount { id: number; label: string; key: string | null; available: boolean; windows: UsageWindow[] }
export interface RoutingModel { id: string; cliModel: string; label: string }
export interface RoutingProvider { provider: Provider; label: string; models: RoutingModel[]; efforts: string[]; accounts: RoutingAccount[] }
// problem은 이 작업을 맡길 수 없는 이유다. 예: 같은 프로젝트가 없음.
export interface RoutingComputer { id: string | null; name: string; machine: MachineCapacity; providers: RoutingProvider[]; problem?: Message | null }

export interface RoutingChoice {
  computerId: string | null; computerName: string; provider: Provider; providerLabel: string;
  accountId: number; accountLabel: string; model: string | null; modelLabel: string; effort: string | null; reasons: string[];
  // 화면이 고른 언어로 바꿀 수 있는 이유. 옛 기록에는 없다(#280).
  reasonTexts?: Message[];
  // 사용자가 정한 리뷰 모델로 골랐으면 몇 순위인지
  reviewer?: number;
}

const GIB = 1024 ** 3;
const HOUR_MS = 3_600_000;
// 하드웨어 점수 차이가 이보다 작으면 비슷한 컴퓨터로 보고 한도로 고른다.
const SIMILAR_HARDWARE = 0.15;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
// 작업 종류마다 참고할 공개 벤치마크와 비중.
export const KIND_BENCHMARKS: Record<WorkKind, Record<string, number>> = {
  implement: { cursorbench: 3, frontiercode: 2, frontierswe: 2 },
  debug: { cursorbench: 3, deepswe: 2, frontierswe: 1 },
  ui: { webdev_arena: 3, cursorbench: 1 },
  review: { frontiercode: 2, cursorbench: 2, critpt_v2: 1 },
  research: { apex_agents: 3, critpt_v2: 1 },
  docs: { apex_agents: 1 },
};
// 최고 모델보다 얼마나 낮아도 되는지(표준편차 단위). 쉬운 일일수록 싼 모델까지 허용한다.
const QUALITY_MARGIN: Record<Difficulty, Record<RoutingPreference, number>> = {
  hard: { quality: 0.15, balanced: 0.35, saver: 0.7 },
  medium: { quality: 0.6, balanced: 1, saver: 1.4 },
  easy: { quality: 1.2, balanced: 2, saver: 2.6 },
};
// 성능과 비용 가운데 무엇을 더 볼지 설정에 따라 비중을 바꾼다.
const PREFERENCE_FACTORS: Record<RoutingPreference, { quality: number; cost: number }> = {
  quality: { quality: 1.6, cost: 0.4 }, balanced: { quality: 1, cost: 1 }, saver: { quality: 0.5, cost: 1.8 },
};
const WEIGHTS: Record<Difficulty, { quality: number; cost: number; quota: number }> = {
  hard: { quality: 0.55, cost: 0.1, quota: 0.35 },
  medium: { quality: 0.3, cost: 0.25, quota: 0.45 },
  easy: { quality: 0.1, cost: 0.45, quota: 0.45 },
};

export function ruleKey(kind: WorkKind, difficulty: Difficulty): string { return `${kind}:${difficulty}`; }

// 공급자마다 다른 추론 강도 이름을 벤치마크 표기로 맞춘다.
export function normalizeEffort(effort: string | null | undefined): string | null {
  const value = (effort ?? "").toLowerCase().replace(/[\s_-]/g, "");
  const name = value === "extrahigh" ? "xhigh" : value;
  return EFFORT_ORDER.includes(name) ? name : null;
}

// 모델 ID에서 날짜와 창 크기 표시를 떼고, agy처럼 이름 끝에 붙은 추론 강도를 분리한다.
export function normalizeModel(model: string): { model: string; effort: string | null } {
  let name = model.toLowerCase().trim().replace(/\[[^\]]*\]$/, "").replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  const suffix = name.match(/-(low|medium|high|xhigh|max)$/);
  if (suffix) name = name.slice(0, -suffix[0].length);
  return { model: name, effort: suffix ? suffix[1] : null };
}

interface FittedBenchmark { center: number; scale: number; byModel: Map<string, BenchmarkRow[]> }
export interface BenchmarkIndex {
  benchmarks: Map<string, FittedBenchmark>;
  // 여러 시험을 함께 맞춰 구한 모델의 전반적인 능력. 평균 0, 표준편차 1이다.
  ability: Map<string, number>;
  // 추론 강도에 따른 능력과 비용(로그)의 평균 차이.
  effortAbility: Map<string, number>; effortCost: Map<string, number>;
  // 시험마다 다른 비용 규모를 맞춘 모델별 비용(로그). 강도는 보통 기준이다.
  cost: Map<string, number>; costRange: [number, number] | null;
}

const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
const deviation = (values: number[]): number => { const center = mean(values); return Math.sqrt(mean(values.map((value) => (value - center) ** 2))); };
// 강도 표시가 없는 기록은 대개 기본값이나 높은 강도로 잰 것이라 높음으로 본다.
const rowEffort = (row: BenchmarkRow): string => row.effort ?? "high";

// 같은 모델의 강도별 기록을 짝지어 보통 강도와의 평균 차이를 구한다.
function effortOffsets(groups: BenchmarkRow[][], value: (row: BenchmarkRow) => number | null): Map<string, number> {
  const samples = new Map<string, number[]>(EFFORT_ORDER.map((effort) => [effort, []]));
  for (const rows of groups) {
    const known = rows.flatMap((row) => { const amount = row.effort ? value(row) : null; return amount === null ? [] : [{ effort: row.effort!, amount }]; });
    const base = known.find((item) => item.effort === "medium");
    if (base) for (const item of known) samples.get(item.effort)?.push(item.amount - base.amount);
  }
  // 강도를 올렸는데 낮아지는 것은 우연으로 보고 앞 단계보다 낮아지지 않게 한다.
  const offsets = new Map<string, number>(); let previous = -Infinity;
  for (const effort of EFFORT_ORDER) {
    const values = samples.get(effort)!;
    previous = Math.max(previous, values.length ? mean(values) : previous === -Infinity ? 0 : previous);
    offsets.set(effort, previous);
  }
  return offsets;
}

// 시험마다 눈금과 치른 모델이 다르다. 새 모델만 치른 어려운 시험의 점수가 낮아 보이지 않도록
// "점수 = 시험의 기준 + 시험의 폭 × 모델 능력"으로 놓고 시험과 모델을 번갈아 맞춘다(#169).
export function indexBenchmarks(data: BenchmarkData | null): BenchmarkIndex {
  const benchmarks = new Map<string, FittedBenchmark>();
  for (const row of data?.rows ?? []) {
    if (!benchmarks.has(row.benchmark)) benchmarks.set(row.benchmark, { center: 0, scale: 1, byModel: new Map() });
    const { byModel } = benchmarks.get(row.benchmark)!;
    byModel.set(row.model, [...byModel.get(row.model) ?? [], row]);
  }
  const best = new Map([...benchmarks].map(([id, item]) => [id, new Map([...item.byModel].map(([model, rows]) => [model, Math.max(...rows.map((row) => row.score))]))]));
  for (const [id, scores] of best) {
    const values = [...scores.values()];
    // 비교할 모델이 적거나 점수가 모두 같으면 우열을 알 수 없다.
    if (values.length < 3 || !deviation(values)) { benchmarks.delete(id); best.delete(id); continue; }
    Object.assign(benchmarks.get(id)!, { center: mean(values), scale: deviation(values) });
  }
  const ability = new Map<string, number>();
  for (let round = 0; round < 60 && benchmarks.size; round += 1) {
    const samples = new Map<string, number[]>();
    for (const [id, scores] of best) for (const [model, score] of scores) samples.set(model, [...samples.get(model) ?? [], (score - benchmarks.get(id)!.center) / benchmarks.get(id)!.scale]);
    const raw = [...samples].map(([model, values]) => [model, mean(values)] as const);
    const [center, spread] = [mean(raw.map(([, value]) => value)), deviation(raw.map(([, value]) => value)) || 1];
    for (const [model, value] of raw) ability.set(model, (value - center) / spread);
    for (const [id, scores] of best) {
      const pairs = [...scores].map(([model, score]) => [ability.get(model)!, score] as const);
      const [x, y] = [mean(pairs.map(([value]) => value)), mean(pairs.map(([, value]) => value))];
      const variance = mean(pairs.map(([value]) => (value - x) ** 2));
      const slope = variance ? mean(pairs.map(([value, score]) => (value - x) * (score - y))) / variance : 0;
      // 다른 시험과 반대로 움직이는 시험이 전체를 뒤집지 않게 폭의 아래쪽을 막는다.
      const scale = Math.max(slope, deviation(pairs.map(([, score]) => score)) * 0.3);
      Object.assign(benchmarks.get(id)!, { center: y - scale * x, scale });
    }
  }

  const groups = [...benchmarks.values()].flatMap((item) => [...item.byModel.values()].map((rows) => ({ item, rows })));
  const effortAbility = effortOffsets(groups.map(({ rows }) => rows), (row) => { const item = benchmarks.get(row.benchmark)!; return (row.score - item.center) / item.scale; });
  const effortCost = effortOffsets(groups.map(({ rows }) => rows), (row) => row.cost ? Math.log(row.cost) : null);
  // 비용도 시험마다 규모가 달라, 시험별 차이를 빼 모델끼리 비교할 수 있게 한다.
  const priced = [...benchmarks].flatMap(([id, item]) => [...item.byModel].flatMap(([model, rows]) => { const values = rows.filter((row) => row.cost).map((row) => Math.log(row.cost!) - effortCost.get(rowEffort(row))!); return values.length ? [{ id, model, value: mean(values) }] : []; }));
  const cost = new Map<string, number>(); const costBase = new Map<string, number>();
  for (let round = 0; round < 30; round += 1) {
    for (const model of new Set(priced.map((item) => item.model))) cost.set(model, mean(priced.filter((item) => item.model === model).map((item) => item.value - (costBase.get(item.id) ?? 0))));
    for (const id of new Set(priced.map((item) => item.id))) costBase.set(id, mean(priced.filter((item) => item.id === id).map((item) => item.value - cost.get(item.model)!)));
  }
  const costs = [...cost.values()];
  return { benchmarks, ability, effortAbility, effortCost, cost, costRange: costs.length > 1 ? [Math.min(...costs) + effortCost.get("low")!, Math.max(...costs) + effortCost.get("max")!] : null };
}

// 같은 모델의 기록 가운데 원하는 추론 강도와 가장 가까운 것을 고른다.
function closestRow(rows: BenchmarkRow[], effort: string): BenchmarkRow {
  const distance = (row: BenchmarkRow): number => Math.abs(EFFORT_ORDER.indexOf(rowEffort(row)) - EFFORT_ORDER.indexOf(effort));
  return [...rows].sort((left, right) => distance(left) - distance(right) || left.score - right.score)[0];
}

export interface ModelRating { quality: number; coverage: number; costScore: number | null }
// 작업 종류에 맞는 시험이 적을수록 전반적인 능력을 더 믿는다.
const GENERAL_WEIGHT = 2;

// 작업 종류에 대한 모델의 상대 성능. 어떤 시험에도 없는 모델은 추측하지 않고 null이다.
export function rateModel(index: BenchmarkIndex, kind: WorkKind, cliModel: string, effort: string | null): ModelRating | null {
  const parsed = normalizeModel(cliModel);
  const wanted = normalizeEffort(effort) ?? parsed.effort ?? "medium";
  const general = index.ability.get(parsed.model);
  if (general === undefined) return null;
  const adjust = (from: string): number => index.effortAbility.get(wanted)! - index.effortAbility.get(from)!;
  let total = 0; let used = 0; let sum = 0;
  for (const [benchmark, weight] of Object.entries(KIND_BENCHMARKS[kind])) {
    const item = index.benchmarks.get(benchmark);
    if (!item) continue;
    total += weight;
    const rows = item.byModel.get(parsed.model);
    if (!rows) continue;
    const row = closestRow(rows, wanted);
    used += weight;
    sum += weight * ((row.score - item.center) / item.scale + adjust(rowEffort(row)));
  }
  // 전반적인 능력은 모델마다 가장 좋은 기록으로 구했으므로 높은 강도 기준이다.
  const quality = (sum + GENERAL_WEIGHT * (general + adjust("xhigh"))) / (used + GENERAL_WEIGHT);
  const base = index.cost.get(parsed.model);
  const costScore = base === undefined || !index.costRange ? null : Math.min(1, Math.max(0, 1 - (base + index.effortCost.get(wanted)! - index.costRange[0]) / (index.costRange[1] - index.costRange[0])));
  return { quality, coverage: total ? used / total : 0, costScore };
}

// 이 모델이 실제로 쓰는 한도만 남긴다. agy는 Gemini와 Claude·GPT 한도가 따로고, Claude에는 특정 모델 전용 한도가 있다.
function relevantWindows(provider: Provider, cliModel: string | null, windows: UsageWindow[]): UsageWindow[] {
  const model = (cliModel ?? "").toLowerCase();
  return windows.filter((window) => {
    const id = window.id.toLowerCase();
    if (provider === "antigravity" && model) return model.startsWith("gemini") ? !id.startsWith("3p") : !id.startsWith("gemini");
    const family = id.match(/opus|sonnet|haiku|fable/)?.[0];
    return !family || !model || model.includes(family);
  });
}

function windowHours(id: string): number {
  if (/5h|five_hour|session/.test(id)) return 5;
  if (/month/.test(id)) return 720;
  return /daily|day/.test(id) ? 24 : 168;
}

export interface QuotaRating { score: number; blocked: Message | null; reason: Message }

// 계정 한도를 평가한다. 남은 양이 많고, 초기화 전에 다 못 쓸 만큼 남았을수록 높다.
export function rateQuota(provider: Provider, cliModel: string | null, account: RoutingAccount, reservePercent: number, now: number): QuotaRating {
  if (!account.available) return { score: 0, blocked: phrase("로그인이 필요합니다"), reason: "" };
  const windows = relevantWindows(provider, cliModel, account.windows).flatMap((window) => {
    const reset = window.resetAt ? Date.parse(window.resetAt) : NaN;
    const hours = windowHours(window.id.toLowerCase());
    // 초기화 시각이 지났으면 새 한도로 본다.
    const remaining = reset <= now ? 100 : window.remainingPercent ?? (window.usedPercent === null ? null : 100 - window.usedPercent);
    return remaining === null ? [] : [{ label: window.label, hours, remaining, left: reset > now ? (reset - now) / HOUR_MS : hours }];
  });
  if (!windows.length) return { score: 0.4, blocked: null, reason: phrase("한도 정보 없음") };
  const empty = windows.find((window) => window.remaining < Math.max(1, reservePercent));
  if (empty) return { score: 0, blocked: phrase("{name} 한도가 {percent}% 남았습니다", { name: { text: empty.label }, percent: Math.round(empty.remaining) }), reason: "" };
  const main = windows.reduce((left, right) => right.hours > left.hours ? right : left);
  const timeLeft = Math.min(100, main.left / main.hours * 100);
  const surplus = Math.max(-100, Math.min(100, main.remaining - timeLeft));
  const left = main.left >= 48 ? phrase("{count}일", { count: Math.round(main.left / 24) }) : phrase("{count}시간", { count: Math.max(1, Math.round(main.left)) });
  return { score: 0.4 * main.remaining / 100 + 0.6 * (surplus + 100) / 200, blocked: null, reason: phrase("한도 {percent}% 남음, {time} 뒤 초기화", { percent: Math.round(main.remaining), time: left }) };
}

// 지금 쓸 수 있는 여유로 컴퓨터를 평가한다. 할 수 없는 컴퓨터는 이유를 돌려준다.
export function rateMachine(machine: MachineCapacity, work: WorkRequest): { score: number; blocked: Message | null } {
  if (work.os && machine.os !== work.os) return { score: 0, blocked: phrase("필요한 운영체제가 아닙니다") };
  if (work.gpu && !machine.gpu) return { score: 0, blocked: phrase("GPU가 없습니다") };
  if (work.docker && machine.docker !== "ready") return { score: 0, blocked: machine.docker ? DOCKER_LABELS[machine.docker] : phrase("도커를 쓸 수 있는지 알 수 없습니다. WAM 업데이트가 필요합니다") };
  const usage = machine.cpuUsage ?? 0;
  if (machine.availableMemory < (work.heavy ? 1.5 : 0.6) * GIB) return { score: 0, blocked: phrase("남은 메모리가 부족합니다") };
  if (machine.diskFree !== null && machine.diskFree < (work.heavy ? 5 : 1) * GIB) return { score: 0, blocked: phrase("남은 디스크가 부족합니다") };
  if (usage > (work.heavy ? 0.85 : 0.97)) return { score: 0, blocked: phrase("CPU를 거의 다 쓰고 있습니다") };
  const cpu = Math.min(1, machine.cpuCores * (1 - usage) / 8);
  const memory = Math.min(1, machine.availableMemory / (16 * GIB));
  // 이미 일하는 채팅은 CPU 순간값에 안 보일 수 있어 따로 뺀다.
  return { score: Math.max(0, 0.6 * cpu + 0.4 * memory - 0.05 * machine.busyChats), blocked: null };
}

// 한 컴퓨터에서 나눈 작업을 동시에 몇 개까지 할지 정한다. 사양과 지금 남은 메모리로 계산한다(#170).
export function taskLimit(machine: MachineCapacity, running: number): number {
  return Math.max(1, Math.min(8, Math.ceil(machine.cpuCores), running + Math.floor(machine.availableMemory / (0.9 * GIB))));
}
// 빌드·전체 테스트처럼 무거운 작업은 코어 4개마다 하나씩만 함께 한다.
export function heavyTaskLimit(machine: MachineCapacity): number { return Math.max(1, Math.floor(machine.cpuCores / 4)); }

export const FIXED_MODEL_REASON = phrase("직접 지정한 모델");

interface Candidate { computer: RoutingComputer; provider: RoutingProvider; account: RoutingAccount; model: RoutingModel | null; effort: string | null; rating: ModelRating | null; quota: QuotaRating; hardware: number }

export interface RoutingInput {
  work: WorkRequest; computers: RoutingComputer[]; settings: RoutingSettings; benchmarks: BenchmarkIndex; now: number;
  // 사용자가 정한 값. 있으면 그 안에서만 고른다.
  fixed?: { provider?: Provider; model?: string; effort?: string | null; account?: string };
  // 계정마다 지금 맡겨 둔 작업 수. 한도 값이 갱신되기 전에 한 계정으로 몰리는 것을 막는다.
  assigned?: Map<string, number>;
}

export function accountIdentity(computerId: string | null, provider: Provider, account: { id: number; key: string | null }): string {
  return account.key ? `${provider}:${account.key}` : `${computerId ?? "local"}:${provider}:${account.id}`;
}

// 모델 하나에 대해 평가할 추론 강도 목록. 이름에 강도가 붙은 모델은 그대로 하나만 쓴다.
function effortsOf(provider: RoutingProvider, model: RoutingModel, difficulty: Difficulty): Array<string | null> {
  if (normalizeModel(model.cliModel).effort || !provider.efforts.length) return [null];
  // 최고 강도는 사용량이 크게 늘어 어려운 작업에서도 자동으로는 쓰지 않는다.
  const allowed = difficulty === "easy" ? ["low", "medium"] : difficulty === "medium" ? ["medium", "high"] : ["high", "xhigh"];
  const efforts = provider.efforts.filter((effort) => allowed.includes(normalizeEffort(effort) ?? ""));
  return efforts.length ? efforts : [null];
}

// 이름에서 버전 숫자를 떼어 같은 계열인지 비교할 수 있게 한다. 예: gpt-6.3-astra → gpt-astra, [6, 3]
function modelFamily(cliModel: string): { family: string; version: number[] } {
  const parts = normalizeModel(cliModel).model.split("-");
  const numeric = (part: string): boolean => /^\d+(?:\.\d+)*$/.test(part);
  return { family: parts.filter((part) => !numeric(part)).join("-"), version: parts.filter(numeric).flatMap((part) => part.split(".").map(Number)) };
}

// 자동으로는 같은 계열의 최신 버전만 고른다. 옛 버전은 사용자가 직접 정한 경우에만 쓴다.
export function latestModels(models: RoutingModel[]): RoutingModel[] {
  const compare = (left: number[], right: number[]): number => { for (let index = 0; index < Math.max(left.length, right.length); index += 1) { const gap = (left[index] ?? 0) - (right[index] ?? 0); if (gap) return gap; } return 0; };
  const parsed = models.map((model) => ({ model, ...modelFamily(model.cliModel) }));
  return parsed.filter((item) => parsed.every((other) => other.family !== item.family || compare(item.version, other.version) >= 0))
    // "기본값"처럼 같은 모델을 가리키는 항목이 겹치면 이름이 분명한 쪽만 남긴다.
    .filter((item) => item.model.id !== "default" || !parsed.some((other) => other !== item && other.model.cliModel === item.model.cliModel)).map((item) => item.model);
}

function sameModel(model: RoutingModel, wanted: string): boolean { return model.id === wanted || model.cliModel === wanted; }

// 컴퓨터·모델·계정을 고른다. 고를 수 없으면 컴퓨터마다 이유를 모아 알린다.
export function chooseRoute(input: RoutingInput): { choice: RoutingChoice | null; problems: string[]; problemTexts: Message[] } {
  const { work, settings, benchmarks, now } = input;
  const rule = input.fixed?.model || input.fixed?.provider ? undefined : settings.rules[ruleKey(work.kind, work.difficulty)];
  const found = new Map<string, Message>();
  const problem = (...parts: Message[]): void => { const text = joinTexts(parts, ": "); found.set(plainText(text), text); };
  // 여러 컴퓨터에 같은 계정이 있으면 가장 적게 남은 값으로 맞춘다. 오래된 값이 더 많이 남은 것처럼 보이기 때문이다.
  const accounts = new Map<string, RoutingAccount>();
  const remainingOf = (account: RoutingAccount): number => Math.min(...account.windows.map((window) => window.resetAt && Date.parse(window.resetAt) <= now ? 100 : window.remainingPercent ?? 100), 101);
  for (const computer of input.computers) for (const provider of computer.providers) for (const account of provider.accounts) {
    const key = accountIdentity(computer.id, provider.provider, account); const known = accounts.get(key);
    if (account.windows.length && (!known || remainingOf(account) < remainingOf(known))) accounts.set(key, account);
  }

  const collect = (wanted: RoutingInput["fixed"]): Candidate[] => input.computers.flatMap((computer) => {
    if (computer.problem) { problem(computer.name, computer.problem); return []; }
    const hardware = rateMachine(computer.machine, work);
    if (hardware.blocked) { problem(computer.name, hardware.blocked); return []; }
    return computer.providers.filter((provider) => !wanted?.provider || provider.provider === wanted.provider).flatMap((provider) => provider.accounts.filter((account) => !wanted?.account || account.label.toLowerCase() === wanted.account.toLowerCase()).flatMap((account) => {
      const key = accountIdentity(computer.id, provider.provider, account);
      const current = { ...account, windows: accounts.get(key)?.windows ?? account.windows };
      const models: Array<RoutingModel | null> = wanted?.model ? provider.models.filter((model) => sameModel(model, wanted.model!)).slice(0, 1) : provider.models.length ? latestModels(provider.models) : [null];
      if (wanted?.model && !models.length) problem(computer.name, phrase("{model} 모델이 없습니다", { model: wanted.model }));
      return models.flatMap((model) => {
        const quota = rateQuota(provider.provider, model?.cliModel ?? null, current, settings.reservePercent, now);
        if (quota.blocked) { problem(joinTexts([computer.name, provider.label, account.label]), quota.blocked); return []; }
        const assigned = input.assigned?.get(key) ?? 0;
        const efforts = wanted?.effort !== undefined || !model ? [wanted?.effort ?? null] : effortsOf(provider, model, work.difficulty);
        return efforts.map((effort): Candidate => ({ computer, provider, account, model, effort, quota: { ...quota, score: quota.score - 0.08 * assigned }, hardware: hardware.score, rating: model ? rateModel(benchmarks, work.kind, model.cliModel, effort) : null }));
      });
    }));
  });

  let candidates = collect(rule ? { ...input.fixed, ...rule } : input.fixed);
  let ruled = Boolean(rule);
  if (rule && !candidates.length) { candidates = collect(input.fixed); ruled = false; }
  const problems = [...found.keys()]; const problemTexts = [...found.values()];
  if (!candidates.length) return { choice: null, problems, problemTexts };

  // 무거운 작업은 컴퓨터를 먼저 고르고, 비슷한 컴퓨터끼리만 한도로 견준다.
  let computerReason: string | null = null;
  const byHardware = settings.computer === "power" || (settings.computer === "auto" && work.heavy);
  if (byHardware) {
    const best = Math.max(...candidates.map((item) => item.hardware));
    candidates = candidates.filter((item) => item.hardware >= best - SIMILAR_HARDWARE);
    computerReason = phrase("지금 여유가 큰 컴퓨터");
  } else if (new Set(input.computers.map((item) => item.id)).size > 1) computerReason = settings.computer === "quota" ? phrase("설정대로 한도가 넉넉한 곳") : phrase("사양을 타지 않는 작업이라 한도로 고름");

  const rated = candidates.filter((item) => item.rating);
  const choosingModel = !ruled && !input.fixed?.model;
  let margin = 0; let best = 0;
  if (choosingModel && rated.length) {
    best = Math.max(...rated.map((item) => item.rating!.quality));
    margin = QUALITY_MARGIN[work.difficulty][settings.preference];
    // 점수를 모르는 모델은 추측해 고르지 않는다.
    candidates = rated.filter((item) => item.rating!.quality >= best - margin);
  } else if (choosingModel) candidates = candidates.map((item) => ({ ...item, model: null, effort: null })).filter((item, index, all) => all.findIndex((other) => other.computer === item.computer && other.provider === item.provider && other.account === item.account) === index);

  const factors = PREFERENCE_FACTORS[settings.preference];
  const weights = { quality: WEIGHTS[work.difficulty].quality * factors.quality, cost: WEIGHTS[work.difficulty].cost * factors.cost, quota: WEIGHTS[work.difficulty].quota };
  // 남은 후보끼리 비용을 견준다. 차이가 아주 작을 때 과장하지 않게 폭의 아래쪽을 막는다.
  const costs = candidates.flatMap((item) => item.rating?.costScore ?? []);
  const cheapest = Math.max(0, ...costs); const costSpread = Math.max(0.3, cheapest - Math.min(cheapest, ...costs));
  const costOf = (item: Candidate): number => item.rating?.costScore == null ? 0.3 : 1 - (cheapest - item.rating.costScore) / costSpread;
  const score = (item: Candidate): number => {
    const quality = item.rating && margin ? 1 - (best - item.rating.quality) / margin : 0;
    return weights.quality * quality + weights.cost * costOf(item) + weights.quota * item.quota.score
      // 거의 같으면 파일이 이미 있는 이 컴퓨터에서 한다.
      + (item.computer.id === null ? 0.03 : 0) + (byHardware ? 0.1 * item.hardware : 0);
  };
  const chosen = candidates.reduce((left, right) => score(right) > score(left) ? right : left);
  const kind = { text: WORK_KINDS.find((item) => item.id === work.kind)!.label };
  const difficulty = { text: DIFFICULTIES.find((item) => item.id === work.difficulty)!.label };
  const modelReason: Message = ruled ? phrase("설정에서 정한 모델({kind}·{difficulty})", { kind, difficulty })
    : input.fixed?.model ? FIXED_MODEL_REASON
      : chosen.model ? chosen.rating!.coverage < 0.5 ? phrase("{kind}·{difficulty} 벤치마크로 고름(이 종류의 시험 기록이 적어 전반적인 성능으로 판단)", { kind, difficulty }) : phrase("{kind}·{difficulty} 벤치마크로 고름", { kind, difficulty }) : phrase("벤치마크 자료가 없어 기본 모델 사용");
  const reasonTexts = [...(computerReason ? [computerReason] : []), modelReason, ...(rule && !ruled ? [phrase("설정한 모델을 지금 쓸 수 없어 자동으로 고름")] : []), chosen.quota.reason];
  return {
    choice: {
      computerId: chosen.computer.id, computerName: chosen.computer.name, provider: chosen.provider.provider, providerLabel: chosen.provider.label,
      accountId: chosen.account.id, accountLabel: chosen.account.label, model: chosen.model?.id ?? null, modelLabel: chosen.model?.label ?? phrase("기본 모델"),
      effort: chosen.effort ?? null, reasons: reasonTexts.map(plainText), reasonTexts,
    },
    problems, problemTexts,
  };
}
