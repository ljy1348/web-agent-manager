import { Router } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { AgentBridge } from "../services/agent-bridge";
import { listProjectDiscussions } from "../services/agent-discussion";
import type { NativeSubagentService } from "../services/native-subagents";
import type { ChatRecord } from "../../shared/types";

// 프로젝트의 최근 위임 목록. 토론이 만든 위임에는 discussion_id를 붙여 화면이 맡긴 작업과 구분하게 한다.
function listProjectDelegations(database: AppDatabase, projectId: number): unknown[] {
  return database.prepare(`
    SELECT d.id, d.parent_delegation_id, d.depth, d.source_chat_id, d.target_chat_id,
           d.prompt, CASE WHEN d.completed_at IS NOT NULL THEN 'completed' ELSE d.status END AS status,
           d.error, d.completed_at, d.created_at, d.updated_at,
           (SELECT q.question FROM delegation_questions q WHERE q.delegation_id = d.id AND q.status = 'open' LIMIT 1) AS open_question,
           CASE WHEN d.idempotency_key LIKE 'discussion:%'
             THEN (SELECT x.id FROM discussions x WHERE x.id = substr(d.idempotency_key, 12, 36)) END AS discussion_id,
           source.provider AS source_provider, source.title AS source_title,
           target.provider AS target_provider, target.title AS target_title,
           target.status AS target_status, target.busy AS target_busy, target.model AS target_model
    FROM delegations d
    LEFT JOIN chats source ON source.id = d.source_chat_id
    JOIN chats target ON target.id = d.target_chat_id
    WHERE target.project_id = ?
    ORDER BY d.updated_at DESC
    LIMIT 100
  `).all(projectId);
}

// 프로젝트의 위임 에이전트 목록, 네이티브 서브에이전트·스웜 조회, 새 자식 세션 작업 전달 API를 구성한다.
export function createAgentDelegationRouter(
  database: AppDatabase,
  bridge: Pick<AgentBridge, "execute">,
  nativeSubagents?: NativeSubagentService,
): Router {
  const router = Router();

  router.get("/projects/:id/agent-delegations", requireAdmin, (request, response, next) => {
    try {
      const projectId = Number(request.params.id);
      const project = database.prepare("SELECT id FROM projects WHERE id = ? AND active = 1").get(projectId);
      if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");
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
      response.json({ delegations, nativeWorkingByChatId });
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
        response.status(404).json({ error: "채팅을 찾을 수 없습니다." });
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
        response.status(404).json({ error: "채팅을 찾을 수 없습니다." });
        return;
      }
      const detail = nativeSubagents ? nativeSubagents.readDetail(chat, subagentId) : null;
      if (!detail) {
        response.status(404).json({ error: "네이티브 서브에이전트 기록을 찾을 수 없습니다." });
        return;
      }
      response.json(detail);
    } catch (error) {
      next(error);
    }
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
