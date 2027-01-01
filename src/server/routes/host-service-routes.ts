import { Router, type NextFunction, type Response } from "express";
import type { TargetKind } from "../../shared/host-services";
import { writeAudit } from "../core/audit";
import { requestReauthentication, requireAdmin, requireNonTemporarySession, requireRegularAccount, type AuthenticatedRequest } from "../core/auth";
import type { AppDatabase } from "../core/database";
import { cameThroughProxy, requireTrustedNetworkOrMfa } from "../core/network";
import { TextError } from "../core/text-error";
import type { HostServicesService } from "../services/host-services";

// 대상의 종류와 이름을 확인한다. 이름이 실제로 있는지는 서비스가 목록과 견준다.
function targetOf(input: { kind?: unknown; name?: unknown } | undefined): { kind: TargetKind; name: string } {
  const { kind, name } = input ?? {};
  if ((kind !== "container" && kind !== "service") || typeof name !== "string" || !name || name.length > 300) throw new TextError("컨테이너나 서비스를 골라 주세요.");
  return { kind, name };
}

// 이 컴퓨터의 도커·서비스·로그·24시간 흐름(#276). 메인에서도 같은 주소로 연결된 컴퓨터를 본다.
export function createHostServiceRouter(database: AppDatabase, host: HostServicesService, publicUrl?: string): Router {
  const router = Router();
  // 이 주소를 모르는 옛 메인이 중계한 요청도 본인 확인이 오래됐으면 여기서 막는다(#277).
  const requireRecent = (request: AuthenticatedRequest, response: Response, next: NextFunction): void => { if (request.recentReauth) next(); else requestReauthentication(response); };
  router.use("/system/services", requireAdmin, requireNonTemporarySession, requireRegularAccount, (_request, response, next) => { response.setHeader("Cache-Control", "no-store"); next(); });
  router.get("/system/services", async (request, response, next) => {
    try { response.json(await host.overview(cameThroughProxy(request, publicUrl))); } catch (error) { next(error); }
  });
  router.get("/system/services/history", (_request, response) => response.json({ points: host.history() }));
  router.get("/system/services/logs", async (request, response, next) => {
    try { const { kind, name } = targetOf(request.query); response.json(await host.logs(kind, name)); } catch (error) { next(error); }
  });
  router.get("/system/services/available", async (_request, response, next) => {
    try { response.json(await host.available()); } catch (error) { next(error); }
  });
  router.put("/system/services/settings", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const enabled = request.body?.enabled;
      if (typeof enabled !== "boolean") throw new TextError("켤지 끌지 골라 주세요.");
      host.setEnabled(enabled);
      writeAudit(database, request.authUser!.id, "host_services.settings", "system", null, { enabled });
      response.json(await host.overview());
    } catch (error) { next(error); }
  });
  router.put("/system/services/watched", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const { name } = targetOf({ kind: "service", name: request.body?.name });
      const watched = request.body?.watched;
      if (typeof watched !== "boolean") throw new TextError("켤지 끌지 골라 주세요.");
      await host.watch(name, watched);
      writeAudit(database, request.authUser!.id, "host_services.watch", "service", name, { watched });
      response.json(await host.overview());
    } catch (error) { next(error); }
  });
  // 재시작해도 되는 대상을 고른다. 보기 등록과는 따로다(#277).
  router.put("/system/services/restart-targets", requireAdmin, requireRecent, requireTrustedNetworkOrMfa, async (request: AuthenticatedRequest, response, next) => {
    try {
      const { kind, name } = targetOf(request.body); const allowed = request.body?.allowed; const proxied = cameThroughProxy(request, publicUrl);
      if (typeof allowed !== "boolean") throw new TextError("켤지 끌지 골라 주세요.");
      await host.allowRestart(kind, name, allowed, proxied);
      writeAudit(database, request.authUser!.id, "host_services.restart_target", kind, name, { allowed });
      response.json(await host.overview(proxied));
    } catch (error) { next(error); }
  });
  // 등록한 대상을 재시작한다. id는 화면이 정한 번호라 같은 번호로 다시 보내도 한 번만 실행한다.
  router.post("/system/services/restart", requireAdmin, requireRecent, requireTrustedNetworkOrMfa, async (request: AuthenticatedRequest, response, next) => {
    try {
      const { kind, name } = targetOf(request.body); const id = request.body?.id; const proxied = cameThroughProxy(request, publicUrl);
      if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new TextError("재시작 요청 번호가 올바르지 않습니다.");
      await host.restart(id, kind, name, request.authUser!.id, proxied);
      response.status(202).json(await host.overview(proxied));
    } catch (error) { next(error); }
  });
  return router;
}
