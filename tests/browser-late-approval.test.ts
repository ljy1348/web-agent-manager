import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { BrowserComputers } from "../src/server/services/browser-computers";
import { ChatBrowserService } from "../src/server/services/chat-browser";
import { CredentialVault } from "../src/server/services/credential-vault";
import { createFederationAgentToken } from "../src/server/services/federation";
import { ToolApprovals } from "../src/server/services/tool-approvals";
import { lateAnswerKit } from "./late-answer-kit";

const MINUTE = 60_000;
const closers: Array<() => void | Promise<void>> = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { vi.useRealTimers(); for (const close of closers.splice(0).reverse()) await close(); });
const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-browser-late-")); const database = openDatabase({ rootDir: root, homeDir: root, dataDir: root } as AppConfig);
  closers.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin'); INSERT INTO projects(id, name, path) VALUES (1, 'p', '/tmp/p')");
  database.exec("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'codex', 't1', 'running', 'a'), (2, 1, 'grok', 't2', 'running', 'b')");
  const kit = lateAnswerKit(database); closers.push(kit.close); const approvals = new ToolApprovals(database); approvals.connect(kit.late); closers.push(() => approvals.close());
  return { ...kit, root, database, approvals, vault: new CredentialVault(database, root) };
}

// 크롬을 켜지 않고 열린 브라우저 하나를 흉내 낸다. 누르는 것은 askUser가 null을 준 횟수로 본다.
function opened() {
  const w = world();
  const service = new ChatBrowserService({
    database: w.database, dataDir: w.root, vault: w.vault, ownUrls: [], executable: () => null, capacity: () => ({ cpuCores: 2, availableMemory: 8e9, cpuUsage: 0 }), approvals: w.approvals,
    transport: { browserFrame: () => true, browserState: () => undefined, browserMirror: () => undefined, mirrorRoom: () => false, framesWanted: () => false },
  });
  const inner = service as any; clearInterval(inner.timer);
  const session = { projectId: 1, approval: null as any, answered: new Map(), viewers: new Set(), agentChatId: null, lastActiveAt: Date.now(), gone: null, askUntil: Infinity, paused: false, readAt: new Map([[1, {}], [2, {}]]), briefSites: new Set(), sites: {}, launched: { attached: false }, unsaved: false };
  inner.sessions.set(1, session); closers.push(async () => { inner.sessions.clear(); await service.shutdown(); });
  vi.spyOn(inner, "publish").mockReturnValue({}); vi.spyOn(inner, "saveCookies").mockResolvedValue(undefined); vi.spyOn(inner, "removeOrphans").mockResolvedValue(undefined);
  const stop = vi.spyOn(inner, "stop").mockResolvedValue(undefined); const compare = vi.spyOn(inner, "compare").mockResolvedValue("same");
  const press = (chatId = 1, target = "결제하기 12,000원"): Promise<any> => inner.askUser(session, { chatId, kind: "action", site: "shop.example", summary: target }, target);
  // AI가 묻고 답 없이 돌아간다.
  const ask = async (chatId = 1, target?: string): Promise<string> => { const asked = press(chatId, target); await pass(25_000); expect(await asked).toMatchObject({ status: "waiting_for_user" }); return session.approval.id; };
  return { ...w, service, inner, session, stop, compare, press, ask };
}

describe("브라우저 승인의 늦은 답 (#449)", () => {
  it("돌아간 뒤 허용하면 채팅에 알리고, 그 허용으로는 한 번만 누른다", async () => {
    const w = opened(); const id = await w.ask(); await pass(5 * MINUTE); w.service.decide(1, id, true, 1); await pass(5_000);
    expect(w.sent).toEqual([{ chatId: 1, text: expect.stringContaining("허용했습니다") }]); expect(await w.press()).toBeNull();
    const again = w.press(); await pass(25_000); expect(await again).toMatchObject({ status: "waiting_for_user" }); expect(w.session.approval.id).not.toBe(id); expect(w.sent).toHaveLength(1);
  });

  it("허용한 뒤 화면이나 금액이 바뀌었으면 누르지 않고 다시 묻는다", async () => {
    const w = opened(); w.service.decide(1, await w.ask(), true, 1); w.compare.mockResolvedValueOnce("changed"); const changed = w.press(); await pass(25_000); expect(await changed).toMatchObject({ status: "waiting_for_user" });
    await pass(1_000); w.service.decide(1, w.session.approval.id, true, 1); const other = w.press(1, "결제하기 99,000원"); await pass(25_000); expect(await other).toMatchObject({ status: "waiting_for_user" });
    // 앞의 금액에 준 허용도 남아 있지 않다.
    const first = w.press(); await pass(25_000); expect(await first).toMatchObject({ status: "waiting_for_user" });
  });

  it("카드가 떠 있거나 허용을 아직 쓰지 않은 동안에는 쉬는 브라우저를 끄지 않는다", async () => {
    const w = opened(); const idle = async (): Promise<number> => { w.session.lastActiveAt = Date.now() - 11 * MINUTE; w.stop.mockClear(); await w.inner.sweep(); return w.stop.mock.calls.length; };
    const id = await w.ask(); expect(await idle()).toBe(0); w.service.decide(1, id, true, 1); expect(w.session.lastActiveAt).toBe(Date.now()); expect(await idle()).toBe(0);
    expect(await w.press()).toBeNull(); expect(await idle()).toBe(1);
    // 시간이 지난 카드는 브라우저를 붙잡지 않는다.
    await w.ask(); await pass(11 * MINUTE); expect(await idle()).toBe(1);
  });

  it("시간이 지난 카드를 누르면 허용하지 않고, 브라우저가 닫히면 다시 묻게 한다", async () => {
    const w = opened(); const id = await w.ask(); await pass(10 * MINUTE); expect(() => w.service.decide(1, id, true, 1)).toThrow("다시 묻게 했습니다"); await pass(5_000); expect(w.sent[0].text).toContain("허용이 아닙니다"); expect(w.session.answered.size).toBe(0);
    await w.ask(2); w.inner.loseApproval(w.session); await pass(5_000); expect(w.sent[1]).toEqual({ chatId: 2, text: expect.stringContaining("브라우저가 닫혀") });
    // 허용받고 아직 누르지 않은 것도 브라우저와 함께 없어진다.
    w.service.decide(1, await w.ask(), true, 1); w.inner.loseApproval(w.session); const again = w.press(); await pass(25_000); expect(await again).toMatchObject({ status: "waiting_for_user" });
  });

  it("답한 승인이 남아 있어도 같은 브라우저의 다른 채팅을 막거나 그 답을 지우지 않는다", async () => {
    const w = opened(); w.service.decide(1, await w.ask(1), true, 1); const other = await w.ask(2); w.service.decide(2, other, true, 1); expect(await w.press(1)).toBeNull(); expect(await w.press(2)).toBeNull();
  });
});

describe("다른 컴퓨터 브라우저의 늦은 답 (#396, #449)", () => {
  // 브라우저를 켠 컴퓨터의 답을 정해 두고, 메인이 살피는 것만 본다.
  async function remote() {
    const w = world(); const token = w.vault.put("system", "pc", "federation", "agent-token", createFederationAgentToken(w.database, 1));
    w.database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, access, created_by) VALUES ('pc', 'home-pc', 'http://127.0.0.1:1', ?, 'full', 1)").run(token);
    const far = { result: { status: "waiting_for_user", message: "옛 안내", approval: "card" } as Record<string, unknown>, browser: { approval: { id: "card", chatId: 99, summary: "결제" }, running: true } as Record<string, unknown> }; const calls: string[] = [];
    const request = async (_id: string, route: string, method: string): Promise<unknown> => {
      calls.push(`${method} ${route}`); const body = route.endsWith("/browser-seats") ? { seat: { projectId: 9, chatId: 99 } } : route.endsWith("/browser/agent") ? { result: far.result } : route.endsWith("/browser") ? { browser: far.browser } : {};
      return { status: 200, contentType: "application/json", body: Buffer.from(JSON.stringify(body)) };
    };
    const computers = new BrowserComputers({
      database: w.database, federation: { request, get: () => ({ id: "pc", name: "home-pc", access: "full" }) } as never, findComputer: () => ({ id: "pc", name: "home-pc" }), changed: () => undefined, approvals: w.approvals,
      browser: { allowance: () => ({ auto: false, sites: false }), assertCanAct: () => undefined, assertAddress: () => undefined, remoteOwnUrls: () => [], clearApproval: () => undefined } as never,
    });
    closers.push(() => computers.close()); await computers.choose(1, "pc", 1);
    const read = (): Promise<any> => computers.agent(1, "read", {}, async () => { throw new Error("여기서 열면 안 된다"); });
    return { ...w, far, calls, computers, read };
  }

  it("AI가 돌아간 뒤 그 컴퓨터에서 허용하면 이 채팅에 한 번만 알린다", async () => {
    const w = await remote(); const answer = await w.read(); expect(answer).toMatchObject({ status: "waiting_for_user", message: expect.stringContaining("새 메시지") }); expect(answer).not.toHaveProperty("approval");
    await pass(5 * MINUTE); expect(w.sent).toEqual([]); w.far.browser = { approval: null, running: true, answers: [{ id: "card", allow: true }] }; await pass(MINUTE);
    expect(w.sent).toEqual([{ chatId: 1, text: expect.stringContaining("허용했습니다") }]);
    w.far.result = { url: "https://shop.example" }; w.far.browser = { approval: null, running: true }; expect(await w.read()).toMatchObject({ url: "https://shop.example" }); await pass(MINUTE); expect(w.sent).toHaveLength(1);
  });

  it("그 컴퓨터의 브라우저가 닫히면 다시 묻게 하고, AI가 스스로 받아 갔으면 알리지 않는다", async () => {
    const closed = await remote(); await closed.read(); closed.far.browser = { approval: null, running: false }; await pass(MINUTE); expect(closed.sent).toEqual([{ chatId: 1, text: expect.stringContaining("브라우저가 닫혀") }]);
    const taken = await remote(); await taken.read(); taken.far.result = { url: "https://shop.example" }; taken.far.browser = { approval: null, running: true }; await taken.read(); await pass(MINUTE); expect(taken.sent).toEqual([]);
  });

  it("그사이 사용자가 다른 말을 했으면 이어서 하지 않고 그 컴퓨터의 허용도 거둔다", async () => {
    const w = await remote(); await w.read(); await pass(MINUTE); w.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now()); w.calls.length = 0;
    w.far.browser = { approval: null, running: true, answers: [{ id: "card", allow: true }] }; await pass(MINUTE); expect(w.sent).toEqual([]); expect(w.calls).toContain("POST /chats/browser-seats/leave");
  });

  it("승인의 번호를 주지 않는 옛 버전이면 전처럼 다시 부르라고만 한다", async () => {
    const w = await remote(); w.far.result = { status: "waiting_for_user", message: "옛 안내" }; expect(await w.read()).toMatchObject({ message: "옛 안내" }); await pass(MINUTE); expect(w.sent).toEqual([]);
  });
});
