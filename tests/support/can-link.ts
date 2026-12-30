import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 이 컴퓨터에서 파일 링크를 만들 수 있는지 본다. 윈도우는 개발자 모드나 관리자 권한이 없으면 만들지 못한다.
export const CAN_LINK = ((): boolean => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-can-link-"));
  try { fs.symlinkSync("target", path.join(folder, "link")); return true; } catch { return false; } finally { fs.rmSync(folder, { recursive: true, force: true }); }
})();
export const NO_FILE_LINK = "윈도우 개발자 모드가 꺼져 있어 파일 링크를 만들지 못함";

// 폴더 링크를 만든다. 윈도우에서도 권한이 필요 없는 정션을 쓰므로 어디서나 실제로 확인할 수 있다.
export function linkFolder(target: string, link: string): void { fs.symlinkSync(path.resolve(target), link, "junction"); }
