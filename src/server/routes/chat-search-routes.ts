import { Router } from "express";
import type { ChatSearchService } from "../services/chat-search";

// 지난 대화 내용 검색 API(#162). /chats/:id보다 먼저 등록해야 한다.
export function createChatSearchRouter(search: ChatSearchService): Router {
  const router = Router();
  router.get("/chats/search", (request, response, next) => {
    try {
      const projectId = Number(request.query.projectId);
      response.json(search.search(typeof request.query.q === "string" ? request.query.q : "", { projectId: Number.isInteger(projectId) && projectId > 0 ? projectId : null }));
    } catch (error) {
      next(error);
    }
  });
  return router;
}
