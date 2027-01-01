import { Router } from "express";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import type { PrWatchService } from "../services/pr-watch";
import { TextError } from "../core/text-error";

// 채팅마다 PR 리뷰·검사 실패 전달을 켜고 끄는 API(#163).
export function createPrWatchRouter(watches: PrWatchService): Router {
  const router = Router();
  const chatId = (value: unknown): number => {
    const id = Number(value);
    if (!Number.isInteger(id) || id < 1) throw new TextError("채팅 번호가 올바르지 않습니다.");
    return id;
  };
  router.get("/chats/:id/pr-watch", (request, response, next) => {
    try { response.json({ watch: watches.get(chatId(request.params.id)) }); } catch (error) { next(error); }
  });
  router.put("/chats/:id/pr-watch", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try { response.json({ watch: await watches.set(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  return router;
}
