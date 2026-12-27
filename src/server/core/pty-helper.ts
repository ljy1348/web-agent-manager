import fs from "node:fs";
import path from "node:path";

// node-pty가 macOS용 spawn-helper를 실행 권한 없이 배포해 터미널이 posix_spawnp failed로 끝나므로, 서버를 켤 때 권한을 준다(#144).
export function ensurePtyHelperExecutable(rootDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): boolean {
  if (platform !== "darwin") return false;
  const helper = path.join(rootDir, "node_modules/node-pty/prebuilds", `darwin-${arch}`, "spawn-helper");
  try {
    const mode = fs.statSync(helper).mode;
    if ((mode & 0o111) === 0o111) return false;
    fs.chmodSync(helper, (mode & 0o777) | 0o111);
    return true;
  } catch {
    // 파일이 없거나 바꿀 권한이 없어도 서버는 켠다.
    return false;
  }
}
