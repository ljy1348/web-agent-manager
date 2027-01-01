import express, { Router, type NextFunction, type Response } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { AgentBridge } from "../services/agent-bridge";
import { listProjectDiscussions } from "../services/agent-discussion";
import { listRemoteDelegations } from "../services/remote-delegation";
import { remoteWorkingCounts } from "../services/working-subagents";
import type { HistorySynchronizer } from "../services/history-sync";
import type { NativeSubagentService } from "../services/native-subagents";
import type { WorkRouter } from "../services/work-router";
import type { ChatRecord } from "../../shared/types";
import { TextError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

// 나눠 보내지 못하는 옛 버전의 메인은 코드 묶음을 본문에 담아 보낸다. 커서 기본 본문 제한 대신 인증을 마친 뒤 이 경로에서만 크게 읽는다(#170).
// 코드를 받는 경로는 본문이 커서 인증 뒤에 따로 읽는다.
export const WORKSPACE_UPLOAD_PATHS = ["/api/agent-delegations/workspaces/prepare", "/api/agent-delegations/workspaces/receive"];
const workspaceParser = express.json({ limit: "64mb" });

// 프로젝트의 최근 위임 목록. 토론이 만든 위임에는 discussion_id를 붙여 화면이 맡긴 작업과 구분하게 한다.
function listProjectDelegations(database: AppDatabase, projectId: number): unknown[] {
  return database.prepare(`
    SELECT d.id, d.parent_delegation_id, d.depth, d.source_chat_id, d.target_chat_id,
           d.prompt, CASE WHEN d.idempotency_key LIKE 'command:%' AND target.external_busy = 1 THEN 'sent' WHEN d.completed_at IS NOT NULL THEN 'completed' ELSE d.status END AS status,
           d.error, d.route_json, d.completed_at, d.created_at, d.updated_at,
           (SELECT q.question FROM delegation_questions q WHERE q.delegation_id = d.id AND q.status = 'open' LIMIT 1) AS open_question,
           CASE WHEN d.idempotency_key LIKE 'discussion:%'
             THEN (SELECT x.id FROM discussions x WHERE x.id = substr(d.idempotency_key, 12, 36)) END AS discussion_id,
           CASE WHEN d.idempotency_key LIKE 'orchestration:%'
             THEN (SELECT o.id FROM orchestrations o WHERE o.id = substr(d.idempotency_key, 15, 36)) END AS orchestration_id,
           source.provider AS source_provider, source.title AS source_title,
           target.provider AS target_provider, target.title AS target_title,
           target.status AS target_status, MAX(target.busy, target.external_busy) AS target_busy, target.model AS target_model
    FROM delegations d
    LEFT JOIN chats source ON source.id = d.source_chat_id
    JOIN chats target ON target.id = d.target_chat_id
    WHERE (target.project_id = ? OR source.project_id = ?) AND target.delete_requested_at IS NULL
    ORDER BY d.updated_at DESC
    LIMIT 100
  `).all(projectId, projectId);
}

// 프로젝트의 위임 에이전트 목록, 네이티브 서브에이전트·스웜 조회, 새 자식 세션 작업 전달 API를 구성한다.
export function createAgentDelegationRouter(
  database: AppDatabase,
  bridge: Pick<AgentBridge, "execute" | "discussions"> & Partial<Pick<AgentBridge, "receiveExternal" | "cancelExternal" | "externalStatus" | "answerExternal" | "capacity" | "dockerAt" | "orchestrationPlaces" | "addProjectAt" | "orchestrations" | "externalWorkspaces">>,
  nativeSubagents?: NativeSubagentService,
  history?: Pick<HistorySynchronizer, "backgroundCommands">,
  workRouter?: Pick<WorkRouter, "preview" | "save" | "reviewModels" | "saveReviewModels">,
): Router {
  const router = Router();

  router.get("/projects/:id/agent-delegations", requireAdmin, (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const project = database.prepare("SELECT id FROM projects WHERE id = ? AND active = 1").get(projectId);
      if (!project) throw new TextError("프로젝트를 찾을 수 없습니다.");
      const delegations = listProjectDelegations(database, projectId);
      let nativeWorkingByChatId: Record<number, number> = {};
      if (nativeSubagents) {
        const recentChats = database.prepare(`
          SELECT * FROM chats
          WHERE project_id = ? AND origin = 'user'
          ORDER BY busy DESC, updated_at DESC
          LIMIT 40
        `).all(projectId) as ChatRecord[];
        nativeWorkingByChatId = nativeSubagents.workingCountsForChats(recentChats);
      }
      const chatIds = (database.prepare("SELECT id FROM chats WHERE project_id = ? AND id IN (SELECT source_chat_id FROM remote_delegations)").all(projectId) as Array<{ id: number }>).map((row) => row.id);
      response.json({ delegations, nativeWorkingByChatId, remoteWorkingByChatId: remoteWorkingCounts(database, chatIds), backgroundCommandsByChatId: history?.backgroundCommands() ?? {} });
    } catch (error) {
      next(error);
    }
  });

  // 특정 채팅의 공급자 네이티브 서브에이전트·스웜 목록과 WAM 위임 목록(각 위임 채팅 내부의 네이티브 서브에이전트 포함)을 한 번에 조회한다.
  router.get("/chats/:id/subagents", requireAdmin, (request, response, next) => {
    try {
      const chatId = Number(request.params.id);
      const chat = database.prepare("SELECT * FROM chats WHERE id = ?").get(chatId) as ChatRecord | undefined;
      if (!chat) {
        response.status(404).json({ error: phrase("채팅을 찾을 수 없습니다.") });
        return;
      }
      const rawDelegations = listProjectDelegations(database, chat.project_id) as Array<Record<string, unknown>>;
      const delegations = nativeSubagents
        ? (() => {
          const targetCache = new Map<number, { subagents: unknown[]; swarm: unknown | null }>();
          return rawDelegations.map((row) => {
            const targetChatId = Number(row.target_chat_id);
            let nested = targetCache.get(targetChatId);
            if (!nested) {
              const targetChat = Number.isInteger(targetChatId) && targetChatId > 0
                ? database.prepare("SELECT * FROM chats WHERE id = ?").get(targetChatId) as ChatRecord | undefined
                : undefined;
              nested = targetChat ? nativeSubagents.listForChat(targetChat) : { subagents: [], swarm: null };
              targetCache.set(targetChatId, nested);
            }
            return {
              ...row,
              target_native_subagents: nested.subagents,
              target_swarm: nested.swarm,
            };
          });
        })()
        : rawDelegations;
      const native = nativeSubagents ? nativeSubagents.listForChat(chat) : { subagents: [], swarm: null };
      response.json({
        chatId: chat.id,
        nativeSubagents: native.subagents,
        swarm: native.swarm,
        delegations,
        discussions: listProjectDiscussions(database, chat.project_id),
        remoteDelegations: listRemoteDelegations(database, chat.project_id),
        orchestrations: bridge.orchestrations?.listForProject(chat.project_id) ?? [],
      });
    } catch (error) {
      next(error);
    }
  });

  // 선택한 네이티브 서브에이전트·스웜 워커의 전체 대화와 최종 출력을 읽기 전용으로 반환한다.
  router.get("/chats/:id/subagents/native/:subagentId", requireAdmin, (request, response, next) => {
    try {
      const chatId = Number(request.params.id);
      const subagentId = String(request.params.subagentId ?? "").trim();
      const chat = database.prepare("SELECT * FROM chats WHERE id = ?").get(chatId) as ChatRecord | undefined;
      if (!chat) {
        response.status(404).json({ error: phrase("채팅을 찾을 수 없습니다.") });
        return;
      }
      const detail = nativeSubagents ? nativeSubagents.readDetail(chat, subagentId) : null;
      if (!detail) {
        response.status(404).json({ error: phrase("네이티브 서브에이전트 기록을 찾을 수 없습니다.") });
        return;
      }
      response.json(detail);
    } catch (error) {
      next(error);
    }
  });

  // 채팅과 같은 프로젝트의 토론인지 확인한 뒤 토론 번호를 돌려준다.
  function requireDiscussion(chatId: number, discussionId: string): string {
    const row = database.prepare(`
      SELECT d.id FROM discussions d JOIN chats viewer ON viewer.id = ?
      WHERE d.id = ? AND (
        EXISTS (SELECT 1 FROM chats c WHERE c.id = d.source_chat_id AND c.project_id = viewer.project_id)
        OR EXISTS (SELECT 1 FROM discussion_participants p JOIN chats c ON c.id = p.chat_id WHERE p.discussion_id = d.id AND c.project_id = viewer.project_id)
      )
    `).get(chatId, discussionId) as { id: string } | undefined;
    if (!row) throw new TextError("토론을 찾을 수 없습니다.");
    return row.id;
  }

  // 토론 한 건을 라운드별 의견과 사용자 의견까지 모두 읽는다(#99).
  router.get("/chats/:id/subagents/discussions/:discussionId", requireAdmin, (request, response, next) => {
    try {
      response.json({ discussion: bridge.discussions.read(requireDiscussion(Number(request.params.id), String(request.params.discussionId))) });
    } catch (error) {
      next(error);
    }
  });

  // 사용자가 토론에 의견을 보내거나 끝난 토론을 이어간다. 의견은 다음 라운드에 참가자 모두에게 전달된다(#99).
  router.post("/chats/:id/subagents/discussions/:discussionId/continue", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const id = requireDiscussion(Number(request.params.id), String(request.params.discussionId));
      response.status(201).json({ discussion: bridge.discussions.continueByUser(id, { message: request.body?.message, untilResolved: request.body?.untilResolved }, request.authUser!.id) });
    } catch (error) {
      next(error);
    }
  });

  // 이번 라운드 뒤에 멈추거나 멈춘 토론을 이어간다(#99).
  router.post("/chats/:id/subagents/discussions/:discussionId/pause", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      const id = requireDiscussion(Number(request.params.id), String(request.params.discussionId));
      response.json({ discussion: bridge.discussions.setPaused(id, request.body?.paused === true, request.authUser!.id) });
    } catch (error) {
      next(error);
    }
  });

  // 메인이 이 컴퓨터에 맡기는 작업(#168). 브라우저 로그인으로는 쓸 수 없고 연결 토큰으로 온 요청만 받는다.
  function requireMain(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
    if (!request.federationAuthenticated || !bridge.receiveExternal) { response.status(403).json({ error: phrase("연결된 메인 WAM만 쓸 수 있습니다.") }); return; }
    next();
  }
  // 작업을 맡길 수 있는 컴퓨터와 쓸 수 있는 모델 목록(#168).
  router.get("/agent-delegations/computers", requireAdmin, (_request, response, next) => { bridge.execute({ method: "computers.list" }).then((result) => response.json(result)).catch(next); });
  router.get("/agent-delegations/models", requireAdmin, (request, response, next) => {
    bridge.execute({ method: "models.list", params: typeof request.query.provider === "string" ? { provider: request.query.provider } : {} }).then((result) => response.json(result)).catch(next);
  });
  // 메인이 맡길 곳을 고를 때 이 컴퓨터의 사양·한도·프로젝트를 확인한다(#169).
  router.post("/agent-delegations/capacity", requireAdmin, requireMain, (request, response, next) => {
    bridge.capacity!(request.body?.project).then((result) => response.json(result)).catch(next);
  });
  // 메인이 확인할 곳을 고를 때 이 컴퓨터에서 도커를 쓸 수 있는지 묻는다(#214).
  router.get("/agent-delegations/docker", requireAdmin, requireMain, (_request, response, next) => { bridge.dockerAt!("").then((state) => response.json({ state })).catch(next); });
  if (workRouter) {
    // 자동 선택 기준과, 작업 종류·난이도마다 지금 뽑힐 모델(#169).
    router.get("/admin/work-routing", requireAdmin, (_request, response, next) => { workRouter.preview().then((result) => response.json(result)).catch(next); });
    router.put("/admin/work-routing", requireAdmin, (request: AuthenticatedRequest, response, next) => {
      try {
        const settings = workRouter.save(request.body);
        writeAudit(database, request.authUser!.id, "work_routing.settings.update", "work_routing_settings", "1", { preference: settings.preference, reservePercent: settings.reservePercent, rules: Object.keys(settings.rules).length });
        workRouter.preview().then((result) => response.json(result)).catch(next);
      } catch (error) { next(error); }
    });
    // 코드 리뷰에 쓸 모델(#316). 채팅 주소로 부르면 그 채팅만 따로 정한다.
    router.get(["/admin/review-models", "/chats/:id/review-models"], requireAdmin, (request, response, next) => {
      try { response.json(workRouter.reviewModels(request.params.id === undefined ? undefined : Number(request.params.id))); } catch (error) { next(error); }
    });
    router.put(["/admin/review-models", "/chats/:id/review-models"], requireAdmin, (request: AuthenticatedRequest, response, next) => {
      try {
        const chatId = request.params.id === undefined ? undefined : Number(request.params.id);
        const saved = workRouter.saveReviewModels(request.body?.models, chatId);
        writeAudit(database, request.authUser!.id, "review_models.update", chatId === undefined ? "review_model_settings" : "chat", String(chatId ?? 1), { models: request.body?.models });
        response.json(saved);
      } catch (error) { next(error); }
    });
  }
  // 나눠 맡긴 작업의 코드를 컴퓨터끼리 주고받는다(#170).
  for (const action of ["known", "prepare", "changes", "receive"] as const) {
    router.post(`/agent-delegations/workspaces/${action}`, requireAdmin, requireMain, ...(action === "prepare" || action === "receive" ? [workspaceParser] : []), (request, response, next) => {
      if (!bridge.externalWorkspaces) { response.status(404).json({ error: phrase("이 컴퓨터의 WAM은 나눠 맡긴 작업을 지원하지 않습니다.") }); return; }
      bridge.externalWorkspaces[action](request.body ?? {}).then((result) => response.json(result)).catch(next);
    });
  }
  // 코드 묶음을 나눠 받고 나눠 준다. 크기를 제한하지 않는다(#397).
  router.post("/agent-delegations/bundles/:id/chunks/:index", requireAdmin, requireMain, (request, response, next) => {
    if (!bridge.externalWorkspaces) { response.status(404).json({ error: phrase("이 컴퓨터의 WAM은 나눠 맡긴 작업을 지원하지 않습니다.") }); return; }
    bridge.externalWorkspaces.bundles.receive(request.params.id, Number(request.params.index), request).then((result) => response.json(result)).catch(next);
  });
  router.get("/agent-delegations/bundles/:id/chunks/:index", requireAdmin, requireMain, (request, response, next) => {
    if (!bridge.externalWorkspaces) { response.status(404).json({ error: phrase("이 컴퓨터의 WAM은 나눠 맡긴 작업을 지원하지 않습니다.") }); return; }
    bridge.externalWorkspaces.bundles.read(String(request.params.id), Number(request.params.index)).then((data) => response.type("application/octet-stream").send(data)).catch(next);
  });
  // 채팅마다 오케스트레이션을 켜고 끈다. 에이전트가 스스로 켤 수 없게 로그인한 웹 요청으로만 받는다(#170).
  router.put("/chats/:id/orchestration", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!bridge.orchestrations) throw new TextError("이 서버에서는 작업을 나눠 맡길 수 없습니다.");
      if (typeof request.body?.enabled !== "boolean") throw new TextError("켜거나 끄는 값이 필요합니다.");
      response.json(bridge.orchestrations.setEnabled(Number(request.params.id), request.body.enabled, request.authUser!.id));
    } catch (error) { next(error); }
  });
  // 나눠 맡길 수 있는 컴퓨터를 보이고, 저장소가 없는 컴퓨터에 받아 등록한다(#417).
  router.get("/chats/:id/orchestration/computers", requireAdmin, (request, response, next) => {
    Promise.resolve(bridge.orchestrationPlaces?.(Number(request.params.id)) ?? []).then((computers) => response.json({ computers })).catch(next);
  });
  router.post("/chats/:id/orchestration/computers/:computer", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    if (!bridge.addProjectAt) { response.status(404).json({ error: phrase("이 서버에서는 다른 컴퓨터에 작업을 맡길 수 없습니다.") }); return; }
    bridge.addProjectAt(Number(request.params.id), request.params.computer, undefined, request.authUser!.id).then((added) => response.status(201).json(added)).catch(next);
  });
  // 나눠 맡긴 작업을 멈추거나 다시 한다.
  router.post("/orchestrations/:id/act", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    if (!bridge.orchestrations) { response.status(404).json({ error: phrase("나눠 맡긴 작업을 찾을 수 없습니다.") }); return; }
    bridge.orchestrations.act(String(request.params.id), request.body ?? {}, request.authUser!.id).then((result) => response.json(result)).catch(next);
  });
  // 자식의 질문에 사용자가 화면에서 바로 답한다.
  router.post("/orchestrations/:id/answer", requireAdmin, (request: AuthenticatedRequest, response, next) => {
    try {
      if (!bridge.orchestrations?.hasQuestion(String(request.params.id), String(request.body?.questionId))) throw new TextError("질문을 찾을 수 없습니다.");
      bridge.execute({ method: "delegation.answer", params: { questionId: request.body.questionId, answer: request.body.answer } }).then((result) => response.json(result)).catch(next);
    } catch (error) { next(error); }
  });
  router.post("/agent-delegations/external", requireAdmin, requireMain, (request: AuthenticatedRequest, response, next) => {
    bridge.receiveExternal!(request.body ?? {}).then((result) => {
      const delegation = (result as { delegation: { id: string; target_chat_id: number } }).delegation;
      writeAudit(database, request.authUser!.id, "agent.delegation_external", "delegation", delegation.id, { targetChatId: delegation.target_chat_id });
      response.status(201).json(result);
    }).catch(next);
  });
  router.post("/agent-delegations/external/cancel", requireAdmin, requireMain, (request, response, next) => {
    bridge.cancelExternal!(request.body?.idempotencyKey).then((result) => response.json(result)).catch(next);
  });
  router.get("/agent-delegations/external/:id", requireAdmin, requireMain, (request, response, next) => {
    bridge.externalStatus!(String(request.params.id)).then((result) => {
      if (result) response.json(result); else response.status(404).json({ error: phrase("작업 전달 기록을 찾을 수 없습니다."), missing: true });
    }).catch(next);
  });
  router.post("/agent-delegations/external/:id/answer", requireAdmin, requireMain, (request, response, next) => {
    try { response.json(bridge.answerExternal!(String(request.params.id), request.body?.questionId, request.body?.answer)); } catch (error) { next(error); }
  });

  router.post("/agent-delegations", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const result = await bridge.execute({
        method: "delegation.send",
        params: {
          sourceChatId: request.body?.sourceChatId,
          targetChatId: request.body?.targetChatId,
          projectId: request.body?.projectId,
          provider: request.body?.provider,
          prompt: request.body?.prompt,
          parentDelegationId: request.body?.parentDelegationId,
          idempotencyKey: request.body?.idempotencyKey,
          createNew: request.body?.createNew === true,
          fromUser: true,
          ...(typeof request.body?.computer === "string" && request.body.computer ? { computer: request.body.computer } : {}),
          ...(request.body?.work ? { work: request.body.work } : {}),
        },
      });
      const delegation = (result as { delegation?: { id?: string; target_chat_id?: number } })?.delegation;
      writeAudit(database, request.authUser!.id, "agent.delegation_create", "delegation", delegation?.id ?? null, {
        sourceChatId: Number(request.body?.sourceChatId) || null,
        targetChatId: delegation?.target_chat_id ?? null,
      });
      response.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
