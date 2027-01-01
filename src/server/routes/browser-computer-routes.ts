import { Router, type NextFunction, type Response } from "express";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { isFromMain } from "../core/network";
import { TextError } from "../core/text-error";
import type { BrowserComputers } from "../services/browser-computers";
import type { BrowserSeatService } from "../services/browser-seats";

// 채팅 옆 브라우저를 켤 컴퓨터를 고르는 API와, 다른 컴퓨터의 채팅에 이 컴퓨터의 브라우저를 빌려주는 API(#396)
export function createBrowserComputerRouter(computers: BrowserComputers, seats: BrowserSeatService): Router {
  const router = Router();
  const handle = (run: (request: AuthenticatedRequest, response: Response) => unknown) => async (request: AuthenticatedRequest, response: Response, next: NextFunction): Promise<void> => {
    try { const answer = await run(request, response); if (!response.destroyed) response.json(answer ?? {}); } catch (error) { if (!response.destroyed) next(error); }
  };
  const chatOf = (request: AuthenticatedRequest): number => {
    const chatId = Number(request.params.id);
    if (!Number.isSafeInteger(chatId) || chatId < 1) throw new TextError("채팅 번호가 올바르지 않습니다.");
    return chatId;
  };
  router.get("/chats/:id/browser-computer", requireAdmin, requireNonTemporarySession, handle(async (request) => ({ place: await computers.place(chatOf(request)) })));
  router.put("/chats/:id/browser-computer", requireAdmin, requireNonTemporarySession, handle(async (request) => {
    const { computer } = request.body ?? {};
    if (computer !== null && typeof computer !== "string") throw new TextError("브라우저를 열 컴퓨터를 골라 주세요.");
    return { place: await computers.choose(chatOf(request), computer, request.authUser!.id) };
  }));
  // 다른 컴퓨터에 뜬 승인 카드의 답(#449). 이 채팅이 이어서 할 수 있는지 여기에서 본 다음에 그 컴퓨터에 전한다.
  router.post("/chats/:id/browser-computer/approval", requireAdmin, requireNonTemporarySession, handle(async (request) => ({ browser: await computers.answer(chatOf(request), request.body?.computer, request.body ?? {}) })));

  // 아래는 연결된 메인만 부른다. 메인의 채팅이 쓰는 자리에만 쓸 수 있다.
  const lend = (run: (request: AuthenticatedRequest, response: Response) => unknown) => handle((request, response) => {
    // 화면이 중계로 부르면 최근 본인 확인 없이 자동 허용을 켠 것처럼 꾸밀 수 있어, 메인이 스스로 보낸 것만 받는다.
    if (!isFromMain(request) || !request.recentReauth) throw new TextError("연결된 컴퓨터만 쓸 수 있습니다.", {}, 403);
    return run(request, response);
  });
  router.post("/chats/browser-seats", requireAdmin, requireNonTemporarySession, lend(async (request) => ({ seat: await seats.open(request.body) })));
  router.post("/chats/browser-seats/release", requireAdmin, requireNonTemporarySession, lend((request) => seats.release(request.body)));
  router.post("/chats/browser-seats/leave", requireAdmin, requireNonTemporarySession, lend((request) => seats.leave(request.body)));
  router.put("/chats/:id/browser/allowance", requireAdmin, requireNonTemporarySession, lend((request) => seats.allow(chatOf(request), request.body)));
  router.post("/chats/:id/browser/agent", requireAdmin, requireNonTemporarySession, lend(async (request, response) => {
    // 답을 보내기 전에 연결이 닫히면 부탁한 쪽이 없어진 것이다.
    const gone = new AbortController(); response.once("close", () => { if (!response.writableEnded) gone.abort(); });
    return { result: await seats.run(chatOf(request), request.body, gone.signal) };
  }));
  return router;
}
