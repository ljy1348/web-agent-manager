import type { AppDatabase } from "../core/database";
import { writeAudit } from "../core/audit";
import { createLogger } from "../core/logger";
import type { Provider } from "../../shared/types";
import { DEFAULT_APPROVAL_WAIT_MINUTES } from "../../shared/approval-wait";
import type { ProviderAdapter } from "../providers/provider";
import { cliUpdateReason, type CliUpdateService } from "./cli-updates";
import type { Notifier } from "./notifier";

const log = createLogger("cli-prompt-automation");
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
  // 모든 채팅의 AI가 휴대폰에서 결제까지 묻지 않고 한다(#372).
  phoneAuto: boolean;
  // 훅으로 온 권한 요청의 답을 기다리는 시간(분). 지나면 실행하지 않고 답이 없었다고 알린다(#432).
  approvalWaitMinutes: number;
}

// 터미널과 훅·구조화 요청이 같은 관리자 정책을 읽는다.
export function readCliPromptSettings(database: AppDatabase): CliPromptAutomationSettings {
  const row = database.prepare("SELECT auto_update, auto_trust, auto_approve, ask_outside, browser_auto, browser_sites, phone_auto, approval_wait_minutes FROM cli_prompt_automation_settings WHERE id = 1")
    .get() as { auto_update: number; auto_trust: number; auto_approve: number; ask_outside: number; browser_auto: number; browser_sites: number; phone_auto: number; approval_wait_minutes: number } | undefined;
  return { autoUpdate: !!row?.auto_update, autoTrust: !!row?.auto_trust, autoApprove: row?.auto_approve === 1, askOutside: row?.ask_outside !== 0, browserAuto: row?.browser_auto === 1, browserSites: row?.browser_sites === 1, phoneAuto: row?.phone_auto === 1, approvalWaitMinutes: row?.approval_wait_minutes ?? DEFAULT_APPROVAL_WAIT_MINUTES };
}

// CLI 시작 화면과 권한 요청의 자동 처리 정책을 관리하고 업데이트 안내를
// 화면에서 건너뛴 뒤 WAM이 백그라운드에서 대신 실행하는 공급자 업데이트를 관리한다(#173·#174).
export class CliPromptAutomation {
  private readonly lastAttemptAt = new Map<Provider, number>();

  constructor(
    private readonly database: AppDatabase,
    private readonly adapters: ProviderAdapter[],
    private readonly notifications: Notifier,
    private readonly updates: Pick<CliUpdateService, "isUpdating" | "update">,
    private readonly now: () => number = Date.now,
  ) {}

  // 설정 화면에 현재 적용 중인 정책을 반환한다.
  settings(): CliPromptAutomationSettings {
    return readCliPromptSettings(this.database);
  }

  // 관리자가 정한 정책을 저장한다.
  updateSettings(input: CliPromptAutomationSettings): CliPromptAutomationSettings {
    this.database.prepare(`
      INSERT INTO cli_prompt_automation_settings(id, auto_update, auto_trust, auto_approve, ask_outside, browser_auto, browser_sites, phone_auto, approval_wait_minutes, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET auto_update = excluded.auto_update, auto_trust = excluded.auto_trust, auto_approve = excluded.auto_approve, ask_outside = excluded.ask_outside, browser_auto = excluded.browser_auto, browser_sites = excluded.browser_sites, phone_auto = excluded.phone_auto, approval_wait_minutes = excluded.approval_wait_minutes, updated_at = CURRENT_TIMESTAMP
    `).run(input.autoUpdate ? 1 : 0, input.autoTrust ? 1 : 0, input.autoApprove ? 1 : 0, input.askOutside ? 1 : 0, input.browserAuto ? 1 : 0, input.browserSites ? 1 : 0, input.phoneAuto ? 1 : 0, input.approvalWaitMinutes);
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

  // 공급자 업데이트를 백그라운드로 한 번만 실행하고 결과를 알린다. 수동을 포함해 이미 실행 중이거나 최근에 시도했으면
  // 건너뛴다. 실행 중인 채팅은 기존 프로세스를 그대로 쓰고, 새로 시작하는 채팅부터 새 버전을 쓴다.
  requestUpdate(provider: Provider): boolean {
    const adapter = this.adapters.find((candidate) => candidate.id === provider);
    if (!adapter?.cliUpdateCommand || this.updates.isUpdating(provider)) return false;
    const last = this.lastAttemptAt.get(provider);
    if (last !== undefined && this.now() - last < UPDATE_RETRY_INTERVAL_MS) return false;
    this.lastAttemptAt.set(provider, this.now());
    void this.runUpdate(provider, adapter.displayLabel).catch((error: unknown) => log.warn("자동 업데이트 결과를 남기지 못했다", { provider, error }));
    return true;
  }

  // 업데이트를 실행하고 결과를 감사 기록과 알림으로 남긴다.
  private async runUpdate(provider: Provider, label: string): Promise<void> {
    let failure: string | null;
    try {
      const result = await this.updates.update(provider);
      failure = result.ok ? null : result.error;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const eventId = `cli-auto-update:${provider}:${this.now()}`;
    if (failure === null) {
      writeAudit(this.database, null, "provider.cli_auto_update", "provider", provider, { result: "succeeded" });
      await this.notifications.notify(eventId, "cli_auto_update", `${label} CLI 업데이트를 마쳤습니다. 새로 시작하는 채팅부터 새 버전을 사용합니다.`, { title: "CLI 업데이트 완료" });
      return;
    }
    writeAudit(this.database, null, "provider.cli_auto_update", "provider", provider, { result: "failed", error: failure.slice(0, 500) });
    await this.notifications.notify(eventId, "cli_auto_update_failed", `${label} CLI 업데이트에 실패했습니다: ${cliUpdateReason(failure)}`, { title: "CLI 업데이트 실패" });
  }
}
