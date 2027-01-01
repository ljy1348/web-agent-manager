import { Router } from "express";
import { requireAdmin, requireRegularAccount, type AuthenticatedRequest } from "../core/auth";
import { MAX_MEMORY_BYTES, type SharedMemoryService } from "../services/shared-memory";
import { TextError } from "../core/text-error";

// 네 공급자가 함께 쓰는 공용 기억을 보고 고치는 API(#165). 연결된 컴퓨터에도 허용된 instructions 아래에 둔다.
export function createSharedMemoryRouter(memories: SharedMemoryService): Router {
  const router = Router();
  const project = (value: unknown): number | null => {
    if (value === undefined || value === null || value === "") return null;
    const id = Number(value);
    if (!Number.isInteger(id) || id < 1) throw new TextError("프로젝트 번호가 올바르지 않습니다.");
    return id;
  };
  router.get("/instructions/memories", requireRegularAccount, (request, response, next) => {
    try { const id = project(request.query.projectId); response.json({ memories: memories.list(id), usedBytes: memories.usedBytes(id), maxBytes: MAX_MEMORY_BYTES }); } catch (error) { next(error); }
  });
  router.post("/instructions/memories", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.status(201).json({ memory: memories.add(request.body ?? {}, project(request.body?.projectId), request.authUser!) }); } catch (error) { next(error); }
  });
  router.patch("/instructions/memories/:id", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.json({ memory: memories.update(Number(request.params.id), request.body ?? {}, project(request.body?.projectId), request.authUser!) }); } catch (error) { next(error); }
  });
  router.delete("/instructions/memories/:id", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { memories.remove(Number(request.params.id), request.authUser!); response.status(204).end(); } catch (error) { next(error); }
  });
  return router;
}
