import { Router } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import { AgentIntegrationManager, isAgentIntegrationProvider } from "../services/agent-integration";
import { disabledProviders } from "../services/provider-preferences";
import { TextError } from "../core/text-error";

// 공급자 설치 감지와 관리자 전용 web-agent-manager 스킬·MCP 연결 API를 구성한다.
export function createAgentIntegrationRouter(database: AppDatabase, integrations: AgentIntegrationManager): Router {
  const router = Router();
  router.get("/agent-integrations", requireAdmin, async (_request, response, next) => {
    try {
      // 관리자가 끈 공급자는 "에이전트 연동 필요" 안내 대상에서 뺀다(#194).
      const status = await integrations.status();
      const disabled = disabledProviders(database);
      response.json({ ...status, integrations: status.integrations.filter((item) => !disabled.has(item.provider)) });
    } catch (error) {
      next(error);
    }
  });
  router.post("/agent-integrations/:provider/install", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const provider = request.params.provider;
      if (!isAgentIntegrationProvider(provider)) throw new TextError("지원하지 않는 공급자입니다.");
      const result = await integrations.install(provider);
      writeAudit(database, request.authUser!.id, "agent.integration_install", "provider", provider, {
        skillsInstalled: result.skills.installed.length,
        skillsSkipped: result.skills.skipped.length,
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });
  return router;
}
