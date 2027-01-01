import { describe, expect, it } from "vitest";
import { pickGpu } from "../src/server/services/work-router";
import {
  accountIdentity, chooseRoute, DEFAULT_ROUTING_SETTINGS, indexBenchmarks, latestModels, normalizeModel, rateModel,
  type BenchmarkRow, type MachineCapacity, type RoutingComputer, type RoutingInput, type RoutingProvider,
} from "../src/shared/work-routing";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const GIB = 1024 ** 3;
const row = (benchmark: string, model: string, score: number, effort: string | null = "high", cost: number | null = null): BenchmarkRow => ({ benchmark, model, effort, score, cost, released: "2026-11-01" });
const machine = (patch: Partial<MachineCapacity> = {}): MachineCapacity => ({ os: "linux", cpuModel: null, cpuCores: 4, cpuUsage: 0.1, totalMemory: 16 * GIB, availableMemory: 8 * GIB, diskFree: 100 * GIB, gpu: null, busyChats: 0, ...patch });
const weekly = (remaining: number, hoursLeft: number) => [{ id: "weekly", label: "주간", usedPercent: 100 - remaining, remainingPercent: remaining, resetAt: new Date(NOW + hoursLeft * 3_600_000).toISOString() }];
const account = (id: number, label: string, remaining = 60, hoursLeft = 84, key: string | null = null) => ({ id, label, key, available: true, windows: weekly(remaining, hoursLeft) });
const codex = (accounts = [account(1, "기본")]): RoutingProvider => ({
  provider: "codex", label: "Codex", efforts: ["low", "medium", "high", "extra-high"], accounts,
  models: [["gpt-6.3-astra", "Astra 6.3"], ["gpt-6-astra", "Astra 6"], ["gpt-6.1-terra", "Terra 6.1"], ["gpt-6-luna", "Luna 6"]].map(([id, label]) => ({ id, cliModel: id, label })),
});
const computer = (patch: Partial<RoutingComputer> = {}): RoutingComputer => ({ id: null, name: "이 컴퓨터", machine: machine(), providers: [codex()], ...patch });
// 새 모델은 어려운 새 시험만, 옛 모델은 쉬운 옛 시험까지 치른 상황.
const benchmarks = indexBenchmarks({ fetchedAt: "", rows: [
  row("cursorbench", "gpt-6.3-astra", 0.7, "high", 4), row("cursorbench", "gpt-6.1-terra", 0.6, "high", 1.2), row("cursorbench", "gpt-6-luna", 0.45, "high", 0.4), row("cursorbench", "gpt-6-astra", 0.62, "high", 5),
  row("frontiercode", "gpt-6-astra", 0.8), row("frontiercode", "gpt-6-luna", 0.6), row("frontiercode", "older", 0.4),
] });
const route = (patch: Partial<RoutingInput> = {}) => chooseRoute({ work: { kind: "implement", difficulty: "medium", heavy: false }, computers: [computer()], settings: DEFAULT_ROUTING_SETTINGS, benchmarks, now: NOW, ...patch });

describe("작업에 맞는 컴퓨터·모델·계정 고르기(#169)", () => {
  it("이름에서 날짜와 추론 강도를 떼고, 같은 계열은 최신 버전만 남긴다", () => {
    expect(normalizeModel("claude-haiku-4-5-20251001")).toEqual({ model: "claude-haiku-4-5", effort: null });
    expect(normalizeModel("gemini-4-neon-xhigh")).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    expect(latestModels(codex().models).map((item) => item.id)).toEqual(["gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna"]);
  });

  it("어려운 시험만 치른 최신 모델을 옛 모델보다 낮게 보지 않고, 점수가 없는 모델은 추측하지 않는다", () => {
    const quality = (model: string): number => rateModel(benchmarks, "implement", model, "high")!.quality;
    expect(quality("gpt-6.3-astra")).toBeGreaterThan(quality("gpt-6-astra"));
    expect(quality("gpt-6-astra")).toBeGreaterThan(quality("gpt-6-luna"));
    expect(rateModel(benchmarks, "implement", "unknown-1", "high")).toBeNull();
  });

  it("어려운 일에는 최고 모델을, 쉬운 일에는 싼 모델을 고른다", () => {
    expect(route({ work: { kind: "implement", difficulty: "hard", heavy: false } }).choice).toMatchObject({ model: "gpt-6.3-astra" });
    expect(route({ work: { kind: "implement", difficulty: "easy", heavy: false } }).choice!.model).not.toBe("gpt-6.3-astra");
  });

  it("설정에서 정한 모델을 쓰고, 쓸 수 없을 때만 자동으로 고른다", () => {
    const settings = { ...DEFAULT_ROUTING_SETTINGS, rules: { "implement:easy": { provider: "codex" as const, model: "gpt-6.1-terra", effort: "low" } } };
    const work = { kind: "implement" as const, difficulty: "easy" as const, heavy: false };
    const chosen = route({ settings, work }).choice!;
    expect(chosen).toMatchObject({ model: "gpt-6.1-terra", effort: "low" });
    expect(chosen.reasons).toContain("설정에서 정한 모델(코드 구현·쉬움)");
    settings.rules["implement:easy"].model = "gone";
    expect(route({ settings, work }).choice!.reasons).toContain("설정한 모델을 지금 쓸 수 없어 자동으로 고름");
  });

  it("사용자가 정한 모델과 계정은 설정보다 먼저 지킨다", () => {
    const settings = { ...DEFAULT_ROUTING_SETTINGS, rules: { "implement:medium": { provider: "codex" as const, model: "gpt-6.1-terra", effort: null } } };
    const computers = [computer({ providers: [codex([account(1, "기본", 95), account(2, "회사", 30)])] })];
    expect(route({ settings, computers, fixed: { model: "gpt-6-astra", account: "회사" } }).choice).toMatchObject({ model: "gpt-6-astra", accountId: 2 });
    expect(route({ settings, computers, fixed: { account: "회사" } }).choice).toMatchObject({ model: "gpt-6.1-terra", accountId: 2 });
    expect(route({ computers, fixed: { account: "없음" } }).choice).toBeNull();
  });

  it("많이 남았고 초기화가 가까운 계정부터 쓰고, 남겨 둘 한도보다 적은 계정은 쓰지 않는다", () => {
    const pick = (accounts: ReturnType<typeof account>[]) => route({ computers: [computer({ providers: [codex(accounts)] })] });
    expect(pick([account(1, "넉넉", 70, 160), account(2, "곧 초기화", 70, 10)]).choice!.accountId).toBe(2);
    expect(pick([account(1, "거의 씀", 5, 2), account(2, "보통", 40, 100)]).choice!.accountId).toBe(2);
    const none = pick([account(1, "거의 씀", 5, 2)]);
    expect(none.choice).toBeNull();
    expect(none.problems[0]).toContain("한도가 5% 남았습니다");
    // 초기화 시각이 지난 값은 새 한도로 본다.
    expect(pick([account(1, "지남", 0, -1)]).choice!.accountId).toBe(1);
  });

  it("여러 컴퓨터의 같은 계정은 더 적게 남은 값으로 보고, 맡겨 둔 작업이 있으면 다른 계정을 쓴다", () => {
    const remote = computer({ id: "pc", name: "PC", providers: [codex([account(9, "기본", 95, 84, "same")])] });
    const both = [computer({ providers: [codex([account(1, "기본", 5, 84, "same")])] }), remote];
    expect(route({ computers: both }).choice).toBeNull();
    const accounts = [account(1, "하나", 60), account(2, "둘", 58)];
    const local = [computer({ providers: [codex(accounts)] })];
    expect(route({ computers: local }).choice!.accountId).toBe(1);
    expect(route({ computers: local, assigned: new Map([[accountIdentity(null, "codex", accounts[0]), 1]]) }).choice!.accountId).toBe(2);
  });

  it("무거운 작업은 여유가 큰 컴퓨터로, 가벼운 작업은 한도가 넉넉한 곳으로 보낸다", () => {
    const computers = [
      computer({ machine: machine({ cpuCores: 2, cpuUsage: 0.6, availableMemory: 3 * GIB }), providers: [codex([account(1, "서버", 90, 20)])] }),
      computer({ id: "mac", name: "맥미니", machine: machine({ os: "macos", cpuCores: 10, availableMemory: 20 * GIB, gpu: "Apple M4", docker: "ready" }), providers: [codex([account(5, "맥", 40, 100)])] }),
    ];
    const choose = (work: object, computer: "auto" | "power" | "quota" = "auto") => route({ computers, settings: { ...DEFAULT_ROUTING_SETTINGS, computer }, work: { kind: "implement", difficulty: "medium", heavy: false, ...work } }).choice!.computerId;
    expect(choose({ heavy: true })).toBe("mac");
    expect(choose({})).toBeNull();
    expect(choose({}, "power")).toBe("mac");
    expect(choose({ heavy: true }, "quota")).toBeNull();
    expect(choose({ os: "macos" })).toBe("mac");
    expect(choose({ gpu: true })).toBe("mac");
    expect(choose({ docker: true })).toBe("mac");
  });

  it("맡길 수 없는 컴퓨터는 이유를 알리고, 점수를 받지 못했으면 기본 모델을 쓴다", () => {
    const blocked = route({ computers: [computer({ problem: "프로젝트가 없습니다" }), computer({ id: "low", name: "작은 PC", machine: machine({ availableMemory: 0.1 * GIB }) })] });
    expect(blocked.choice).toBeNull();
    expect(blocked.problems).toEqual(["이 컴퓨터: 프로젝트가 없습니다", "작은 PC: 남은 메모리가 부족합니다"]);
    expect(route({ benchmarks: indexBenchmarks(null) }).choice).toMatchObject({ model: null, effort: null, accountId: 1 });
  });
});

describe("컴퓨터의 GPU 고르기(#312)", () => {
  const nvidia = { vendor: "NVIDIA", model: "NVIDIA GeForce RTX 5070 Ti", vram: 16303 };
  const builtIn = { vendor: "Advanced Micro Devices, Inc.", model: "AMD Radeon(TM) Graphics", vram: 512 };
  const radeon = { vendor: "Advanced Micro Devices, Inc.", model: "AMD Radeon RX 9070 XT", vram: 4095 };

  it("내장 그래픽이 먼저 나와도 외장 GPU를 고르고, 하나뿐이면 그것을 쓴다", () => {
    expect(pickGpu([builtIn, nvidia])).toBe(nvidia.model);
    expect(pickGpu([nvidia, builtIn])).toBe(nvidia.model);
    // 내장 그래픽이 메모리를 더 많이 빌려 써도 외장을 앞세운다.
    expect(pickGpu([{ ...builtIn, model: "AMD Radeon 780M Graphics", vram: 16384 }, radeon])).toBe(radeon.model);
    expect(pickGpu([builtIn])).toBe(builtIn.model);
    expect(pickGpu([{ vendor: "Apple", model: "Apple M4", vram: null }])).toBe("Apple M4");
    expect(pickGpu([{ vendor: "Microsoft", model: "Microsoft Basic Display Adapter" }])).toBeNull();
  });
});
