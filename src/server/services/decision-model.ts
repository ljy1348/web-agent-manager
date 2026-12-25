import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import type { AppDatabase } from "../core/database";
import { DEFAULT_TRUSTED_NETWORKS, isTrustedNetworkAddress } from "../core/network";
import { resolveExecutableCommand } from "../core/windows-command";
import {
  DECISION_MODELS, DEFAULT_DECISION_SETTINGS, fitDecisionModel, recommendDecisionModel,
  type DecisionModel, type DecisionModelFit, type DecisionSettings,
} from "../../shared/decision-models";
import type { MachineCapacity } from "../../shared/work-routing";
import { findExecutable } from "./agent-integration";
import { readDecision } from "./decision-readout";
import { DECISION_TRIALS, TRIAL_SCREENS } from "./decision-trials";

const IDLE_MS = 15 * 60_000;
const REQUEST_MS = 20_000;
const TRIAL_MS = 60_000;
const PICK = "Which on-screen control should be activated to do what the user just said?";

export interface DecisionTrial { running: boolean; done: number; total: number; correct: number; medianMs: number | null; misses: string[]; error: string | null }
export interface DecisionState {
  settings: DecisionSettings; machine: MachineCapacity; models: DecisionModelFit[]; recommended: string | null;
  // 실행 프로그램(llama-server)이 있는지와, 없을 때 설치하는 명령.
  runtime: boolean; install: string;
  status: "off" | "loading" | "ready" | "error"; active: string | null; detail: string; trial: DecisionTrial | null;
}
export interface Decision { choice: string; probability: number; ms: number }
interface Running { id: string; child: ChildProcess; url: string; key: string; ready: boolean; tail: string }
interface Dependencies {
  database: AppDatabase; machine: () => Promise<MachineCapacity>;
  find?: (command: string) => string | null; launch?: typeof spawn; request?: typeof fetch; pollMs?: number;
}

// 직접 띄운 서버는 이 컴퓨터나 내부망의 IP 주소만 받는다. 화면에 있는 글자가 밖으로 나가지 않게 한다.
export function parseDecisionSettings(value: unknown): DecisionSettings {
  const input = (value ?? {}) as Record<string, unknown>;
  const choice = String(input.choice ?? "auto");
  if (!["auto", "off", "custom"].includes(choice) && !DECISION_MODELS.some((model) => model.id === choice)) throw new Error("고른 모델이 목록에 없습니다.");
  let url = "";
  if (choice === "custom") {
    let parsed: URL;
    try { parsed = new URL(String(input.url ?? "").trim()); } catch { throw new Error("주소를 http://127.0.0.1:8009처럼 적으세요."); }
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || !(host === "localhost" || isTrustedNetworkAddress(host, DEFAULT_TRUSTED_NETWORKS))) throw new Error("이 컴퓨터나 내부망의 IP 주소만 쓸 수 있습니다.");
    url = parsed.origin;
  }
  return { choice, url, enabled: input.enabled === true && choice !== "off" };
}

// 비어 있는 포트를 하나 받는다.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)); });
  });
}

// 이 컴퓨터에서 결정 모델을 켜고 끄고 묻는다(#216). 쓸 수 없으면 null을 돌려주고, 부르는 쪽이 기존 방식으로 처리한다.
export class DecisionModelService {
  private running: Running | null = null;
  private starting: Promise<void> | null = null;
  private problem = "";
  private trial: DecisionTrial | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly dependencies: Dependencies) {}

  settings(): DecisionSettings {
    const row = this.dependencies.database.prepare("SELECT settings_json FROM decision_model_settings WHERE id = 1").get() as { settings_json: string } | undefined;
    try { return row ? parseDecisionSettings(JSON.parse(row.settings_json)) : DEFAULT_DECISION_SETTINGS; } catch { return DEFAULT_DECISION_SETTINGS; }
  }

  // 고른 것을 저장하고 켜거나 끈다. 켜면 처음 한 번 모델을 내려받는다.
  async save(value: unknown): Promise<DecisionState> {
    const settings = parseDecisionSettings(value);
    if (this.trial?.running) throw new Error("시험이 끝난 뒤에 바꾸세요.");
    if (settings.enabled && settings.choice !== "custom") {
      const machine = await this.dependencies.machine();
      const model = this.resolve(settings, machine);
      if (!model) throw new Error("지금 이 컴퓨터에는 빠르게 돌릴 수 있는 모델이 없습니다. 기존 방식으로 처리합니다.");
      if (model.id !== this.running?.id && fitDecisionModel(model, machine).fit === "impossible") throw new Error(`${model.label}: ${fitDecisionModel(model, machine).reason}`);
      if (!this.find()) throw new Error("llama.cpp를 먼저 설치하세요.");
    }
    this.dependencies.database.prepare("INSERT INTO decision_model_settings(id, settings_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = CURRENT_TIMESTAMP").run(JSON.stringify(settings));
    this.trial = null; this.problem = "";
    if (!settings.enabled || settings.choice === "custom") this.stop();
    if (settings.enabled) this.warm();
    return this.state();
  }

  async state(): Promise<DecisionState> {
    const settings = this.settings();
    const machine = await this.dependencies.machine();
    const custom = settings.enabled && settings.choice === "custom";
    return {
      settings, machine, models: DECISION_MODELS.map((model) => fitDecisionModel(model, machine)),
      // 켜 둔 모델이 쓰는 메모리 때문에 추천이 바뀌어 보이지 않게 한다.
      recommended: settings.choice === "auto" && this.running ? this.running.id : recommendDecisionModel(machine),
      runtime: Boolean(this.find()), install: machine.os === "macos" ? "brew install llama.cpp" : machine.os === "windows" ? "winget install llama.cpp" : "https://github.com/ggml-org/llama.cpp/blob/master/docs/install.md",
      status: custom || this.running?.ready ? "ready" : this.starting ? "loading" : this.problem ? "error" : "off",
      active: custom ? "custom" : this.running?.id ?? null, detail: this.problem, trial: this.trial,
    };
  }

  // 사용자가 한 말에 맞는 것을 보기에서 고른다. 꺼져 있거나 준비 중이면 null이다.
  async decide(said: string, options: Record<string, string>, context?: unknown): Promise<Decision | null> {
    const settings = this.settings();
    if (!settings.enabled || Object.keys(options).length < 2) return null;
    const evidence = context === undefined ? { said } : { said, context };
    const startedAt = performance.now();
    try {
      let probabilities: Record<string, number>;
      if (settings.choice === "custom") probabilities = await this.askCustom(settings.url, evidence, options);
      else {
        if (!this.running?.ready) { this.warm(); return null; }
        const { id, url, key } = this.running;
        this.touch();
        probabilities = await readDecision((prompt) => this.askLlama(url, key, prompt), DECISION_MODELS.find((model) => model.id === id)!, evidence, PICK, options);
      }
      const [choice, probability] = Object.entries(probabilities).sort((left, right) => right[1] - left[1])[0]!;
      return Number.isFinite(probability) && choice in options ? { choice, probability, ms: performance.now() - startedAt } : null;
    } catch (error) { this.problem = error instanceof Error ? error.message.slice(0, 300) : "결정 모델이 답하지 않았습니다."; return null; }
  }

  // 한국어 명령 묶음으로 얼마나 맞히고 얼마나 걸리는지 잰다. 느린 컴퓨터에서도 1분 안에 멈춘다.
  startTrial(): void {
    if (this.trial?.running) return;
    const settings = this.settings();
    if (!settings.enabled || (settings.choice !== "custom" && !this.running?.ready)) throw new Error("모델을 켜고 준비된 뒤에 시험하세요.");
    const trial: DecisionTrial = { running: true, done: 0, total: DECISION_TRIALS.length, correct: 0, medianMs: null, misses: [], error: null };
    this.trial = trial;
    void (async () => {
      const times: number[] = []; const until = Date.now() + TRIAL_MS;
      for (const [screen, said, answer] of DECISION_TRIALS) {
        if (Date.now() > until) break;
        const labels = TRIAL_SCREENS[screen];
        const decision = await this.decide(said, Object.fromEntries(labels.map((label, index) => [`e${index + 1}`, label])));
        if (!decision) { trial.error = this.problem || "모델이 답하지 않아 멈췄습니다."; break; }
        const picked = labels[Number(decision.choice.slice(1)) - 1]!;
        trial.done += 1; times.push(decision.ms);
        if (picked === answer) trial.correct += 1; else trial.misses.push(`${said} → ${picked} (정답: ${answer})`);
        trial.medianMs = Math.round([...times].sort((left, right) => left - right)[Math.floor(times.length / 2)]!);
      }
      trial.running = false;
    })();
  }

  // 직접 띄운 프로그램만 끈다.
  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const child = this.running?.child;
    this.running = null; this.starting = null;
    child?.kill();
  }

  private find(): string | null { return (this.dependencies.find ?? findExecutable)("llama-server"); }

  private resolve(settings: DecisionSettings, machine: MachineCapacity): DecisionModel | null {
    const id = settings.choice !== "auto" ? settings.choice : this.running?.id ?? recommendDecisionModel(machine);
    return DECISION_MODELS.find((model) => model.id === id) ?? null;
  }

  // 오래 쓰지 않으면 메모리에서 내린다. 다음에 쓸 때 다시 켠다.
  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => { if (this.trial?.running) this.touch(); else this.stop(); }, IDLE_MS);
    this.idle.unref();
  }

  // 뒤에서 켠다. 이미 켜는 중이면 그대로 둔다.
  private warm(): void {
    if (this.starting || this.settings().choice === "custom") return;
    const attempt: Promise<void> = this.launch().catch((error: unknown) => { if (this.starting === attempt) this.problem = error instanceof Error ? error.message : String(error); })
      .finally(() => { if (this.starting === attempt) this.starting = null; });
    this.starting = attempt;
  }

  private async launch(): Promise<void> {
    const machine = await this.dependencies.machine();
    const model = this.resolve(this.settings(), machine);
    if (this.running && this.running.id === model?.id && this.running.ready) return;
    if (this.running) { const { child } = this.running; this.running = null; child.kill(); }
    if (!model) throw new Error("지금은 빠르게 돌릴 수 있는 모델이 없어 기존 방식으로 처리합니다.");
    const port = await freePort();
    const key = randomBytes(24).toString("hex");
    const { gpu } = fitDecisionModel(model, machine);
    const command = resolveExecutableCommand("llama-server", [
      "--hf-repo", model.repo, "--hf-file", model.file, "--host", "127.0.0.1", "--port", String(port), "-c", "8192", "-ngl", gpu ? "99" : "0", "-t", String(Math.max(1, Math.floor(machine.cpuCores))),
    ], this.dependencies.find ?? findExecutable);
    // 열쇠는 명령줄에 보이지 않게 환경 변수로 준다.
    const child = (this.dependencies.launch ?? spawn)(command.command, command.args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: { ...process.env, LLAMA_API_KEY: key } });
    const running: Running = { id: model.id, child, url: `http://127.0.0.1:${port}`, key, ready: false, tail: "" };
    this.running = running;
    let ended = false;
    const finish = (message: string): void => {
      ended = true;
      if (this.running !== running) return;
      this.running = null; this.problem = message;
    };
    child.stderr?.on("data", (chunk: Buffer) => { running.tail = (running.tail + chunk.toString("utf8")).slice(-2_000); });
    child.once("error", () => finish("llama-server를 실행하지 못했습니다."));
    child.once("exit", () => finish(running.tail.split(/\r?\n/).filter((line) => /error|failed/i.test(line)).at(-1)?.slice(0, 300) || "모델 프로그램이 꺼졌습니다."));
    // 처음에는 모델을 내려받느라 오래 걸릴 수 있어 프로그램이 살아 있는 동안 기다린다.
    while (!ended && this.running === running) {
      try { if ((await this.fetch(`${running.url}/health`, { signal: AbortSignal.timeout(2_000) })).ok) { running.ready = true; this.problem = ""; this.touch(); return; } } catch { /* 아직 내려받거나 읽는 중이다. */ }
      await new Promise((resolve) => setTimeout(resolve, this.dependencies.pollMs ?? 1_000));
    }
  }

  private fetch(url: string, init: RequestInit): Promise<Response> { return (this.dependencies.request ?? fetch)(url, { redirect: "error", ...init }); }

  private async post(url: string, body: unknown, key?: string): Promise<any> {
    const response = await this.fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_MS) });
    if (!response.ok) throw new Error(`결정 모델이 ${response.status}로 답했습니다.`);
    return response.json();
  }

  // 글을 먼저 번호로 바꿔 보내야 대화 구분 표시가 한 덩어리로 읽힌다.
  private async askLlama(url: string, key: string, prompt: string): Promise<Map<string, number>> {
    const { tokens } = await this.post(`${url}/tokenize`, { content: prompt, add_special: false, parse_special: true }, key);
    const reply = await this.post(`${url}/completion`, { prompt: tokens, n_predict: 1, n_probs: 40, temperature: 0, cache_prompt: false }, key);
    return new Map((reply.completion_probabilities[0].top_logprobs as Array<{ token: string; logprob: number }>).map(({ token, logprob }) => [token, logprob]));
  }

  private async askCustom(url: string, evidence: unknown, options: Record<string, string>): Promise<Record<string, number>> {
    const reply = await this.post(`${url}/v1/systemone`, { state: evidence, questions: { pick: { type: "choice", instructions: PICK, criteria: options } } });
    const probabilities = reply?.answers?.pick?.probabilities;
    if (!probabilities || typeof probabilities !== "object" || !Object.keys(probabilities).length) throw new Error("이 주소의 답을 읽을 수 없습니다.");
    return probabilities as Record<string, number>;
  }
}
