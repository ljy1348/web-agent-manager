import { Router, type NextFunction, type Request, type Response } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import { LOCAL_BUILD_MODES, type SelfUpdateService } from "../services/self-update";
import { errorBody } from "../core/text-error";
import { phrase } from "../../shared/i18n";

// 새 버전 확인·설치 API. 상태는 필수 업데이트 안내를 위해 모든 사용자가 읽고, 나머지는 관리자만 쓴다(#118).
export function createUpdateRouter(database: AppDatabase, updates: SelfUpdateService): Router {
  const router = Router();
  router.get("/admin/updates", (_request, response) => { updates.refreshLocal(); response.json(updates.status()); });
  router.post("/admin/updates/check", requireAdmin, async (_request, response) => {
    await updates.check();
    updates.refreshLocal();
    response.json(updates.status());
  });
  router.put("/admin/updates/settings", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    // 이 컴퓨터에서 만든 앱을 쓰는 방식만 바꾸는 요청이면 자동 패치 설정은 그대로 둔다(#357).
    if (request.body?.localBuilds !== undefined) {
      const mode = LOCAL_BUILD_MODES.find((item) => item === request.body.localBuilds);
      if (!mode) { response.status(400).json({ error: phrase("이 컴퓨터에서 만든 앱을 쓰는 방식을 알 수 없습니다.") }); return; }
      try {
        const status = updates.setLocalBuilds(mode);
        writeAudit(database, request.authUser!.id, "app_update.settings", "app_update", "1", { localBuilds: mode });
        response.json(status);
      } catch (error) { response.status(409).json(errorBody(error)); }
      return;
    }
    const autoPatch = request.body?.autoPatch === true;
    const status = updates.setAutoPatch(autoPatch);
    writeAudit(database, request.authUser!.id, "app_update.settings", "app_update", "1", { autoPatch });
    response.json(status);
  });
  router.post("/admin/updates/install", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    const version = String(request.body?.version ?? "");
    try {
      const status = updates.install(version);
      writeAudit(database, request.authUser!.id, "app_update.install", "app_update", version, { from: status.current });
      response.status(202).json(status);
    } catch (error) {
      response.status(409).json(errorBody(error));
    }
  });
  return router;
}

// 필수 업데이트가 있으면 업데이트와 그에 필요한 본인 확인(지문) API만 남기고 막는다. 비밀번호 확인은 이보다 앞의 /auth 경로다. 실행 중인 CLI의 훅은 /internal 경로라 끊기지 않는다.
export function createRequiredUpdateGate(updates: Pick<SelfUpdateService, "status">) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (/^\/(?:admin\/updates|logs\/client|mobile\/biometric)(?:\/|$)/i.test(request.path) || !updates.status().required) return next();
    response.status(426).json({ error: phrase("필수 업데이트를 설치해야 계속 사용할 수 있습니다."), updateRequired: true });
  };
}
