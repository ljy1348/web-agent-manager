import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "./database";
import { timingSafeEqualString } from "./security";

// 헷갈리는 글자(0·O·1·I·L)를 뺀 10자리. 추측해서 맞힐 수 없는 길이다.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE = new RegExp(`^[${ALPHABET}]{5}-[${ALPHABET}]{5}$`);
const normalize = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

// 첫 관리자를 만들 때 서버를 실행한 사람인지 확인하는 코드(#254).
// 프록시나 Docker 뒤에서는 외부 접속도 내부망 주소로 보일 수 있어 주소만으로 믿지 않는다.
export class SetupCode {
  private readonly file: string;

  constructor(private readonly database: AppDatabase, dataDir: string, private readonly announce: (text: string) => void = (text) => void process.stdout.write(text)) {
    this.file = path.join(dataDir, "setup-code");
    if (this.required()) this.show(this.read() ?? this.create()); else this.clear();
  }

  // 아직 관리자를 만들지 않았으면 true다.
  required(): boolean {
    return (this.database.prepare("SELECT COUNT(*) AS count FROM users WHERE temporary_expires_at IS NULL").get() as { count: number }).count === 0;
  }

  matches(value: unknown): boolean {
    const code = this.read();
    if (!code) { this.show(this.create()); return false; }
    return typeof value === "string" && value.length <= 64 && timingSafeEqualString(normalize(value), normalize(code));
  }

  clear(): void { fs.rmSync(this.file, { force: true }); }

  private read(): string | null {
    try { const code = fs.readFileSync(this.file, "utf8").trim(); return CODE.test(code) ? code : null; } catch { return null; }
  }

  private create(): string {
    const part = (): string => Array.from({ length: 5 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
    const code = `${part()}-${part()}`;
    this.clear(); fs.writeFileSync(this.file, `${code}\n`, { mode: 0o600 });
    return code;
  }

  // 서버를 실행한 화면에만 보인다. 저장되는 로그(logger)로는 보내지 않는다.
  private show(code: string): void { this.announce(`\n첫 관리자 설정 코드: ${code}\n(${this.file} 파일에서도 볼 수 있습니다)\n\n`); }
}
