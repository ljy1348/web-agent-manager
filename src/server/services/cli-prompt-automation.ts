import { execFile } from "node:child_process";
import { resolveExecutableCommand } from "../core/windows-command";
import { findExecutable } from "./agent-integration";
import { resolveCliUpdate } from "./homebrew-update";
import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import type { Provider } from "../../shared/types";
import type { ProviderAdapter } from "../providers/provider";
import type { Notifier } from "./notifier";

const UPDATE_TIMEOUT_MS = 5 * 60_000;
// 같은 공급자의 업데이트 안내는 새 채팅마다 다시 뜬다. 실패한 업데이트를 채팅마다 재시도하지 않도록 간격을 둔다.
const UPDATE_RETRY_INTERVAL_MS = 60 * 60_000;

export interface CliPromptAutomationSettings {
  autoUpdate: boolean;
  autoTrust: boolean;
  autoApprove: boolean;
  // 작업 폴더 밖 파일은 자동 승인을 켜 두어도 묻는다(#268).
  askOutside: boolean;
  // 모든 채팅의 AI가 브라우저에서 결제까지 묻지 않고 한다(#346).
  browserAuto: boolean;
  // 사이트 조작만 묻지 않는다. 결제는 묻는다(#394).
  browserSites: boolean;
}

// 실제 업데이트 명령 실행기. 테스트에서 교체할 수 있게 분리한다.
export type RunCliUpdate = (command: string, args: string[], env?: Record<string, string>) => Promise<void>;

// 공급자 업데이트 명령을 제한 시간 안에 실행한다. 어댑터가 준 환경변수(예: Codex CODEX_HOME)만 덧붙인다.
function defaultRunCliUpdate(command: string, args: string[], env?: Record<string, string>): Promise<void> {
  ({ command, args, env } = resolveCliUpdate({ command, args, env }));
  return new Promise((resolve, reject) => {
    const resolved = resolveExecutableCommand(command, args, findExecutable);
    execFile(resolved.command, resolved.args, { timeout: UPDATE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsVerbatimArguments: resolved.verbatim, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) }, (error) => error ? reject(error) : resolve());
  });
}

// 터미널과 훅·구조화 요청이 같은 관리자 정책을 읽는다.
export function readCliPromptSettings(database: AppDatabase): CliPromptAutomationSettings {
  const row = database.prepare("SELECT auto_update, auto_trust, auto_approve, ask_outside, browser_auto, browser_sites FROM cli_prompt_automation_settings WHERE id = 1")
    .get() as { auto_update: number; auto_trust: number; auto_approve: number; ask_outside: number; browser_auto: number; browser_sites: number } | undefined;
  return { autoUpdate: !!row?.auto_update, autoTrust: !!row?.auto_trust, autoApprove: row?.auto_approve === 1, askOutside: row?.ask_outside !== 0, browserAuto: row?.browser_auto === 1, browserSites: row?.browser_sites === 1 };
}

// CLI 시작 화면과 권한 요청의 자동 처리 정책을 관리하고 업데이트 안내를
// 화면에서 건너뛴 뒤 WAM이 백그라운드에서 대신 실행하는 공급자 업데이트를 관리한다(#173·#174).
export class CliPromptAutomation {
  private readonly running = new Set<Provider>();
  private readonly lastAttemptAt = new Map<Provider, number>();

  constructor(
    private readonly database: AppDatabase,
    private readonly adapters: ProviderAdapter[],
    private readonly notifications: Notifier,
    private readonly runCliUpdate: RunCliUpdate = defaultRunCliUpdate,
    private readonly now: () => number = Date.now,
  ) {}

  // 설정 화면에 현재 적용 중인 정책을 반환한다.
  settings(): CliPromptAutomationSettings {
    return readCliPromptSettings(this.database);
  }

  // 관리자가 정한 정책을 저장한다.
  updateSettings(input: CliPromptAutomationSettings): CliPromptAutomationSettings {
    this.database.prepare(`
      INSERT INTO cli_prompt_automation_settings(id, auto_update, auto_trust, auto_approve, ask_outside, browser_auto, browser_sites, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET auto_update = excluded.auto_update, auto_trust = excluded.auto_trust, auto_approve = excluded.auto_approve, ask_outside = excluded.ask_outside, browser_auto = excluded.browser_auto, browser_sites = excluded.browser_sites, updated_at = CURRENT_TIMESTAMP
    `).run(input.autoUpdate ? 1 : 0, input.autoTrust ? 1 : 0, input.autoApprove ? 1 : 0, input.askOutside ? 1 : 0, input.browserAuto ? 1 : 0, input.browserSites ? 1 : 0);
    return this.settings();
  }

  // 지금 화면의 이 요청을 사람에게 묻지 않고 자동으로 확정해도 되는지 판단한다.
  // 업데이트 안내는 건너뛰어도 바뀌는 것이 없어 늘 넘긴다. 물으면 맡긴 작업이 시작하지 못한다(#337).
  shouldAutoResolve(requestType: string, permission = false): boolean {
    const { autoTrust, autoApprove } = this.settings();
    if (requestType === "cli_update") return true;
    if (requestType === "trust_directory") return autoTrust;
    return permission && autoApprove;
  }

  // 자동으로 확정할 때의 답. 업데이트는 관리자가 켜 두었을 때만 설치한다(#337).
  autoDecision(requestType: string): "accept" | "decline" { return requestType === "cli_update" && !this.settings().autoUpdate ? "decline" : "accept"; }

  // 공급자 업데이트를 백그라운드로 한 번만 실행하고 결과를 알린다. 이미 실행 중이거나 최근에 시도했으면
  // 건너뛴다. 실행 중인 채팅은 기존 프로세스를 그대로 쓰고, 새로 시작하는 채팅부터 새 버전을 쓴다.
  requestUpdate(provider: Provider): boolean {
    const adapter = this.adapters.find((candidate) => candidate.id === provider);
    if (!adapter?.cliUpdateCommand || this.running.has(provider)) return false;
    const last = this.lastAttemptAt.get(provider);
    if (last !== undefined && this.now() - last < UPDATE_RETRY_INTERVAL_MS) return false;
    this.running.add(provider);
    this.lastAttemptAt.set(provider, this.now());
    const { command, args, env } = adapter.cliUpdateCommand;
    const label = adapter.displayLabel;
    void this.runCliUpdate(command, args, env)
      .then(() => {
        writeAudit(this.database, null, "provider.cli_auto_update", "provider", provider, { result: "succeeded" });
        return this.notifications.notify(`cli-auto-update:${provider}:${this.now()}`, "cli_auto_update", `${label} CLI 업데이트를 마쳤습니다. 새로 시작하는 채팅부터 새 버전을 사용합니다.`);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        writeAudit(this.database, null, "provider.cli_auto_update", "provider", provider, { result: "failed", error: message.slice(0, 500) });
        return this.notifications.notify(`cli-auto-update:${provider}:${this.now()}`, "cli_auto_update_failed", `${label} CLI 업데이트에 실패했습니다: ${message.slice(0, 200)}`);
      })
      .finally(() => this.running.delete(provider));
    return true;
  }
}
