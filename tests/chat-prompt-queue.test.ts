import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { setChatBusy } from "../src/server/core/chat-busy";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createProjectRouter } from "../src/server/routes/project-routes";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { TaskCommandService } from "../src/server/services/task-command-service";
import { PromptDeliveryUnknownError } from "../src/server/services/prompt-delivery";
import { HistoryCache } from "../src/server/services/history-cache";
import type { SessionManager } from "../src/server/services/session-manager";
import type { AgentAccountService } from "../src/server/services/agent-accounts";

const tempDirs: string[] = [];

function createSetup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-prompt-queue-"));
  tempDirs.push(root);
  const config: AppConfig = {
    rootDir: root,
    dataDir: root,
    homeDir: root,
    host: "127.0.0.1",
    port: 0,
    publicUrl: "",
    allowedRoots: ["/"],
    sessionTtlHours: 1,
    runtimeEnabled: false,
    taskLedgerEnabled: true,
    slack: {},
    ntfy: { serverUrl: "https://ntfy.sh" },
  };
  const database: AppDatabase = openDatabase(config);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(root);
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy) VALUES (1, 1, 'antigravity', 'chat-1', 'running', '테스트', 1)").run();

  const broadcasts: Array<{ type: string; payload: unknown }> = [];
  const realtime = { broadcast: (type: string, payload: unknown) => broadcasts.push({ type, payload }) };
  const dispatched: Array<{ chatId: number; text: string }> = [];
  let failNextDispatch = false;
  const sendPrompt = vi.fn(async (chatId: number, text: string) => {
    if (failNextDispatch) {
      failNextDispatch = false;
      throw new Error("전송 실패 테스트");
    }
    dispatched.push({ chatId, text });
    return text;
  });
  const interrupt = vi.fn(async () => undefined);
  const supportsCliSendNow = vi.fn(() => false);
  const sendCliQueueNowWhenListed = vi.fn(async () => undefined);
  // 실제 SessionManager처럼 바로 보내는 동안에는 CLI 대기열이 비어 있다고 알린다(#184).
  let hidden = 0;
  const cliItems = ["CLI가 받은 글"];
  const cliQueue = () => ({ items: hidden ? [] : [...cliItems], canSendNow: false });
  const withCliQueueHidden = async (_chatId: number, action: () => Promise<unknown>) => { hidden += 1; try { return await action(); } finally { hidden -= 1; } };
  const queue = new ChatPromptQueueService(database, realtime, (chatId, text) => sendPrompt(chatId, text), {
    autoDrainDelayMs: 20,
    cliQueue,
  });
  const app = express();
  app.use(express.json());
  app.use((req: AuthenticatedRequest, _res, next) => {
    req.authUser = req.get("x-test-user") ? { id: 2, username: "user", role: "user" } : { id: 1, username: "admin", role: "admin" };
    next();
  });
  app.use(createProjectRouter(
    database,
    config,
    {
      sendPrompt,
      interrupt,
      supportsCliSendNow,
      sendCliQueueNowWhenListed,
      cliQueue,
      promptSuggestion: () => null,
      withCliQueueHidden,
      deliveryContext: () => ({ adapter: "tui", evidenceType: "tui_submission_confirmation", supportsQueue: true }),
    } as unknown as SessionManager,
    [],
    {} as AgentAccountService,
    new HistoryCache(),
    undefined,
    undefined,
    undefined,
    queue,
  ));
  app.use((error: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 400).json({ error: error.message });
  });
  return { database, app, queue, realtime, broadcasts, dispatched, sendPrompt, interrupt, supportsCliSendNow, sendCliQueueNowWhenListed, cliItems, cliQueue, setFailNext: () => { failNextDispatch = true; } };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("ChatPromptQueueService 및 대기열 API", () => {
  it("일반 사용자는 관리자가 넣은 요청을 고치거나 보낼 수 없고, 자기 요청도 명령으로 바꿀 수 없다", async () => {
    const { database, app, queue, sendPrompt } = createSetup();
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (2, 'user', 'x', 'user')").run();
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const call = async (path: string, method: string, text?: string) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/chats/1/queue/${path}`, {
      method, headers: { "content-type": "application/json", "x-test-user": "1" }, body: text === undefined ? undefined : JSON.stringify({ text }),
    })).status;
    const admin = queue.enqueueIdempotent(1, "관리자 요청", { id: 1, username: "admin", role: "admin" }, "key-admin-1").item.id;
    const own = queue.enqueueIdempotent(1, "내 요청", { id: 2, username: "user", role: "user" }, "key-user-01").item.id;
    expect(await Promise.all([call(admin, "PATCH", "바꿈"), call(`${admin}/send-now`, "POST"), call(admin, "DELETE"), call(own, "PATCH", "!id")])).toEqual([403, 403, 403, 403]);
    expect(await call(own, "PATCH", "고친 내 요청")).toBe(200);
    expect(await call(own, "DELETE")).toBe(200);
    expect(queue.list(1).map((item) => item.text)).toEqual(["관리자 요청"]);
    expect(sendPrompt).not.toHaveBeenCalled();
    server.close();
    database.close();
  });

  it("작업 중 요청을 대기열에 쌓고 수정·취소·즉시 전송을 처리한다", async () => {
    const { database, app, queue, dispatched, sendPrompt, setFailNext } = createSetup();
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1) busy=1 상태에서 2건 전송 → 즉시 dispatch되지 않고 대기열에 적재된다.
    const r1 = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "첫 번째 대기 요청" }),
    });
    const j1 = await r1.json() as { queued: boolean; queueItem: { id: string; text: string }; queuedPrompts: Array<{ id: string }> };
    expect(r1.status).toBe(202);
    expect(j1.queued).toBe(true);
    expect(j1.queuedPrompts).toHaveLength(1);
    expect(sendPrompt).not.toHaveBeenCalled();

    const r2 = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "두 번째 대기 요청" }),
    });
    const j2 = await r2.json() as { queueItem: { id: string }; queuedPrompts: Array<{ id: string }> };
    expect(j2.queuedPrompts).toHaveLength(2);

    // 2) 슬래시 명령은 busy여도 대기열을 거치지 않고 즉시 전송된다.
    const rSlash = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "/compact" }),
    });
    expect(rSlash.status).toBe(202);
    expect(dispatched).toEqual([{ chatId: 1, text: "/compact" }]);

    // 3) 첫 번째 대기 요청 수정
    const rEdit = await fetch(`${baseUrl}/chats/1/queue/${encodeURIComponent(j1.queueItem.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "수정된 첫 번째 요청" }),
    });
    const jEdit = await rEdit.json() as { queueItem: { text: string } };
    expect(rEdit.status).toBe(200);
    expect(jEdit.queueItem.text).toBe("수정된 첫 번째 요청");

    // 4) 두 번째 대기 요청 취소
    const rCancel = await fetch(`${baseUrl}/chats/1/queue/${encodeURIComponent(j2.queueItem.id)}`, {
      method: "DELETE",
    });
    const jCancel = await rCancel.json() as { queuedPrompts: Array<{ id: string; text: string }> };
    expect(rCancel.status).toBe(200);
    expect(jCancel.queuedPrompts.map((item) => item.text)).toEqual(["수정된 첫 번째 요청"]);

    // 5) GET /chats/1/messages에서도 대기열 목록이 함께 반환된다.
    const rMsgs = await fetch(`${baseUrl}/chats/1/messages`);
    const jMsgs = await rMsgs.json() as { queuedPrompts: Array<{ text: string }>; cliQueue: { items: string[] } };
    expect(jMsgs.queuedPrompts.map((item) => item.text)).toEqual(["수정된 첫 번째 요청"]);
    // CLI 대기열은 WAM 대기열과 섞지 않고 따로 내려준다(#133).
    expect(jMsgs.cliQueue.items).toEqual(["CLI가 받은 글"]);

    // 6) 즉시 보내기 실패 시 항목은 사라지지 않고 에러와 함께 queued로 복구된다.
    setFailNext();
    const rFail = await fetch(`${baseUrl}/chats/1/queue/${encodeURIComponent(j1.queueItem.id)}/send-now`, { method: "POST" });
    expect(rFail.status).toBe(400);
    expect(queue.list(1)[0]).toMatchObject({ id: j1.queueItem.id, status: "queued", error: "전송 실패 테스트" });

    // 7) 즉시 보내기 성공 시 dispatch되고 대기열에서 제거되며 dispatched 메타데이터를 반환한다.
    const rSendNow = await fetch(`${baseUrl}/chats/1/queue/${encodeURIComponent(j1.queueItem.id)}/send-now`, { method: "POST" });
    expect(rSendNow.status).toBe(202);
    const jSendNow = await rSendNow.json() as { accepted: boolean; dispatched?: { id: string; text: string; sentAt: string }; queuedPrompts: unknown[] };
    expect(jSendNow.dispatched).toMatchObject({ id: j1.queueItem.id, text: "수정된 첫 번째 요청" });
    expect(jSendNow.queuedPrompts).toEqual([]);
    expect(dispatched).toEqual([
      { chatId: 1, text: "/compact" },
      { chatId: 1, text: "수정된 첫 번째 요청" },
    ]);
    expect(queue.list(1)).toEqual([]);

    queue.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });

  it("턴 종료(busy: true -> false) 시 다음 대기 요청을 자동 전달하고, 수동 중단(interrupt) 뒤에는 자동 전달을 멈춘다", async () => {
    const { database, app, queue, realtime, dispatched } = createSetup();
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    queue.enqueue(1, "자동 실행될 요청", { id: 1, username: "admin", role: "admin" });
    setChatBusy(database, realtime as never, 1, false);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(dispatched).toEqual([{ chatId: 1, text: "자동 실행될 요청" }]);
    expect(queue.list(1)).toEqual([]);

    // 다시 busy 상태에서 새 요청을 쌓고 수동 interrupt를 호출하면 유휴가 되어도 자동 발사되지 않는다.
    setChatBusy(database, realtime as never, 1, true);
    queue.enqueue(1, "중단 후 보류될 요청", { id: 1, username: "admin", role: "admin" });
    const rInt = await fetch(`${baseUrl}/chats/1/interrupt`, { method: "POST" });
    expect(rInt.status).toBe(204);
    setChatBusy(database, realtime as never, 1, false);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(dispatched).toHaveLength(1);
    expect(queue.list(1).map((item) => item.text)).toEqual(["중단 후 보류될 요청"]);

    queue.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });

  it("멈추고 바로 보내기는 고른 요청만 보내고, 이미 나간 요청이면 작업을 멈추지 않는다 (#157)", async () => {
    const setup = createSetup();
    const { database, app, queue, realtime, dispatched, interrupt } = setup;
    const admin = { id: 1, username: "admin", role: "admin" as const };
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const send = (id: string) => fetch(`http://127.0.0.1:${port}/chats/1/queue/${encodeURIComponent(id)}/interrupt-send`, { method: "POST" });

    // 바로 보내기 키가 없는 CLI: 멈춘 순간 유휴가 되어도 앞에 있던 다른 요청이 먼저 나가면 안 된다.
    const first = queue.enqueue(1, "먼저 넣은 요청", admin);
    const picked = queue.enqueue(1, "고른 요청", admin);
    interrupt.mockImplementationOnce(async () => {
      setChatBusy(database, realtime as never, 1, false);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(dispatched).toEqual([]);
      return undefined;
    });
    expect((await send(picked.id)).status).toBe(202);
    expect(dispatched).toEqual([{ chatId: 1, text: "고른 요청" }]);
    expect(queue.list(1).map((item) => item.id)).toEqual([first.id]);
    expect(setup.sendCliQueueNowWhenListed).not.toHaveBeenCalled();

    // 이미 나간 요청이면 새로 시작한 작업을 건드리지 않는다.
    setChatBusy(database, realtime as never, 1, true);
    interrupt.mockClear();
    expect((await send(picked.id)).status).toBe(404);
    expect(interrupt).not.toHaveBeenCalled();

    // 멈추지 못하면 요청은 남고 자동 전달도 계속 켜져 있다.
    interrupt.mockRejectedValueOnce(new Error("멈춤 실패"));
    expect((await send(first.id)).status).toBe(400);
    expect(dispatched).toHaveLength(1);
    expect(database.prepare("SELECT 1 FROM chat_prompt_queue_pauses WHERE chat_id = 1").get()).toBeUndefined();

    // 바로 보내기 키가 있는 CLI: 먼저 멈추지 않고 CLI에 넣은 뒤 그 키를 쓴다.
    interrupt.mockClear();
    setup.supportsCliSendNow.mockReturnValue(true);
    expect((await send(first.id)).status).toBe(202);
    expect(interrupt).not.toHaveBeenCalled();
    expect(setup.sendCliQueueNowWhenListed).toHaveBeenCalledTimes(1);

    queue.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });

  it("멈추고 보내는 동안 거쳐 가는 CLI 대기열을 어느 화면에도 알리지 않고, CLI로만 보내면 바로 알린다 (#184)", async () => {
    const setup = createSetup();
    const { database, app, queue, broadcasts, cliItems, cliQueue } = setup;
    const admin = { id: 1, username: "admin", role: "admin" as const };
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const post = (id: string, action: string) => fetch(`http://127.0.0.1:${port}/chats/1/queue/${encodeURIComponent(id)}/${action}`, { method: "POST" });
    const cliSeen = () => broadcasts.filter((item) => item.type === "chat_queue_updated").map((item) => (item.payload as { cliQueue: { items: string[] } }).cliQueue.items);
    setup.supportsCliSendNow.mockReturnValue(true);
    // 보낸 글은 CLI 대기열에 들어갔다가 바로 보내기로 비워진다.
    cliItems.length = 0;
    setup.sendPrompt.mockImplementation(async (_chatId: number, text: string) => { cliItems.push(text); return text; });
    let duringSend: string[] | null = null;
    setup.sendCliQueueNowWhenListed.mockImplementationOnce(async () => { duringSend = cliQueue().items; cliItems.length = 0; return undefined; });

    const interrupted = queue.enqueue(1, "멈추고 보낼 요청", admin);
    broadcasts.length = 0;
    const response = await post(interrupted.id, "interrupt-send");
    expect(response.status).toBe(202);
    expect((await response.json() as { cliQueue: { items: string[] } }).cliQueue.items).toEqual([]);
    expect(duringSend).toEqual([]);
    expect(cliSeen()).toEqual([[], []]);

    // 멈추지 못하면 CLI에 남은 요청을 다시 보여준다.
    setup.sendCliQueueNowWhenListed.mockRejectedValueOnce(new Error("멈추지 못했습니다."));
    expect((await post(queue.enqueue(1, "남을 요청", admin).id, "interrupt-send")).status).toBe(400);
    expect(cliQueue().items).toEqual(["남을 요청"]);

    // CLI로만 보내면 보냈다는 알림에 CLI 대기열이 함께 실린다.
    cliItems.length = 0;
    const plain = queue.enqueue(1, "CLI로만 보낼 요청", admin);
    broadcasts.length = 0;
    const sent = await (await post(plain.id, "send-now")).json() as { cliQueue: { items: string[] } };
    expect(sent.cliQueue.items).toEqual(["CLI로만 보낼 요청"]);
    expect(cliSeen()).toEqual([[], ["CLI로만 보낼 요청"]]);

    queue.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });

  it("Idempotency-Key 재전송 시 대기열 중복 적재와 즉시 전송 후 busy 전환 재시도 중복을 막는다", async () => {
    const { database, app, queue, realtime, dispatched } = createSetup();
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1) busy 상태에서 같은 Idempotency-Key로 두 번 보내도 큐에는 1건만 적재된다.
    const queueKey = "idem-queue-retry-0001";
    const q1 = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": queueKey },
      body: JSON.stringify({ text: "중복 방지 큐 요청" }),
    });
    expect(q1.status).toBe(202);
    const jq1 = await q1.json() as { queued: boolean; replayed: boolean; queueItem: { id: string } };
    expect(jq1.queued).toBe(true);
    expect(jq1.replayed).toBe(false);

    const q2 = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": queueKey },
      body: JSON.stringify({ text: "중복 방지 큐 요청" }),
    });
    expect(q2.status).toBe(202);
    const jq2 = await q2.json() as { queued: boolean; replayed: boolean; queueItem: { id: string }; queuedPrompts: unknown[] };
    expect(jq2.queued).toBe(true);
    expect(jq2.replayed).toBe(true);
    expect(jq2.queueItem.id).toBe(jq1.queueItem.id);
    expect(jq2.queuedPrompts).toHaveLength(1);

    // 같은 키로 다른 텍스트를 보내면 409 충돌로 거부된다.
    const qConflict = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": queueKey },
      body: JSON.stringify({ text: "다른 요청 본문" }),
    });
    expect(qConflict.status).toBe(409);

    // 2) idle 상태에서 즉시 전송된 뒤 채팅이 busy로 바뀌어도 같은 Idempotency-Key 재시도는 큐에 적재되지 않는다.
    queue.cancel(1, jq1.queueItem.id);
    setChatBusy(database, realtime as never, 1, false);
    const immediateKey = "idem-immediate-retry-0002";
    const i1 = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": immediateKey },
      body: JSON.stringify({ text: "즉시 전송 요청" }),
    });
    expect(i1.status).toBe(202);
    const ji1 = await i1.json() as { replayed?: boolean; command?: { id: string } };
    expect(ji1.replayed).toBe(false);
    expect(dispatched).toEqual([{ chatId: 1, text: "즉시 전송 요청" }]);

    // 전송 직후 채팅이 busy=1이 된 상태에서 응답 유실로 클라이언트가 같은 키로 재시도
    setChatBusy(database, realtime as never, 1, true);
    const i2 = await fetch(`${baseUrl}/chats/1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": immediateKey },
      body: JSON.stringify({ text: "즉시 전송 요청" }),
    });
    expect(i2.status).toBe(202);
    const ji2 = await i2.json() as { replayed?: boolean; queued?: boolean; command?: { id: string } };
    expect(ji2.replayed).toBe(true);
    expect(ji2.queued).toBeUndefined();
    expect(ji2.command?.id).toBe(ji1.command?.id);
    expect(queue.list(1)).toEqual([]);
    expect(dispatched).toHaveLength(1);

    queue.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  });

  it("서버 재시작 시 sending 상태로 남은 대기 요청은 자동 재실행하지 않고 failed(확인 필요)로 보존한다", async () => {
    const { database, queue, realtime, dispatched, sendPrompt } = createSetup();
    queue.close();

    // 크래시 직전 sending 상태였던 항목을 DB에 직접 두고 새 ChatPromptQueueService를 부팅한다.
    database.prepare(`
      INSERT INTO chat_prompt_queue(id, chat_id, user_id, text, status)
      VALUES ('crash-sending-1', 1, 1, '크래시 직전 전송 요청', 'sending')
    `).run();

    const recovered = new ChatPromptQueueService(database, realtime, (chatId, text) => sendPrompt(chatId, text), {
      autoDrainDelayMs: 20,
    });
    const items = recovered.list(1);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "crash-sending-1", status: "failed" });
    expect(items[0].error).toContain("전송 상태를 확정하지 못했습니다");

    // 채팅이 유휴가 되어도 failed 항목은 절대 자동 발사되지 않는다.
    setChatBusy(database, realtime as never, 1, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(dispatched).toEqual([]);

    // 사용자가 명시적으로 취소하면 목록에서 제거된다.
    recovered.cancel(1, "crash-sending-1");
    expect(recovered.list(1)).toEqual([]);

    recovered.close();
    database.close();
  });

  it("대기열 발사가 TaskCommandService를 경유해 독립 원장 명령을 기록하고 delivery_unknown은 failed로 보존한다", async () => {
    const { database, queue, realtime } = createSetup();
    queue.close();
    const taskCommands = new TaskCommandService(database);
    let mode: "ok" | "unknown" = "ok";
    const ledgerQueue = new ChatPromptQueueService(database, realtime, (chatId, text, user, dispatchKey) =>
      taskCommands.receiveAndDispatch(
        chatId,
        text,
        user,
        dispatchKey,
        async () => {
          if (mode === "unknown") throw new PromptDeliveryUnknownError("전달 확인 불가");
          return text;
        },
      ),
      { autoDrainDelayMs: 20, subscribeIdle: false },
    );

    const okItem = ledgerQueue.enqueue(1, "원장 추적 큐 요청", { id: 1, username: "admin", role: "admin" });
    const dispatchedOk = await ledgerQueue.sendNow(1, okItem.id, { id: 1, username: "admin", role: "admin" });
    expect(dispatchedOk?.id).toBe(okItem.id);
    const commands = database.prepare("SELECT idempotency_key, state FROM prompt_commands WHERE chat_id = 1 ORDER BY rowid ASC").all() as Array<{ idempotency_key: string; state: string }>;
    expect(commands).toHaveLength(1);
    expect(commands[0].idempotency_key).toContain(`queue-dispatch:${okItem.id}:`);

    mode = "unknown";
    const unknownItem = ledgerQueue.enqueue(1, "불확실 전달 큐 요청", { id: 1, username: "admin", role: "admin" });
    const dispatchedUnknown = await ledgerQueue.sendNow(1, unknownItem.id, { id: 1, username: "admin", role: "admin" });
    expect(dispatchedUnknown).toBeNull();
    expect(ledgerQueue.list(1)).toEqual([expect.objectContaining({ id: unknownItem.id, status: "failed" })]);

    ledgerQueue.close();
    database.close();
  });

  it("첫 대기 요청 dispatch 도중 유휴 전환이 발생해도 두 번째 대기 요청 배출을 누락하지 않고 재예약한다", async () => {
    const { database, queue, realtime } = createSetup();
    queue.close();
    const sent: string[] = [];
    let releaseFirst: (() => void) | null = null;
    const asyncQueue = new ChatPromptQueueService(database, realtime, async (_chatId, text) => {
      sent.push(text);
      if (text === "첫 번째") {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return text;
    }, { autoDrainDelayMs: 15 });

    asyncQueue.enqueue(1, "첫 번째", { id: 1, username: "admin", role: "admin" });
    asyncQueue.enqueue(1, "두 번째", { id: 1, username: "admin", role: "admin" });

    // 1) 첫 번째가 dispatch에 들어간 상태
    setChatBusy(database, realtime as never, 1, false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sent).toEqual(["첫 번째"]);

    // 2) 첫 번째 dispatch promise가 끝나기 전에 턴이 짧게 끝난 것처럼 유휴 이벤트가 다시 도착
    setChatBusy(database, realtime as never, 1, true);
    setChatBusy(database, realtime as never, 1, false);
    await new Promise((resolve) => setTimeout(resolve, 35));

    // 3) 이제 첫 번째 dispatch promise가 종료되면 pendingDrainChats가 두 번째를 자동 배출해야 한다.
    releaseFirst!();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sent).toEqual(["첫 번째", "두 번째"]);
    expect(asyncQueue.list(1)).toEqual([]);

    asyncQueue.close();
    database.close();
  });

  it("서버 재시작 전 이미 busy=0이 된 채팅에 남아 있는 queued 항목은 복구 배출로 자동 실행한다", async () => {
    const { database, queue, realtime, dispatched, sendPrompt } = createSetup();
    queue.close();
    database.prepare("UPDATE chats SET status = 'running', busy = 0 WHERE id = 1").run();
    database.prepare(`
      INSERT INTO chat_prompt_queue(id, chat_id, user_id, text, status)
      VALUES ('restart-queued-1', 1, 1, '재시작 후 복구 배출 요청', 'queued')
    `).run();

    const restarted = new ChatPromptQueueService(database, realtime, (chatId, text) => sendPrompt(chatId, text), {
      autoDrainDelayMs: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(dispatched).toEqual([{ chatId: 1, text: "재시작 후 복구 배출 요청" }]);
    expect(restarted.list(1)).toEqual([]);

    restarted.close();

    // 수동 중단으로 일시 정지된 채팅은 서버가 재시작돼도 자동 복구 배출하지 않고 보류 상태를 유지한다.
    database.prepare(`
      INSERT INTO chat_prompt_queue(id, chat_id, user_id, text, status)
      VALUES ('restart-paused-1', 1, 1, '중단 보류 요청', 'queued')
    `).run();
    const beforePauseRestart = new ChatPromptQueueService(database, realtime, (chatId, text) => sendPrompt(chatId, text), {
      autoDrainDelayMs: 15,
      autoRecoverDrains: false,
    });
    beforePauseRestart.noteManualInterrupt(1);
    beforePauseRestart.close();

    const afterPauseRestart = new ChatPromptQueueService(database, realtime, (chatId, text) => sendPrompt(chatId, text), {
      autoDrainDelayMs: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(dispatched).toEqual([{ chatId: 1, text: "재시작 후 복구 배출 요청" }]);
    expect(afterPauseRestart.list(1).map((item) => item.id)).toEqual(["restart-paused-1"]);

    afterPauseRestart.close();
    database.close();
  });
});
