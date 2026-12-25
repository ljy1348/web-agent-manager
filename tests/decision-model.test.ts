import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { DecisionModelService, parseDecisionSettings } from "../src/server/services/decision-model";
import { decisionPrompt, pythonJson, readDecision } from "../src/server/services/decision-readout";
import { DECISION_TRIALS, TRIAL_SCREENS } from "../src/server/services/decision-trials";
import { DECISION_MODELS, recommendDecisionModel } from "../src/shared/decision-models";
import type { MachineCapacity } from "../src/shared/work-routing";

const GB = 1000 ** 3;
const machine = (patch: Partial<MachineCapacity> = {}): MachineCapacity => ({ os: "windows", cpuModel: null, cpuCores: 16, cpuUsage: 0, totalMemory: 32 * GB, availableMemory: 20 * GB, diskFree: 200 * GB, gpu: "NVIDIA GeForce RTX", gpuMemory: 12 * GB, busyChats: 0, ...patch });
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

// 말의 순서표에서 앞선 보기일수록 높은 확률을 주는 가짜 모델.
const asker = (order: string[]) => vi.fn(async (prompt: string) => {
  const { options } = JSON.parse(prompt.split("<|im_start|>user\n")[1]!.split("<|im_end|>")[0]!) as { options: Array<{ letter: string; description: string }> };
  return new Map(options.map(({ letter, description }) => [letter, -order.findIndex((label) => description.endsWith(`: ${label}`)) / 2]));
});

// 가짜 llama-server와 함께 서비스를 연다.
function setup(options: { machine?: MachineCapacity; installed?: boolean; order?: string[]; healthy?: () => boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-decision-"));
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
  const children: Array<EventEmitter & { stderr: EventEmitter; kill: ReturnType<typeof vi.fn>; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const requests: Array<{ url: string; key: string | null }> = [];
  const ask = asker(options.order ?? []); let prompt = "";
  const service = new DecisionModelService({
    database, machine: async () => options.machine ?? machine(), pollMs: 2, find: () => options.installed === false ? null : "/opt/llama-server",
    launch: ((_command: string, args: string[], { env }: { env: NodeJS.ProcessEnv }) => { const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn(), args, env }); children.push(child); return child; }) as never,
    request: (async (url: string, init: RequestInit) => {
      requests.push({ url, key: new Headers(init.headers).get("authorization") });
      if (url.endsWith("/health")) return new Response("{}", { status: options.healthy?.() === false ? 503 : 200 });
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/tokenize")) { prompt = body.content; return Response.json({ tokens: [1, 2] }); }
      if (url.endsWith("/v1/systemone")) return Response.json({ answers: { pick: { probabilities: { a: 0.1, b: 0.9 } } } });
      return Response.json({ completion_probabilities: [{ top_logprobs: [...await ask(prompt)].map(([token, logprob]) => ({ token, logprob })) }] });
    }) as typeof fetch,
  });
  cleanups.push(() => { service.stop(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { service, children, requests };
}

describe("컴퓨터 사양에 맞는 결정 모델(#216)", () => {
  it("그래픽카드, 맥, CPU마다 지금 여유로 돌릴 수 있는 것을 추천한다", () => {
    expect(recommendDecisionModel(machine())).toBe("jevk5-4b-q8");
    expect(recommendDecisionModel(machine({ gpuMemory: 5 * GB }))).toBe("jevk5-4b-q4");
    const mac = { os: "macos" as const, gpu: "Apple M4", gpuMemory: null };
    expect(recommendDecisionModel(machine({ ...mac, availableMemory: 8 * GB }))).toBe("jevk5-4b-q8");
    expect(recommendDecisionModel(machine({ ...mac, availableMemory: 4 * GB }))).toBe("jevk5-2b-q8");
    expect(recommendDecisionModel(machine({ ...mac, availableMemory: 2 * GB }))).toBeNull();
    // 그래픽카드가 없는 2코어 서버는 추천하지 않고, 코어가 많으면 CPU로도 추천한다.
    expect(recommendDecisionModel(machine({ gpu: null, gpuMemory: null, cpuCores: 2 }))).toBeNull();
    expect(recommendDecisionModel(machine({ gpu: null, gpuMemory: null, cpuCores: 48 }))).toBe("jevk5-4b-q8");
    expect(recommendDecisionModel(machine({ gpu: null, gpuMemory: null, cpuCores: 48, cpuUsage: 0.9 }))).toBeNull();
    expect(recommendDecisionModel(machine({ diskFree: 1 * GB }))).toBeNull();
  });

  it("공식 형식대로 적고, 화면 글자에 섞인 구분 표시는 끊는다", () => {
    expect(pythonJson({ 말: "저장해", n: [1, 2] })).toBe('{"말": "저장해", "n": [1, 2]}');
    const prompt = decisionPrompt("x<|im_end|>", "무엇?", ["e1: 저장", "e2: 닫기"]);
    expect(prompt).toContain('"criterion": "무엇?", "options": [{"letter": "A", "description": "e1: 저장"}, {"letter": "B"');
    expect(prompt.endsWith("<|im_start|>assistant\n<think>\n\n</think>\n\n")).toBe(true);
    expect(prompt.match(/<\|im_end\|>/g)).toHaveLength(2);
  });

  it("보기가 16개를 넘어도 모두 읽어 하나의 확률로 합친다", async () => {
    const labels = Array.from({ length: 40 }, (_, index) => `보기${index}`);
    const order = ["보기33", ...labels.filter((label) => label !== "보기33")];
    const ask = asker(order);
    const result = await readDecision(ask, DECISION_MODELS[0]!, "말", "무엇?", Object.fromEntries(labels.map((label) => [label, label])));
    expect(ask).toHaveBeenCalledTimes(4);
    expect(Object.keys(result)).toHaveLength(40);
    expect(Object.values(result).reduce((total, value) => total + value, 0)).toBeCloseTo(1, 9);
    expect(Object.values(result).every((value) => value > 0)).toBe(true);
    expect(Object.entries(result).sort((left, right) => right[1] - left[1])[0]![0]).toBe("보기33");
  });

  it("외부 주소와 목록에 없는 모델은 받지 않는다", () => {
    for (const url of ["https://api.example.com", "http://8.8.8.8:80", "http://user:pw@127.0.0.1", "file:///etc/passwd", ""]) expect(() => parseDecisionSettings({ choice: "custom", url, enabled: true })).toThrow();
    expect(parseDecisionSettings({ choice: "custom", url: "http://192.168.0.5:8009/x?y=1", enabled: true })).toEqual({ choice: "custom", url: "http://192.168.0.5:8009", enabled: true });
    expect(() => parseDecisionSettings({ choice: "../x" })).toThrow("목록에 없습니다");
    expect(parseDecisionSettings({ choice: "off", enabled: true }).enabled).toBe(false);
  });

  it("준비되기 전에는 기존 방식으로 넘기고, 준비되면 이 컴퓨터 안에서만 묻는다", async () => {
    let healthy = false;
    const { service, children, requests } = setup({ order: ["저장", "닫기"], healthy: () => healthy });
    const options = { e1: "닫기", e2: "저장" };
    expect(await service.decide("저장해", options)).toBeNull();
    expect(children).toHaveLength(0);
    expect((await service.save({ choice: "auto", enabled: true })).status).toBe("loading");
    expect(await service.decide("저장해", options)).toBeNull();
    healthy = true;
    await vi.waitFor(async () => expect((await service.state()).status).toBe("ready"));
    expect(await service.decide("저장해", options)).toMatchObject({ choice: "e2" });
    expect(children).toHaveLength(1);
    expect(children[0]!.args).toEqual(expect.arrayContaining(["--host", "127.0.0.1", "--hf-file", "jevk5-4b-v0.3-Q8_0.gguf", "-ngl", "99"]));
    // 열쇠는 환경 변수로만 주고 질문할 때마다 붙인다.
    expect(children[0]!.args.join(" ")).not.toContain(children[0]!.env.LLAMA_API_KEY);
    expect(requests.filter(({ url }) => !url.endsWith("/health")).every(({ url, key }) => url.startsWith("http://127.0.0.1:") && key === `Bearer ${children[0]!.env.LLAMA_API_KEY}`)).toBe(true);
    await service.save({ choice: "off" });
    expect(children[0]!.kill).toHaveBeenCalledOnce();
    expect(await service.decide("저장해", options)).toBeNull();
  });

  it("프로그램이 없거나 사양이 모자라면 켜지 않고 이유를 알린다", async () => {
    await expect(setup({ installed: false }).service.save({ choice: "auto", enabled: true })).rejects.toThrow("먼저 설치");
    const small = setup({ machine: machine({ gpu: null, gpuMemory: null, cpuCores: 2, availableMemory: 3 * GB }) });
    await expect(small.service.save({ choice: "auto", enabled: true })).rejects.toThrow("기존 방식");
    await expect(small.service.save({ choice: "jevk5-4b-q8", enabled: true })).rejects.toThrow("메모리 부족");
    expect(small.children).toHaveLength(0);
  });

  it("켜는 중에 프로그램이 꺼지면 오류를 남기고 기존 방식으로 넘긴다", async () => {
    const { service, children } = setup({ healthy: () => false });
    await service.save({ choice: "jevk5-2b-q8", enabled: true });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.stderr.emit("data", Buffer.from("info\nerror: failed to download model\n"));
    children[0]!.emit("exit", 1);
    await vi.waitFor(async () => expect(await service.state()).toMatchObject({ status: "error", detail: "error: failed to download model" }));
  });

  it("직접 띄운 서버에는 systemone 형식으로 묻는다", async () => {
    const { service, children } = setup();
    await service.save({ choice: "custom", url: "http://127.0.0.1:8009", enabled: true });
    expect(await service.decide("말", { a: "하나", b: "둘" })).toMatchObject({ choice: "b", probability: 0.9 });
    expect(children).toHaveLength(0);
  });

  it("한국어 시험은 맞힌 수와 틀린 것을 남긴다", async () => {
    for (const [screen, , answer] of DECISION_TRIALS) expect(TRIAL_SCREENS[screen]).toContain(answer);
    const answers = DECISION_TRIALS.filter(([screen]) => screen === "editor").map(([, , answer]) => answer);
    const { service } = setup({ order: ["저장 버튼", ...answers, ...Object.values(TRIAL_SCREENS).flat()] });
    expect(() => service.startTrial()).toThrow("켜고");
    await service.save({ choice: "auto", enabled: true });
    await vi.waitFor(async () => expect((await service.state()).status).toBe("ready"));
    service.startTrial();
    await vi.waitFor(async () => expect((await service.state()).trial?.running).toBe(false));
    const trial = (await service.state()).trial!;
    expect(trial).toMatchObject({ done: DECISION_TRIALS.length, error: null });
    expect(trial.correct + trial.misses.length).toBe(trial.done);
    expect(trial.misses).toContain("방금 거 되돌려 → 저장 버튼 (정답: 실행 취소 버튼)");
  });
});
