import { Router } from "express";
import type { SystemSummary } from "../../shared/computer-status";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";
import type { ComputerStatusService } from "../services/computer-status";

// 이 컴퓨터의 요약과, 메인이 모은 전체 컴퓨터 현황(#271).
export function createComputerRouter(database: AppDatabase, computers: ComputerStatusService, readLocal: () => SystemSummary | null): Router {
  const router = Router();
  router.get("/system/summary", (_request, response) => {
    const summary = readLocal();
    if (!summary) return response.status(503).json({ error: "아직 상태를 재고 있습니다." });
    return response.json(summary);
  });
  router.get("/federation/computers", requireAdmin, (_request, response) => response.json({ computers: computers.list() }));
  router.post("/federation/computers/refresh", requireAdmin, async (_request, response, next) => {
    try { await computers.refresh(); response.json({ computers: computers.list() }); } catch (error) { next(error); }
  });
  router.put("/federation/computers/:id", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const mode = request.body?.mode;
      if (mode !== "always" && mode !== "sometimes") throw new TextError("상시와 수시 중에서 골라 주세요.");
      const id = String(request.params.id);
      if (!computers.setMode(id, mode)) throw new TextError("컴퓨터를 찾을 수 없습니다.", {}, 404);
      writeAudit(database, request.authUser!.id, "computer.mode", "computer", id, { mode });
      response.json({ computers: computers.list() });
    } catch (error) { next(error); }
  });
  return router;
}
