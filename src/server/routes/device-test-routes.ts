import { Router, type NextFunction, type Response } from "express";
import { writeAudit } from "../core/audit";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import type { AppDatabase } from "../core/database";
import { requireMainOrTrustedNetwork } from "../core/network";
import type { DeviceTestRunner } from "../services/device-test-runner";
import type { DeviceTestService } from "../services/device-tests";
import { phrase } from "../../shared/i18n";

// 연결된 컴퓨터에서 시험을 돌리는 메인 쪽 API와, 코드를 받아 실행하는 쪽 API(#306).
export function createDeviceTestRouter(database: AppDatabase, tests: DeviceTestService, runner: DeviceTestRunner): Router {
  const router = Router();
  const guards = [requireAdmin, requireNonTemporarySession];
  // 바꾼 뒤에는 늘 새 상태를 돌려준다.
  const handle = (work: (chatId: number, request: AuthenticatedRequest) => unknown) => (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    const chatId = Number(request.params.id);
    void (async () => { await work(chatId, request); response.json({ tests: await tests.state(chatId) }); })().catch(next);
  };
  router.get("/chats/:id/device-tests", ...guards, handle(() => undefined));
  router.put("/chats/:id/device-tests/settings", ...guards, handle((chatId, request) => tests.save(chatId, request.body ?? {}, request.authUser!.id)));
  router.post("/chats/:id/device-tests", ...guards, handle((chatId, request) => tests.run(chatId, request.body?.computers, request.body?.commands, request.authUser!.id)));
  router.delete("/chats/:id/device-tests/:runId", ...guards, handle((chatId, request) => tests.stop(chatId, request.params.runId, request.authUser!.id)));

  // 아래는 시험하는 컴퓨터 쪽 API. 메인 WAM이 연결 토큰으로 부른다.
  router.post("/device-tests/uploads/:id/chunks/:index", ...guards, requireMainOrTrustedNetwork, (request, response, next) => {
    void runner.receive(request.params.id, Number(request.params.index), request).then((result) => response.json(result)).catch(next);
  });
  router.post("/device-tests/runs", ...guards, requireMainOrTrustedNetwork, (request: AuthenticatedRequest, response, next) => {
    try {
      const run = runner.start(request.body ?? {});
      writeAudit(database, request.authUser!.id, "device_tests.receive", "device_test", run.id, { federation: Boolean(request.federationAuthenticated), commands: run.steps.map((step) => step.command) });
      response.status(201).json({ run });
    } catch (error) { next(error); }
  });
  router.get("/device-tests/runs/:id", ...guards, (request, response) => {
    const run = runner.report(request.params.id);
    if (run) response.json({ run }); else response.status(404).json({ error: phrase("시험을 찾을 수 없습니다."), missing: true });
  });
  router.delete("/device-tests/runs/:id", ...guards, (request, response, next) => {
    void runner.stop(String(request.params.id)).then((run) => { if (run) response.json({ run }); else response.status(404).json({ error: phrase("시험을 찾을 수 없습니다."), missing: true }); }).catch(next);
  });
  return router;
}
