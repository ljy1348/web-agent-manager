import fs from "node:fs";
import path from "node:path";
import { ensurePtyHelperExecutable } from "../src/server/core/pty-helper";

// 실제 Windows·macOS에서도 전체 시험을 돌리기 위한 준비(#246).
// Windows는 열린 DB 파일을 지울 수 없다. 시험 뒤 임시 폴더 정리가 이 때문에 실패해 진짜 오류를 가리지 않게 한다.
if (process.platform === "win32") {
  const remove = fs.rmSync;
  fs.rmSync = ((target: fs.PathLike, options?: fs.RmOptions) => {
    try { remove(target, options); }
    catch (error) { if (!options?.recursive || !["EBUSY", "EPERM", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  }) as typeof fs.rmSync;
}
// 서버를 켤 때와 같이 macOS 터미널 부품에 실행 권한을 준다.
ensurePtyHelperExecutable(path.resolve("."));
