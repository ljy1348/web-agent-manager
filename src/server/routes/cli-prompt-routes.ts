import { Router } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import { TextError } from "../core/text-error";
import { MAX_APPROVAL_WAIT_MINUTES, MIN_APPROVAL_WAIT_MINUTES } from "../../shared/approval-wait";
import type { CliPromptAutomation } from "../services/cli-prompt-automation";

// CLI 권한 요청·업데이트·폴더 신뢰 자동 처리 정책은 관리자만 변경한다.
export function createCliPromptRouter(database: AppDatabase, automation: Pick<CliPromptAutomation, "settings" | "updateSettings">, onSaved?: () => void | Promise<void>): Router {
  const router = Router();
  router.get("/admin/cli-prompt-settings", requireAdmin, (_request, response) => {
    response.json(automation.settings());
  });
  router.put("/admin/cli-prompt-settings", requireAdmin, async (request: AuthenticatedRequest, response) => {
    const before = automation.settings();
    const minutes = request.body?.approvalWaitMinutes ?? before.approvalWaitMinutes;
    if (!Number.isInteger(minutes) || minutes < MIN_APPROVAL_WAIT_MINUTES || minutes > MAX_APPROVAL_WAIT_MINUTES) throw new TextError("권한 요청의 답을 기다리는 시간은 5분에서 24시간 사이로 정해 주세요.");
    const asked = {
      autoUpdate: request.body?.autoUpdate === true,
      autoTrust: request.body?.autoTrust === true,
      autoApprove: request.body?.autoApprove === undefined ? before.autoApprove : request.body.autoApprove === true,
      askOutside: request.body?.askOutside === undefined ? before.askOutside : request.body.askOutside === true,
      browserAuto: request.body?.browserAuto === undefined ? before.browserAuto : request.body.browserAuto === true,
      browserSites: request.body?.browserSites === undefined ? before.browserSites : request.body.browserSites === true,
      phoneAuto: request.body?.phoneAuto === undefined ? before.phoneAuto : request.body.phoneAuto === true,
      approvalWaitMinutes: minutes as number,
    };
    // 화면이 무엇을 바꿨는지 알려 주면 그 항목만 바꾼다. 나머지는 화면이 읽은 뒤 다른 기기에서 바꿨을 수 있다(#394).
    const changed: unknown[] | null = Array.isArray(request.body?.changed) ? request.body.changed : null; const keys = Object.keys(before) as Array<keyof typeof before>;
    const settle = (pick: (key: keyof typeof before) => boolean | number): typeof before => Object.fromEntries(keys.map((key) => [key, pick(key)])) as unknown as typeof before;
    const next = settle((key) => changed && !changed.includes(key) ? before[key] : asked[key]);
    // 거두는 항목을 먼저 적용하고, 기록한 뒤에 더 허용한다. 기록하지 못해도 거두는 것은 되고, 기록 없이 허용되지는 않는다.
    // 도중에 실패해도 이미 거둔 것은 하고 있는 조작에 전한다(#396).
    try {
      automation.updateSettings(settle((key) => key === "askOutside" ? before[key] || next[key] : key === "approvalWaitMinutes" ? before[key] : before[key] && next[key]));
      writeAudit(database, request.authUser!.id, "cli_prompt.settings.update", "cli_prompt_settings", "1", { ...next });
      automation.updateSettings(next);
    } finally { await onSaved?.(); }
    response.json(automation.settings());
  });
  return router;
}
