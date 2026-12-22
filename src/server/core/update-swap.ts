import fs from "node:fs";
import path from "node:path";

// 서버가 "새 버전으로 바꿔 다시 띄워 달라"고 실행기에 알리는 종료 코드.
export const UPDATE_EXIT_CODE = 75;
// 교체에 쓰는 폴더. 파일을 옮기기만 하면 되도록 앱과 같은 디스크에 둔다.
export const UPDATE_DIR = ".update";
// 릴리스 압축에 들어 있더라도 사용자 데이터와 설정은 건드리지 않는다.
const PROTECTED = new Set([UPDATE_DIR, "data", ".env", "windows-node.json"]);

export interface PendingUpdate { from: string; to: string }
export interface UpdateResult extends PendingUpdate { ok: boolean; error: string | null; at: string }

const file = (rootDir: string, name: string): string => path.join(rootDir, UPDATE_DIR, name);

function readJson<T>(filename: string): T | null {
  try { return JSON.parse(fs.readFileSync(filename, "utf8")) as T; } catch { return null; }
}

// 설치할 준비가 끝난 새 버전이 있음을 남긴다.
export function writePending(rootDir: string, pending: PendingUpdate): void {
  fs.writeFileSync(file(rootDir, "pending.json"), JSON.stringify(pending));
}

export function readPending(rootDir: string): PendingUpdate | null {
  return readJson<PendingUpdate>(file(rootDir, "pending.json"));
}

export function readUpdateResult(rootDir: string): UpdateResult | null {
  return readJson<UpdateResult>(file(rootDir, "result.json"));
}

export function writeUpdateResult(rootDir: string, pending: PendingUpdate, error: string | null): void {
  fs.writeFileSync(file(rootDir, "result.json"), JSON.stringify({ ...pending, ok: error === null, error, at: new Date().toISOString() }));
}

// 준비된 새 파일을 앱 폴더로 옮기고 이전 파일은 되돌릴 수 있게 보관한다. 도중에 실패하면 옮긴 것을 모두 되돌린다.
export function swapIn(rootDir: string): void {
  const staged = file(rootDir, "staged");
  const previous = file(rootDir, "previous");
  fs.rmSync(previous, { recursive: true, force: true });
  fs.mkdirSync(previous, { recursive: true });
  const names = fs.readdirSync(staged).filter((name) => !PROTECTED.has(name));
  // 새로 생긴 파일도 되돌릴 때 지울 수 있게 목록을 먼저 남긴다.
  fs.writeFileSync(file(rootDir, "swap.json"), JSON.stringify(names));
  try {
    for (const name of names) {
      const target = path.join(rootDir, name);
      if (fs.existsSync(target)) fs.renameSync(target, path.join(previous, name));
      fs.renameSync(path.join(staged, name), target);
    }
  } catch (error) {
    swapBack(rootDir);
    throw error;
  }
}

// 보관한 이전 파일로 되돌린다. 교체 도중 꺼졌던 경우에도 다시 부를 수 있다.
export function swapBack(rootDir: string): void {
  const previous = file(rootDir, "previous");
  const staged = file(rootDir, "staged");
  for (const name of readJson<string[]>(file(rootDir, "swap.json")) ?? []) {
    const target = path.join(rootDir, name);
    const old = path.join(previous, name);
    // 아직 옮기지 않은 항목은 준비 폴더에 그대로 있고 이전 파일도 제자리에 있다.
    const moved = !fs.existsSync(path.join(staged, name));
    if (moved) fs.rmSync(target, { recursive: true, force: true });
    if (fs.existsSync(old)) fs.renameSync(old, target);
  }
  finishSwap(rootDir);
}

// 교체가 끝났음을 기록하고 준비 폴더를 치운다. 이전 파일은 다음 업데이트 때까지 남겨 둔다.
export function finishSwap(rootDir: string): void {
  for (const name of ["swap.json", "pending.json"]) fs.rmSync(file(rootDir, name), { force: true });
  fs.rmSync(file(rootDir, "staged"), { recursive: true, force: true });
}

// 지난번 교체가 확인 전에 끊겼는지 알려준다.
export function hasUnfinishedSwap(rootDir: string): boolean {
  return fs.existsSync(file(rootDir, "swap.json"));
}
