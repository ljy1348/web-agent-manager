import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

// CPU 사용률을 새로 재는 가장 짧은 간격. 1초쯤이면 잠깐 튄 값으로 바쁘다고 보고 일을 거절했다(#417).
const CPU_WINDOW_MS = 10_000;

export interface ServerCapacity {
  // 이 서버가 실제로 쓸 수 있는 CPU 코어 수(컨테이너 할당량 포함, 소수 가능).
  cpuCores: number;
  // 새 프로세스가 쓸 수 있는 메모리(바이트).
  availableMemory: number;
  // 할당된 CPU 대비 현재 사용률(0~1). 아직 잴 수 없으면 null.
  cpuUsage: number | null;
}

// 화면에 보여줄 때 필요한 값까지 담은 측정 결과.
export interface MeasuredCapacity extends ServerCapacity {
  // 컨테이너에 할당된 메모리(바이트). 한도가 없으면 null.
  memoryLimit: number | null;
  // CPU 할당량이 걸려 있으면 true. cpuUsage가 그 할당량을 기준으로 한 값이다.
  cpuLimited: boolean;
}

interface CapacityRuntime {
  readFile(file: string): string | null;
  hostCores(): number;
  hostAvailableMemory(): number;
  loadAverage(): number;
  now(): number;
}

const CGROUP = "/sys/fs/cgroup";

// macOS vm_stat 출력에서 남은 메모리를 계산한다. 상태 화면과 같이 앱·고정·압축 메모리만 사용 중으로 본다(#322).
export function parseMacAvailableMemory(output: string, total: number): number | null {
  const pageSize = Number(output.match(/page size of (\d+) bytes/)?.[1]);
  const pages = (name: string): number => Number(output.match(new RegExp(`^"?${name}"?:\\s+(\\d+)`, "m"))?.[1] ?? NaN);
  const used = (pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor")) * pageSize;
  return Number.isFinite(used) ? Math.max(0, total - used) : null;
}

const MAC_MEMORY_REUSE_MS = 1_000;
let macMemory: { value: number; at: number } | null = null;

// 새 프로세스가 쓸 수 있는 메모리. macOS의 os.freemem()은 바로 비울 수 있는 캐시까지 사용 중으로 쳐서 쓰지 않는다(#322).
export function hostAvailableMemory(): number {
  if (process.platform !== "darwin") return process.availableMemory();
  if (macMemory && Date.now() - macMemory.at < MAC_MEMORY_REUSE_MS) return macMemory.value;
  let value: number | null = null;
  try { value = parseMacAvailableMemory(execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 2_000 }), os.totalmem()); } catch { /* 읽지 못하면 아래 값을 쓴다. */ }
  macMemory = { value: value ?? os.freemem(), at: Date.now() };
  return macMemory.value;
}

const DEFAULT_RUNTIME: CapacityRuntime = {
  readFile: (file) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
  hostCores: () => os.availableParallelism(),
  hostAvailableMemory,
  loadAverage: () => os.loadavg()[0] ?? 0,
  now: () => Date.now(),
};

// "이름 값" 줄 목록에서 숫자 하나를 읽는다.
function statValue(text: string | null, name: string): number | null {
  const match = text?.match(new RegExp(`^${name}:?\\s+(\\d+)`, "m"));
  return match ? Number(match[1]) : null;
}

// 서버 사양과 부하를 읽는 함수를 만든다. 컨테이너에서는 호스트 값(nproc 등)이 실제 할당보다 크게 보여 cgroup v2를 먼저 본다.
// CPU 사용률은 직전 호출과의 차이로 계산하므로 같은 함수를 계속 써야 한다.
export function createCapacityReader(runtime: CapacityRuntime = DEFAULT_RUNTIME): () => MeasuredCapacity {
  let previous: { usage: number; at: number } | null = null;
  let lastUsage: number | null = null;
  return () => {
    const [quota, period] = (runtime.readFile(`${CGROUP}/cpu.max`) ?? "").trim().split(/\s+/).map(Number);
    const quotaCores = quota && period && Number.isFinite(quota / period) ? quota / period : null;
    const cpuCores = quotaCores ? Math.min(quotaCores, runtime.hostCores()) : runtime.hostCores();

    const free = statValue(runtime.readFile("/proc/meminfo"), "MemAvailable");
    let availableMemory = free === null ? runtime.hostAvailableMemory() : free * 1024;
    const memoryMax = Number((runtime.readFile(`${CGROUP}/memory.max`) ?? "").trim() || NaN);
    const memoryCurrent = Number((runtime.readFile(`${CGROUP}/memory.current`) ?? "").trim() || NaN);
    if (Number.isFinite(memoryMax) && Number.isFinite(memoryCurrent)) {
      // 오래 안 쓴 파일 캐시는 필요하면 바로 회수되므로 여유로 본다.
      const reclaimable = statValue(runtime.readFile(`${CGROUP}/memory.stat`), "inactive_file") ?? 0;
      availableMemory = Math.min(availableMemory, Math.max(0, memoryMax - memoryCurrent + reclaimable));
    }

    const usage = quotaCores ? statValue(runtime.readFile(`${CGROUP}/cpu.stat`), "usage_usec") : null;
    if (usage === null) {
      // 할당량이 없는 일반 서버는 1분 평균 부하로 대신한다(Windows는 항상 0이라 제한하지 않는다).
      lastUsage = Math.min(1, runtime.loadAverage() / cpuCores);
    } else {
      const at = runtime.now();
      if (previous && at - previous.at >= CPU_WINDOW_MS) {
        lastUsage = Math.min(1, Math.max(0, (usage - previous.usage) / ((at - previous.at) * 1_000 * cpuCores)));
        previous = { usage, at };
      }
      previous ??= { usage, at };
    }
    return { cpuCores, availableMemory, cpuUsage: lastUsage, memoryLimit: Number.isFinite(memoryMax) ? memoryMax : null, cpuLimited: usage !== null };
  };
}
