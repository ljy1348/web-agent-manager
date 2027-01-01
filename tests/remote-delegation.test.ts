import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeGitRemote, projectHint } from "../src/server/services/remote-delegation";
import { exportHead } from "../src/server/services/task-workspaces";
import { parseRoutingSettings } from "../src/server/services/work-router";
import { connect, installation, runCleanups, type Installation, type Sent } from "./support/two-computers";
import { noteLimitSeen } from "../src/server/services/turn-results";

let main: Awaited<ReturnType<typeof connect>>["main"];
let pc: Installation;
let link: Awaited<ReturnType<typeof connect>>["link"];
let call: Awaited<ReturnType<typeof connect>>["call"];

afterEach(runCleanups);
beforeEach(async () => {
  const here = installation([{ name: "shop", remote: "git@github.com:team/shop.git" }, { name: "notes" }]);
  pc = installation([{ name: "memo" }, { name: "shop-work", remote: "https://user@github.com/Team/shop" }, { name: "shop", remote: "https://github.com/other/shop.git" }]);
  ({ main, link, call } = await connect(here, pc));
});

const send = (params: Record<string, unknown> = {}): Promise<Sent> => main.bridge.execute({ method: "delegation.send", params: { computer: "맥미니", sourceChatId: 7, provider: "codex", prompt: "테스트를 고쳐 주세요.", ...params } }) as Promise<Sent>;
const wait = (delegationId: string, timeoutSeconds = 10): Promise<Sent> => main.bridge.execute({ method: "delegation.wait", params: { delegationId, timeoutSeconds } }) as Promise<Sent>;

describe("다른 컴퓨터에 작업 맡기기 #168", () => {
  it("같은 저장소를 찾아 새 채팅으로 맡기고 결과를 가져온다", async () => {
    expect(await main.bridge.execute({ method: "computers.list" })).toEqual({ computers: [{ id: "node-1", name: "맥미니", online: true, docker: expect.stringMatching(/^(ready|stopped|missing)$/), outdated: false }], localDocker: expect.any(String) });
    const sent = await send({ idempotencyKey: "same" });
    // 이름이 같은 다른 저장소(shop)가 아니라 원격 주소가 같은 shop-work를 고른다.
    expect(pc.database.prepare("SELECT p.name, c.provider, c.origin FROM chats c JOIN projects p ON p.id = c.project_id").all()).toEqual([{ name: "shop-work", provider: "codex", origin: "delegation" }]);
    expect(pc.state.received[0].text).toContain("부모 채팅은 메인 WAM의 채팅 #7입니다");
    const done = await wait(sent.delegation.id);
    expect(done).toMatchObject({ delegation: { status: "completed", computer: "맥미니", source_chat_id: 7 }, result: { response: "끝냈습니다" } });
    expect(done.note).toContain("맥미니 컴퓨터에 있습니다");
    // 같은 키로 다시 부르면 새로 만들지 않고, 자식 번호를 주면 같은 채팅에 이어서 시킨다.
    expect((await send({ idempotencyKey: "same" })).duplicate).toBe(true);
    const next = await send({ targetChatId: sent.delegation.target_chat_id, prompt: "이어서 문서도 고쳐 주세요." });
    expect(next.delegation.target_chat_id).toBe(sent.delegation.target_chat_id);
    expect(pc.state.received).toHaveLength(2);
    expect(main.database.prepare("SELECT project_id FROM remote_delegations").all()).toEqual([{ project_id: 1 }, { project_id: 1 }]);
  });

  it("AI가 맡기면 결과를 영어로 쓰라고 하고, 사용자가 화면에서 맡기면 하지 않는다. 다른 컴퓨터도 같다 (#413)", async () => {
    const asked = "Write your final report and any question to the parent in English";
    await send({ idempotencyKey: "ai" }); await send({ idempotencyKey: "user", fromUser: true });
    expect(pc.state.received.map((item) => item.text.includes(asked))).toEqual([true, false]);
    expect(pc.state.received[1].text).toContain("[WAM 위임 안내]");
    const here = (fromUser: boolean) => main.bridge.execute({ method: "delegation.send", params: { sourceChatId: 7, projectId: 1, provider: "codex", prompt: "정리해 주세요.", createNew: true, ...(fromUser ? { fromUser } : {}) } });
    await here(false); await here(true);
    expect(main.state.received.map((item) => item.text.includes(asked))).toEqual([true, false]);
  });

  it("다른 컴퓨터에 맡긴 리뷰도 한도가 끝나면 멈추고, 같은 키로 다시 맡기면 다음 순위를 고른다 (#316)", async () => {
    const [first, second] = ["gpt-6.3-astra", "gpt-6.1-terra"];
    main.router(main.federation).saveReviewModels([first, second].map((model) => ({ provider: "codex", model, effort: null })));
    pc.state.reply = () => null;
    const review = (extra: Record<string, unknown> = {}) => send({ provider: undefined, work: { kind: "review", difficulty: "medium" }, idempotencyKey: "review", ...extra }) as Promise<Sent & { route: Record<string, unknown> }>;
    const sent = await review();
    expect(sent.route).toMatchObject({ model: first, reviewer: 1, computerId: "node-1" });
    const limit = (id: number) => { pc.database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, 'codex')").run(id); noteLimitSeen(pc.database, id, "한도"); };
    limit(sent.delegation.target_chat_id);
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("한도가 끝나") } });
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM rate_limit_waits").get()).toEqual({ count: 0 });
    const next = await review();
    expect(next.route).toMatchObject({ model: second, reviewer: 2 });
    // 이어서 시킨 확인 리뷰도 같다.
    pc.state.reply = () => "필수 1건"; pc.finish(next.delegation.target_chat_id, "필수 1건"); await wait(next.delegation.id);
    pc.state.reply = () => null;
    const again = await send({ provider: undefined, targetChatId: next.delegation.target_chat_id, idempotencyKey: "again" });
    limit(next.delegation.target_chat_id);
    expect(await wait(again.delegation.id)).toMatchObject({ delegation: { status: "failed" } });
    await expect(review({ idempotencyKey: "third" })).rejects.toThrow(/1순위.*한도가 끝났습니다.*2순위.*한도가 끝났습니다/);
    // 리뷰가 아닌 작업은 풀리기를 기다린다.
    const other = await send({ idempotencyKey: "other" }); limit(other.delegation.target_chat_id);
    expect(await wait(other.delegation.id, 1)).toMatchObject({ timedOut: true });
  });

  it("자식의 질문을 부모에게 전하고 답을 돌려준다", async () => {
    pc.state.reply = (_chatId, text) => text.includes("질문에 답했습니다") ? "저장 버튼으로 했습니다" : null;
    const sent = await send();
    const child = pc.database.prepare("SELECT id, target_chat_id FROM delegations").get() as { id: string; target_chat_id: number };
    const pcBridge = pc.bridge(); pcBridge.enableDelivery();
    await pcBridge.execute({ method: "delegation.ask", params: { delegationId: child.id, sourceChatId: child.target_chat_id, question: "바로 저장할까요, 버튼으로 할까요?" } });
    await pcBridge.settleOpenDelegations();
    await main.remote.sync(); await main.remote.sync(); await main.remote.sync();
    expect(main.state.nudged).toHaveLength(1);
    expect(main.state.nudged[0]).toContain("맥미니 컴퓨터에서 작업하는 자식 채팅");
    const waiting = await wait(sent.delegation.id);
    expect(waiting).toMatchObject({ delegation: { status: "waiting_answer" }, question: { question: "바로 저장할까요, 버튼으로 할까요?" } });
    await expect(main.bridge.execute({ method: "delegation.answer", params: { questionId: waiting.question!.id, answer: "버튼", sourceChatId: 99 } })).rejects.toThrow("부모 채팅에서만");
    await main.bridge.execute({ method: "delegation.answer", params: { questionId: waiting.question!.id, answer: "버튼으로 하세요.", sourceChatId: 7 } });
    expect((await wait(sent.delegation.id)).result!.response).toBe("저장 버튼으로 했습니다");
    expect(pc.state.received[1].text).toContain("메인 WAM의 채팅 #7이 질문에 답했습니다");
  });

  // 검사 채팅에 다시 물을 때만 질문 안내가 붙어, 그 질문이 사용자의 채팅에 들어왔다(#257).
  it("검사 채팅에는 다시 물을 때도 질문 안내를 붙이지 않고, 옛 버전에서 온 질문은 부모를 깨우지 않고 답한다 (#257)", async () => {
    const child = await send(); const verify = main.bridge as unknown as { startVerification(request: Record<string, unknown>): Promise<Sent> };
    pc.state.reply = (_chatId, text) => text.includes("질문에 답했습니다") ? "확인하지 못했습니다" : null;
    const again = await verify.startVerification({ chatId: 7, place: "node-1", branch: "", bundleFile: "", prompt: "다시 답하세요.", provider: "codex", key: "scan:a:again", targetChatId: child.delegation.target_chat_id });
    expect(pc.state.received.at(-1)!.text).toBe("다시 답하세요.");
    const received = pc.database.prepare("SELECT id, target_chat_id FROM delegations ORDER BY rowid DESC LIMIT 1").get() as { id: string; target_chat_id: number };
    const pcBridge = pc.bridge(); pcBridge.enableDelivery();
    await pcBridge.execute({ method: "delegation.ask", params: { delegationId: received.id, sourceChatId: received.target_chat_id, question: "원문을 보내 주시겠어요?" } });
    await pcBridge.settleOpenDelegations();
    for (let count = 0; count < 3; count += 1) await main.remote.sync();
    expect(main.state.nudged).toEqual([]);
    expect((await wait(again.delegation.id)).result!.response).toBe("확인하지 못했습니다");
    expect(pc.state.received.at(-1)!.text).toContain("부모 채팅에 물을 수 없습니다");
  });

  it("연결이 끊겨도 실패로 보지 않고 다시 연결되면 결과를 가져온다", async () => {
    pc.state.reply = () => null;
    const sent = await send();
    link.online = false;
    const offline = await wait(sent.delegation.id, 1);
    expect(offline).toMatchObject({ timedOut: true, delegation: { status: "sent" } });
    expect(offline.delegation.offline_since).toBeTruthy();
    link.online = true;
    pc.state.reply = () => "끝";
    await pc.sessions.sendPrompt(sent.delegation.target_chat_id, pc.state.received[0].text, null);
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "completed", offline_since: null } });
    // 자식 채팅이 지워지거나 컴퓨터 연결이 해제되면 끝난 것으로 본다.
    pc.state.reply = () => null;
    const removed = await send({ prompt: "지워질 작업" }); const unlinked = await send({ prompt: "해제될 작업" });
    pc.database.prepare("DELETE FROM chats WHERE id = ?").run(removed.delegation.target_chat_id);
    expect((await wait(removed.delegation.id)).delegation).toMatchObject({ status: "failed", error: "맡긴 채팅이 그 컴퓨터에서 삭제됐습니다." });
    link.nodes = [];
    expect((await wait(unlinked.delegation.id)).delegation).toMatchObject({ status: "failed", error: expect.stringContaining("연결이 해제") });
  });

  it("맡긴 뒤 상태만 볼 수 있게 바뀐 컴퓨터의 작업은 실패로 보지 않고, 다시 바꾸면 결과를 가져온다 (#275)", async () => {
    pc.state.reply = () => null;
    const sent = await send(); const [node] = link.nodes;
    link.nodes = [{ ...node, access: "view" }];
    const blocked = await wait(sent.delegation.id, 1);
    expect(blocked).toMatchObject({ timedOut: true, delegation: { status: "sent", completed_at: null }, note: expect.stringContaining("상태만 볼 수 있게 바뀌어") });
    link.nodes = [node];
    pc.state.reply = () => "끝";
    await pc.sessions.sendPrompt(sent.delegation.target_chat_id, pc.state.received[0].text, null);
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "completed", offline_since: null } });
  });

  it("맡기는 요청이 닿은 뒤 연결이 끊기면 실패로 보지 않고 같은 작업의 결과를 가져온다", async () => {
    link.cut = true;
    const sent = await send();
    expect(sent.delegation).toMatchObject({ status: "pending", error: null }); expect(sent.delegation.offline_since).toBeTruthy();
    // 이어서 접속조차 안 돼도 앞 요청이 시작됐을 수 있으므로 계속 확인한다.
    link.cut = false; link.online = false;
    expect(await wait(sent.delegation.id, 1)).toMatchObject({ timedOut: true, delegation: { status: "pending" } });
    link.online = true;
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "completed", offline_since: null }, result: { response: "끝냈습니다" } });
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 1 }); expect(pc.state.received).toHaveLength(1);
  });

  it("첫 답을 잃은 작업은 그 뒤 권한이 바뀌거나 오래 지나도 실패로 보지 않아, 다른 곳에 또 맡기지 않는다 (#275)", async () => {
    link.cut = true; const sent = await send(); link.cut = false; const [node] = link.nodes;
    const long = (): void => { main.database.prepare("UPDATE remote_delegations SET created_at = '2020-01-01T00:00:00.000Z'").run(); };
    for (const change of [() => { link.refused = true; }, () => { link.refused = false; link.nodes = [{ ...node, access: "view" }]; }, () => { link.nodes = [node]; link.online = false; }]) {
      change(); expect(await main.remote.status({ delegationId: sent.delegation.id })).toMatchObject({ delegation: { status: "pending", error: null } });
      long(); expect(await main.remote.status({ delegationId: sent.delegation.id })).toMatchObject({ delegation: { status: "pending", error: null } });
    }
    link.online = true;
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "completed" }, result: { response: "끝냈습니다" } });
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 1 }); expect(pc.state.received).toHaveLength(1);
  });

  const chatCount = (): number => (pc.database.prepare("SELECT COUNT(*) AS count FROM chats").get() as { count: number }).count;
  it("닿았는지 모르는 작업을 멈추면 시작 요청을 다시 보내지 않고, 늦게 도착한 시작도 실행하지 않는다", async () => {
    link.lost = true; const sent = await send(); link.lost = false;
    expect(await main.remote.stop(sent.delegation.id)).toBe(true);
    expect(await main.remote.status({ delegationId: sent.delegation.id })).toMatchObject({ delegation: { status: "failed", error: "사용자가 멈췄습니다." } });
    const { request_json } = main.database.prepare("SELECT request_json FROM remote_delegations").get() as { request_json: string };
    expect((await call("/agent-delegations/external", "POST", JSON.parse(request_json))).status).toBe(400);
    expect(chatCount()).toBe(0); expect(pc.state.received).toEqual([]);
  });

  it("답만 잃은 작업을 멈추면 이미 시작한 채팅을 닫고, 취소를 모르는 옛 버전이면 확인하지 못했다고 알린다", async () => {
    pc.state.reply = () => null;
    link.cut = true; const sent = await send(); link.cut = false;
    await main.remote.stop(sent.delegation.id);
    expect(pc.state.stopped).toHaveLength(1); expect(chatCount()).toBe(1);
    link.lost = true; const old = await send({ idempotencyKey: "old" }); link.lost = false; link.supported = false;
    await main.remote.stop(old.delegation.id);
    expect(await main.remote.status({ delegationId: old.delegation.id })).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("확인하지 못했습니다") } });
    expect(chatCount()).toBe(1);
  });

  it("이미 끝난 일도 멈추면 켜져 있는 채팅을 닫고, 사용자가 이어 쓰는 채팅은 그대로 둔다 (#400)", async () => {
    const [first, second] = [await send(), await send({ idempotencyKey: "second" })];
    for (const { delegation } of [first, second]) expect((await wait(delegation.id)).delegation.status).toBe("completed");
    pc.database.prepare("UPDATE chats SET origin = 'user' WHERE id = ?").run(second.delegation.target_chat_id);
    await main.remote.stop(first.delegation.id); await main.remote.stop(second.delegation.id);
    expect(pc.state.stopped).toEqual([first.delegation.target_chat_id]);
  });

  it("준비하는 사이 취소하면 채팅을 만들지 않는다", async () => {
    const bridge = pc.bridge(); const body = { idempotencyKey: "main:late", prompt: "테스트를 고쳐 주세요.", depth: 1, provider: "codex", parentLabel: "메인 WAM", project: { name: "shop", remote: "github.com/team/shop" } };
    const starting = expect(bridge.receiveExternal(body)).rejects.toThrow("취소한 작업");
    expect(await bridge.cancelExternal("main:late")).toEqual({ cancelled: true });
    await starting; expect(chatCount()).toBe(0);
  });

  it("코드를 보내는 사이 멈춘 확인은 맡기지 않는다", async () => {
    let running = true; const request = main.federation.request;
    main.federation.request = async (...args) => { const reply = await request(...args); if (args[1].endsWith("/workspaces/receive")) running = false; return reply; };
    const folder = main.directory(1);
    for (const args of [["config", "user.email", "a@example.com"], ["config", "user.name", "a"], ["commit", "-q", "--allow-empty", "-m", "처음"]]) execFileSync("git", ["-C", folder, ...args]);
    const bundleFile = path.join(folder, "..", "code.bundle"); await exportHead(folder, bundleFile);
    await expect((main.bridge as unknown as { startVerification(request: unknown): Promise<unknown> }).startVerification({ chatId: 7, place: "node-1", branch: "wam/12345678/scan-1", bundleFile, prompt: "확인", provider: "codex", key: "scan:1", valid: () => running })).rejects.toThrow("그사이 멈춘");
    expect(running).toBe(false); expect(chatCount()).toBe(0); expect(main.database.prepare("SELECT * FROM remote_delegations").all()).toEqual([]);
  });

  it("40MB가 넘는 코드도 이 컴퓨터와 다른 컴퓨터에서 확인하고, 나눠 받지 못하는 옛 버전이면 이유를 알린다 (#397)", async () => {
    const folder = main.directory(1); const size = 45 * 1024 * 1024; const bundleFile = path.join(folder, "..", "code.bundle");
    fs.writeFileSync(path.join(folder, "big.bin"), crypto.randomBytes(size));
    for (const args of [["config", "user.email", "a@example.com"], ["config", "user.name", "a"], ["add", "."], ["commit", "-q", "-m", "큰 파일"]]) execFileSync("git", ["-C", folder, ...args]);
    await exportHead(folder, bundleFile); const { startVerification } = (main.bridge.securityScans as unknown as { dependencies: { startVerification(request: object): Promise<Sent> } }).dependencies;
    const verify = (place: string, key: string): Promise<Sent> => startVerification({ chatId: 7, place, branch: "wam/12345678/scan-1", bundleFile, prompt: "확인", provider: "codex", key });
    for (const [place, side] of [["", main], ["node-1", pc]] as const) {
      const { delegation } = await verify(place, `scan:${place}`);
      const { workspace } = side.database.prepare("SELECT worktree_path AS workspace FROM chats WHERE id = ?").get(delegation.target_chat_id) as { workspace: string };
      expect(fs.statSync(path.join(workspace, "big.bin")).size, place).toBe(size);
    }
    // 다 쓴 묶음은 남기지 않는다.
    expect(pc.bundles()).toEqual([]);
    link.legacy = true; await expect(verify("node-1", "scan:old")).rejects.toThrow("옛 버전이라 40MB까지만");
    expect(chatCount()).toBe(1);
  }, 60_000);

  it("첫 답을 잃은 뒤 저쪽 프로젝트를 빼도 이미 시작한 작업의 결과를 가져온다", async () => {
    link.cut = true; const sent = await send(); link.cut = false;
    pc.database.prepare("UPDATE projects SET active = 0").run();
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "completed" }, result: { response: "끝냈습니다" } }); expect(chatCount()).toBe(1);
  });

  it("첫 답을 잃은 리뷰가 한도로 멈춰도 저쪽에서 또 시작하지 않고, 다시 맡기면 다음 순위로 간다", async () => {
    main.router(main.federation).saveReviewModels(["gpt-6.3-astra", "gpt-6.1-terra"].map((model) => ({ provider: "codex", model, effort: null })));
    pc.state.reply = () => null;
    const review = () => send({ provider: undefined, work: { kind: "review", difficulty: "medium" }, idempotencyKey: "review" }) as Promise<Sent & { route: Record<string, unknown> }>;
    const request = main.federation.request;
    main.federation.request = async (...args) => { link.cut = args[1] === "/agent-delegations/external"; try { return await request(...args); } finally { link.cut = false; } };
    const sent = await review(); main.federation.request = request;
    pc.database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) SELECT id, 'codex' FROM chats").run();
    noteLimitSeen(pc.database, (pc.database.prepare("SELECT id FROM chats").get() as { id: number }).id, "한도");
    const { id } = pc.database.prepare("SELECT id FROM delegations").get() as { id: string }; await pc.bridge().externalStatus(id);
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "failed", error: expect.stringContaining("한도가 끝나") } }); expect(chatCount()).toBe(1);
    expect((await review()).route).toMatchObject({ reviewer: 2 }); expect(chatCount()).toBe(2);
  });

  it("처음부터 거절당한 작업은 시작되지 않았으므로 바로 알린다 (#275)", async () => {
    link.refused = true;
    await expect(send()).rejects.toThrow("거절");
  });

  it("같은 요청이 준비 중에 다시 와도 채팅을 하나만 만든다", async () => {
    const body = { idempotencyKey: "main:again", prompt: "테스트를 고쳐 주세요.", depth: 1, provider: "codex", parentLabel: "메인 WAM", project: { name: "shop", remote: "github.com/team/shop" } };
    const bridge = pc.bridge();
    const ids = (await Promise.all([1, 2].map(() => bridge.receiveExternal(body)))).map((reply) => (reply as Sent).delegation.id);
    expect(ids[0]).toBeTruthy(); expect(ids[1]).toBe(ids[0]);
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 1 }); expect(pc.state.received).toHaveLength(1);
  });

  it("같은 프로젝트가 없는 컴퓨터를 직접 정하면 채팅마다 빈 새 폴더에서 시작한다 (#325)", async () => {
    const sent = await send({ projectId: 2 }); await send({ projectId: 2, prompt: "앱을 빌드해 주세요." });
    const chats = pc.database.prepare("SELECT c.worktree_path AS folder, p.projectless FROM chats c JOIN projects p ON p.id = c.project_id ORDER BY c.id").all() as Array<{ folder: string; projectless: number }>;
    expect(chats.map((chat) => chat.projectless)).toEqual([1, 1]); expect(new Set(chats.map((chat) => chat.folder)).size).toBe(2);
    for (const chat of chats) expect(fs.readdirSync(chat.folder)).toEqual([]);
    expect(pc.state.received[0].text).toContain("빈 새 폴더에서 시작했습니다");
    expect(await wait(sent.delegation.id)).toMatchObject({ delegation: { status: "completed" }, result: { response: "끝냈습니다" } });
    // 모델을 맡겨 고르는 요청도 컴퓨터를 직접 정했으면 같다. 명령에는 안내를 붙이지 않는다.
    expect(await send({ projectId: 2, provider: undefined, work: { kind: "implement", difficulty: "easy" } })).toMatchObject({ route: { computerId: "node-1" } });
    // 나눠 맡긴 코드 작업은 같은 저장소가 있어야 한다.
    await expect(main.remote.send({ computer: "맥미니", provider: "codex", prompt: "나눈 작업" }, { sourceChatId: 7, depth: 1, project: { id: 2, name: "notes", path: main.directory(2) }, workspaceBranch: "wam/task/x" })).rejects.toThrow('"notes" 프로젝트가 없습니다');
  });

  it("다른 컴퓨터의 프로젝트를 보고 메인에 없는 프로젝트에도 맡긴다 (#325)", async () => {
    const { projects } = await main.bridge.execute({ method: "projects.list", params: { computer: "맥미니" } }) as { projects: Array<{ name: string; path: string }> };
    expect(projects.map((project) => project.name).sort()).toEqual(["memo", "shop", "shop-work"]);
    await send({ remoteProjectPath: projects.find((project) => project.name === "memo")!.path });
    expect(pc.database.prepare("SELECT p.name FROM chats c JOIN projects p ON p.id = c.project_id").all()).toEqual([{ name: "memo" }]);
  });

  it("맡길 수 없으면 이유를 알려 주고 아무 채팅도 만들지 않는다", async () => {
    await expect(send({ computer: "없는 PC" })).rejects.toThrow("가능한 컴퓨터: 맥미니");
    await expect(send({ remoteProjectPath: "/etc" })).rejects.toThrow("등록된 프로젝트가 아닙니다");
    link.online = false;
    await expect(send()).rejects.toThrow("연결하지 못했습니다");
    link.online = true; link.supported = false;
    await expect(send()).rejects.toThrow("업데이트");
    link.supported = true; link.authenticated = false;
    await expect(send()).rejects.toThrow("연결된 메인 WAM만");
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 0 });
  });

  it("메인이 맡기지 않은 작업은 읽거나 답할 수 없다", async () => {
    const local = await pc.bridge().execute({ method: "delegation.send", params: { projectId: 1, provider: "codex", prompt: "이 컴퓨터의 작업", createNew: true } }) as Sent;
    expect((await call(`/agent-delegations/external/${local.delegation.id}`)).status).toBe(404);
    expect((await call(`/agent-delegations/external/${local.delegation.id}/answer`, "POST", { questionId: "x", answer: "y" })).status).toBe(400);
  });

  it("주소 형식이 달라도 같은 저장소로 본다", () => {
    const same = ["git@github.com:team/shop.git", "https://github.com/Team/shop", "https://user:pw@github.com/team/shop.git/", "ssh://git@github.com:22/team/shop.git"];
    expect(new Set(same.map(normalizeGitRemote))).toEqual(new Set(["github.com/team/shop"]));
    expect(normalizeGitRemote("/srv/repo.git")).toBeNull();
  });

  it("원격이 정말 없는 폴더와 원격을 견줄 수 없는 폴더를 나눈다", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-remote-")); const git = (...args: string[]): unknown => execFileSync("git", ["-C", folder, ...args]);
    const remoteUrl = async (): Promise<unknown> => (await projectHint({ name: "shop", path: folder }, undefined)).remoteUrl;
    try {
      expect(await remoteUrl()).toBeNull(); git("init", "-q"); expect(await remoteUrl()).toBeNull();
      // 폴더 주인이 달라 Git이 읽지 않는 저장소
      vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1"); expect(await remoteUrl()).toBeUndefined(); vi.unstubAllEnvs();
      // SSH 설정에 정한 별칭은 다른 컴퓨터의 주소와 견줄 수 없다.
      git("remote", "add", "origin", "git@github-work:me/shop.git"); expect(await remoteUrl()).toBeUndefined();
      git("remote", "set-url", "origin", "git@github.com:me/shop.git"); expect(await remoteUrl()).toBe("github.com/me/shop");
    } finally { vi.unstubAllEnvs(); fs.rmSync(folder, { recursive: true, force: true }); }
  });
});

describe("작업에 맞는 곳을 골라 맡기기 #169", () => {
  const work = { kind: "implement", difficulty: "easy" };
  const auto = (params: Record<string, unknown>): Promise<Sent & { route?: Record<string, unknown> }> => main.bridge.execute({ method: "delegation.send", params: { sourceChatId: 7, prompt: "테스트를 고쳐 주세요.", work, ...params } }) as never;

  it("한도가 남은 계정과 설정한 모델로 새 채팅을 시작하고 이유를 남긴다", async () => {
    main.router().save({ preference: "balanced", reservePercent: 10, rules: { "implement:easy": { provider: "codex", model: "gpt-6.1-terra", effort: "low" } } });
    const sent = await auto({ idempotencyKey: "auto" });
    expect(sent.route).toMatchObject({ computerId: null, provider: "codex", accountLabel: "회사", model: "gpt-6.1-terra", effort: "low" });
    expect(main.database.prepare("SELECT account_id, provider FROM chats WHERE id = ?").get(sent.delegation.target_chat_id)).toEqual({ account_id: 2, provider: "codex" });
    expect(main.launched).toEqual([{ chatId: sent.delegation.target_chat_id, launch: { model: "gpt-6.1-terra", effort: "low" } }]);
    expect(JSON.parse((main.database.prepare("SELECT route_json FROM delegations").get() as { route_json: string }).route_json).reasons).toContain("설정에서 정한 모델(코드 구현·쉬움)");
    // 같은 요청을 다시 보내면 새로 고르지 않는다.
    main.usage.remaining = 0;
    expect((await auto({ idempotencyKey: "auto" })).duplicate).toBe(true);
    await expect(auto({})).rejects.toThrow("한도가 0% 남았습니다");
  });

  it("computer: auto면 같은 프로젝트가 있는 다른 컴퓨터까지 보고 고른다", async () => {
    main.usage.remaining = 3;
    const sent = await auto({ computer: "auto" });
    expect(sent.route).toMatchObject({ computerId: "node-1", computerName: "맥미니", accountLabel: "회사" });
    expect(pc.database.prepare("SELECT p.name, c.account_id FROM chats c JOIN projects p ON p.id = c.project_id").all()).toEqual([{ name: "shop-work", account_id: 2 }]);
    expect(main.database.prepare("SELECT COUNT(*) AS count FROM remote_delegations WHERE route_json IS NOT NULL").get()).toEqual({ count: 1 });
    // computer를 비우면 다른 컴퓨터로 보내지 않는다.
    await expect(auto({})).rejects.toThrow("이 컴퓨터 Codex 회사: 주간 한도가 3% 남았습니다");
    // 저쪽에 없는 프로젝트는 맡기지 않는다.
    await expect(auto({ computer: "auto", projectId: 2 })).rejects.toThrow("맥미니: 이 컴퓨터에 \"notes\" 프로젝트가 없습니다");
    link.supported = false;
    await expect(auto({ computer: "auto" })).rejects.toThrow("맥미니: WAM 업데이트가 필요합니다");
  });

  it("계정을 직접 정할 수 있고, 잘못된 작업 정보와 설정은 거절한다", async () => {
    const sent = await main.bridge.execute({ method: "delegation.send", params: { sourceChatId: 7, projectId: 1, prompt: "x", provider: "codex", createNew: true, account: "회사" } }) as Sent;
    expect(main.database.prepare("SELECT account_id FROM chats WHERE id = ?").get(sent.delegation.target_chat_id)).toEqual({ account_id: 2 });
    await expect(main.bridge.execute({ method: "delegation.send", params: { sourceChatId: 7, projectId: 1, prompt: "x", provider: "codex", createNew: true, account: "없음" } })).rejects.toThrow("가능: 기본, 회사");
    await expect(auto({ work: { kind: "코딩", difficulty: "easy" } })).rejects.toThrow("implement(코드 구현)");
    await expect(auto({ work: undefined, computer: "auto" })).rejects.toThrow("work(작업 종류와 난이도)");
    expect(() => parseRoutingSettings({ preference: "balanced", rules: { "implement:easy": { provider: "codex", model: "m", effort: "--bad" } } })).toThrow("작업별 모델");
    link.authenticated = false;
    expect((await call("/agent-delegations/capacity", "POST", {})).status).toBe(403);
  });

  it("설정 화면에 칸마다 지금 뽑힐 모델과 컴퓨터 상태를 보낸다", async () => {
    const preview = await main.router().preview() as { automatic: Record<string, unknown>; computers: Array<{ name: string }>; providers: Array<{ provider: string }> };
    expect(Object.keys(preview.automatic)).toHaveLength(18);
    expect(preview.automatic["docs:easy"]).toMatchObject({ providerLabel: "Codex", modelLabel: "기본 모델" });
    expect(preview.computers.map((item) => item.name)).toEqual(["이 컴퓨터"]);
    expect(preview.providers.map((item) => item.provider)).toEqual(["codex"]);
  });
});

// #417: 같은 저장소가 없는 컴퓨터가 말없이 빠져, 켜 둔 오케스트레이션이 메인에서만 돌았다.
describe("다른 컴퓨터에 프로젝트 등록하기 #417", () => {
  const allow = (): unknown => main.database.prepare("INSERT INTO chat_grants(chat_id, kind, target) VALUES (7, 'computer', 'node-1')").run();
  const add = (params: Record<string, unknown> = {}): Promise<unknown> => Promise.resolve().then(() => main.bridge.execute({ method: "projects.add", params: { sourceChatId: 7, computer: "맥미니", ...params } }));
  const missing = (): void => { pc.database.prepare("UPDATE projects SET active = 0 WHERE name = 'shop-work'").run(); };

  it("빠진 컴퓨터와 이유를 보이고, 저장소를 받아 등록하면 맡길 수 있게 된다", async () => {
    expect(await main.bridge.orchestrationPlaces(7)).toEqual([{ id: "node-1", name: "맥미니", problem: null, addable: false }]);
    missing();
    expect(await main.bridge.orchestrationPlaces(7)).toEqual([{ id: "node-1", name: "맥미니", problem: expect.stringContaining('"shop" 프로젝트가 없습니다'), addable: true }]);
    expect(await main.bridge.addProjectAt(7, "node-1", undefined, null)).toMatchObject({ computer: "맥미니", project: { name: "shop" } });
    expect(await main.bridge.orchestrationPlaces(7)).toMatchObject([{ problem: null, addable: false }]);
    expect((await send()).delegation.status).toBe("sent");
    link.online = false;
    expect(await main.bridge.orchestrationPlaces(7)).toMatchObject([{ name: "맥미니", addable: false }]);
  });

  it("에이전트는 그 컴퓨터의 명령을 허용받은 채팅에서만 등록한다", async () => {
    missing();
    await expect(add()).rejects.toThrow("명령 실행을 허용받은 채팅만");
    allow();
    await expect(add({ computer: "없는 컴퓨터" })).rejects.toThrow("연결된 컴퓨터가 아닙니다");
    const folder = pc.directory(2);
    pc.database.prepare("DELETE FROM projects WHERE id = 2").run();
    expect(await add({ path: folder })).toEqual({ computer: "맥미니", project: { name: "shop", path: folder } });
    expect(await main.bridge.orchestrationPlaces(7)).toMatchObject([{ problem: null }]);
  });

  it("GitHub에 없는 프로젝트이거나 받지 못하면 이유를 알리고 등록하지 않는다", async () => {
    allow();
    main.database.prepare("UPDATE chats SET project_id = 2 WHERE id = 7").run();
    await expect(add()).rejects.toThrow("GitHub 저장소에 연결돼 있지 않아");
    execFileSync("git", ["-C", main.directory(2), "remote", "add", "origin", "https://github.com/team/private.git"]);
    await expect(add()).rejects.toThrow("저장소를 찾을 수 없습니다");
    expect(pc.database.prepare("SELECT COUNT(*) AS count FROM projects").get()).toEqual({ count: 3 });
  });
});
