import express, { Router, type Request, type Response } from "express";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import type { ComputerAssistService } from "../services/computer-assist";
import { parseReceived } from "../services/watch-inbox";
import type { WatchService } from "../services/watch-service";
import { phrase } from "../../shared/i18n";

const log = createLogger("watch");
export const WATCH_HOOK_PATH = "/api/watch-hook";
const MAX_HOOK_BODY = "256kb";

// 다른 감시 도구가 로그인 없이 알림을 넣는 주소. 추측할 수 없는 주소를 아는 쪽만 통과한다(#278).
// 요청 기록보다 앞에 있으므로 여기서 모든 답을 끝내고, 주소가 기록에 남는 쪽으로 넘기지 않는다.
export function createWatchHookRouter(watches: Pick<WatchService, "admit" | "receive">): Router {
  const router = Router();
  const readBody = express.raw({ type: () => true, limit: MAX_HOOK_BODY });
  const body = (request: Request, response: Response): Promise<Buffer> => new Promise((resolve, reject) => {
    readBody(request, response, (error?: unknown) => { if (error) reject(error); else resolve(Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)); });
  });
  router.use(async (request, response) => {
    try {
      const token = /^\/([\w-]{43})\/?$/.exec(request.path)?.[1];
      const source = token ? watches.admit(token) : null;
      // 본문은 주소를 확인한 뒤에만 읽는다.
      if (!source) { response.status(404).json({ error: phrase("받는 주소가 아닙니다.") }); return; }
      if (source === "busy") { response.set("retry-after", "60").status(429).json({ error: phrase("알림이 너무 많이 왔습니다. 잠시 뒤 다시 보내 주세요.") }); return; }
      if (request.method !== "POST") { response.set("allow", "POST").status(405).json({ error: phrase("POST로 보내 주세요.") }); return; }
      const events = await parseReceived(request.headers["content-type"] ?? "", await body(request, response));
      if (!events) { response.status(422).json({ error: phrase("제목이나 내용을 읽을 수 없습니다. title이나 message 칸이 있는 JSON으로 보내 주세요.") }); return; }
      // 알림 채널이 느려도 보낸 도구를 기다리게 하지 않는다.
      void watches.receive(source, events);
      response.json({ received: events.length });
    } catch (error) {
      const status = (error as { status?: unknown })?.status;
      if (response.headersSent) return;
      if (typeof status === "number" && status >= 400 && status < 500) { response.status(status).json({ error: status === 413 ? phrase("알림이 너무 큽니다.") : phrase("본문을 읽지 못했습니다.") }); return; }
      log.error("감시 알림을 받지 못했습니다", { error });
      response.status(500).json({ error: phrase("알림을 받지 못했습니다.") });
    }
  });
  return router;
}

// 웹사이트·장비·백업 확인과 받은 알림을 관리하는 API(#278). 메인에서 연결된 컴퓨터의 것도 같은 주소로 다룬다.
export function createWatchRouter(database: AppDatabase, watches: WatchService, assist: Pick<ComputerAssistService, "open">, publicUrl: string): Router {
  const router = Router();
  const guards = [requireAdmin, requireNonTemporarySession];
  const idOf = (request: Request): number => Number(request.params.id);
  const audit = (request: AuthenticatedRequest, action: string, target: "watch_item" | "watch_source" | "watch_alert", id: number, details: Record<string, unknown> = {}): void => writeAudit(database, request.authUser!.id, action, target, id, details);
  // 주소의 물음표 뒤가 남지 않게 감사 기록에는 바꾼 칸의 이름만 적는다.
  const changed = (body: unknown): string[] => ["name", "target", "maxAgeDays", "enabled"].filter((name) => (body as Record<string, unknown> | undefined)?.[name] !== undefined);

  router.get("/watches", requireAdmin, (_request, response) => { response.json(watches.overview()); });
  router.post("/watches/items", requireAdmin, requireNonTemporarySession, async (request: AuthenticatedRequest, response, next) => {
    try {
      const id = await watches.add(request.body ?? {});
      audit(request, "watch.add", "watch_item", id, { kind: request.body.kind });
      response.status(201).json({ ...watches.overview(), id });
    } catch (error) { next(error); }
  });
  router.put("/watches/items/:id", requireAdmin, requireNonTemporarySession, async (request: AuthenticatedRequest, response, next) => {
    try {
      await watches.update(idOf(request), request.body ?? {});
      audit(request, "watch.update", "watch_item", idOf(request), { changed: changed(request.body) });
      response.json(watches.overview());
    } catch (error) { next(error); }
  });
  router.delete("/watches/items/:id", ...guards, (request: AuthenticatedRequest, response, next) => {
    try { watches.remove(idOf(request)); audit(request, "watch.remove", "watch_item", idOf(request)); response.json(watches.overview()); } catch (error) { next(error); }
  });
  router.post("/watches/items/:id/check", requireAdmin, requireNonTemporarySession, async (request, response, next) => {
    try { await watches.check(idOf(request)); response.json(watches.overview()); } catch (error) { next(error); }
  });
  router.put("/watches/items/:id/restore", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      watches.recordRestore(idOf(request), request.body?.date);
      audit(request, "watch.restore_check", "watch_item", idOf(request), { date: request.body.date });
      response.json(watches.overview());
    } catch (error) { next(error); }
  });
  router.post("/watches/sources", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const { id, token } = watches.addSource(request.body?.name);
      audit(request, "watch.source_add", "watch_source", id);
      response.status(201).json({ ...watches.overview(), url: `${publicUrl.replace(/\/+$/, "")}${WATCH_HOOK_PATH}/${token}` });
    } catch (error) { next(error); }
  });
  router.delete("/watches/sources/:id", ...guards, (request: AuthenticatedRequest, response, next) => {
    try { watches.removeSource(idOf(request)); audit(request, "watch.source_remove", "watch_source", idOf(request)); response.json(watches.overview()); } catch (error) { next(error); }
  });
  router.post("/watches/alerts/:id/close", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try { watches.closeAlert(idOf(request)); audit(request, "watch.alert_close", "watch_alert", idOf(request)); response.json(watches.overview()); } catch (error) { next(error); }
  });
  // 사용자가 누를 때만 AI를 부른다. 알림을 받는 쪽에서는 이 길로 오지 않는다.
  router.post("/watches/alerts/:id/assist", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const { provider, projectId = null } = (request.body ?? {}) as { provider?: unknown; projectId?: unknown };
      if (typeof provider !== "string" || !(projectId === null || Number.isSafeInteger(projectId))) throw new TextError("맡길 내용을 확인해 주세요.");
      const prompt = watches.prompt(idOf(request));
      response.status(201).json(assist.open({ provider, projectId: projectId as number | null }, () => prompt, request.authUser!, { watchAlert: idOf(request) }));
    } catch (error) { next(error); }
  });
  return router;
}
