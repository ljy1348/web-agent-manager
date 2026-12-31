import { Router } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import { auditedChange, writeAudit } from "../core/audit";
import type { CliPromptAutomation } from "../services/cli-prompt-automation";

// CLI 권한 요청·업데이트·폴더 신뢰 자동 처리 정책은 관리자만 변경한다.
export function createCliPromptRouter(database: AppDatabase, automation: Pick<CliPromptAutomation, "settings" | "updateSettings">, onSaved?: () => void): Router {
  const router = Router();
  router.get("/admin/cli-prompt-settings", requireAdmin, (_request, response) => {
    response.json(automation.settings());
  });
  router.put("/admin/cli-prompt-settings", requireAdmin, (request: AuthenticatedRequest, response) => {
    const before = automation.settings();
    const next = {
      autoUpdate: request.body?.autoUpdate === true,
      autoTrust: request.body?.autoTrust === true,
      autoApprove: request.body?.autoApprove === undefined ? before.autoApprove : request.body.autoApprove === true,
      askOutside: request.body?.askOutside === undefined ? before.askOutside : request.body.askOutside === true,
      browserAuto: request.body?.browserAuto === undefined ? before.browserAuto : request.body.browserAuto === true,
      browserSites: request.body?.browserSites === undefined ? before.browserSites : request.body.browserSites === true,
    };
    const { askOutside: asked, ...allowed } = before; const { askOutside, ...allows } = next;
    const loosens = asked && !askOutside || Object.entries(allows).some(([key, on]) => on && !allowed[key as keyof typeof allowed]);
    auditedChange(loosens, () => automation.updateSettings(next), () => writeAudit(database, request.authUser!.id, "cli_prompt.settings.update", "cli_prompt_settings", "1", next));
    onSaved?.();
    response.json(automation.settings());
  });
  return router;
}
