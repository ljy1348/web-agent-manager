import { Router } from "express";
import { writeAudit } from "../core/audit";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { AppDatabase } from "../core/database";
import type { DecisionModelService } from "../services/decision-model";

// 이 컴퓨터의 결정 모델을 보고 고르고 시험한다(#216). 연결된 컴퓨터도 `system` 경로로 같은 요청을 받는다.
export function createDecisionModelRouter(database: AppDatabase, models: DecisionModelService): Router {
  const router = Router();
  router.get("/system/decision-model", requireAdmin, (_request, response, next) => { models.state().then((state) => response.json(state)).catch(next); });
  router.put("/system/decision-model", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    models.save(request.body).then((state) => {
      writeAudit(database, request.authUser!.id, "decision_model.settings.update", "decision_model_settings", "1", { choice: state.settings.choice, enabled: state.settings.enabled });
      response.json(state);
    }).catch((error: unknown) => response.status(400).json({ error: error instanceof Error ? error.message : "저장하지 못했습니다." }));
  });
  router.post("/system/decision-model/trial", requireAdmin, (_request, response, next) => {
    try { models.startTrial(); } catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "시험을 시작하지 못했습니다." }); return; }
    models.state().then((state) => response.json(state)).catch(next);
  });
  return router;
}
