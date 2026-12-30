import { execFile } from "node:child_process";
import * as pty from "node-pty";
import type { IPty } from "node-pty";
import { createLogger } from "./logger";

const log = createLogger("pty");
// 터미널이 잇따라 끝날 때 한 번에 정리하려고 기다리는 시간
const SWEEP_DELAY_MS = 5_000;

interface Opened { from: number; to: number }
const live = new Set<Opened>();
let ended: Opened[] = [];
let timer: NodeJS.Timeout | null = null;

// 터미널을 연다. 윈도우에서는 끝난 뒤 node-pty가 남기는 출력 스레드와 콘솔 호스트까지 정리한다.
// node-pty는 프로그램이 살아 있을 때 kill()을 불러야만 둘을 정리한다. 스스로 끝나거나 taskkill로 끝내면 하나씩 남아, 오래 켠 서버가 수 GB를 썼다.
export function spawnPty(file: string, args: string[] | string, options: pty.IPtyForkOptions): IPty {
  const from = Date.now();
  const child = pty.spawn(file, args as string[], options);
  if (process.platform !== "win32") return child;
  const opened = { from, to: Date.now() };
  live.add(opened);
  child.onExit(() => {
    live.delete(opened); ended.push(opened);
    try { (child as unknown as { _agent?: { _conoutSocketWorker?: { dispose(): void } } })._agent?._conoutSocketWorker?.dispose(); } catch (error) { log.warn("출력 스레드를 정리하지 못했습니다", { error }); }
    timer ??= setTimeout(() => { timer = null; void sweep(); }, SWEEP_DELAY_MS).unref();
  });
  return child;
}

// 끝난 터미널의 콘솔 호스트를 끝낸다. 콘솔 호스트는 터미널을 여는 동안 만들어지므로 만든 시각으로 짝을 찾는다.
async function sweep(): Promise<void> {
  const done = ended; ended = [];
  const query = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='conhost.exe'" | ForEach-Object { "$($_.ProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }`;
  const output = await new Promise<string>((resolve) => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], { windowsHide: true, timeout: 30_000 }, (error, stdout) => { // 찾지 못했으면 다음 터미널이 끝날 때 함께 다시 찾는다.
    if (error) { log.warn("콘솔 호스트를 찾지 못했습니다", { error }); ended.push(...done); }
    resolve(error ? "" : stdout);
  }));
  for (const pid of leftoverHosts(output, done, [...live])) try { process.kill(pid); } catch { /* 그사이 끝났다. */ }
}

// 끝난 터미널에 딸린 콘솔 호스트의 번호. 열려 있는 터미널의 것일 수도 있으면 남긴다.
export function leftoverHosts(output: string, done: Opened[], open: Opened[]): number[] {
  const within = (at: number) => (item: Opened): boolean => at >= item.from && at <= item.to;
  return [...output.matchAll(/^(\d+) (\d+)\s*$/gm)].filter(([, , at]) => done.some(within(Number(at))) && !open.some(within(Number(at)))).map(([, pid]) => Number(pid));
}
