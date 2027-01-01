import { Router } from "express";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import type { SecurityScanService } from "../services/security-scan";
import { TextError } from "../core/text-error";

// 채팅의 프로젝트에서 취약점을 검사하고 고치는 API(#213).
export function createSecurityScanRouter(scans: SecurityScanService): Router {
  const router = Router();
  const chatId = (value: unknown): number => {
    const id = Number(value);
    if (!Number.isInteger(id) || id < 1) throw new TextError("채팅 번호가 올바르지 않습니다.");
    return id;
  };
  router.get("/chats/:id/security-scan", requireAdmin, (request, response, next) => {
    try { response.json({ scan: scans.latest(chatId(request.params.id)) }); } catch (error) { next(error); }
  });
  router.get("/chats/:id/security-scan/options", requireAdmin, async (request, response, next) => {
    try { response.json(await scans.options(chatId(request.params.id))); } catch (error) { next(error); }
  });
  router.get("/chats/:id/security-scan/files", requireAdmin, async (request, response, next) => {
    try { response.json(await scans.files(chatId(request.params.id), typeof request.query.code === "string" ? request.query.code : null)); } catch (error) { next(error); }
  });
  router.post("/chats/:id/security-scan", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try { response.status(201).json({ scan: await scans.start(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  router.post("/chats/:id/security-scan/fix", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.json({ scan: scans.fix(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  router.post("/chats/:id/security-scan/retest", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try { response.json({ scan: await scans.retest(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  router.post("/chats/:id/security-scan/dismiss", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.json({ scan: scans.dismiss(chatId(request.params.id), request.body ?? {}, request.authUser!) }); } catch (error) { next(error); }
  });
  router.delete("/chats/:id/security-scan", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try { response.json({ scan: await scans.stop(chatId(request.params.id), request.authUser!) }); } catch (error) { next(error); }
  });
  return router;
}
