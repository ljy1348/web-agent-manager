import { Router, type NextFunction, type Response } from "express";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { TextError } from "../core/text-error";
import type { ChatPhoneService } from "../services/chat-phones";
import type { MobileDeviceTrustService } from "../services/mobile-device-trust";
import type { PhoneHub } from "../services/phone-hub";
import type { PhoneMains } from "../services/phone-relay";
import { phrase } from "../../shared/i18n";

export interface PhoneRouterDependencies { phones: ChatPhoneService; hub: PhoneHub; mains: PhoneMains; trust: Pick<MobileDeviceTrustService, "sessionDeviceId"> }

// AI가 다루는 휴대폰의 API(#372). 화면이 쓰는 것, 휴대폰의 앱이 쓰는 것, 연결된 메인이 쓰는 것으로 나뉜다.
export function createPhoneRouter({ phones, hub, mains, trust }: PhoneRouterDependencies): Router {
  const router = Router();
  const guards = [requireAdmin, requireNonTemporarySession];
  const handle = (run: (request: AuthenticatedRequest, signal: AbortSignal) => unknown) => async (request: AuthenticatedRequest, response: Response, next: NextFunction): Promise<void> => {
    // 기다리는 동안 상대가 끊으면 다음 일을 넘기지 않는다.
    const gone = new AbortController(); response.once("close", () => gone.abort());
    try { const result = await run(request, gone.signal); if (!gone.signal.aborted) response.json(result); } catch (error) { if (!gone.signal.aborted) next(error); }
  };
  const chatOf = (request: AuthenticatedRequest): number => {
    const chatId = Number(request.params.id); if (!Number.isInteger(chatId) || chatId < 1) throw new TextError("채팅 번호가 올바르지 않습니다.", {}, 400);
    return chatId;
  };
  router.get("/chats/:id/phone", ...guards, handle((request) => ({ state: phones.state(chatOf(request)), phones: phones.list(request.authUser!.id), autoForAll: phones.isAutoForAll() })));
  router.post("/chats/:id/phone/approval", ...guards, handle((request) => ({ state: phones.approve(chatOf(request), request.body?.id, request.body?.allow, request.authUser!.id) })));
  router.post("/chats/:id/phone/stop", ...guards, handle((request) => ({ state: phones.stop(chatOf(request), request.authUser!.id) })));
  router.post("/chats/:id/phone/resume", ...guards, handle((request) => ({ state: phones.resume(chatOf(request)) })));
  router.put("/chats/:id/phone-auto", ...guards, handle((request) => ({ auto: phones.setAuto(chatOf(request), request.body?.enabled, request.authUser!.id) })));

  // 기기 서명으로 등록한 휴대폰의 앱만 받는다. 어느 휴대폰인지는 앱이 적은 것이 아니라 로그인에 묶인 기기로 정한다.
  const deviceOf = (request: AuthenticatedRequest): string => {
    const id = trust.sessionDeviceId(request.authUser!.id, request.authSession?.id ?? 0);
    if (!id) throw new TextError("이 휴대폰이 등록되지 않았습니다. 앱에서 다시 로그인하고 기기를 등록해 주세요.", {}, 403);
    return id;
  };
  router.post("/mobile/phone/register", requireAdmin, handle((request) => hub.register(deviceOf(request), request.authUser!.id, request.body ?? {})));
  router.post("/mobile/phone/next", requireAdmin, handle((request, signal) => hub.next(deviceOf(request), request.body?.answer, signal)));
  router.post("/mobile/phone/check", requireAdmin, handle(async (request) => ({ verdict: await hub.check(deviceOf(request), request.body?.id, request.body?.screen) })));
  router.post("/mobile/phone/stopped", requireAdmin, handle((request) => hub.stopped(deviceOf(request), request.body ?? {})));

  // 이 컴퓨터를 관리하는 메인만 부른다.
  const fromMain = (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    if (!request.federationAuthenticated) { response.status(403).json({ error: phrase("연결된 메인 WAM만 사용할 수 있습니다.") }); return; }
    next();
  };
  router.post("/phones/relay/next", requireAdmin, fromMain, handle(async (request, signal) => ({ request: await mains.next(request.body?.main, request.body?.phones, signal) })));
  router.post("/phones/relay/check", requireAdmin, fromMain, handle(async (request) => ({ verdict: await mains.check(request.body?.main, request.body?.id, request.body?.screen) })));
  router.post("/phones/relay/stopped", requireAdmin, fromMain, handle((request) => { mains.stopped(request.body?.chatId, request.body?.agoMs); return { ok: true }; }));
  router.post("/phones/relay/answer", requireAdmin, fromMain, handle((request) => { mains.answer(request.body?.main, request.body?.id, request.body?.answer); return { ok: true }; }));
  return router;
}
