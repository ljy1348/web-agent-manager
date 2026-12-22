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

// 교체할 항목과, 이전 버전에도 있던 항목인지. 되돌릴 때 새로 생긴 것만 지우는 근거다.
interface SwapEntry { name: string; existed: boolean }

// 이전 항목을 보관한다. 파일은 복사해 두고 새 파일로 한 번에 덮어, 시작 파일이 없는 순간이 생기지 않게 한다.
function keepPrevious(target: string, kept: string): void {
  if (fs.statSync(target).isDirectory()) return fs.renameSync(target, kept);
  // 복사하다 꺼진 반쪽 파일을 이전 파일로 착각하지 않게 다 복사한 뒤 이름을 바꾼다.
  fs.copyFileSync(target, `${kept}.partial`);
  fs.renameSync(`${kept}.partial`, kept);
}

// 준비된 새 파일을 앱 폴더로 옮기고 이전 파일은 되돌릴 수 있게 보관한다. 도중에 실패하면 옮긴 것을 모두 되돌린다.
export function swapIn(rootDir: string): void {
  const staged = file(rootDir, "staged");
  const previous = file(rootDir, "previous");
  fs.rmSync(previous, { recursive: true, force: true });
  fs.mkdirSync(previous, { recursive: true });
  const entries: SwapEntry[] = fs.readdirSync(staged).filter((name) => !PROTECTED.has(name))
    .map((name) => ({ name, existed: fs.existsSync(path.join(rootDir, name)) }));
  fs.writeFileSync(file(rootDir, "swap.json.partial"), JSON.stringify(entries));
  fs.renameSync(file(rootDir, "swap.json.partial"), file(rootDir, "swap.json"));
  try {
    for (const { name, existed } of entries) {
      const target = path.join(rootDir, name);
      if (existed) keepPrevious(target, path.join(previous, name));
      fs.renameSync(path.join(staged, name), target);
    }
  } catch (error) {
    swapBack(rootDir);
    throw error;
  }
}

// 보관한 이전 파일로 되돌린다. 교체나 되돌리기가 어느 순간에 끊겼어도 다시 부르면 이어서 끝낸다.
export function swapBack(rootDir: string): void {
  const previous = file(rootDir, "previous");
  const staged = file(rootDir, "staged");
  const discarded = file(rootDir, "discarded");
  fs.rmSync(discarded, { recursive: true, force: true });
  fs.mkdirSync(discarded, { recursive: true });
  for (const { name, existed } of readJson<SwapEntry[]>(file(rootDir, "swap.json")) ?? []) {
    const target = path.join(rootDir, name);
    const old = path.join(previous, name);
    // 보관본이 없으면 아직 옮기지 않았거나 이미 되돌린 항목이다.
    if (existed && !fs.existsSync(old)) continue;
    // 새로 생긴 항목인데 준비 폴더에 남아 있으면 아직 옮기지 않은 것이다.
    if (!existed && fs.existsSync(path.join(staged, name))) continue;
    // 폴더는 지우다 끊기면 반쪽이 남으므로 이름만 바꿔 치워 두고, 파일은 이전 파일로 바로 덮는다.
    const replaceFile = existed && fs.statSync(old).isFile();
    if (!replaceFile && fs.existsSync(target)) fs.renameSync(target, path.join(discarded, name));
    if (existed) fs.renameSync(old, target);
  }
  finishSwap(rootDir);
}

// 교체가 끝났음을 기록하고 준비 폴더를 치운다. 이전 파일은 다음 업데이트 때까지 남겨 둔다.
export function finishSwap(rootDir: string): void {
  for (const name of ["swap.json", "pending.json"]) fs.rmSync(file(rootDir, name), { force: true });
  for (const name of ["staged", "discarded"]) fs.rmSync(file(rootDir, name), { recursive: true, force: true });
}

// 지난번 교체가 확인 전에 끊겼는지 알려준다.
export function hasUnfinishedSwap(rootDir: string): boolean {
  return fs.existsSync(file(rootDir, "swap.json"));
}
