import { Router } from "express";
import { writeAudit } from "../core/audit";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { AppDatabase } from "../core/database";
import type { MessengerName } from "../services/messenger-connection";
import type { MessengerService } from "../services/messenger";
import { TextError } from "../core/text-error";

// Slack·Discord에서 일을 시키는 연동의 설정 API(#166). 토큰은 저장만 하고 다시 내려보내지 않는다.
export function createMessengerRouter(database: AppDatabase, messengers: MessengerService): Router {
  const router = Router();
  const nameOf = (value: unknown): MessengerName => {
    if (value !== "slack" && value !== "discord") throw new TextError("지원하지 않는 메신저입니다.", {}, 404);
    return value;
  };
  router.get("/admin/messengers", requireAdmin, requireNonTemporarySession, (_request, response) => {
    response.json({ messengers: messengers.overview() });
  });
  router.put("/admin/messengers/:service", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const service = nameOf(request.params.service);
      messengers.save(service, request.body ?? {}, request.authUser!);
      const { allowedUsers, approvers, allowedChannels, enabled } = messengers.settings(service);
      writeAudit(database, request.authUser!.id, "messenger.settings.update", "messenger", service, {
        enabled, allowedUsers, approvers, allowedChannels, botTokenChanged: Boolean(request.body?.botToken), appTokenChanged: Boolean(request.body?.appToken),
      });
      response.json({ messengers: messengers.overview() });
    } catch (error) {
      next(error);
    }
  });
  router.delete("/admin/messengers/:service", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const service = nameOf(request.params.service);
      messengers.remove(service);
      writeAudit(database, request.authUser!.id, "messenger.settings.remove", "messenger", service, {});
      response.json({ messengers: messengers.overview() });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
