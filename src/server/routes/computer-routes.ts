import { Router } from "express";
import { DISK_LIMITS, MUTE_HOURS, type SystemSummary, type WatchedComputer } from "../../shared/computer-status";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";
import type { ComputerAlertService } from "../services/computer-alerts";
import type { ComputerStatusService } from "../services/computer-status";

// 이 컴퓨터의 요약과, 메인이 모은 전체 컴퓨터 현황(#271), 이상 알림 설정(#272).
export function createComputerRouter(database: AppDatabase, computers: ComputerStatusService, alerts: ComputerAlertService, readLocal: () => SystemSummary | null, channelReady: () => boolean): Router {
  const router = Router();
  const view = (): { computers: WatchedComputer[]; channelReady: boolean } => ({ computers: alerts.describe(computers.list()), channelReady: channelReady() });
  router.get("/system/summary", (_request, response) => {
    const summary = readLocal();
    if (!summary) return response.status(503).json({ error: "아직 상태를 재고 있습니다." });
    return response.json(summary);
  });
  router.get("/federation/computers", requireAdmin, (_request, response) => response.json(view()));
  router.post("/federation/computers/refresh", requireAdmin, async (_request, response, next) => {
    try { await computers.refresh(); response.json(view()); } catch (error) { next(error); }
  });
  router.put("/federation/computers/:id", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const mode = request.body?.mode;
      if (mode !== "always" && mode !== "sometimes") throw new TextError("상시와 수시 중에서 골라 주세요.");
      const id = String(request.params.id);
      if (!computers.setMode(id, mode)) throw new TextError("컴퓨터를 찾을 수 없습니다.", {}, 404);
      writeAudit(database, request.authUser!.id, "computer.mode", "computer", id, { mode });
      response.json(view());
    } catch (error) { next(error); }
  });
  // 알림 잠시 멈추기, 메모리 알림, 볼륨별 디스크 기준을 하나씩 바꾼다.
  router.put("/federation/computers/:id/alerts", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const id = String(request.params.id);
      const computer = computers.list().find((item) => item.id === id);
      if (!computer) throw new TextError("컴퓨터를 찾을 수 없습니다.", {}, 404);
      const { muteHours, memory, disk } = (request.body ?? {}) as Record<string, any>;
      let change: Record<string, unknown>;
      if (muteHours === 0 || MUTE_HOURS.includes(muteHours)) { change = { muteHours }; alerts.mute(id, muteHours); }
      else if (typeof memory === "boolean") { change = { memory }; alerts.setLimits(id, { memory }); }
      else if (DISK_LIMITS.includes(disk?.limit) && computer.summary?.disks.some((item) => item.mount === disk.mount)) { change = { mount: disk.mount, limit: disk.limit }; alerts.setLimits(id, { disk: { mount: disk.mount, limit: disk.limit } }); }
      else throw new TextError("바꿀 알림 설정을 확인해 주세요.");
      writeAudit(database, request.authUser!.id, "computer.alerts", "computer", id, change);
      response.json(view());
    } catch (error) { next(error); }
  });
  return router;
}
