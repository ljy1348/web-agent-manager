import { Router } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { CliPromptAutomation } from "../services/cli-prompt-automation";

// CLI 권한 요청·업데이트·폴더 신뢰 자동 처리 정책은 관리자만 변경한다.
export function createCliPromptRouter(database: AppDatabase, automation: Pick<CliPromptAutomation, "settings" | "updateSettings">, onSaved?: () => void): Router {
  const router = Router();
  router.get("/admin/cli-prompt-settings", requireAdmin, (_request, response) => {
    response.json(automation.settings());
  });
  router.put("/admin/cli-prompt-settings", requireAdmin, (request: AuthenticatedRequest, response) => {
    const before = automation.settings();
    const asked = {
      autoUpdate: request.body?.autoUpdate === true,
      autoTrust: request.body?.autoTrust === true,
      autoApprove: request.body?.autoApprove === undefined ? before.autoApprove : request.body.autoApprove === true,
      askOutside: request.body?.askOutside === undefined ? before.askOutside : request.body.askOutside === true,
      browserAuto: request.body?.browserAuto === undefined ? before.browserAuto : request.body.browserAuto === true,
      browserSites: request.body?.browserSites === undefined ? before.browserSites : request.body.browserSites === true,
    };
    // 화면이 무엇을 바꿨는지 알려 주면 그 항목만 바꾼다. 나머지는 화면이 읽은 뒤 다른 기기에서 바꿨을 수 있다(#394).
    const changed: unknown[] | null = Array.isArray(request.body?.changed) ? request.body.changed : null; const keys = Object.keys(before) as Array<keyof typeof before>;
    const settle = (pick: (key: keyof typeof before) => boolean): typeof before => Object.fromEntries(keys.map((key) => [key, pick(key)])) as unknown as typeof before;
    const next = settle((key) => changed && !changed.includes(key) ? before[key] : asked[key]);
    // 거두는 항목을 먼저 적용하고, 기록한 뒤에 더 허용한다. 기록하지 못해도 거두는 것은 되고, 기록 없이 허용되지는 않는다.
    automation.updateSettings(settle((key) => key === "askOutside" ? before[key] || next[key] : before[key] && next[key]));
    writeAudit(database, request.authUser!.id, "cli_prompt.settings.update", "cli_prompt_settings", "1", { ...next });
    automation.updateSettings(next);
    onSaved?.();
    response.json(automation.settings());
  });
  return router;
}
