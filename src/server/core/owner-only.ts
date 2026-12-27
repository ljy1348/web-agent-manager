import { execFileSync } from "node:child_process";
import type fs from "node:fs";
import path from "node:path";

type RunCommand = (file: string, args: string[]) => string;

const securedDirectories = new Set<string>();

// 윈도우 기본 명령을 창 없이 실행하고 출력을 돌려준다.
const runCommand: RunCommand = (file, args) => execFileSync(file, args, { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });

// 다른 계정에 열린 유닉스 권한인지 확인한다. 윈도우의 mode는 실제 접근 권한과 무관해 판단에 쓰지 않는다(#245).
export function openToOthers(stat: Pick<fs.Stats, "mode">, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32" && (stat.mode & 0o077) !== 0;
}

// 윈도우에서 폴더 접근을 현재 사용자·SYSTEM·관리자로 제한한다. 다른 드라이브의 폴더는 기본으로 모든 계정에 열려 있을 수 있다(#245).
export function restrictWindowsDirectory(directory: string, platform: NodeJS.Platform = process.platform, run: RunCommand = runCommand): void {
  if (platform !== "win32") return;
  const key = path.win32.resolve(directory).toLowerCase();
  if (securedDirectories.has(key)) return;
  const system = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
  try {
    // 계정 이름은 언어·회사 계정에 따라 해석이 달라 바뀌지 않는 SID로 지정한다.
    const sid = run(path.win32.join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"]).match(/S-1-[0-9-]+/)?.[0];
    if (!sid) throw new Error("현재 사용자의 SID를 찾지 못했습니다.");
    const accounts = [...new Set([sid, "S-1-5-18", "S-1-5-32-544"])];
    run(path.win32.join(system, "icacls.exe"), [directory, "/inheritance:r", "/grant:r", ...accounts.map((account) => `*${account}:(OI)(CI)F`), "/q"]);
  } catch (error) {
    throw new Error("비밀값을 보관할 폴더의 접근 권한을 제한하지 못했습니다. 데이터 폴더를 NTFS 드라이브의 사용자 폴더로 옮겨 주세요.", { cause: error });
  }
  securedDirectories.add(key);
}
