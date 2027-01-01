import { Router } from "express";
import { isLimitedViewer, type AuthenticatedRequest } from "../core/auth";
import type { ChatSearchService } from "../services/chat-search";

// 지난 대화 내용 검색 API(#162). /chats/:id보다 먼저 등록해야 한다.
export function createChatSearchRouter(search: ChatSearchService): Router {
  const router = Router();
  router.get("/chats/search", (request: AuthenticatedRequest, response, next) => {
    try {
      const projectId = Number(request.query.projectId);
      response.json(search.search(typeof request.query.q === "string" ? request.query.q : "", { projectId: Number.isInteger(projectId) && projectId > 0 ? projectId : null,
        // 백업을 되돌려 여는 화면만 청한다. 되돌리는 일은 관리자만 하므로 다른 계정과 손님에게는 주지 않는다(#405).
        backups: request.query.backups === "1" && request.authUser?.role === "admin" && !isLimitedViewer(request) }));
    } catch (error) {
      next(error);
    }
  });
  return router;
}
