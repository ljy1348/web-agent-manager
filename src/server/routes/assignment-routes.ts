import { Router } from "express";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import type { AssignmentService } from "../services/assignment-runner";
import { TextError } from "../core/text-error";

// 채팅에서 제한시간이 있는 과제를 시작하고 이어 가고 멈추는 API(#211).
export function createAssignmentRouter(assignments: AssignmentService): Router {
  const router = Router();
  const chatId = (value: unknown): number => {
    const id = Number(value);
    if (!Number.isInteger(id) || id < 1) throw new TextError("채팅 번호가 올바르지 않습니다.");
    return id;
  };
  router.get("/chats/:id/assignment", requireAdmin, (request, response, next) => {
    try { response.json({ assignment: assignments.latest(chatId(request.params.id)) }); } catch (error) { next(error); }
  });
  router.get("/chats/:id/assignment/options", requireAdmin, (_request, response, next) => { assignments.options().then((options) => response.json(options)).catch(next); });
  // 가린 대화 기록을 내려받는다. 제출할지는 사용자가 읽어 보고 정한다.
  router.get("/chats/:id/assignment/transcript", requireAdmin, (request, response, next) => {
    try { response.json({ filename: "ai-transcript.md", content: assignments.transcript(chatId(request.params.id)) }); } catch (error) { next(error); }
  });
  router.post("/chats/:id/assignment", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try { response.status(201).json({ assignment: await assignments.start(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  router.post("/chats/:id/assignment/resume", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.json({ assignment: assignments.resume(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  router.delete("/chats/:id/assignment", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try { response.json({ assignment: await assignments.stop(chatId(request.params.id), request.authUser!) }); } catch (error) { next(error); }
  });
  return router;
}
