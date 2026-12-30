import { constants, lstatSync, readdirSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { restrictWindowsDirectory } from "./owner-only";
import { isLocalBuild } from "./update-policy";
import { TextError } from "./text-error";

// 이 컴퓨터에서 만든 앱을 두는 폴더를 읽는다(#357). scripts/local-build.mjs가 <폴더>/<버전>/에 GitHub 릴리스와 같은 이름의 파일과 체크섬을 넣는다.
export const LOCAL_BUILD_SUMS = "RELEASE-SHA256SUMS";
// 빌드 스크립트가 이보다 높은 번호를 붙이도록 지금 쓰는 버전을 적어 두는 파일.
export const LOCAL_BUILD_INSTALLED = "installed.json";

// 내 계정만 바꿀 수 있는 것인지 확인한다. 윈도우의 mode와 uid는 실제 권한과 무관해 보지 않는다.
function assertMine(stat: Stats): void {
  if (process.platform === "win32") return;
  if (stat.uid !== process.geteuid?.() || (stat.mode & 0o022) !== 0) throw new TextError("다른 사용자가 바꿀 수 있는 폴더라 이 컴퓨터에서 만든 앱을 쓰지 않습니다.");
}

// 링크가 아닌 진짜 폴더이고 나만 바꿀 수 있는지 확인한다. 없으면 false다.
function isOwnDirectory(directory: string): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new TextError("이 컴퓨터에서 만든 앱을 두는 곳이 일반 폴더가 아니어서 쓰지 않습니다.");
  assertMine(stat);
  return true;
}

// 앱을 두는 폴더를 써도 되는지 확인한다. 위 폴더를 남이 바꿀 수 있으면 폴더째 바꿔치기할 수 있어 함께 본다.
export function openLocalBuilds(directory: string): boolean {
  if (!isOwnDirectory(path.dirname(directory)) || !isOwnDirectory(directory)) return false;
  try { restrictWindowsDirectory(directory); }
  catch (error) { throw Object.assign(new TextError("이 컴퓨터에서 만든 앱을 두는 폴더의 접근 권한을 제한하지 못해 쓰지 않습니다."), { cause: error }); }
  return true;
}

// 이 앱이 쓸 수 있는 파일과 체크섬이 모두 있는 버전을 모은다.
export function listLocalBuilds(directory: string, assetName: (version: string) => string): string[] {
  if (!openLocalBuilds(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && isLocalBuild(entry.name)).map((entry) => entry.name)
    .filter((version) => [LOCAL_BUILD_SUMS, assetName(version)].every((name) => lstatSync(path.join(directory, version, name), { throwIfNoEntry: false })?.isFile()));
}

// 만든 앱의 파일 하나를 읽으려고 연다. 링크로 다른 파일을 끌어오지 못하게 연 뒤에도 같은 파일인지 본다.
export async function openLocalFile(directory: string, version: string, name: string): Promise<fs.FileHandle> {
  const folder = path.join(directory, version);
  if (!isLocalBuild(version) || !openLocalBuilds(directory) || !isOwnDirectory(folder)) throw new TextError("이 컴퓨터에서 만든 앱을 찾지 못했습니다. 다시 만들어 주세요.");
  const file = path.join(folder, name);
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile()) throw new TextError("일반 파일이 아니어서 쓰지 않습니다: {name}", { name });
  // 윈도우에는 O_NOFOLLOW가 없다.
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.ino !== before.ino) throw new TextError("읽는 사이에 바뀐 파일이라 쓰지 않습니다: {name}", { name });
    assertMine(await handle.stat());
    return handle;
  } catch (error) { await handle.close(); throw error; }
}
