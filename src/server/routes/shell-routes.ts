import { Router, type NextFunction, type Response } from "express";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { ChatShellService } from "../services/chat-shells";
import { phrase } from "../../shared/i18n";

// 채팅 옆 터미널을 열고 닫고 승인하는 API(#313). 화면과 입력은 실시간 연결로 주고받는다.
export function createShellRouter(shells: ChatShellService): Router {
  const router = Router();
  const handle = (run: (chatId: number, request: AuthenticatedRequest) => unknown) => (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    const chatId = Number(request.params.id);
    if (!Number.isInteger(chatId) || chatId < 1) { response.status(400).json({ error: phrase("채팅 번호가 올바르지 않습니다.") }); return; }
    try { response.json({ shells: run(chatId, request) }); } catch (error) { next(error); }
  };
  const guards = [requireAdmin, requireNonTemporarySession];
  router.get("/chats/:id/shells", ...guards, handle((chatId) => shells.state(chatId)));
  router.post("/chats/:id/shells", ...guards, handle((chatId, request) => shells.create(chatId, request.authUser!.id, request.body?.forCommand === true)));
  router.post("/chats/:id/shells/approval", ...guards, handle((chatId, request) => shells.decide(chatId, request.body?.id, request.body?.decision, request.authUser!.id)));
  router.delete("/chats/:id/shells/:shellId", ...guards, handle((chatId, request) => shells.close(chatId, request.params.shellId, request.authUser!.id)));
  return router;
}
