import { Router, type NextFunction, type Response } from "express";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { ChatBrowserService } from "../services/chat-browser";
import type { BrowserComputers } from "../services/browser-computers";
import type { ChatGrants } from "../services/chat-grants";
import { phrase } from "../../shared/i18n";

// 채팅 옆 브라우저를 열고 닫고 승인하는 API(#288, #289). 화면과 조작은 실시간 연결로 주고받는다.
export function createBrowserRouter(browser: ChatBrowserService, grants: ChatGrants, computers?: Pick<BrowserComputers, "grants" | "revoke" | "allowanceChanged">): Router {
  const router = Router();
  // 로그인된 화면을 다루므로 모든 요청을 관리자만 쓴다.
  const handle = (run: (chatId: number, request: AuthenticatedRequest) => unknown, name = "browser") => async (request: AuthenticatedRequest, response: Response, next: NextFunction): Promise<void> => {
    const chatId = Number(request.params.id);
    if (!Number.isInteger(chatId) || chatId < 1) { response.status(400).json({ error: phrase("채팅 번호가 올바르지 않습니다.") }); return; }
    try { response.json({ [name]: await run(chatId, request) ?? null }); } catch (error) { next(error); }
  };
  const guards = [requireAdmin, requireNonTemporarySession];
  // 이 채팅에 계속 허용한 것을 보고 거둔다(#387). 브라우저를 끌 때까지만 허용한 사이트도 함께 보인다.
  // 다른 컴퓨터에서 브라우저를 열기로 했으면 그 로그인에 허용한 것도 함께 준다. 읽지 못했으면 unread에 그 컴퓨터의 이름을 적는다(#396).
  const granted = async (chatId: number): Promise<{ grants: unknown[]; unread?: string[] }> => {
    const other = await computers?.grants(chatId);
    return { ...other, grants: [...grants.list(chatId), ...browser.siteGrants(chatId), ...other?.grants ?? []] };
  };
  const answer = (run: (chatId: number, request: AuthenticatedRequest) => Promise<unknown>) => async (request: AuthenticatedRequest, response: Response, next: NextFunction): Promise<void> => {
    try { response.json(await run(Number(request.params.id), request)); } catch (error) { next(error); }
  };
  router.get("/chats/:id/grants", requireAdmin, answer(granted));
  router.post("/chats/:id/grants/revoke", requireAdmin, requireNonTemporarySession, answer(async (chatId, request) => {
    const { kind, target, computerId } = request.body ?? {}; const userId = request.authUser!.id;
    if (computerId !== undefined) await computers?.revoke(chatId, computerId, { kind, target });
    else if (kind === "site" || kind === "attached-site") browser.revokeSite(chatId, kind, target, userId); else grants.revoke(chatId, kind, target, userId);
    return granted(chatId);
  }));
  router.get("/chats/:id/browser", ...guards, handle((chatId) => browser.state(chatId)));
  // 직접 그린 화면이 쓰는 그림과 글꼴(#376). 이름은 이 브라우저가 연 페이지의 것만 있다.
  router.get("/chats/:id/browser/asset/:name", ...guards, async (request, response, next) => {
    try {
      const asset = await browser.mirrorAsset(Number(request.params.id), String(request.params.name));
      if (!asset) { response.status(404).end(); return; }
      response.set({ "Content-Type": asset.type, "Cache-Control": "private, max-age=86400, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" }).send(asset.data);
    } catch (error) { next(error); }
  });
  router.post("/chats/:id/browser/open", ...guards, handle((chatId, request) => browser.open(chatId, request.body?.url, request.authUser!.id, request.body?.language)));
  router.post("/chats/:id/browser/warm", ...guards, handle((chatId, request) => browser.warm(chatId, request.authUser!.id, request.body?.language)));
  router.post("/chats/:id/browser/attach", ...guards, handle((chatId, request) => browser.attach(chatId, request.body?.channel, request.authUser!.id)));
  router.post("/chats/:id/browser/command", ...guards, handle((chatId, request) => browser.command(chatId, request.body?.command, request.body?.tab, request.body?.device)));
  router.get("/chats/:id/browser/problems", ...guards, handle((chatId) => browser.listProblems(chatId), "problems"));
  router.post("/chats/:id/browser/pick", ...guards, handle((chatId, request) => browser.pick(chatId, request.body?.x, request.body?.y), "pick"));
  router.post("/chats/:id/browser/approval", ...guards, handle((chatId, request) => browser.decide(chatId, request.body?.id, request.body?.allow, request.authUser!.id, request.body?.keep)));
  // 이 컴퓨터에 먼저 적용하고, 다른 컴퓨터에서 하고 있는 조작이 따른 뒤에 답한다(#396). 기록하지 못해 오류가 나도 거둔 것은 전한다.
  const setting = (change: (chatId: number, enabled: unknown, userId: number) => unknown) => handle(async (chatId, request) => {
    try { return change(chatId, request.body?.enabled, request.authUser!.id); } finally { await computers?.allowanceChanged(chatId); }
  }, "auto");
  router.put("/chats/:id/browser-sites", ...guards, setting((...change) => browser.setAutoSites(...change)));
  router.put("/chats/:id/browser-auto", ...guards, setting((...change) => browser.setAuto(...change)));
  router.post("/chats/:id/browser/dialog", ...guards, handle((chatId, request) => browser.answerDialog(chatId, request.body?.accept, request.body?.text, request.body?.id)));
  router.post("/chats/:id/browser/close", ...guards, handle((chatId) => browser.close(chatId)));
  router.get("/chats/:id/browser/app", ...guards, handle((chatId) => browser.appStatus(chatId), "app"));
  router.post("/chats/:id/browser/app", ...guards, handle((chatId, request) => browser.changeApp(chatId, request.body, request.authUser!.id), "app"));
  router.delete("/chats/:id/browser/data", ...guards, handle((chatId, request) => browser.clear(chatId, request.authUser!.id)));
  // 쓰던 브라우저에서 받은 로그인과 북마크(#290). 다른 컴퓨터의 프로젝트에는 메인이 이 주소로 전한다.
  const project = (run: (projectId: number, request: AuthenticatedRequest) => unknown) => async (request: AuthenticatedRequest, response: Response, next: NextFunction): Promise<void> => {
    try { response.json(await run(Number(request.params.id), request) ?? {}); } catch (error) { next(error); }
  };
  router.get("/projects/:id/browser-import", ...guards, project((projectId) => browser.imports(projectId)));
  router.post("/projects/:id/browser-import", ...guards, project((projectId, request) => browser.importLogin(projectId, request.body)));
  return router;
}
