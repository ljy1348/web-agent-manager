import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";

// macOS의 Claude CLI는 로그인 정보를 파일 대신 키체인에 둔다. 관리자가 켠 경우에만 조회할 때마다 읽고,
// 읽은 값은 저장하거나 로그·오류 문구에 담지 않는다(#207).
const SECURITY_COMMAND = "/usr/bin/security";
// 처음에는 macOS가 허용 여부를 물을 수 있어 사람이 답할 시간을 준다.
const READ_TIMEOUT_MS = 60_000;
// security가 항목을 찾지 못했을 때의 종료 코드(errSecItemNotFound).
const ITEM_NOT_FOUND = 44;

export type ClaudeKeychainState = "off" | "on" | "blocked";
type SecurityRunner = (args: string[]) => Promise<{ code: number; stdout: string }>;

// security 명령을 셸 없이 실행한다. 실패해도 출력 내용은 넘기지 않고 종료 코드만 알린다.
const runSecurity: SecurityRunner = (args) => new Promise((resolve) => {
  execFile(SECURITY_COMMAND, args, { encoding: "utf8", timeout: READ_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
    if (!error) return resolve({ code: 0, stdout });
    resolve({ code: typeof error.code === "number" ? error.code : -1, stdout: "" });
  });
});

// Claude CLI가 쓰는 키체인 항목 이름. 설정 폴더를 따로 쓰는 계정은 폴더 경로의 해시가 뒤에 붙는다.
export function claudeKeychainService(configDir: string | null | undefined): string {
  const suffix = configDir ? `-${createHash("sha256").update(configDir.normalize("NFC")).digest("hex").slice(0, 8)}` : "";
  return `Claude Code-credentials${suffix}`;
}

// 키체인 읽기 허용 여부를 보관하고, 허용된 동안에만 Claude 로그인 항목을 읽는다.
export class ClaudeKeychain {
  private blocked = false;

  constructor(
    private readonly database: AppDatabase,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly run: SecurityRunner = runSecurity,
  ) {}

  // 화면에 보일 상태. macOS가 아니면 이 기능이 필요 없어 null이다.
  state(): ClaudeKeychainState | null {
    if (this.platform !== "darwin") return null;
    const row = this.database.prepare("SELECT enabled FROM claude_keychain_settings WHERE id = 1").get() as { enabled: number } | undefined;
    if (!row?.enabled) return "off";
    return this.blocked ? "blocked" : "on";
  }

  // 허용 여부를 저장한다. 다시 켜면 앞서 거절된 상태도 풀어 한 번 더 묻는다.
  setEnabled(enabled: boolean): void {
    if (this.platform !== "darwin") throw new TextError("키체인 읽기는 macOS에서만 사용할 수 있습니다.");
    this.blocked = false;
    this.database.prepare(`
      INSERT INTO claude_keychain_settings(id, enabled, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP
    `).run(enabled ? 1 : 0);
  }

  // 켜져 있을 때만 로그인 항목의 JSON 문자열을 읽는다. 항목이 없거나 꺼져 있으면 null이다.
  async read(configDir: string | null | undefined): Promise<string | null> {
    if (this.state() !== "on") return null;
    const result = await this.run(["find-generic-password", "-s", claudeKeychainService(configDir), "-w"]);
    if (result.code === 0) return result.stdout.trim() || null;
    // 거절·시간 초과 뒤에 1분마다 다시 읽으면 허용 창이 계속 뜨므로 사용자가 다시 켤 때까지 멈춘다.
    if (result.code !== ITEM_NOT_FOUND) this.blocked = true;
    return null;
  }
}
