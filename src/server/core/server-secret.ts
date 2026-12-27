import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SECRET_BYTES = 32;
const cache = new Map<string, Buffer>();

// DB 밖에 두는 서버 시크릿을 읽고, 없으면 한 번만 만든다. 데이터 폴더(0700)에 0600 파일로 둔다.
export function serverSecret(dataDir: string, name: string): Buffer {
  const file = path.join(dataDir, name); const cached = cache.get(file); if (cached) return cached;
  let secret: Buffer | null = null;
  try {
    const existing = fs.readFileSync(file);
    if (existing.length >= SECRET_BYTES) secret = existing;
  } catch {
    // 파일이 아직 없으면 아래에서 만든다.
  }
  if (!secret) {
    const created = crypto.randomBytes(SECRET_BYTES);
    try {
      // wx는 이미 있으면 실패한다. 두 프로세스가 같은 데이터 디렉터리로 동시에 처음 뜨더라도
      // 나중 프로세스가 앞선 시크릿을 덮어써 서로 다른 값을 캐시하는 일을 막는다.
      fs.writeFileSync(file, created, { mode: 0o600, flag: "wx" });
      secret = created;
    } catch {
      const existing = fs.readFileSync(file);
      if (existing.length < SECRET_BYTES) throw new Error(`서버 시크릿 파일이 손상되었습니다. 파일: ${name}`);
      secret = existing;
    }
  }
  cache.set(file, secret);
  return secret;
}
