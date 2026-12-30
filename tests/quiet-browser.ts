import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 맥에서는 시험이 크롬을 켤 때마다 창이 맨 앞에 떠 그 컴퓨터를 쓸 수 없다. 창 없이 켜는 실행 파일로 감싼다(#355).
// 창이 있어야 하는 것을 볼 때는 WAM_TEST_BROWSER_WINDOW=1로 돌린다.
export function quietBrowser(executable: string | null): string | null {
  if (!executable || process.platform !== "darwin" || process.env.WAM_TEST_BROWSER_WINDOW === "1") return executable;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wam-quiet-browser-")), "browser");
  fs.writeFileSync(file, `#!/bin/sh\nexec '${executable.replaceAll("'", `'\\''`)}' --headless=new "$@"\n`, { mode: 0o700 });
  return file;
}
