import { Router } from "express";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import type { GoalLoopService } from "../services/goal-loop";
import { TextError } from "../core/text-error";

// 채팅의 목표 반복을 시작하고 멈추는 API(#164).
export function createGoalRouter(goals: GoalLoopService): Router {
  const router = Router();
  const chatId = (value: unknown): number => {
    const id = Number(value);
    if (!Number.isInteger(id) || id < 1) throw new TextError("채팅 번호가 올바르지 않습니다.");
    return id;
  };
  router.get("/chats/:id/goal", (request, response, next) => {
    try { response.json({ goal: goals.latest(chatId(request.params.id)) }); } catch (error) { next(error); }
  });
  router.post("/chats/:id/goal", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.status(201).json({ goal: goals.start(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  router.delete("/chats/:id/goal", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try { response.json({ goal: await goals.stop(chatId(request.params.id), request.authUser!) }); } catch (error) { next(error); }
  });
  return router;
}
