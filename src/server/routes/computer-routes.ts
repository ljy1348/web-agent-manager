import { Router } from "express";
import { DISK_LIMITS, LOCAL_COMPUTER_ID, MUTE_HOURS, type HeartbeatStatus, type SystemSummary, type WatchedComputer } from "../../shared/computer-status";
import { requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { errorBody, TextError, replyError } from "../core/text-error";
import { isComputerAlertLink } from "../../shared/remote-chat-link";
import { parseAssistRequest, type ComputerAssistService } from "../services/computer-assist";
import type { ComputerAlertService } from "../services/computer-alerts";
import type { ComputerStatusService } from "../services/computer-status";
import type { FederationService } from "../services/federation";
import type { MainHeartbeat } from "../services/main-heartbeat";
import { phrase } from "../../shared/i18n";

const ASSIST_TIMEOUT_MS = 20_000;

// 이 컴퓨터의 요약과, 메인이 모은 전체 컴퓨터 현황(#271), 이상 알림 설정(#272), AI에게 맡기기(#273).
export function createComputerRouter(database: AppDatabase, computers: ComputerStatusService, alerts: ComputerAlertService, readLocal: () => SystemSummary | null, channelReady: () => boolean, assist: Pick<ComputerAssistService, "choices" | "start">, federation: Pick<FederationService, "request">, heartbeat: MainHeartbeat): Router {
  const router = Router();
  const view = (): { computers: WatchedComputer[]; channelReady: boolean; heartbeat: HeartbeatStatus } => ({ computers: alerts.describe(computers.list()), channelReady: channelReady(), heartbeat: heartbeat.status() });
  router.get("/system/summary", (_request, response) => {
    const summary = readLocal();
    if (!summary) return response.status(503).json({ error: phrase("아직 상태를 재고 있습니다.") });
    return response.json(summary);
  });
  router.get("/federation/computers", requireAdmin, (_request, response) => response.json(view()));
  router.post("/federation/computers/refresh", requireAdmin, async (_request, response, next) => {
    try { await computers.refresh(); response.json(view()); } catch (error) { next(error); }
  });
  router.put("/federation/computers/:id", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const mode = request.body?.mode;
      if (mode !== "always" && mode !== "sometimes") throw new TextError("상시와 수시 중에서 골라 주세요.");
      const id = String(request.params.id);
      if (!computers.setMode(id, mode)) throw new TextError("컴퓨터를 찾을 수 없습니다.", {}, 404);
      writeAudit(database, request.authUser!.id, "computer.mode", "computer", id, { mode });
      response.json(view());
    } catch (error) { next(error); }
  });
  // 이 WAM이 꺼지면 알려 줄 외부 감시(#274). 저장한 주소는 다시 보여 주지 않는다.
  router.put("/federation/heartbeat", requireAdmin, requireNonTemporarySession, async (request: AuthenticatedRequest, response, next) => {
    try {
      const { host } = await heartbeat.configure(request.body?.url);
      writeAudit(database, request.authUser!.id, "heartbeat.update", "heartbeat", "1", { host });
      response.json(view());
    } catch (error) { next(error); }
  });
  router.delete("/federation/heartbeat", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    heartbeat.remove();
    writeAudit(database, request.authUser!.id, "heartbeat.remove", "heartbeat", "1");
    response.json(view());
  });
  // 이 컴퓨터에서 직접 받거나 메인이 전달한 요청으로 채팅을 연다.
  router.get("/system/assist", requireAdmin, (_request, response, next) => { try { response.json(assist.choices()); } catch (error) { next(error); } });
  router.post("/system/assist", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try { response.status(201).json(assist.start(parseAssistRequest(request.body), request.authUser!)); } catch (error) { next(error); }
  });
  // 다른 컴퓨터면 그 컴퓨터에 그대로 전달한다. 옛 버전은 이 주소를 모른다.
  const forward = async (id: string, method: "GET" | "POST", body?: unknown): Promise<unknown> => {
    if (!computers.list().some((item) => item.id === id)) throw new TextError("컴퓨터를 찾을 수 없습니다.", {}, 404);
    const reply = await federation.request(id, "/system/assist", method, body, ASSIST_TIMEOUT_MS).catch(() => { throw new TextError("이 컴퓨터가 응답하지 않습니다. 다시 연결되면 맡겨 주세요.", {}, 502); });
    let data: any = null;
    try { data = JSON.parse(Buffer.from(reply.body).toString("utf8")); } catch { /* 옛 버전은 화면 파일로 답할 수 있다 */ }
    if (reply.status === 404 && !data?.errorText || (reply.status < 400 && !data?.providers && !data?.chatId)) throw new TextError("이 컴퓨터의 WAM을 업데이트하면 맡길 수 있습니다.", {}, 409);
    if (reply.status >= 400) throw replyError(data, { text: phrase("채팅을 만들지 못했습니다.") }, reply.status === 401 ? 502 : reply.status);
    return data;
  };
  router.get("/federation/computers/:id/assist", requireAdmin, async (request, response, next) => {
    try { const id = String(request.params.id); response.json(id === LOCAL_COMPUTER_ID ? assist.choices() : await forward(id, "GET")); } catch (error) { next(error); }
  });
  router.post("/federation/computers/:id/assist", requireAdmin, requireNonTemporarySession, async (request: AuthenticatedRequest, response, next) => {
    try {
      const id = String(request.params.id);
      const body = parseAssistRequest({ provider: request.body?.provider, projectId: request.body?.projectId ?? null, problems: alerts.problems(id) });
      response.status(201).json(id === LOCAL_COMPUTER_ID ? assist.start(body, request.authUser!) : await forward(id, "POST", body));
    } catch (error) { next(error); }
  });
  // 휴대폰 알림에 실린 번호를 컴퓨터로 바꾼다.
  router.get("/federation/computer-alerts/:link", requireAdmin, (request, response) => {
    const link = Number(request.params.link);
    const id = isComputerAlertLink(link) ? alerts.computerOf(link) : null;
    const known = computers.list();
    if (!id || !known.some((item) => item.id === id)) return response.status(404).json(errorBody(new TextError("알림의 컴퓨터를 찾을 수 없습니다.")));
    return response.json({ computerId: id, alone: known.length === 1 });
  });
  // 알림 잠시 멈추기, 메모리 알림, 볼륨별 디스크 기준을 하나씩 바꾼다.
  router.put("/federation/computers/:id/alerts", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response, next) => {
    try {
      const id = String(request.params.id);
      const computer = computers.list().find((item) => item.id === id);
      if (!computer) throw new TextError("컴퓨터를 찾을 수 없습니다.", {}, 404);
      const { muteHours, memory, disk } = (request.body ?? {}) as Record<string, any>;
      let change: Record<string, unknown>;
      if (muteHours === 0 || MUTE_HOURS.includes(muteHours)) { change = { muteHours }; alerts.mute(id, muteHours); }
      else if (typeof memory === "boolean") { change = { memory }; alerts.setLimits(id, { memory }); }
      else if (DISK_LIMITS.includes(disk?.limit) && computer.summary?.disks.some((item) => item.mount === disk.mount)) { change = { mount: disk.mount, limit: disk.limit }; alerts.setLimits(id, { disk: { mount: disk.mount, limit: disk.limit } }); }
      else throw new TextError("바꿀 알림 설정을 확인해 주세요.");
      writeAudit(database, request.authUser!.id, "computer.alerts", "computer", id, change);
      response.json(view());
    } catch (error) { next(error); }
  });
  return router;
}
