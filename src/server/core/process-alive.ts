import fs from "node:fs";

// 그 번호의 프로세스가 살아 있는지 본다. 권한이 없어 거절된 것도 살아 있는 것이다.
export function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

// 기록을 남긴 그 프로세스가 아직 살아 있는지 본다. Linux는 시작 시각까지 맞춰, 번호만 물려받은 다른 프로세스를 거른다(#296).
export function isSameProcessAlive(pid: unknown, startedTicks: unknown): boolean {
  if (!isProcessAlive(pid)) return false;
  if (process.platform !== "linux" || !/^\d+$/.test(String(startedTicks ?? ""))) return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid as number}/stat`, "utf8");
    // 이름에 공백과 괄호가 들어갈 수 있어 마지막 괄호 뒤부터 센다. 시작 시각은 22번째 값이다.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === String(startedTicks);
  // 확인하는 사이 끝났으면 파일이 없다.
  } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}
