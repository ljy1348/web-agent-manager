import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createAgentDelegationRouter } from "../src/server/routes/agent-delegation-routes";
import { createOperationsRouter } from "../src/server/routes/operations-routes";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temporaryRoots: string[] = [];

// 실제 스키마가 적용된 임시 데이터베이스를 만든다.
function createDatabase(): { database: AppDatabase; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-delegation-route-"));
  temporaryRoots.push(root);
  return {
    root,
    database: openDatabase({
      rootDir: root,
      dataDir: root,
      homeDir: root,
      host: "127.0.0.1",
      port: 0,
      publicUrl: "",
      allowedRoots: ["/"],
      sessionTtlHours: 1,
      runtimeEnabled: false,
      slack: {},
      ntfy: { serverUrl: "https://ntfy.sh" },
    }),
  };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("서브 에이전트 관리 API", () => {
  // #99: 토론 참가자의 라운드별 위임이 맡긴 작업과 섞여 보였다.
  it("토론은 참가자 상태와 함께 따로 돌려주고, 토론이 만든 위임에만 토론 번호를 붙인다", async () => {
    const { database, root } = createDatabase();
    const running = "11111111-1111-4111-8111-111111111111";
    const orphan = "22222222-2222-4222-8222-222222222222";
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?), (2, 'other', ?)").run(root, `${root}/other`);
    const chat = database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, origin) VALUES (?, ?, ?, ?, 'running', ?, ?)");
    chat.run(1, 1, "claude", "chat-1", "부모", "user");
    chat.run(2, 1, "claude", "chat-2", "참가자", "delegation");
    chat.run(3, 1, "codex", "chat-3", "맡긴 작업", "delegation");
    chat.run(4, 2, "claude", "chat-4", "다른 프로젝트", "user");
    const discussion = database.prepare("INSERT INTO discussions(id, source_chat_id, topic, max_rounds, current_round, status, end_reason, created_at) VALUES (?, ?, ?, 3, ?, ?, ?, ?)");
    discussion.run(running, 1, "캐시를 둘까?", 2, "running", null, "2026-12-22T01:00:00.000Z");
    discussion.run(orphan, null, "부모가 삭제된 토론", 1, "completed", "converged", "2026-12-22T02:00:00.000Z");
    discussion.run("33333333-3333-4333-8333-333333333333", 4, "다른 프로젝트 토론", 1, "running", null, "2026-12-22T03:00:00.000Z");
    const participant = database.prepare("INSERT INTO discussion_participants(discussion_id, seat, provider, chat_id, dropped_reason) VALUES (?, ?, ?, ?, ?)");
    participant.run(running, 0, "claude", 2, null);
    participant.run(running, 1, "codex", null, "30분 안에 답하지 않았습니다.");
    participant.run(orphan, 0, "claude", 2, null);
    const turn = database.prepare("INSERT INTO discussion_turns(discussion_id, round, seat, status, started_at) VALUES (?, ?, 0, ?, '2026-12-22T01:00:00.000Z')");
    turn.run(running, 1, "done");
    turn.run(running, 2, "pending");
    database.prepare("INSERT INTO discussion_turns(discussion_id, round, seat, status, open_issues, started_at) VALUES (?, 1, 0, 'done', 2, '2026-12-22T02:00:00.000Z')").run(orphan);
    const delegation = database.prepare("INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status) VALUES (?, ?, 1, ?, '내용', 'sent')");
    delegation.run("turn", `discussion:${running}:2:0`, 2);
    delegation.run("task", "ui-key", 3);
    const app = express();
    app.use(express.json());
    app.use((request: AuthenticatedRequest, _response, next) => {
      request.authUser = { id: 1, username: "admin", role: "admin" };
      next();
    });
    const discussions = { read: vi.fn((id: string) => ({ id })), continueByUser: vi.fn((id: string) => ({ id })), setPaused: vi.fn((id: string) => ({ id })) };
    app.use(createAgentDelegationRouter(database, { execute: vi.fn(), discussions } as never));
    app.use(((error, _request, response, _next) => { response.status(400).json({ error: String(error.message) }); }) as express.ErrorRequestHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const body = await (await fetch(`http://127.0.0.1:${port}/chats/1/subagents`)).json() as { delegations: Array<Record<string, unknown>>; discussions: Array<Record<string, unknown>> };
    // #99: 같은 프로젝트의 토론만 읽고 의견을 보낼 수 있다.
    const post = (id: string, action: string, payload: unknown) => fetch(`http://127.0.0.1:${port}/chats/1/subagents/discussions/${id}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const other = "33333333-3333-4333-8333-333333333333";
    expect(await (await fetch(`http://127.0.0.1:${port}/chats/1/subagents/discussions/${running}`)).json()).toEqual({ discussion: { id: running } });
    expect((await fetch(`http://127.0.0.1:${port}/chats/1/subagents/discussions/${other}`)).status).toBe(400);
    expect((await post(running, "continue", { message: "의견", untilResolved: true, rounds: 99 })).status).toBe(201);
    expect((await post(running, "pause", { paused: true })).status).toBe(200);
    expect((await post(other, "continue", { message: "의견" })).status).toBe(400);
    expect(discussions.continueByUser.mock.calls).toEqual([[running, { message: "의견", untilResolved: true }, 1]]);
    expect(discussions.setPaused.mock.calls).toEqual([[running, true, 1]]);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

    expect(Object.fromEntries(body.delegations.map((item) => [item.id, item.discussion_id]))).toEqual({ turn: running, task: null });
    expect(body.discussions.map((item) => item.id)).toEqual([running, orphan]);
    expect(body.discussions[0]).toMatchObject({ source_chat_id: 1, current_round: 2, participants: [
      { name: "A", chat_id: 2, turn_status: "pending" },
      { name: "B", chat_id: null, dropped_reason: "30분 안에 답하지 않았습니다." },
    ] });
    expect(body.discussions[1]).toMatchObject({ end_reason_label: "남은 쟁점이 없어 종료", open_issues: 2 });
  });

  it("프로젝트 위임 상태를 조회하고 새 자식 세션 요청을 브리지에 전달한다", async () => {
    const { database, root } = createDatabase();
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'test', 'admin')").run();
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(root);
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'codex', 'chat-1', 'running', '부모')").run();
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy, origin) VALUES (2, 1, 'claude', 'chat-2', 'running', '자식', 1, 'delegation')").run();
    database.prepare(`
      INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status)
      VALUES ('delegation-1', 'key-1', 1, 2, '검증하세요.', 'sent')
    `).run();
    const execute = vi.fn().mockResolvedValue({ delegation: { id: "delegation-2", target_chat_id: 3, status: "sent" } });
    const app = express();
    app.use(express.json());
    app.use((request: AuthenticatedRequest, _response, next) => {
      request.authUser = { id: 1, username: "admin", role: "admin" };
      next();
    });
    app.use(createAgentDelegationRouter(database, { execute } as never));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const listResponse = await fetch(`${baseUrl}/projects/1/agent-delegations`);
    const list = await listResponse.json() as { delegations: Array<Record<string, unknown>> };
    const createResponse = await fetch(`${baseUrl}/agent-delegations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceChatId: 1, projectId: 1, provider: "claude", prompt: "병렬 작업", createNew: true, idempotencyKey: "ui-key" }),
    });

    expect(listResponse.status).toBe(200);
    expect(list.delegations[0]).toMatchObject({ id: "delegation-1", target_chat_id: 2, target_busy: 1, target_title: "자식" });
    expect(createResponse.status).toBe(201);
    expect(execute).toHaveBeenCalledWith({
      method: "delegation.send",
      params: {
        sourceChatId: 1,
        targetChatId: undefined,
        projectId: 1,
        provider: "claude",
        prompt: "병렬 작업",
        parentDelegationId: undefined,
        idempotencyKey: "ui-key",
        createNew: true,
        fromUser: true,
      },
    });
    expect(database.prepare("SELECT action FROM audit_logs ORDER BY id DESC LIMIT 1").get()).toMatchObject({ action: "agent.delegation_create" });
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });

  it("승인 목록에 현재 자식 위임의 부모 채팅 연결을 중복 없이 포함한다", async () => {
    const { database, root } = createDatabase();
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'test', 'admin')").run();
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'sample', ?)").run(root);
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'codex', 'parent-current', 'running', '현재 부모')").run();
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, origin) VALUES (2, 1, 'claude', 'child', 'running', '위임 자식', 'delegation')").run();
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (3, 1, 'codex', 'parent-old', 'running', '예전 부모')").run();
    database.prepare(`
      INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status, completed_at, created_at, updated_at)
      VALUES ('delegation-old', 'key-old', 3, 2, '이전 작업', 'sent', '2026-09-23 00:10:00', '2026-09-23 00:00:00', '2026-09-23 00:10:00')
    `).run();
    database.prepare(`
      INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status, created_at, updated_at)
      VALUES ('delegation-current', 'key-current', 1, 2, '현재 작업', 'sent', '2026-09-24 00:00:00', '2026-09-24 00:00:00')
    `).run();
    database.prepare(`
      INSERT INTO approvals(id, chat_id, provider, request_type, request_payload)
      VALUES ('approval-child', 2, 'claude', 'permission', '{"tool_name":"Bash"}')
    `).run();

    const app = express();
    app.use(express.json());
    app.use((request: AuthenticatedRequest, _response, next) => {
      request.authUser = { id: 1, username: "admin", role: "admin" };
      next();
    });
    app.use(createOperationsRouter(
      database,
      { progress: () => ({}) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      [],
      {} as never,
      async () => null,
    ));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/approvals`);
    const body = await response.json() as { approvals: Array<Record<string, unknown>> };

    expect(response.status).toBe(200);
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]).toMatchObject({
      id: "approval-child",
      chat_id: 2,
      chat_title: "위임 자식",
      chat_project_id: 1,
      chat_origin: "delegation",
      delegation_id: "delegation-current",
      delegation_source_chat_id: 1,
    });
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });
});
