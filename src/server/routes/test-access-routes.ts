import { Router } from "express";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { TestAccessService } from "../services/test-access";
import { phrase } from "../../shared/i18n";

// 시험할 기기가 로그인 없이 부르는 주소(#371). 미리 지문을 알린 비밀값을 5초 안에 가져와야만 들어온다.
export function createTestAccessEnterRouter(access: TestAccessService): Router {
  const router = Router();
  router.post("/test-access/enter", (request, response) => {
    if (access.enter(request, response)) response.json({ ok: true }); else response.status(404).json({ error: phrase("지금 받을 수 있는 시험 접속이 없습니다.") });
  });
  return router;
}

// 시험 접속을 켜고 끄고, 하던 시험을 끊는 관리자 API.
export function createTestAccessRouter(access: TestAccessService): Router {
  const router = Router();
  const guards = [requireAdmin, requireNonTemporarySession];
  router.get("/admin/test-access", ...guards, (_request, response) => { response.json(access.state()); });
  router.put("/admin/test-access", ...guards, async (request: AuthenticatedRequest, response, next) => { try { response.json(await access.setEnabled(request.body?.enabled, request.authUser!.id)); } catch (error) { next(error); } });
  router.post("/admin/test-access/finish", ...guards, async (_request, response, next) => { try { await access.end(phrase("관리자가 끊었습니다.")); response.json(access.state()); } catch (error) { next(error); } });
  return router;
}
