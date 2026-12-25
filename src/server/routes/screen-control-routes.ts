import { Router } from "express";
import { writeAudit } from "../core/audit";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { AppDatabase } from "../core/database";
import type { ScreenControlService } from "../services/screen/screen-control";

// 이 컴퓨터의 화면 조작을 켜고 멈추고 바로 시킨다(#216). 연결된 컴퓨터도 `system` 경로로 같은 요청을 받는다.
export function createScreenControlRouter(database: AppDatabase, screen: ScreenControlService): Router {
  const router = Router();
  const fail = (response: import("express").Response, error: unknown): void => { response.status(400).json({ error: error instanceof Error ? error.message : "처리하지 못했습니다." }); };
  router.get("/system/screen-control", requireAdmin, (_request, response) => { response.json(screen.state()); });
  router.put("/system/screen-control", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    try {
      const state = screen.save(request.body ?? {});
      writeAudit(database, request.authUser!.id, "screen_control.settings.update", "screen_control_settings", "1", { ...state.settings });
      response.json(state);
    } catch (error) { fail(response, error); }
  });
  router.post("/system/screen-control/start", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    screen.start(Number(request.body?.chatId), request.authUser!.id).then((state) => response.json(state)).catch((error: unknown) => fail(response, error));
  });
  router.post("/system/screen-control/stop", requireAdmin, (_request, response) => { screen.stop(); response.json(screen.state()); });
  router.post("/system/screen-control/command", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    screen.command(Number(request.body?.chatId), String(request.body?.text ?? "").slice(0, 1_000)).then((result) => response.json({ ...result, state: screen.state() })).catch((error: unknown) => fail(response, error));
  });
  return router;
}
