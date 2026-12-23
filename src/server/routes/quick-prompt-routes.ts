import { Router } from "express";
import { requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { QuickPromptService } from "../services/quick-prompts";

// 로그인한 계정의 자주 쓰는 문구를 읽고 바꾸는 API를 만든다(#160).
export function createQuickPromptRouter(prompts: QuickPromptService): Router {
  const router = Router();
  router.get("/quick-prompts", (request: AuthenticatedRequest, response) => {
    response.json({ prompts: prompts.list(request.authUser!.id) });
  });
  router.post("/quick-prompts", requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try { response.status(201).json({ prompt: prompts.create(request.authUser!.id, request.body?.text) }); } catch (error) { next(error); }
  });
  router.put("/quick-prompts/:id", requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try { response.json({ prompt: prompts.update(request.authUser!.id, Number(request.params.id), request.body?.text) }); } catch (error) { next(error); }
  });
  router.delete("/quick-prompts/:id", requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try { prompts.delete(request.authUser!.id, Number(request.params.id)); response.status(204).end(); } catch (error) { next(error); }
  });
  return router;
}
