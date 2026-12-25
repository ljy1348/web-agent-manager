import type { MachineCapacity } from "./work-routing";

// 화면에서 누를 곳을 고르는 결정 모델과, 컴퓨터 사양에 맞는 것을 고르는 규칙(#216).
// JevK5(Apache-2.0, https://github.com/allebee/jevk5)를 llama.cpp의 llama-server로 돌린다. 보정값은 파일마다 다르며 모델 카드의 값이다.

const JEVK5 = "alibiserikbay/JevK5-GGUF";
// JevK5의 바탕 모델. 고르는 연습은 하지 않았지만 201개 언어로 학습해(모델 카드) 한국어 후보로 둔다. 같은 대화 형식이라 같은 방법으로 읽는다.
const QWEN = "unsloth/Qwen3.5-4B-GGUF";
export interface DecisionModel { id: string; label: string; repo: string; file: string; bytes: number; temperature: number; knockout: number; note: string }
const GB = 1000 ** 3;
export const DECISION_MODELS: readonly DecisionModel[] = [
  { id: "jevk5-4b-q8", label: "JevK5 4B", repo: JEVK5, file: "jevk5-4b-v0.3-Q8_0.gguf", bytes: 4.48 * GB, temperature: 1.22, knockout: 0.93, note: "정확도와 속도가 가장 고름" },
  { id: "jevk5-4b-q4", label: "JevK5 4B 압축", repo: JEVK5, file: "jevk5-4b-v0.3-Q4_K_M.gguf", bytes: 2.71 * GB, temperature: 1.22, knockout: 0.93, note: "메모리를 적게 씀" },
  { id: "jevk5-2b-q8", label: "JevK5 2B", repo: JEVK5, file: "jevk5-2b-v0.2-Q8_0.gguf", bytes: 2.01 * GB, temperature: 1.42, knockout: 0.77, note: "가장 빠르지만 덜 정확함" },
  { id: "qwen35-4b-q8", label: "Qwen3.5 4B", repo: QWEN, file: "Qwen3.5-4B-Q8_0.gguf", bytes: 4.48 * GB, temperature: 1, knockout: 1, note: "여러 언어로 학습한 원본. 한국어 비교용" },
  { id: "qwen35-4b-q4", label: "Qwen3.5 4B 압축", repo: QWEN, file: "Qwen3.5-4B-Q4_K_M.gguf", bytes: 2.74 * GB, temperature: 1, knockout: 1, note: "여러 언어로 학습한 원본. 메모리를 적게 씀" },
  { id: "jevk5-9b-q5", label: "JevK5 9B", repo: JEVK5, file: "jevk5-9b-v0.3.3-Q5_K_M.gguf", bytes: 6.47 * GB, temperature: 1.316, knockout: 1.05, note: "크지만 4B보다 확실히 낫지는 않음" },
];

// auto: 사양에 맞는 것, off: 쓰지 않음, custom: 직접 띄운 서버, 그 밖에는 위 목록의 id.
export interface DecisionSettings { choice: string; url: string; enabled: boolean }
export const DEFAULT_DECISION_SETTINGS: DecisionSettings = { choice: "auto", url: "", enabled: false };

export type DecisionFit = "fast" | "slow" | "impossible";
export interface DecisionModelFit { id: string; fit: DecisionFit; gpu: boolean; reason: string }
type Machine = Pick<MachineCapacity, "os" | "cpuModel" | "cpuCores" | "cpuUsage" | "availableMemory" | "gpu" | "gpuMemory" | "diskFree">;

// 모델 파일 말고도 문맥과 계산에 쓰는 메모리. 공식 수치가 없어 넉넉히 잡은 값이다.
const EXTRA_MEMORY = 1.5 * GB;
// 제작자가 CPU 48스레드에서 짧은 질문 하나에 잰 시간(초). 9B는 잰 값이 없어 크기로 어림했다. 코어 수에 반비례한다고 본다.
const CPU_SECONDS: Record<string, number> = { "qwen35-4b-q8": 0.57, "qwen35-4b-q4": 0.57, "jevk5-2b-q8": 0.25, "jevk5-4b-q8": 0.57, "jevk5-4b-q4": 0.57, "jevk5-9b-q5": 1.2 };
const MEASURED_THREADS = 48;
// 이보다 오래 걸리면 큰 에이전트에게 바로 맡기는 것보다 나을 것이 없다고 본다.
const FAST_SECONDS = 1.2;

const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)}GB`;

// 모델 하나가 이 컴퓨터에서 어떻게 돌지 본다.
export function fitDecisionModel(model: DecisionModel, machine: Machine): DecisionModelFit {
  const need = model.bytes + EXTRA_MEMORY;
  const result = (fit: DecisionFit, gpu: boolean, reason: string): DecisionModelFit => ({ id: model.id, fit, gpu, reason });
  if (machine.diskFree !== null && machine.diskFree < model.bytes * 1.2) return result("impossible", false, `디스크 여유가 부족함(${gb(model.bytes)} 필요)`);
  const apple = machine.os === "macos" && /apple/i.test(`${machine.gpu ?? ""} ${machine.cpuModel ?? ""}`);
  // 애플은 그래픽카드가 일반 메모리를 함께 쓰므로 아래의 여유 메모리로 본다.
  if (!apple && machine.gpuMemory && machine.gpuMemory >= need) return result("fast", true, `그래픽카드로 실행(메모리 ${gb(machine.gpuMemory)})`);
  if (machine.availableMemory < need) return result("impossible", false, `메모리 부족(${gb(need)} 필요, ${gb(machine.availableMemory)} 남음)`);
  if (apple) return result("fast", true, "맥 그래픽으로 실행");
  const freeCores = Math.max(0.5, machine.cpuCores * (1 - (machine.cpuUsage ?? 0)));
  const seconds = CPU_SECONDS[model.id]! * MEASURED_THREADS / freeCores;
  return result(seconds <= FAST_SECONDS ? "fast" : "slow", false, `CPU로 실행, 한 번에 약 ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}초 예상`);
}

// 지금 사양과 여유로 쓸 만한 모델을 고른다. 없으면 null이고 기존 방식으로 처리한다.
export function recommendDecisionModel(machine: Machine): string | null {
  // 9B는 4B보다 확실히 낫지 않아 저절로 고르지 않는다.
  return ["jevk5-4b-q8", "jevk5-4b-q4", "jevk5-2b-q8"].find((id) => fitDecisionModel(DECISION_MODELS.find((model) => model.id === id)!, machine).fit === "fast") ?? null;
}
