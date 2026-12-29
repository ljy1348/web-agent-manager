import { isProvider } from "../../shared/providers";
import fs from "node:fs";
import os from "node:os";
import si from "systeminformation";
import type { AppDatabase } from "../core/database";
import type { ServerCapacity } from "../core/server-capacity";
import { localDockerState } from "./docker";
import type { ModelOptions, ProviderAdapter } from "../providers/provider";
import type { Provider, UsageWindow } from "../../shared/types";
import {
  accountIdentity, chooseRoute, DEFAULT_ROUTING_SETTINGS, DIFFICULTIES, indexBenchmarks, normalizeEffort, ruleKey, WORK_KINDS,
  type BenchmarkIndex, type Difficulty, type MachineCapacity, type RoutingChoice, type RoutingComputer, type RoutingProvider, type RoutingRule, type RoutingSettings, type WorkKind, type WorkRequest,
} from "../../shared/work-routing";
import type { AgentAccountService } from "./agent-accounts";
import type { FederationService } from "./federation";
import { BENCHMARK_ATTRIBUTION, type ModelBenchmarkService } from "./model-benchmarks";
import { disabledProviders } from "./provider-preferences";
import type { SystemMetricsService } from "./system-metrics";
import type { UsageMonitor } from "./usage-monitor";

const CAPACITY_TIMEOUT_MS = 10_000;

interface WorkRouterDependencies {
  database: AppDatabase;
  adapters: ProviderAdapter[];
  accounts: Pick<AgentAccountService, "list">;
  usage: Pick<UsageMonitor, "list" | "cachedModelOptions">;
  isAuthenticated: (provider: Provider, accountId: number) => boolean;
  metrics: Pick<SystemMetricsService, "snapshot">;
  capacity: () => ServerCapacity;
  federation: Pick<FederationService, "list" | "request">;
  benchmarks: Pick<ModelBenchmarkService, "get">;
  homeDir: string;
  now?: () => number;
}

export interface WorkRouteResult extends RoutingChoice { work: WorkRequest }

function parseWindows(detailsJson: string | null | undefined): UsageWindow[] {
  try { return (JSON.parse(detailsJson || "{}") as { windows?: UsageWindow[] }).windows ?? []; } catch { return []; }
}

// 도구나 API로 받은 작업 정보를 확인한다. 모르는 값은 추측하지 않고 가능한 값을 알려 준다.
export function parseWorkRequest(value: unknown): WorkRequest {
  const work = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const pick = <Item extends { id: string; label: string }>(list: readonly Item[], input: unknown, name: string): Item["id"] => {
    const found = list.find((item) => item.id === input);
    if (!found) throw new Error(`${name}는 ${list.map((item) => `${item.id}(${item.label})`).join(", ")} 가운데 하나여야 합니다.`);
    return found.id;
  };
  if (work.os !== undefined && !["macos", "windows", "linux"].includes(String(work.os))) throw new Error("운영체제는 macos, windows, linux 가운데 하나여야 합니다.");
  return {
    kind: pick(WORK_KINDS, work.kind, "작업 종류(kind)") as WorkKind, difficulty: pick(DIFFICULTIES, work.difficulty, "난이도(difficulty)") as Difficulty,
    heavy: work.load === "heavy" || work.heavy === true, ...(work.os ? { os: work.os as WorkRequest["os"] } : {}), ...(work.gpu === true ? { gpu: true } : {}), ...(work.docker === true ? { docker: true } : {}),
  };
}

// 저장할 설정을 확인하고 필요한 값만 남긴다.
export function parseRoutingSettings(value: unknown): RoutingSettings {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const reserve = Number(input.reservePercent ?? DEFAULT_ROUTING_SETTINGS.reservePercent);
  if (!["quality", "balanced", "saver"].includes(String(input.preference))) throw new Error("고르는 기준이 올바르지 않습니다.");
  const computer = String(input.computer ?? DEFAULT_ROUTING_SETTINGS.computer);
  if (!["auto", "power", "quota"].includes(computer)) throw new Error("컴퓨터를 고르는 기준이 올바르지 않습니다.");
  if (!Number.isFinite(reserve) || reserve < 0 || reserve > 90) throw new Error("남겨 둘 한도는 0~90% 사이여야 합니다.");
  const keys = new Set(WORK_KINDS.flatMap((kind) => DIFFICULTIES.map((difficulty) => ruleKey(kind.id, difficulty.id))));
  const rules: RoutingSettings["rules"] = {};
  for (const [key, raw] of Object.entries((input.rules ?? {}) as Record<string, RoutingRule | null>)) {
    if (!raw) continue;
    if (!keys.has(key) || !isProvider(raw.provider) || typeof raw.model !== "string" || !raw.model || raw.model.length > 80
      || (raw.effort !== null && raw.effort !== undefined && !/^[a-z][a-z-]{0,19}$/.test(raw.effort))) throw new Error("작업별 모델 설정이 올바르지 않습니다.");
    rules[key] = { provider: raw.provider, model: raw.model, effort: raw.effort ?? null };
  }
  return { preference: input.preference as RoutingSettings["preference"], computer: computer as RoutingSettings["computer"], reservePercent: Math.round(reserve), rules };
}

// 작업에 쓸 GPU 하나를 고른다. CPU 내장 그래픽이 목록에 먼저 나와도 외장 GPU를 앞세운다(#312).
export function pickGpu(controllers: Array<{ vendor: string; model: string; vram?: number | null }>): string | null {
  const rank = ({ vendor, model }: { vendor: string; model: string }): number => {
    if (/nvidia/i.test(`${vendor} ${model}`)) return 2;
    // 내장 라데온은 "AMD Radeon(TM) Graphics", "AMD Radeon 780M Graphics"처럼 나온다.
    return /radeon.*graphics/i.test(model) && !/\b(?:RX|Pro)\b/i.test(model) ? 0 : 1;
  };
  const [best] = controllers
    .filter((item) => /nvidia|amd|radeon|apple/i.test(`${item.vendor} ${item.model}`) && !/virtual|basic/i.test(item.model))
    .sort((left, right) => rank(right) - rank(left) || (right.vram ?? 0) - (left.vram ?? 0));
  return best ? best.model || best.vendor : null;
}

// 이 컴퓨터와 연결된 컴퓨터의 사양, 한도, 모델을 모아 맡길 곳을 고른다(#169).
export class WorkRouter {
  private readonly now: () => number;
  private gpu: Promise<string | null> | null = null;
  private index: { fetchedAt: string | null; value: BenchmarkIndex } | null = null;

  constructor(private readonly dependencies: WorkRouterDependencies) { this.now = dependencies.now ?? Date.now; }

  settings(): RoutingSettings {
    const row = this.dependencies.database.prepare("SELECT settings_json FROM work_routing_settings WHERE id = 1").get() as { settings_json: string } | undefined;
    try { return row ? parseRoutingSettings(JSON.parse(row.settings_json)) : DEFAULT_ROUTING_SETTINGS; } catch { return DEFAULT_ROUTING_SETTINGS; }
  }

  save(value: unknown): RoutingSettings {
    const settings = parseRoutingSettings(value);
    this.dependencies.database.prepare(`INSERT INTO work_routing_settings(id, settings_json) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = CURRENT_TIMESTAMP`).run(JSON.stringify(settings));
    return settings;
  }

  // 이 컴퓨터의 사양과 현재 여유, 쓸 수 있는 공급자·모델·계정 한도.
  async describe(): Promise<Omit<RoutingComputer, "id" | "name">> {
    const { database, adapters, accounts, usage, isAuthenticated } = this.dependencies;
    const disabled = disabledProviders(database);
    const records = usage.list();
    const providers = adapters.filter((adapter) => !disabled.has(adapter.id)).map((adapter): RoutingProvider => {
      const options: ModelOptions | null = usage.cachedModelOptions(adapter.id);
      return {
        provider: adapter.id, label: adapter.displayLabel, efforts: (options?.efforts ?? []).map((item) => item.id),
        models: (options?.models ?? []).map((item) => ({ id: item.id, cliModel: item.resolvedModelId ?? item.id, label: item.label })),
        accounts: accounts.list(adapter.id).map((account) => {
          const record = records.find((item) => item.provider === adapter.id && item.account_id === account.id);
          return { id: account.id, label: account.label, key: record?.account_key ?? null, available: isAuthenticated(adapter.id, account.id), windows: parseWindows(record?.details_json) };
        }),
      };
    });
    return { machine: await this.machine(), providers };
  }

  private async machine(): Promise<MachineCapacity> {
    const capacity = this.dependencies.capacity();
    const latest = this.dependencies.metrics.snapshot().latest;
    // Linux는 컨테이너 할당량까지 보는 값을 쓴다. macOS는 여유 메모리가 실제보다 적게, Windows는 부하가 0으로 나와 상태 화면용으로 모은 값을 쓴다.
    const measured = process.platform === "linux" ? null : latest;
    let diskFree: number | null = null;
    try { const stat = fs.statfsSync(this.dependencies.homeDir); diskFree = stat.bavail * stat.bsize; } catch { /* 확인할 수 없으면 조건에서 뺀다. */ }
    this.gpu ??= si.graphics().then(({ controllers }) => pickGpu(controllers)).catch(() => null);
    return {
      os: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux", cpuModel: os.cpus()[0]?.model.trim() ?? null,
      cpuCores: capacity.cpuCores, cpuUsage: measured ? measured.cpuPercent / 100 : capacity.cpuUsage,
      totalMemory: os.totalmem(), availableMemory: measured ? measured.memory.available : capacity.availableMemory, diskFree, gpu: await this.gpu, docker: await localDockerState(),
      busyChats: (this.dependencies.database.prepare("SELECT COUNT(*) AS count FROM chats WHERE busy = 1").get() as { count: number }).count,
    };
  }

  // 연결된 컴퓨터까지 물어본다. 꺼져 있거나 옛 버전인 컴퓨터는 이유와 함께 뺀다.
  async computers(includeRemote: boolean, project?: unknown): Promise<{ computers: RoutingComputer[]; unavailable: Array<{ id: string; name: string; reason: string }> }> {
    const unavailable: Array<{ id: string; name: string; reason: string }> = [];
    const [own, ...remote] = await Promise.all([
      this.describe().then((value): RoutingComputer => ({ id: null, name: "이 컴퓨터", ...value })),
      ...(includeRemote ? this.dependencies.federation.list() : []).map(async (node): Promise<RoutingComputer | null> => {
        try {
          const reply = await this.dependencies.federation.request(node.id, "/agent-delegations/capacity", "POST", { project }, CAPACITY_TIMEOUT_MS);
          const value = JSON.parse(Buffer.from(reply.body).toString("utf8")) as Partial<RoutingComputer>;
          if (reply.status === 200 && value.machine && Array.isArray(value.providers)) return { id: node.id, name: node.name, machine: value.machine, providers: value.providers, problem: value.problem };
          unavailable.push({ id: node.id, name: node.name, reason: "WAM 업데이트가 필요합니다" });
        } catch (error) {
          unavailable.push({ id: node.id, name: node.name, reason: error instanceof SyntaxError ? "WAM 업데이트가 필요합니다" : "연결되지 않습니다" });
        }
        return null;
      }),
    ]);
    return { computers: [own, ...remote.filter((item): item is RoutingComputer => item !== null)], unavailable };
  }

  // 작업에 맞는 곳을 고른다. 고를 수 없으면 이유를 모두 알려 직접 정할 수 있게 한다.
  // limit은 컴퓨터마다 더 맡길 수 없는 이유를 돌려주고, avoid는 방금 한도가 끝난 계정을 모든 컴퓨터에서 뺀다(#170).
  async route(value: unknown, options: {
    includeRemote: boolean; computerId?: string; project?: unknown; provider?: Provider; model?: string; effort?: string; account?: string;
    limit?: (computer: RoutingComputer) => string | null; avoid?: Array<{ computerId: string | null; provider: Provider; accountId: number }>;
  }): Promise<WorkRouteResult> {
    const work = parseWorkRequest(value);
    if (options.effort && !options.model) throw new Error("추론 강도(effort)는 모델(model)과 함께 지정해야 합니다.");
    const [{ computers, unavailable }, benchmarks] = await Promise.all([this.computers(options.includeRemote || Boolean(options.computerId), options.project), this.benchmarks()]);
    for (const computer of computers) computer.problem ??= options.limit?.(computer) ?? null;
    const avoided = new Set((options.avoid ?? []).flatMap((item) => {
      const account = computers.find((computer) => computer.id === item.computerId)?.providers.find((provider) => provider.provider === item.provider)?.accounts.find((entry) => entry.id === item.accountId);
      return account ? [accountIdentity(item.computerId, item.provider, account)] : [];
    }));
    for (const computer of avoided.size ? computers : []) for (const provider of computer.providers) for (const account of provider.accounts) {
      if (avoided.has(accountIdentity(computer.id, provider.provider, account))) account.available = false;
    }
    const { choice, problems } = chooseRoute({
      work, benchmarks: benchmarks.index, settings: this.settings(), now: this.now(), assigned: this.assigned(computers),
      computers: options.computerId ? computers.filter((item) => item.id === options.computerId) : computers,
      fixed: { provider: options.provider, model: options.model, account: options.account, ...(options.effort ? { effort: options.effort } : {}) },
    });
    if (!choice) throw new Error(`조건에 맞는 곳이 없습니다. ${[...unavailable.map((item) => `${item.name}: ${item.reason}`), ...problems].slice(0, 8).join(" / ") || "로그인한 공급자가 없습니다."} 컴퓨터나 모델을 직접 정해 주세요.`);
    return { ...choice, work };
  }

  // 설정 화면에 보일 현재 기준과, 칸마다 지금 뽑힐 모델.
  async preview(): Promise<unknown> {
    const [{ computers, unavailable }, benchmarks] = await Promise.all([this.computers(true), this.benchmarks()]);
    const settings = this.settings();
    const automatic: Record<string, { providerLabel: string; modelLabel: string; effort: string | null } | null> = {};
    for (const kind of WORK_KINDS) for (const difficulty of DIFFICULTIES) {
      const { choice } = chooseRoute({ work: { kind: kind.id, difficulty: difficulty.id, heavy: false }, computers, settings: { ...settings, rules: {} }, benchmarks: benchmarks.index, now: this.now(), assigned: this.assigned(computers) });
      automatic[ruleKey(kind.id, difficulty.id)] = choice && { providerLabel: choice.providerLabel, modelLabel: choice.modelLabel, effort: normalizeEffort(choice.effort) };
    }
    return {
      settings, automatic, unavailable,
      computers: computers.map(({ id, name, machine }) => ({ id, name, machine })), providers: mergeProviders(computers),
      benchmarks: { fetchedAt: benchmarks.fetchedAt, error: benchmarks.error, source: BENCHMARK_ATTRIBUTION },
    };
  }

  private async benchmarks(): Promise<{ index: BenchmarkIndex; fetchedAt: string | null; error: string | null }> {
    const { data, error } = await this.dependencies.benchmarks.get();
    const fetchedAt = data?.fetchedAt ?? null;
    if (!this.index || this.index.fetchedAt !== fetchedAt) this.index = { fetchedAt, value: indexBenchmarks(data) };
    return { index: this.index.value, fetchedAt, error };
  }

  // 자동으로 골라 맡긴 뒤 아직 끝나지 않은 작업 수를 계정별로 센다.
  private assigned(computers: RoutingComputer[]): Map<string, number> {
    const counts = new Map<string, number>();
    const rows = this.dependencies.database.prepare(`
      SELECT route_json FROM delegations WHERE route_json IS NOT NULL AND completed_at IS NULL AND status != 'failed'
      UNION ALL SELECT route_json FROM remote_delegations WHERE route_json IS NOT NULL AND status IN ('pending', 'sent')
    `).all() as Array<{ route_json: string }>;
    for (const row of rows) {
      const route = JSON.parse(row.route_json) as RoutingChoice;
      const account = computers.find((item) => item.id === route.computerId)?.providers.find((item) => item.provider === route.provider)?.accounts.find((item) => item.id === route.accountId);
      if (!account) continue;
      const key = accountIdentity(route.computerId, route.provider, account);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }
}

// 설정 화면의 모델 목록. 컴퓨터마다 다를 수 있어 합쳐서 보여 준다.
function mergeProviders(computers: RoutingComputer[]): Array<{ provider: Provider; label: string; models: Array<{ id: string; label: string }>; efforts: string[] }> {
  const merged = new Map<Provider, { provider: Provider; label: string; models: Array<{ id: string; label: string }>; efforts: string[] }>();
  for (const item of computers.flatMap((computer) => computer.providers)) {
    const known = merged.get(item.provider) ?? { provider: item.provider, label: item.label, models: [], efforts: [] };
    for (const model of item.models) if (model.id !== "default" && !known.models.some((other) => other.id === model.id)) known.models.push({ id: model.id, label: model.label });
    known.efforts = [...new Set([...known.efforts, ...item.efforts])];
    merged.set(item.provider, known);
  }
  return [...merged.values()].filter((item) => item.models.length);
}
