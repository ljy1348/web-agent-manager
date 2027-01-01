import { Router } from "express";
import { ZipArchive } from "archiver";
import type { AppDatabase } from "../core/database";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { BrowserLinkService } from "../services/browser-links";
import { phrase } from "../../shared/i18n";

// 확장 프로그램이 로그인 없이 부르는 주소. 연결 코드를 가진 쪽만 통과한다(#290).
export function createBrowserLinkSyncRouter(links: BrowserLinkService): Router {
  const router = Router();
  router.post("/browser-link/sync", async (request, response, next) => {
    try {
      const token = /^Bearer ([\w-]{32,256})$/.exec(request.headers.authorization ?? "")?.[1];
      const result = token ? await links.receive(token, request.body) : null;
      if (!result) { response.status(401).json({ error: phrase("WAM에서 연결이 끊겼습니다. 새 코드로 다시 연결해 주세요.") }); return; }
      response.json(result);
    } catch (error) { next(error); }
  });
  return router;
}

// 연결 코드를 만들고 끊는 관리자 화면의 API. 다른 컴퓨터의 프로젝트도 메인에서 관리한다.
export function createBrowserLinkRouter(database: AppDatabase, links: BrowserLinkService, extensionDir: string): Router {
  const router = Router();
  const guards = [requireAdmin, requireNonTemporarySession];
  const nodeOf = (value: unknown): string | null => typeof value === "string" && value ? value : null;
  router.get("/browser-links", ...guards, (request, response) => { response.json({ links: links.list(nodeOf(request.query.nodeId), Number(request.query.projectId)) }); });
  router.post("/browser-links", ...guards, (request: AuthenticatedRequest, response, next) => {
    try {
      const { link, token } = links.create(nodeOf(request.body?.nodeId), Number(request.body?.projectId), String(request.body?.projectName ?? ""), request.authUser!.id);
      writeAudit(database, request.authUser!.id, "browser_link.create", "browser_link", link.id, { projectId: link.project_id, nodeId: link.node_id });
      response.status(201).json({ link, token });
    } catch (error) { next(error); }
  });
  router.post("/browser-links/:id/remove", ...guards, (request: AuthenticatedRequest, response) => {
    const id = String(request.params.id);
    if (links.remove(id)) writeAudit(database, request.authUser!.id, "browser_link.remove", "browser_link", id);
    response.json({ removed: true });
  });
  // 폴더째 설치하는 확장 프로그램을 내려받는다.
  router.get("/browser-links/extension.zip", ...guards, (_request, response, next) => {
    response.attachment("wam-browser-extension.zip");
    const archive = new ZipArchive({ zlib: { level: 6 } });
    archive.on("error", next);
    archive.pipe(response);
    archive.directory(extensionDir, "wam-browser-extension");
    void archive.finalize();
  });
  return router;
}
