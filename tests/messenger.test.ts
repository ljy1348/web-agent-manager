import { TextError } from "../src/server/core/text-error";
import { noteLimitSeen, recordTurnEnds } from "../src/server/services/turn-results";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { requiresRecentReauthentication } from "../src/server/core/auth";
import { openDatabase } from "../src/server/core/database";
import { GrokAdapter } from "../src/server/providers/grok";
import { CredentialVault } from "../src/server/services/credential-vault";
import { MessengerService, parseMessengerRequest } from "../src/server/services/messenger";
import { splitText } from "../src/server/services/messenger-connection";
import { DiscordConnection } from "../src/server/services/messenger-discord";
import { fromSlackText, SlackConnection, toSlackText } from "../src/server/services/messenger-slack";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const until = async <T>(read: () => T | undefined | false | null): Promise<T> => vi.waitFor(() => { const value = read(); if (!value) throw new Error("아직"); return value; }, { timeout: 5_000, interval: 10 });

interface Call { route: string; method: string; body: any; auth: string }

// 가짜 Slack·Discord. 실제 연결 코드가 보내는 요청을 기록하고, 글과 버튼을 밀어 넣는다.
async function fakeService(kind: "slack" | "discord") {
  const calls: Call[] = [];
  const received: any[] = [];
  const history = new Map<string, any[]>();
  let next = 1;
  let socket: WebSocket | undefined;
  let opened = 0;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const route = request.url!;
    const body = kind === "slack" ? Object.fromEntries([...new URLSearchParams(raw)].map(([key, value]) => { try { return [key, /^[[{]/.test(value) ? JSON.parse(value) : value]; } catch { return [key, value]; } })) : raw ? JSON.parse(raw) : null;
    calls.push({ route, method: request.method!, body, auth: String(request.headers.authorization ?? "") });
    const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let result: unknown;
    if (kind === "slack") {
      result = route === "/auth.test" ? { ok: true, user_id: "UBOT00" } : route === "/apps.connections.open" ? { ok: true, url: base }
        : route.startsWith("/conversations.") ? { ok: true, messages: history.get(body.ts ? `${body.channel}:${body.ts}` : body.channel) ?? [] } : { ok: true, ts: `900.${next++}` };
    } else {
      const channel = /^\/channels\/(\d+)$/.exec(route)?.[1];
      result = channel ? { id: channel, type: channel.startsWith("7") ? 11 : 0, parent_id: channel.startsWith("7") ? "500000000000000001" : undefined }
        : route.endsWith("/threads") ? { id: "700000000000000001" } : route.includes("/messages?after=") ? history.get(route.split("/")[2]) ?? [] : { id: String(900 + next++) };
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(result));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (client) => {
    socket = client; opened += 1;
    client.on("message", (data) => {
      const packet = JSON.parse(data.toString());
      received.push(packet);
      if (kind === "discord" && packet.op === 2) client.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, user: { id: "100000000000000000" } } }));
      if (kind === "discord" && packet.op === 6) client.send(JSON.stringify({ op: 0, s: 2, t: "RESUMED", d: {} }));
    });
    client.send(JSON.stringify(kind === "slack" ? { type: "hello" } : { op: 10, s: null, t: null, d: { heartbeat_interval: 60_000 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(() => { for (const client of sockets.clients) client.terminate(); sockets.close(); server.close(); });
  let envelope = 1;
  return {
    calls, received, history, api: `http://127.0.0.1:${port}`, gateway: `ws://127.0.0.1:${port}`,
    opened: () => opened, drop: () => socket!.terminate(), push: (packet: unknown) => socket!.send(JSON.stringify(packet)),
    sent: () => calls.filter((call) => call.route === "/chat.postMessage" || (call.method === "POST" && /\/channels\/\d+\/messages$/.test(call.route))),
    slackEvent: (event: Record<string, unknown>) => socket!.send(JSON.stringify({ type: "events_api", envelope_id: `e${envelope++}`, payload: { event } })),
  };
}

const ALLOWED = { slack: { user: "UALLOW1", channel: "CWORK01" }, discord: { user: "200000000000000001", channel: "500000000000000001" } };

// 완료 알림은 턴의 결과를 확인한 뒤에 온다(#400). 그만큼 시간이 지난 것으로 하고 부른다.
async function settled(run: () => Promise<void>): Promise<void> {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
  try { await run(); } finally { clock.mockRestore(); }
}

async function setup(kind: "slack" | "discord", options: { approvers?: string[] } = {}) {
  const fake = await fakeService(kind);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-messenger-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { dataDir: root, homeDir: root, slack: {} } as unknown as AppConfig;
  const database = openDatabase(config);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (50, 'boss', 'x', 'admin')").run();
  const project = Number(database.prepare("INSERT INTO projects(name, path, source) VALUES ('demo', ?, 'manual')").run(root).lastInsertRowid);
  database.prepare("INSERT INTO projects(name, path, source) VALUES ('다른 일', ?, 'manual')").run(path.join(root, "other"));
  const vault = new CredentialVault(database, root);
  const histories = new Map<string, any>();
  const prompts: Array<{ chatId: number; text: string; id: string }> = [];
  const decide = vi.fn((id: string, decision: string) => {
    if (!database.prepare("UPDATE approvals SET status = ?, decision = ? WHERE id = ? AND status = 'pending'").run(decision === "accept" ? "accepted" : "declined", decision, id).changes) throw new Error("처리 가능한 승인 요청이 아닙니다.");
  });
  const interrupt = vi.fn(async () => undefined);
  const service = new MessengerService({
    database, vault, publicUrl: "https://wam.example",
    adapters: ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, displayLabel: id === "claude" ? "Claude Code" : "Codex" })) as never,
    accounts: { requireForProvider: (provider: string) => database.prepare("SELECT * FROM agent_accounts WHERE provider = ? ORDER BY id LIMIT 1").get(provider) } as never,
    sessions: { start: (chatId: number) => { database.prepare("UPDATE chats SET status = 'running', history_file = ? WHERE id = ?").run(`h${chatId}`, chatId); }, interrupt } as never,
    queue: {
      enqueueIdempotent: (chatId: number, text: string, _user: unknown, key: string) => {
        const id = `q${prompts.length + 1}`;
        database.prepare("INSERT INTO chat_prompt_queue(id, chat_id, user_id, text, idempotency_key) VALUES (?, ?, 50, ?, ?)").run(id, chatId, text, key);
        prompts.push({ chatId, text, id });
        return { item: { id }, replayed: false };
      },
      deliverFirst: async (_chatId: number, id: string) => { database.prepare("UPDATE chat_prompt_queue SET status = 'sent' WHERE id = ? AND status = 'queued'").run(id); return true; },
    } as never,
    approvals: { decide } as never,
    history: { get: (_adapter: unknown, file: string) => histories.get(file) ?? null } as never,
    connect: (name, secrets, handlers) => name === "slack" ? new SlackConnection(secrets, handlers, fake.api) : new DiscordConnection(secrets, handlers, fake.api, fake.gateway),
  });
  cleanups.push(() => { service.close(); database.close(); });
  const input = { enabled: true, botToken: kind === "slack" ? "xoxb-bot-secret" : "discord-bot-secret", appToken: "xapp-app-secret", allowedUsers: [ALLOWED[kind].user], approvers: options.approvers ?? [], allowedChannels: [ALLOWED[kind].channel], projectId: project, provider: "claude" };
  service.save(kind, input, { id: 50, username: "boss", role: "admin" });
  const state = (): any => (service.overview() as any[]).find((item) => item.service === kind);
  await until(() => state().state === "connected");
  // 에이전트가 답을 끝낸 것처럼 기록을 만들고 완료 알림을 보낸다.
  const complete = async (chatId: number, answer: string, before: any[] = []): Promise<void> => {
    const prompt = prompts.filter((item) => item.chatId === chatId).at(-1)!;
    const at = new Date().toISOString();
    histories.set(`h${chatId}`, { messages: [...before, { id: "1", role: "user", kind: "message", content: prompt.text, createdAt: at }, { id: "2", role: "assistant", kind: "message", content: answer, createdAt: at }], turnEndedAt: at });
    await settled(() => service.notify("completed:1", "task_completed", "", { push: { title: "", body: "", chatId } }));
  };
  return { fake, database, service, input, prompts, complete, histories, decide, interrupt, state };
}

let slackTime = 0;
const slackTs = (ageMs = 0): string => `${Math.floor((Date.now() - ageMs) / 1_000)}.${String(100_000 + (slackTime += 1))}`;
const snowflake = (ageMs = 0): string => String((BigInt(Date.now() - ageMs - 1_420_070_400_000) << 22n) + BigInt(slackTime += 1));

describe("메신저 요청 읽기", () => {
  const projects = [{ id: 1, name: "demo" }, { id: 2, name: "다른 일" }, { id: 3, name: "codex" }];
  it("공급자·프로젝트·채팅 번호를 알아보고 모르는 앞머리는 본문으로 둔다", () => {
    expect(parseMessengerRequest("코덱스: 테스트 고쳐줘", projects)).toMatchObject({ provider: "codex", projectId: null, text: "테스트 고쳐줘" });
    expect(parseMessengerRequest("다른 일 claude: 정리", projects)).toMatchObject({ provider: "claude", projectId: 2, text: "정리" });
    expect(parseMessengerRequest("codex: 정리", projects)).toMatchObject({ provider: null, projectId: 3 });
    expect(parseMessengerRequest("#120 계속해", projects)).toMatchObject({ chatId: 120, text: "계속해" });
    expect(parseMessengerRequest("새 채팅 grok: 해봐", projects)).toMatchObject({ newChat: true, provider: "grok", text: "해봐" });
    expect(parseMessengerRequest("참고: https://example.com 보고 고쳐줘", projects)).toMatchObject({ provider: null, projectId: null, text: "참고: https://example.com 보고 고쳐줘" });
    expect(parseMessengerRequest("constructor: 값", projects)).toMatchObject({ provider: null, text: "constructor: 값" });
    expect(parseMessengerRequest("중단", projects).command).toBe("stop");
  });
  it("답변 속 전체 호출을 막고 Slack 표기로 바꾼다", () => {
    expect(toSlackText("## 제목\n**굵게** <!channel> [문서](https://a.b/c)\n```ts\na < b **c**\n```")).toBe("*제목*\n*굵게* &lt;!channel&gt; <https://a.b/c|문서>\n```\na &lt; b **c**\n```");
    expect(fromSlackText("<@UBOT00> &lt;div&gt; <https://a.b|a.b> 고쳐줘", "UBOT00")).toBe("<div> https://a.b 고쳐줘");
  });
  it("긴 답을 한도 안에서 나누고 코드 블록을 닫았다가 다시 연다", () => {
    const { parts, truncated } = splitText(`시작\n\`\`\`js\n${"가나다라 🎉\n".repeat(200)}\`\`\`\n끝`, 500, 10);
    expect(truncated).toBe(false);
    for (const part of parts) { expect(part.length).toBeLessThanOrEqual(500); expect((part.match(/^```/gm) ?? []).length % 2).toBe(0); expect(part).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); }
    expect(splitText("a ".repeat(5_000), 500).truncated).toBe(true);
  });
});

describe("Slack에서 일 시키기", () => {
  it("DM으로 시작한 채팅의 답을 같은 스레드에 올리고, 스레드의 다음 글은 같은 채팅으로 보낸다", async () => {
    const { fake, prompts, complete, database } = await setup("slack");
    const ts = slackTs();
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "로그인 버그 고쳐줘", ts });
    await until(() => fake.sent().length === 1);
    expect(prompts).toMatchObject([{ text: "로그인 버그 고쳐줘" }]);
    expect(fake.sent()[0]).toMatchObject({ auth: "Bearer xoxb-bot-secret", body: { channel: "DHOME1", thread_ts: ts } });
    expect(fake.received).toContainEqual({ envelope_id: "e1" });
    const { chatId } = prompts[0];
    await complete(chatId, "고쳤습니다 <!here>");
    expect(fake.sent()[1].body).toMatchObject({ thread_ts: ts, text: "고쳤습니다 &lt;!here&gt;" });
    // 웹에서 이어 간 턴의 답은 올리지 않는다.
    await complete(chatId, "웹에서 물어본 답");
    expect(fake.sent()).toHaveLength(2);
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "테스트도 추가해줘", ts: slackTs(), thread_ts: ts });
    await until(() => prompts.length === 2);
    expect(prompts[1].chatId).toBe(chatId);
    expect(database.prepare("SELECT COUNT(*) AS n FROM chats").get()).toEqual({ n: 1 });
  });

  it("등록하지 않은 사용자·채널·봇의 글은 실행도 답도 하지 않고, 같은 글은 한 번만 실행한다", async () => {
    const { fake, prompts, state } = await setup("slack");
    const ts = slackTs();
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME2", user: "USTRANGE", text: "rm -rf", ts });
    fake.slackEvent({ type: "app_mention", channel: "COTHER1", user: "UALLOW1", text: "<@UBOT00> 해줘", ts });
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", bot_id: "B1", text: "봇", ts });
    fake.slackEvent({ type: "message", subtype: "message_changed", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "수정", ts });
    for (let count = 0; count < 2; count += 1) fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: "<@UBOT00> 확인해줘", ts });
    await until(() => fake.sent().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(prompts.map((item) => item.text)).toEqual(["확인해줘"]);
    expect(fake.sent()).toHaveLength(1);
    expect(state().rejected.map((item: any) => item.userId).sort()).toEqual(["UALLOW1", "USTRANGE"]);
  });

  it("끊긴 동안 온 글을 다시 연결한 뒤 한 번만 처리하고, 한 시간이 지난 글은 실행하지 않는다", async () => {
    const { fake, prompts } = await setup("slack");
    const first = slackTs(3 * 3_600_000 + 5_000);
    const user = "UALLOW1";
    // 이 자리에서 마지막으로 받은 글이 있어야 그다음부터 찾는다.
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user, text: "도움말", ts: first });
    await until(() => fake.sent().length === 1);
    fake.history.set("DHOME1", [
      { type: "message", user, text: "방금 보낸 일", ts: slackTs(10_000) },
      { type: "message", user, text: "아까 보낸 일", ts: slackTs(2 * 3_600_000) },
      { type: "message", user: "UBOT00", bot_id: "B1", text: "봇 답", ts: slackTs(5_000) },
    ]);
    fake.drop();
    await until(() => fake.opened() === 2);
    await until(() => prompts.length === 1 && fake.sent().length === 3);
    expect(prompts[0].text).toBe("방금 보낸 일");
    expect(fake.sent().some((call) => call.body.text.includes("실행하지 않았습니다"))).toBe(true);
    fake.drop();
    await until(() => fake.opened() === 3);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(prompts).toHaveLength(1);
  });

  it("허용에서 뺀 채널은 끊긴 동안 온 글도 읽지 않는다", async () => {
    const { fake, prompts, service, input } = await setup("slack");
    const user = "UALLOW1"; const ts = slackTs(60_000);
    fake.slackEvent({ type: "app_mention", channel: "CWORK01", user, text: "<@UBOT00> 시작", ts });
    await until(() => prompts.length === 1);
    fake.history.set("CWORK01", [{ type: "message", user, text: "동료끼리 하는 말", ts: slackTs(5_000) }]);
    fake.history.set(`CWORK01:${ts}`, [{ type: "message", user, text: "스레드에서 하는 말", ts: slackTs(5_000), thread_ts: ts }]);
    service.save("slack", { ...input, botToken: "", appToken: "", allowedChannels: ["COTHER1"] }, { id: 50, username: "boss", role: "admin" });
    await until(() => fake.opened() === 2 && (service.overview() as any[])[0].state === "connected");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(prompts).toHaveLength(1);
    expect(fake.calls.some((call) => call.route.startsWith("/conversations."))).toBe(false);
  });

  it("보이지 않는 문자나 앞머리 뒤에 숨긴 셸·슬래시 명령도 받지 않는다", async () => {
    const { fake, prompts } = await setup("slack");
    for (const hidden of ["\u200b!id", "\u0085!id", "\u2060 ! id", "！id", "codex: \u200b!id", "새 채팅: !id", "\u200b/clear"]) {
      const before = fake.sent().length;
      fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: `<@UBOT00> ${hidden}`, ts: slackTs() });
      await until(() => fake.sent().length > before);
      expect(fake.sent().at(-1)!.body.text, JSON.stringify(hidden)).toMatch(/!로 시작하는 셸 명령|슬래시 명령은/);
    }
    expect(prompts).toEqual([]);
  });

  it("작업 중에 채널을 허용에서 빼면 답·권한 요청·실패 안내를 그 채널에 올리지 않고, 개인 대화에는 올린다", async () => {
    const { fake, prompts, database, service, input, complete } = await setup("slack", { approvers: ["UALLOW1"] });
    fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: "<@UBOT00> 채널 일", ts: slackTs() });
    await until(() => prompts.length === 1);
    fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: "<@UBOT00> 실패할 일", ts: slackTs() });
    await until(() => prompts.length === 2);
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME01", user: "UALLOW1", text: "개인 일", ts: slackTs() });
    await until(() => prompts.length === 3 && fake.sent().length === 3);
    service.save("slack", { ...input, botToken: "", appToken: "", allowedChannels: ["COTHER1"] }, { id: 50, username: "boss", role: "admin" });
    await until(() => fake.opened() === 2 && (service.overview() as any[])[0].state === "connected");
    const approve = async (chatId: number, id: string): Promise<void> => {
      database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES (?, ?, 'claude', 'permission', ?)").run(id, chatId, JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }));
      await service.notify(`approval:${id}`, "approval_requested", "", { push: { title: "", body: "", chatId } });
    };
    await approve(prompts[0].chatId, "a-channel");
    await complete(prompts[0].chatId, "뺀 채널에 올리면 안 되는 답");
    database.prepare("UPDATE chat_prompt_queue SET status = 'failed', error = '입력창 없음' WHERE id = 'q2'").run();
    await service.tick();
    expect(fake.sent()).toHaveLength(3);
    expect(database.prepare("SELECT COUNT(*) AS count FROM messenger_prompts WHERE state = 'waiting'").get()).toEqual({ count: 1 });
    await approve(prompts[2].chatId, "a-direct");
    await complete(prompts[2].chatId, "개인 대화의 답");
    expect(fake.sent()).toHaveLength(5);
    expect(fake.sent().slice(3).every((call) => call.body.channel === "DHOME01")).toBe(true);
  });

  it("한도에 걸려 다른 채팅에서 이어가면 그 채팅의 승인 요청과 답을 처음 시킨 스레드에 올린다", async () => {
    const { fake, prompts, complete, database, service, histories } = await setup("slack", { approvers: ["UALLOW1"] });
    const ts = slackTs(); fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "배포해줘", ts });
    await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0];
    const next = (entry: string): number => {
      const id = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, history_file) SELECT project_id, 'codex', ?, 'running', 't', ? FROM chats WHERE id = ?").run(`t-${entry}`, `h-${entry}`, chatId).lastInsertRowid);
      database.prepare("INSERT INTO chat_prompt_queue(id, chat_id, user_id, text, status) VALUES (?, ?, 50, '이어서 해주세요', 'sent')").run(entry, id); prompts.push({ chatId: id, text: "이어서 해주세요", id: entry });
      database.prepare("UPDATE chats SET history_file = ? WHERE id = ?").run(`h${id}`, id); service.handOver(chatId, id, entry); return id;
    };
    const continued = next("next-1");
    database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES ('approval-0009', ?, 'codex', 'permission', ?)").run(continued, JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run deploy" } }));
    await service.notify("approval:approval-0009", "approval_requested", "", { push: { title: "", body: "", chatId: continued } });
    expect(fake.sent().at(-1)!.body).toMatchObject({ thread_ts: ts, text: expect.stringContaining("npm run deploy") });
    await complete(continued, "배포했습니다");
    expect(fake.sent().at(-1)!.body).toMatchObject({ thread_ts: ts, text: "배포했습니다" });
    // 원래 채팅에서는 더 올리지 않고, 메신저가 시키지 않은 일은 이어받아도 올리지 않는다.
    const count = fake.sent().length; histories.delete(`h${continued}`); await complete(chatId, "옛 답"); await complete(next("next-2"), "웹에서 시킨 일의 답");
    expect(fake.sent()).toHaveLength(count);
  });

  it("답을 늦게 올릴 때 같은 글을 WAM에서 다시 보냈어도 처음 요청의 답만 올린다", async () => {
    const { fake, prompts, database, service, histories } = await setup("slack");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "계속", ts: slackTs() }); await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0]; const at = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
    const message = (id: string, role: string, content: string, minutes: number) => ({ id, role, kind: "message", content, createdAt: at(minutes) });
    // 요청하기 전에 같은 글로 시킨 일의 답도 올리지 않는다.
    histories.set(`h${chatId}`, { messages: [message("0", "user", "계속", -9), message("1", "assistant", "예전 답", -8), message("2", "user", "계속", 0), { ...message("3", "assistant", "메신저 답", 1), kind: "turn_end" }, message("4", "user", "계속", 5), message("5", "assistant", "WAM에서만 볼 답", 6)], turnEndedAt: at(6) });
    database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(chatId);
    await service.notify("completed:9", "task_completed", "", { push: { title: "", body: "", chatId } });
    expect(fake.sent().slice(1).map((item) => item.body.text)).toEqual(["메신저 답"]);
  });

  it("오류로 끝나면 진행 글 대신 이유를, 사용자가 멈추면 멈췄다고 올리고, 한도에 걸리면 이어서 답할 때까지 기다린다 (#400)", async () => {
    for (const [end, expected] of [
      [{ messages: [{ role: "assistant", kind: "turn_error", content: "API Error: 500" }] }, ["오류로 끝났습니다. API Error: 500"]],
      [{ messages: [{ role: "system", kind: "error", content: "invalid model" }], turnEndedAt: "now" }, ["오류로 끝났습니다. invalid model"]],
      [{ messages: [{ role: "user", kind: "text", content: "[Request interrupted by user]" }] }, ["WAM에서 작업을 멈췄습니다."]],
      [{ messages: [], turnEndedAt: "now", turnInterrupted: true }, ["WAM에서 작업을 멈췄습니다."]],
      [{ messages: [{ role: "system", kind: "error", content: "한도" }], turnEndedAt: "now", limitNotice: "한도" }, []],
    ] as Array<[{ messages: object[]; turnEndedAt?: string }, string[]]>) {
      const { fake, prompts, service, histories } = await setup("slack");
      fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "고쳐줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
      const { chatId } = prompts[0]; const createdAt = new Date().toISOString();
      histories.set(`h${chatId}`, { ...end, turnEndedAt: end.turnEndedAt ? createdAt : null, messages: [{ role: "user", kind: "message", content: "고쳐줘" }, { role: "assistant", kind: "message", content: "먼저 보겠습니다" }, ...end.messages].map((message, index) => ({ id: String(index), createdAt, ...message })) });
      await service.notify("completed:1", "task_failed", "", { push: { title: "", body: "", chatId } });
      expect(fake.sent().slice(1).map((item) => item.body.text)).toEqual(expected);
    }
  });

  it("한도가 풀려 WAM이 이어서 시킨 답도 처음 요청의 답으로 올린다 (#400)", async () => {
    for (const [stop, resumed] of [[{ role: "assistant", kind: "turn_error", content: "You've hit your weekly limit · resets Dec 31, 7am" }, true], [{ role: "system", kind: "error", content: "You've hit your usage limit." }, true], [{ role: "system", kind: "error", content: "You've hit your usage limit." }, false]] as Array<[object, boolean]>) {
      const { fake, prompts, database, service, histories } = await setup("slack");
      fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "고쳐줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
      const { chatId } = prompts[0]; const createdAt = new Date().toISOString();
      const resumedAt = new Date(Date.parse(createdAt) + 1_000).toISOString();
      if (resumed) database.prepare("INSERT INTO audit_logs(action, target_type, target_id) VALUES ('chat.limit_resume', 'chat', ?)").run(String(chatId));
      histories.set(`h${chatId}`, { turnEndedAt: resumedAt, messages: [{ role: "user", kind: "message", content: "고쳐줘" }, { role: "assistant", kind: "message", content: "먼저 보겠습니다" }, stop, { role: "user", kind: "message", content: "계속" }, { role: "assistant", kind: "message", content: "고쳤습니다" }].map((item, index) => ({ id: String(index), createdAt: index < 3 ? createdAt : resumedAt, ...item })) } as never);
      await settled(() => service.notify("completed:1", "task_completed", "", { push: { title: "", body: "", chatId } }));
      expect(fake.sent().slice(1).map((item) => item.body.text)).toEqual([resumed ? "고쳤습니다" : "오류로 끝났습니다. You've hit your usage limit."]);
    }
  });

  it("한도를 기록에 남기지 않는 agy가 한도로 멈추면 멈췄다고 알리지 않고, 이어서 한 답을 올린다 (#400)", async () => {
    const { fake, prompts, database, service, histories } = await setup("slack");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "고쳐줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0]; const createdAt = new Date().toISOString(); const sent = (): unknown[] => fake.sent().slice(1).map((item) => item.body.text);
    const record = (end: object, ...rest: object[]): void => { histories.set(`h${chatId}`, { turnEndedAt: createdAt, ...end, messages: [{ role: "user", kind: "message", content: "고쳐줘" }, { role: "assistant", kind: "message", content: "먼저 보겠습니다" }, ...rest].map((message, index) => ({ id: String(index), createdAt, ...message })) }); };
    const notify = (): Promise<void> => service.notify("completed:1", "task_completed", "", { push: { title: "", body: "", chatId } });
    database.prepare("UPDATE chats SET provider = 'antigravity' WHERE id = ?").run(chatId);
    database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(chatId); noteLimitSeen(database, chatId, "한도", new Date(Date.now() + 1_000));
    record({ turnInterrupted: true }); await notify(); expect(sent()).toEqual([]);
    // 이어서 하기 직전에는 대기 목록이 비어 있다. 그 틈에 주기 확인이 돌아도 멈췄다고 하지 않는다.
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now + 5 * 60_000); await service.tick(); vi.mocked(Date.now).mockRestore(); expect(sent()).toEqual([]); database.prepare("INSERT INTO audit_logs(action, target_type, target_id) VALUES ('chat.limit_resume', 'chat', ?)").run(String(chatId));
    const later = new Date(Date.now() + 2_000).toISOString();
    record({ turnEndedAt: later }, { role: "user", kind: "message", content: "계속", createdAt: later }, { role: "assistant", kind: "message", content: "고쳤습니다", createdAt: later }); await notify(); expect(sent()).toEqual([]);
    // 화면을 확인할 5초가 지나야 올린다.
    const resumed = Date.now(); vi.spyOn(Date, "now").mockReturnValue(resumed + 6_000); await notify(); vi.mocked(Date.now).mockRestore(); expect(sent()).toEqual(["고쳤습니다"]);
  });

  // 공급자마다 제 방식으로 끝을 남긴 기록. Claude는 메시지로, 나머지는 세션의 표시로 남긴다.
  const recorder = (provider: string, histories: Map<string, any>, chatId: number) => {
    const messages: object[] = []; const start = Date.now(); const at = (seconds: number): string => new Date(start + seconds * 1_000).toISOString();
    const write = (seconds: number, role: string, content: string, kind = "message"): void => { messages.push({ id: `${chatId}-${messages.length}`, role, kind, content, createdAt: at(seconds) }); };
    const save = (marks: object = { turnEndedAt: null }): void => { histories.set(`h${chatId}`, { messages: [...messages], ...(provider === "claude" ? {} : marks) }); };
    return {
      ask: (seconds: number, content: string): void => { write(seconds, "user", content); save(); },
      answer: (seconds: number, content: string): void => { write(seconds, "assistant", content); if (provider === "claude") write(seconds, "assistant", "", "turn_end"); save({ turnEndedAt: at(seconds) }); },
      limit: (seconds: number): void => { write(seconds, "assistant", "먼저 보겠습니다"); if (provider === "claude") write(seconds, "assistant", "You've hit your weekly limit · resets Dec 31, 7am", "turn_error"); save({ turnEndedAt: at(seconds), limitNotice: provider === "codex" ? "한도" : null }); },
      stop: (seconds: number): void => { write(seconds, "assistant", "먼저 보겠습니다"); if (provider === "claude") write(seconds, "user", "[Request interrupted by user]", "text"); save({ turnEndedAt: at(seconds), turnInterrupted: true }); },
    };
  };
  const ALL = ["claude", "codex", "grok", "antigravity"];

  it.each(ALL.flatMap((provider) => (["answer", "stop", "limit"] as const).map((second) => [provider, second] as const)))("%s에 이어서 보낸 두 요청의 답을 턴마다 올리고, 다음 턴이 어떻게 끝나도(%s) 앞선 답을 버리지 않는다 (#400)", async (provider, second) => {
    const { fake, prompts, database, service, histories } = await setup("slack"); const ts = slackTs(); const sent = (): string[] => fake.sent().map((item) => item.body.text).filter((text) => !text.includes("전달했습니다") && !text.includes("시작했습니다") && !text.includes("작업 중"));
    fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: "<@UBOT00> 첫 일", ts }); await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0]; database.prepare("UPDATE chats SET provider = ? WHERE id = ?").run(provider, chatId); const log = recorder(provider, histories, chatId); const before = sent().length;
    const notify = (): Promise<void> => service.notify("completed:1", "task_completed", "", { push: { title: "", body: "", chatId } });
    const now = Date.now(); const later = async (seconds: number, run: () => unknown): Promise<void> => { vi.spyOn(Date, "now").mockReturnValue(now + seconds * 1_000); try { await run(); } finally { vi.mocked(Date.now).mockRestore(); } };
    log.ask(0, "첫 일"); log.answer(1, "첫 답");
    // 기록 동기화가 첫 일의 끝을 적었지만, 완료 알림이 오기 전에 다음 일이 들어간다.
    recordTurnEnds(database, { id: chatId, provider }, histories.get(`h${chatId}`));
    fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: "<@UBOT00> 둘째 일", ts: slackTs(), thread_ts: ts }); await until(() => prompts.length === 2); await until(() => (database.prepare("SELECT COUNT(*) AS count FROM messenger_prompts").get() as { count: number }).count === 2);
    log.ask(2, "둘째 일"); if (second === "stop") service.turnInterrupted(chatId);
    await later(7, notify); expect(sent().slice(before)).toEqual(["첫 답"]);
    if (second === "answer") log.answer(8, "둘째 답"); else log[second](8);
    await later(9, () => { if (second === "limit") noteLimitSeen(database, chatId, "한도", new Date(now + 9_000)); return notify(); }); await later(20, notify);
    expect(sent().slice(before + 1)).toEqual(second === "answer" ? ["둘째 답"] : []);
  });

  it.each(ALL)("%s가 한도로 멈춘 뒤 WAM에서 직접 \"계속\"을 시켜도 멈춘 턴의 진행 글을 답으로 올리지 않는다 (#400)", async (provider) => {
    const { fake, prompts, database, service, histories } = await setup("slack");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "고쳐줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0]; database.prepare("UPDATE chats SET provider = ? WHERE id = ?").run(provider, chatId); const log = recorder(provider, histories, chatId); const now = Date.now();
    log.ask(0, "고쳐줘"); log.limit(1); noteLimitSeen(database, chatId, "한도", new Date(now + 2_000)); await service.notify("completed:1", "task_completed", "", { push: { title: "", body: "", chatId } });
    vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    try { log.ask(50, "계속"); await service.notify("completed:1", "task_completed", "", { push: { title: "", body: "", chatId } }); } finally { vi.mocked(Date.now).mockRestore(); }
    const texts = fake.sent().slice(1).map((item) => item.body.text); expect(texts).toEqual([expect.stringContaining("다른 일이 시작됐습니다")]);
  });

  it.each(ALL)("%s가 일하는 중에 WAM에서 다른 말을 하면, 그때까지의 진행 글을 답으로 올리지 않는다 (#400)", async (provider) => {
    const { fake, prompts, database, service, histories } = await setup("slack");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "고쳐줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0]; database.prepare("UPDATE chats SET provider = ? WHERE id = ?").run(provider, chatId); const at = (seconds: number): string => new Date(Date.now() + seconds * 1_000).toISOString();
    const message = (role: string, content: string, seconds: number, kind = "message") => ({ id: String(seconds), role, kind, content, createdAt: at(seconds) });
    histories.set(`h${chatId}`, { messages: [message("user", "고쳐줘", 0), message("assistant", "먼저 보겠습니다", 1), message("user", "이것도 해줘", 2), message("assistant", "다 했습니다", 3, provider === "claude" ? "turn_end" : "message")], turnEndedAt: provider === "claude" ? null : at(3) });
    await settled(() => service.notify("completed:1", "task_completed", "", { push: { title: "", body: "", chatId } }));
    expect(fake.sent().slice(1).map((item) => item.body.text)).toEqual([expect.stringContaining("다른 일이 시작됐습니다")]);
  });

  it("긴 답을 올린 뒤 덧붙이는 안내만 실패하면 답을 다시 올리지 않는다 (#400)", async () => {
    const { fake, prompts, service, complete } = await setup("slack");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "길게 답해줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
    const connection = (service as any).connections.get("slack"); const original = connection.send.bind(connection);
    let notes = 0; vi.spyOn(connection, "send").mockImplementation(async (...args: unknown[]) => { if (String(args[1]).includes("앞부분만 올렸습니다")) { notes += 1; throw new Error("끊김"); } return original(...args); });
    // 나눠 올릴 수 있는 길이를 넘겨야 안내가 붙는다.
    const answer = "긴 답 ".repeat(6_000); const { parts, truncated } = splitText(answer, 3_500); expect(truncated).toBe(true);
    await complete(prompts[0].chatId, answer);
    // 답을 올리지 못한 것으로 되돌려 두었으면 다음 완료 알림에서 다시 올린다.
    await settled(() => service.notify("completed:2", "task_completed", "", { push: { title: "", body: "", chatId: prompts[0].chatId } }));
    expect(notes).toBe(1); expect(fake.sent().filter((item) => String(item.body.text).includes("긴 답 긴 답"))).toHaveLength(parts.length);
  });

  it("Grok의 옛 대화에 같은 글이 있어도 이번 답만 올린다 (#359)", async () => {
    const { fake, prompts, database, service, histories } = await setup("slack");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "계속해줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0]; const folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-grok-")); cleanups.push(() => fs.rmSync(folder, { recursive: true, force: true }));
    const write = (name: string, rows: object[]): void => fs.writeFileSync(path.join(folder, name), rows.map((row) => JSON.stringify(row)).join("\n"));
    const turn = (index: number, answer: string): object[] => [{ type: "user", content: [{ type: "text", text: "<user_query>\n계속해줘\n</user_query>" }], prompt_index: index }, { type: "assistant", content: answer }];
    const sentAt = (index: number, at: number): object => ({ timestamp: Math.floor(at / 1_000), params: { update: { sessionUpdate: "user_message_chunk", _meta: { promptIndex: index } }, _meta: { agentTimestampMs: at } } });
    write("summary.json", [{ info: { id: "g1", cwd: "/tmp" }, created_at: new Date(Date.now() - 9 * 3_600_000).toISOString() }]);
    write("chat_history.jsonl", [...turn(0, "옛 답"), ...turn(1, "이번 답")]); write("updates.jsonl", [sentAt(0, Date.now() - 8 * 3_600_000), sentAt(1, Date.now())]);
    const session = new GrokAdapter().parseHistoryFile(path.join(folder, "chat_history.jsonl"))!;
    histories.set(`h${chatId}`, { messages: session.messages, turnEndedAt: new Date().toISOString() });
    database.prepare("UPDATE chats SET busy = 0 WHERE id = ?").run(chatId);
    await settled(() => service.notify("completed:9", "task_completed", "", { push: { title: "", body: "", chatId } }));
    expect(fake.sent().slice(1).map((item) => item.body.text)).toEqual(["이번 답"]);
  });

  it("올리지 못한 권한 요청은 끝나기 전까지 다시 올리고, 올린 것은 되풀이하지 않는다", async () => {
    const { fake, prompts, database, service } = await setup("slack");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "배포해줘", ts: slackTs() }); await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0]; const count = (): number => fake.sent().filter((item) => String(item.body.text).includes("npm run")).length;
    const ask = (id: string): void => { database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload, created_at) VALUES (?, ?, 'claude', 'permission', ?, datetime('now', '-1 minute'))").run(id, chatId, JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run deploy" } })); };
    const connection = (service as any).connections.get("slack"); const send = vi.spyOn(connection, "send").mockRejectedValue(new Error("끊김"));
    ask("approval-0011"); await service.notify("approval:approval-0011", "approval_requested", "", { push: { title: "", body: "", chatId } }); await service.tick();
    expect(count()).toBe(0);
    send.mockRestore(); await service.tick(); await service.tick();
    expect(count()).toBe(1);
    // 이미 답한 요청은 늦게 올리지 않는다.
    ask("approval-0012"); database.prepare("UPDATE approvals SET status = 'accepted'").run(); await service.tick();
    expect(count()).toBe(1);
  });

  it("승인할 사용자만 버튼으로 답할 수 있고, 내용을 다 못 보여주면 버튼을 붙이지 않는다", async () => {
    const { fake, prompts, database, service, input, decide } = await setup("slack", { approvers: ["UALLOW1"] });
    service.save("slack", { ...input, botToken: "", appToken: "", allowedUsers: ["UALLOW1", "UHELPER1"], approvers: ["UALLOW1"] }, { id: 50, username: "boss", role: "admin" });
    await until(() => fake.opened() === 2 && (service.overview() as any[])[0].state === "connected");
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "배포해줘", ts: slackTs() });
    await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0];
    const ask = async (id: string, payload: unknown, type = "permission"): Promise<any> => {
      database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES (?, ?, 'claude', ?, ?)").run(id, chatId, type, JSON.stringify(payload));
      await service.notify(`approval:${id}`, "approval_requested", "", { push: { title: "", body: "", chatId } });
      return fake.sent().at(-1)!.body;
    };
    const body = await ask("approval-0001", { tool_name: "Bash", tool_input: { command: "npm run deploy", description: "배포" } });
    expect(body.text).toContain("npm run deploy");
    const [accept, decline] = body.blocks[1].elements;
    expect([accept.value, decline.value]).toEqual(["wam:accept:approval-0001", "wam:decline:approval-0001"]);
    const click = (user: string, value: string, channel = "DHOME1", ts = String((database.prepare("SELECT message_id FROM messenger_approvals ORDER BY rowid DESC").get() as any)?.message_id)): void => fake.push({ type: "interactive", envelope_id: "i1", payload: { type: "block_actions", user: { id: user }, channel: { id: channel }, message: { ts, thread_ts: "1.1" }, actions: [{ value }] } });
    click("UHELPER1", accept.value);
    await until(() => fake.calls.find((call) => call.route === "/chat.postEphemeral"));
    expect(decide).not.toHaveBeenCalled();
    click("UALLOW1", "wam:accept:approval-9999");
    await until(() => fake.calls.filter((call) => call.route === "/chat.update").length === 1);
    expect(decide).not.toHaveBeenCalled();
    // 우리가 올린 자리와 메시지가 아니면 받지 않는다.
    click("UALLOW1", accept.value, "COTHER1"); click("UALLOW1", accept.value, "DHOME1", "1.234");
    await until(() => fake.calls.filter((call) => call.route === "/chat.update").length === 3);
    expect(decide).not.toHaveBeenCalled();
    click("UALLOW1", accept.value);
    await until(() => fake.calls.filter((call) => call.route === "/chat.update").length === 4);
    expect(decide).toHaveBeenCalledExactlyOnceWith("approval-0001", "accept", expect.objectContaining({ id: 50 }));

    expect((await ask("approval-0002", { tool_name: "Bash", tool_input: { command: "x".repeat(1_300) } })).blocks).toBeUndefined();
    expect((await ask("approval-0003", { tool_name: "AskUserQuestion", tool_input: { questions: [] } })).blocks).toBeUndefined();
    // 화면에서 읽은 요청은 앞부분이 잘렸는지 알 수 없어 버튼을 붙이지 않는다.
    for (const type of ["terminal_approval", "tool_permission_prompt", "generic_permission_prompt"]) {
      const cut = await ask(`approval-${type.slice(0, 8)}`, { summary: "&& echo done\nDo you want to proceed?\n1. Yes\n2. No" }, type);
      expect(cut.blocks, type).toBeUndefined(); expect(cut.text).toContain("WAM에서 답해주세요");
    }
    // 바뀐 글자 때문에 길어지면 전체 내용을 따로 올린 뒤에 버튼을 붙인다.
    const long = `echo ${"&&&&<>".repeat(180)} tail-of-command`;
    const buttons = await ask("approval-long", { tool_name: "Bash", tool_input: { command: long } });
    expect(buttons.blocks[1].elements).toHaveLength(2); expect(buttons.blocks[0].text.text.length).toBeLessThanOrEqual(3_000);
    expect(fake.sent().at(-2)!.body).toMatchObject({ text: expect.stringContaining("tail-of-command") }); expect(fake.sent().at(-2)!.body.blocks).toBeUndefined();
    // 다른 곳에서 처리하면 남은 버튼을 지운다.
    await ask("approval-0004", { tool_name: "Bash", tool_input: { command: "ls" } });
    database.prepare("UPDATE approvals SET status = 'declined', decision = 'decline' WHERE id = 'approval-0004'").run();
    await service.tick();
    expect(fake.calls.at(-1)).toMatchObject({ route: "/chat.update", body: { text: expect.stringContaining("거부") } });
    // 제때 답하지 않은 것과 닫은 것은 거부한 것이 아니다(#432).
    for (const [id, status, decision, text] of [["approval-0005", "expired", "expired", "제때 답이 없어"], ["approval-0006", "dismissed", "dismiss", "닫힘"]]) {
      await ask(id, { tool_name: "Bash", tool_input: { command: "ls" } }); database.prepare("UPDATE approvals SET status = ?, decision = ? WHERE id = ?").run(status, decision, id); await service.tick();
      expect(fake.calls.at(-1)).toMatchObject({ route: "/chat.update", body: { text: expect.stringContaining(text) } }); expect(fake.calls.at(-1)!.body.text).not.toContain("거부");
    }
    // 정리하기 전에 늦게 누르면 다른 곳에서 처리했다고 하지 않고, 받지 못한 이유를 그대로 알린다.
    const press = async (id: string): Promise<string> => { const updates = (): any[] => fake.calls.filter((call) => call.route === "/chat.update"); const before = updates().length; click("UALLOW1", `wam:accept:${id}`); await until(() => updates().length > before); return updates().at(-1)!.body.text; };
    await ask("approval-0007", { tool_name: "Bash", tool_input: { command: "ls" } }); database.prepare("UPDATE approvals SET status = 'expired', decision = 'expired' WHERE id = 'approval-0007'").run(); expect(await press("approval-0007")).toContain("제때 답이 없어");
    await ask("approval-0008", { tool_name: "Bash", tool_input: { command: "ls" } }); decide.mockImplementationOnce(() => { throw new TextError("요청을 보낸 쪽과 연결이 끊겨 답을 전할 수 없습니다. 다시 물어 오면 그때 답해 주세요."); }); expect(await press("approval-0008")).toContain("연결이 끊겨");
  });

  it("허용에서 뺀 채널에 남은 버튼으로는 승인할 수 없고, 버튼도 지운다", async () => {
    const { fake, prompts, database, service, input, decide } = await setup("slack", { approvers: ["UALLOW1"] });
    fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: "<@UBOT00> 배포해줘", ts: slackTs() });
    await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0];
    const ask = async (id: string): Promise<string> => {
      database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES (?, ?, 'claude', 'permission', ?)").run(id, chatId, JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run deploy" } }));
      await service.notify(`approval:${id}`, "approval_requested", "", { push: { title: "", body: "", chatId } });
      return (database.prepare("SELECT message_id FROM messenger_approvals WHERE approval_id = ?").get(id) as any).message_id;
    };
    const ts = await ask("approval-0001"); await ask("approval-0002");
    service.save("slack", { ...input, botToken: "", appToken: "", approvers: ["UALLOW1"], allowedChannels: ["COTHER1"] }, { id: 50, username: "boss", role: "admin" });
    await until(() => fake.opened() === 2 && (service.overview() as any[])[0].state === "connected");
    fake.push({ type: "interactive", envelope_id: "i9", payload: { type: "block_actions", user: { id: "UALLOW1" }, channel: { id: "CWORK01" }, message: { ts }, actions: [{ value: "wam:accept:approval-0001" }] } });
    const updates = (): any[] => fake.calls.filter((call) => call.route === "/chat.update");
    await until(() => updates().length === 1);
    await service.tick();
    expect(decide).not.toHaveBeenCalled();
    expect(database.prepare("SELECT 1 FROM messenger_approvals").all()).toEqual([]);
    expect(updates().length).toBeGreaterThanOrEqual(2);
    for (const call of updates()) { expect(call.body.text).toContain("허용에서 뺀 채널"); expect(call.body.text).not.toContain("npm run deploy"); }
  });

  it("번호로 다른 채팅을 가로채거나, 남이 하던 일을 멈추거나, 그 승인 내용을 볼 수 없다", async () => {
    const { fake, prompts, database, service, interrupt } = await setup("slack");
    const chat = (id: number, project: number, origin: string): void => { database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy, origin) VALUES (?, ?, 'claude', ?, 'running', 't', 1, ?)").run(id, project, `web${id}`, origin); };
    const [demo, other] = (database.prepare("SELECT id FROM projects ORDER BY id").all() as Array<{ id: number }>).map((row) => row.id);
    database.prepare("UPDATE projects SET active = 0 WHERE id = ?").run(other);
    chat(901, demo!, "user"); chat(902, demo!, "delegation"); chat(903, other!, "user");
    const { input } = { input: { enabled: true, botToken: "", appToken: "", allowedUsers: ["UALLOW1", "UBOSS01"], approvers: ["UBOSS01"], allowedChannels: ["CWORK01"], projectId: demo, provider: "claude" } };
    service.save("slack", input, { id: 50, username: "boss", role: "admin" });
    await until(() => fake.opened() === 2 && (service.overview() as any[])[0].state === "connected");
    const ts = slackTs();
    const say = async (user: string, text: string, thread?: string): Promise<string> => {
      const count = fake.sent().length;
      fake.slackEvent({ type: "app_mention", channel: "CWORK01", user, text: `<@UBOT00> ${text}`, ts: thread ? slackTs() : ts, ...(thread ? { thread_ts: thread } : {}) });
      await until(() => fake.sent().length > count); return fake.sent().at(-1)!.body.text;
    };
    expect(await say("UALLOW1", "#901 이어서 해", ts)).toContain("승인할 사용자만");
    // 승인자도 꺼 둔 프로젝트와 맡긴 작업은 부를 수 없다.
    for (const id of [902, 903]) expect(await say("UBOSS01", `#${id} 이어서 해`, ts)).toContain("찾을 수 없습니다");
    expect(prompts).toEqual([]);
    // 승인자가 이 스레드에 연결하면 다른 사람도 이어 쓸 수 있지만, 하던 일은 멈출 수 없다.
    expect(await say("UBOSS01", "#901 끝나면 정리해", ts)).toContain("#901에 전달했습니다");
    database.prepare("UPDATE chat_prompt_queue SET status = 'queued'").run();
    expect(await say("UALLOW1", "중단", ts)).toContain("중단할 수 없습니다"); expect(interrupt).not.toHaveBeenCalled();
    // 메신저 요청이 아직 대기 중이면 지금 뜬 권한 요청은 다른 일의 것이다.
    database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES ('approval-0001', 901, 'claude', 'permission', ?)").run(JSON.stringify({ tool_name: "Bash", tool_input: { command: "비공개 작업" } }));
    const count = fake.sent().length; const notify = (): Promise<void> => service.notify("approval:approval-0001", "approval_requested", "", { push: { title: "", body: "", chatId: 901 } });
    await notify(); expect(fake.sent()).toHaveLength(count);
    database.prepare("UPDATE chat_prompt_queue SET status = 'sent'").run();
    await notify(); expect(fake.sent().at(-1)!.body.text).toContain("비공개 작업");
    expect(await say("UALLOW1", "중단", ts)).toContain("중단했습니다"); expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it("중단했거나 WAM에서 다른 일을 시작했으면 그 일의 승인 내용과 답을 올리지 않고 멈출 수도 없다", async () => {
    const { fake, prompts, database, service, histories, interrupt } = await setup("slack");
    const ts = slackTs(); const at = (offset: number): string => new Date(Date.now() + offset).toISOString();
    const say = async (text: string): Promise<string> => {
      const count = fake.sent().length;
      fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: `<@UBOT00> ${text}`, ts: count ? slackTs() : ts, thread_ts: ts });
      await until(() => fake.sent().length > count); return fake.sent().at(-1)!.body.text;
    };
    const waiting = (): unknown => (database.prepare("SELECT COUNT(*) AS count FROM messenger_prompts WHERE state = 'waiting'").get() as { count: number }).count;
    const turn = (role: string, content: string, offset: number, kind = "message") => ({ id: String(offset), role, kind, content, createdAt: at(offset) });
    await say("작은 일 해줘"); const { chatId } = prompts[0];
    let approval = 0;
    const ask = async (): Promise<boolean> => {
      const id = `approval-000${approval += 1}`; const count = fake.sent().length;
      database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES (?, ?, 'claude', 'permission', ?)").run(id, chatId, JSON.stringify({ tool_name: "Bash", tool_input: { command: "관리자 작업" } }));
      await service.notify(`approval:${id}`, "approval_requested", "", { push: { title: "", body: "", chatId } });
      return fake.sent().length > count;
    };
    const finish = (messages: unknown[]): Promise<void> => { histories.set(`h${chatId}`, { messages, turnEndedAt: at(9) }); return settled(() => service.notify("completed:9", "task_completed", "", { push: { title: "", body: "", chatId } })); };

    // 요청대로 일하는 동안에는 CLI가 끼워 넣은 기록이 있어도 올린다.
    histories.set(`h${chatId}`, { messages: [turn("user", "작은  일\n해줘", 0), turn("user", "백그라운드 끝", 1, "task_notification")] });
    expect(await ask()).toBe(true);
    // 메신저에서 중단하면 요청이 끝난다.
    expect(await say("중단")).toContain("중단했습니다"); expect(interrupt).toHaveBeenCalledTimes(1); expect(waiting()).toBe(0);
    const count = fake.sent().length;
    expect(await ask()).toBe(false);
    await finish([turn("user", "작은 일 해줘", 0), turn("user", "[Request interrupted by user]", 1), turn("user", "관리자의 일", 2), turn("assistant", "관리자의 답", 3)]);
    expect(fake.sent()).toHaveLength(count);

    // WAM 화면에서 멈춰도 같다.
    await say("둘째 일"); service.turnInterrupted(chatId); expect(waiting()).toBe(0);

    // 중단 신호 없이 다른 일로 넘어가도 기록을 보고 알아챈다.
    await say("셋째 일");
    const taken = [turn("user", "셋째 일", 0), turn("user", "관리자의 일", 2)];
    histories.set(`h${chatId}`, { messages: taken });
    expect(await ask()).toBe(false);
    expect(await say("중단")).toContain("중단할 수 없습니다"); expect(interrupt).toHaveBeenCalledTimes(1);
    await finish([...taken, turn("assistant", "관리자의 답", 3)]);
    expect(fake.sent().at(-1)!.body.text).toContain("다른 일이 시작됐습니다"); expect(waiting()).toBe(0);

    // 답한 뒤에 다른 일이 이어졌으면 자기 답만 올린다.
    await say("넷째 일");
    await finish([turn("user", "넷째 일", 0), turn("assistant", "넷째 답", 1, "turn_end"), turn("user", "관리자의 일", 2), turn("assistant", "관리자의 답", 3)]);
    expect(fake.sent().at(-1)!.body.text).toBe("넷째 답");

    // 기록보다 먼저, 화면에서 보낸 요청만 보고도 알아챈다.
    await say("다섯째 일"); histories.set(`h${chatId}`, { messages: [turn("user", "다섯째 일", 0)] });
    const project = (database.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: number }).project_id;
    database.prepare("INSERT INTO agent_tasks(id, chat_id, project_id) VALUES ('t', ?, ?)").run(chatId, project);
    const command = (id: string, key: string): void => { database.prepare("INSERT INTO prompt_commands(id, task_id, chat_id, source, idempotency_key, request_fingerprint, content_hash, content_length, received_at) VALUES (?, 't', ?, 'web', ?, 'f', 'h', 1, datetime('now', '+2 seconds'))").run(id, chatId, key); };
    command("c1", `queue-dispatch:${prompts.at(-1)!.id}:abcd`); expect(await ask()).toBe(true);
    command("c2", "브라우저가 만든 값"); expect(await ask()).toBe(false);
  });

  it("전달하지 못한 요청과 중단·상태 명령에 답하고, 작업 중에 넣은 요청에는 앞선 답을 올리지 않는다", async () => {
    const { fake, prompts, database, service, complete, interrupt, histories } = await setup("slack");
    const ts = slackTs();
    const say = (text: string): void => fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: `<@UBOT00> ${text}`, ts: slackTs(), thread_ts: ts });
    fake.slackEvent({ type: "app_mention", channel: "CWORK01", user: "UALLOW1", text: "<@UBOT00> codex: 시작", ts });
    await until(() => fake.sent().length === 1);
    const { chatId } = prompts[0];
    expect(database.prepare("SELECT provider FROM chats WHERE id = ?").get(chatId)).toEqual({ provider: "codex" });
    say("중단");
    await until(() => interrupt.mock.calls.length === 1);
    say("/clear");
    await until(() => fake.sent().some((call) => call.body.text.includes("슬래시 명령은")));
    // '!'로 시작하면 CLI가 승인 없이 셸 명령으로 실행한다.
    say(`#${chatId} !rm -rf build`);
    await until(() => fake.sent().some((call) => call.body.text.includes("!로 시작하는 셸 명령")));
    expect(prompts).toHaveLength(1);
    say("다음 일");
    await until(() => prompts.length === 2);
    await until(() => fake.sent().length === 5);
    // 두 번째 요청이 아직 기록에 없으면 그 전 턴의 답이다.
    const past = new Date(Date.now() - 60_000).toISOString();
    histories.set(`h${chatId}`, { messages: [{ id: "1", role: "user", kind: "message", content: "시작", createdAt: past }, { id: "2", role: "assistant", kind: "message", content: "앞선 답", createdAt: past }], turnEndedAt: past });
    database.prepare("UPDATE messenger_prompts SET state = 'done' WHERE entry_id = 'q1'").run();
    await service.notify("completed:0", "task_completed", "", { push: { title: "", body: "", chatId } });
    expect(fake.sent()).toHaveLength(5);
    await complete(chatId, "두 번째 답");
    expect(fake.sent().at(-1)!.body.text).toBe("두 번째 답");
    say("실패할 일");
    await until(() => prompts.length === 3 && fake.sent().length === 7);
    database.prepare("UPDATE chat_prompt_queue SET status = 'failed', error = '입력창을 찾지 못했습니다.' WHERE id = 'q3'").run();
    await service.tick();
    expect(fake.sent().at(-1)!.body.text).toContain("입력창을 찾지 못했습니다.");
    await service.tick();
    expect(fake.sent()).toHaveLength(8);
  });

  it("토큰을 응답과 DB 평문에 남기지 않고, 설정 변경은 본인 확인을 요구한다", async () => {
    const { service, database, input } = await setup("slack");
    expect(JSON.stringify(service.overview())).not.toMatch(/secret/);
    expect(JSON.stringify(database.prepare("SELECT * FROM messenger_settings").all())).not.toMatch(/secret/);
    expect(requiresRecentReauthentication("PUT", "/admin/messengers/slack")).toBe(true);
    const boss = { id: 50, username: "boss", role: "admin" as const };
    expect(() => service.save("slack", { ...input, allowedUsers: [] , approvers: [] }, boss)).toThrow("한 명 이상");
    expect(() => service.save("slack", { ...input, approvers: ["UOTHER1"] }, boss)).toThrow("허용한 사용자여야");
    expect(() => service.save("slack", { ...input, botToken: "xoxp-user" }, boss)).toThrow("xoxb-");
    service.remove("slack");
    expect(database.prepare("SELECT COUNT(*) AS n FROM credential_vault_entries").get()).toEqual({ n: 0 });
  });

  it("설정한 사람이 관리자가 아니게 되면 실행하지 않는다", async () => {
    const { fake, prompts, database } = await setup("slack");
    database.prepare("UPDATE users SET role = 'user' WHERE id = 50").run();
    fake.slackEvent({ type: "message", channel_type: "im", channel: "DHOME1", user: "UALLOW1", text: "해줘", ts: slackTs() });
    await until(() => fake.sent().length === 1);
    expect(fake.sent()[0].body.text).toContain("관리자 계정을 확인할 수 없습니다");
    expect(prompts).toHaveLength(0);
  });
});

describe("Discord에서 일 시키기", () => {
  const user = { id: ALLOWED.discord.user };
  const bot = { id: "100000000000000000" };

  it("채널에서 부르면 스레드를 만들어 답하고, 끊기면 이어받아 다시 로그인하지 않는다", async () => {
    const { fake, prompts, complete, state } = await setup("discord");
    expect(fake.received[0]).toMatchObject({ op: 2, d: { token: "discord-bot-secret", intents: 4609 } });
    const message = (id: string, channel: string, content: string, mentions = [bot]): void => fake.push({ op: 0, s: 5, t: "MESSAGE_CREATE", d: { id, channel_id: channel, guild_id: "1", type: 0, author: user, content, mentions } });
    message(snowflake(), ALLOWED.discord.channel, "부르지 않은 글", []);
    message(snowflake(), "600000000000000001", `<@${bot.id}> 다른 채널`);
    const id = snowflake();
    message(id, ALLOWED.discord.channel, `<@${bot.id}> 빌드 고쳐줘`);
    await until(() => fake.sent().length === 1);
    expect(prompts.map((item) => item.text)).toEqual(["빌드 고쳐줘"]);
    expect(fake.calls.find((call) => call.route.endsWith("/threads"))?.route).toBe(`/channels/${ALLOWED.discord.channel}/messages/${id}/threads`);
    await complete(prompts[0].chatId, `@everyone ${"답 ".repeat(1_500)}`);
    const answers = fake.sent().slice(1);
    expect(answers.length).toBeGreaterThan(1);
    for (const call of answers) { expect(call.route).toBe("/channels/700000000000000001/messages"); expect(call.body.content.length).toBeLessThanOrEqual(2_000); expect(call.body.allowed_mentions).toEqual({ parse: [] }); }
    message(snowflake(), "700000000000000001", `<@${bot.id}> 이어서`);
    await until(() => prompts.length === 2);
    expect(prompts[1].chatId).toBe(prompts[0].chatId);
    fake.drop();
    await until(() => fake.received.find((packet) => packet.op === 6));
    expect(fake.received.find((packet) => packet.op === 6).d).toMatchObject({ session_id: "s1", seq: 5 });
    await until(() => state().state === "connected");
  });

  it("DM은 한 채팅으로 이어지고 새 채팅을 따로 시작할 수 있으며, 버튼은 일회용 주소로 답한다", async () => {
    const { fake, prompts, database, service, decide } = await setup("discord", { approvers: [ALLOWED.discord.user] });
    const dm = (content: string): void => fake.push({ op: 0, s: 5, t: "MESSAGE_CREATE", d: { id: snowflake(), channel_id: "300000000000000001", type: 0, author: user, content, mentions: [] } });
    dm("첫 일"); await until(() => prompts.length === 1);
    dm("이어서"); await until(() => prompts.length === 2);
    dm("새 채팅 다른 일"); await until(() => prompts.length === 3);
    expect(prompts[1].chatId).toBe(prompts[0].chatId);
    expect(prompts[2].chatId).not.toBe(prompts[0].chatId);
    await until(() => fake.sent().length === 3);
    database.prepare("INSERT INTO approvals(id, chat_id, provider, request_type, request_payload) VALUES ('approval-0001', ?, 'claude', 'permission', ?)").run(prompts[2].chatId, JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }));
    await service.notify("approval:approval-0001", "approval_requested", "", { push: { title: "", body: "", chatId: prompts[2].chatId } });
    expect(fake.sent().at(-1)!.body.components[0].components.map((button: any) => button.custom_id)).toEqual(["wam:accept:approval-0001", "wam:decline:approval-0001"]);
    fake.push({ op: 0, s: 6, t: "INTERACTION_CREATE", d: { id: "11", token: "once", type: 3, user, channel_id: "300000000000000001", message: { id: (database.prepare("SELECT message_id FROM messenger_approvals").get() as any).message_id }, data: { custom_id: "wam:decline:approval-0001" } } });
    const reply = await until(() => fake.calls.find((call) => call.route === "/interactions/11/once/callback"));
    expect(reply).toMatchObject({ auth: "", body: { type: 7, data: { components: [] } } });
    expect(decide).toHaveBeenCalledWith("approval-0001", "decline", expect.objectContaining({ id: 50 }));
  });

  it("토큰이 틀리면 다시 시도하지 않고 이유를 보여준다", async () => {
    const states: Array<[string, string | undefined]> = [];
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    let connections = 0;
    server.on("connection", (client) => { connections += 1; client.close(4004); });
    await new Promise((resolve) => server.once("listening", resolve));
    const connection = new DiscordConnection(async (_name, use) => use("x"), { message: () => undefined, action: () => undefined, ready: () => undefined, state: (state, error) => states.push([state, error]) }, "http://127.0.0.1:1", `ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
    cleanups.push(() => { connection.stop(); server.close(); });
    connection.start();
    await until(() => states.at(-1)?.[0] === "error");
    expect(states.at(-1)![1]).toContain("토큰이 올바르지 않습니다");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(connections).toBe(1);
  });
});
