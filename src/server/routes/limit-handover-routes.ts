import { Router } from "express";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import type { LimitHandoverService } from "../services/limit-handover";
import { TextError } from "../core/text-error";

// 채팅마다 한도에 걸렸을 때 다른 곳에서 이어갈지 정하는 API(#234).
export function createLimitHandoverRouter(handovers: LimitHandoverService): Router {
  const router = Router();
  const chatId = (value: unknown): number => {
    const id = Number(value);
    if (!Number.isInteger(id) || id < 1) throw new TextError("채팅 번호가 올바르지 않습니다.");
    return id;
  };
  router.get("/chats/:id/limit-handover", (request, response, next) => {
    try { response.json({ handover: handovers.get(chatId(request.params.id)) }); } catch (error) { next(error); }
  });
  router.put("/chats/:id/limit-handover", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.json({ handover: handovers.set(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  return router;
}
