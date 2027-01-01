import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import type { ProviderAdapter } from "../src/server/providers/provider";
import type { CodexStructuredConnector } from "../src/server/providers/codex-structured-session";
import { AgentAccountService } from "../src/server/services/agent-accounts";
import { CodexStructuredTransportService } from "../src/server/services/codex-structured-transport";
import { CredentialVault } from "../src/server/services/credential-vault";
import { FederationPushPoller } from "../src/server/services/federation-push-poller";
import { FederationService } from "../src/server/services/federation";
import { GithubProjectService } from "../src/server/services/github-projects";
import { PromptScheduler } from "../src/server/services/prompt-scheduler";
import { ProviderSettingsService } from "../src/server/services/provider-settings";
import { SessionManager } from "../src/server/services/session-manager";
import { TaskCommandService } from "../src/server/services/task-command-service";
import { defaultPinnedDispatch } from "../src/server/services/webhook";
import { CAN_LINK } from "./support/can-link";

// 2026-12-22 코드 리뷰에서 재현한 문제가 다시 생기지 않는지 확인한다.
const cleanup: Array<() => void> = [];
afterEach(() => { vi.useRealTimers(); while (cleanup.length) cleanup.pop()!(); });

function makeDir(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-review-")));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixture() {
  const root = makeDir();
  const config = { rootDir: root, homeDir: root, dataDir: path.join(root, "data"), projectsDir: root, allowedRoots: [root], host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", sessionTtlHours: 1, runtimeEnabled: false, slack: {}, ntfy: { serverUrl: "https://ntfy.sh" } } as AppConfig;
  fs.mkdirSync(config.dataDir);
  const database = openDatabase(config);
  cleanup.push(() => database.close());
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', ?)").run(root);
  const accounts = new AgentAccountService(config, database);
  const chat = (provider: string, status: string) => Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title) VALUES (1, ?, ?, ?, 't')").run(provider, `review-${crypto.randomUUID()}`, status).lastInsertRowid);
  return { root, config, database, accounts, chat };
}

async function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

describe("알림 전송 (#110)", () => {
  it("호스트 이름 웹훅을 미리 검사한 주소로 보낸다", async () => {
    const hosts: Array<string | undefined> = [];
    const port = await listen((request, response) => { hosts.push(request.headers.host); response.end("ok"); });
    await expect(defaultPinnedDispatch({ url: `http://hook.example:${port}/`, headers: {}, body: "{}", signal: AbortSignal.timeout(5_000) } as never, { address: "127.0.0.1", family: 4 })).resolves.toMatchObject({ statusCode: 200 });
    expect(hosts).toEqual([`hook.example:${port}`]);
  });

  it("한 기기가 계속 실패해도 다른 기기의 이후 원격 알림을 막지 않고, 모두 실패하면 다시 시도한다", async () => {
    const { database } = fixture();
    database.pragma("foreign_keys = OFF");
    database.prepare("INSERT INTO federation_push_cursors(node_id, last_seq) VALUES ('n', 0)").run();
    const cursor = () => (database.prepare("SELECT last_seq FROM federation_push_cursors").get() as { last_seq: number }).last_seq;
    let delivered = true;
    const tried: string[] = [];
    const events = [1, 2, 3].map((seq) => ({ seq, event_id: `e${seq}`, event_type: "task_completed" }));
    const poller = new FederationPushPoller(database, {
      list: () => [{ id: "n" }],
      request: async (_node: string, url: string) => ({ status: 200, body: Buffer.from(JSON.stringify({ latest: 3, events: events.filter((event) => event.seq > Number(url.split("after=")[1])) })) }),
    } as never, {
      status: () => ({ enabled: true }),
      notify: async (id: string) => {
        tried.push(id);
        if (delivered) database.prepare("INSERT INTO fcm_deliveries(event_id, device_id, event_type, status, attempts) VALUES (?, 1, 'task_completed', 'sent', 1)").run(id);
        throw new Error("한 대 실패");
      },
    } as never);
    await poller.poll();
    expect(tried).toEqual(["remote:n:e1", "remote:n:e2", "remote:n:e3"]);
    expect(cursor()).toBe(3);

    delivered = false;
    database.prepare("DELETE FROM fcm_deliveries").run();
    database.prepare("UPDATE federation_push_cursors SET last_seq = 0").run();
    await poller.poll();
    expect(cursor()).toBe(0);
  });
});

it("KST 서버에서도 접수 전에 보낸 같은 문구를 새 메시지의 전달 증거로 쓰지 않는다 (#110)", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Asia/Seoul";
  cleanup.push(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  const { database, chat } = fixture();
  const chatId = chat("claude", "running");
  const hash = crypto.createHash("sha256").update("계속").digest("hex");
  const tasks = new TaskCommandService(database);
  database.pragma("foreign_keys = OFF");
  const columns = (database.prepare("PRAGMA table_info(prompt_commands)").all() as Array<{ name: string; notnull: number; dflt_value: string | null }>).filter((column) => column.notnull && column.dflt_value === null).map((column) => column.name);
  const values: Record<string, unknown> = Object.fromEntries(columns.map((name) => [name, "x"]));
  Object.assign(values, { id: "c1", task_id: "t1", chat_id: chatId, content_hash: hash, state: "delivery_unknown", received_at: "2026-12-22 03:00:00" });
  if ("content_length" in values) values.content_length = 2;
  const names = Object.keys(values);
  database.pragma("ignore_check_constraints = ON");
  database.prepare(`INSERT INTO prompt_commands(${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...names.map((name) => values[name]));
  expect(tasks.observeHistoryMessages(chatId, [{ id: "old", role: "user", content: "계속", createdAt: "2026-12-22T00:00:00.000Z" }])).toBe(0);
  expect(database.prepare("SELECT state FROM prompt_commands").get()).toEqual({ state: "delivery_unknown" });
});

it("종료 직후 다시 시작한 채팅은 빈 채팅 정리에서 지우지 않는다 (#110)", () => {
  vi.useFakeTimers();
  const { database, accounts, chat } = fixture();
  const sessions = new SessionManager(database, [{ id: "codex", displayLabel: "Codex" } as ProviderAdapter], { broadcast: () => undefined, terminal: () => undefined, setTerminalHandlers: () => undefined } as never,
    { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: () => undefined } as never, { notify: async () => undefined }, accounts);
  const remove = (chatId: number) => (sessions as unknown as { removeEmptyChatAfterTerminalExit(id: number): boolean }).removeEmptyChatAfterTerminalExit(chatId);
  const [restarted, abandoned] = [chat("codex", "stopped"), chat("codex", "stopped")];
  database.prepare("UPDATE chats SET last_user_activity_at = CURRENT_TIMESTAMP").run();
  remove(restarted); remove(abandoned);
  database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(restarted);
  vi.advanceTimersByTime(60_000);
  expect(database.prepare("SELECT id FROM chats").all()).toEqual([{ id: restarted }]);
});

describe("설정 (#110)", () => {
  it.skipIf(!CAN_LINK)("링크로 관리하는 지침 파일은 내용을 백업하고, 복원해도 링크를 지우지 않는다", () => {
    const root = makeDir();
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, "dotfiles.md"), "내 지침");
    const link = path.join(home, ".claude", "CLAUDE.md");
    fs.symlinkSync(path.join(root, "dotfiles.md"), link);
    const service = new ProviderSettingsService(path.join(root, "data"), home);
    const bundle = service.exportBundle(["claude"]);
    expect(bundle.files.map((file) => Buffer.from(file.content, "base64").toString())).toEqual(["내 지침"]);
    for (const files of [bundle.files, []]) {
      const result = service.apply({ ...bundle, files }, "before-restore");
      expect(result.skipped.join()).toContain("CLAUDE.md");
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(link, "utf8")).toBe("내 지침");
    }
  });

  it("Codex MCP 비밀은 다른 프로젝트 채팅에도 넣고, Claude는 등록한 프로젝트에만 넣는다", () => {
    const { database, config } = fixture();
    database.prepare("INSERT INTO projects(id, name, path) VALUES (2, 'q', '/q'), (3, 'r', '/r')").run();
    const vault = new CredentialVault(database, config.dataDir);
    vault.replaceMcpSecrets("codex", 1, "api", { API_KEY: "one" }, undefined);
    vault.replaceMcpSecrets("claude", 1, "api", { API_KEY: "claude-only" }, undefined);
    const environment = (provider: "codex" | "claude", projectId: number) => vault.withMcpEnvironment(provider, projectId, "test", (value) => ({ ...value }));
    expect(environment("codex", 2)).toEqual({ API_KEY: "one" });
    expect(environment("claude", 2)).toEqual({});
    vault.replaceMcpSecrets("codex", 2, "api", { API_KEY: "two" }, undefined);
    // Codex의 설정 파일은 하나라, 다른 프로젝트에서 같은 서버의 값을 바꾸면 모든 프로젝트에서 바뀐다(#399).
    expect(environment("codex", 1)).toEqual({ API_KEY: "two" });
    expect(environment("codex", 2)).toEqual({ API_KEY: "two" });
    // 서버가 다르면 같은 이름의 값도 따로 두고, 이 프로젝트에서 등록한 값을 먼저 쓴다.
    vault.replaceMcpSecrets("codex", 1, "other", { API_KEY: "three" }, undefined);
    expect([environment("codex", 1), environment("codex", 2)]).toEqual([{ API_KEY: "three" }, { API_KEY: "two" }]);
    vault.replaceMcpSecrets("codex", null, "other", null, null);
    vault.replaceMcpSecrets("codex", null, "api", null, null);
    expect(environment("codex", 1)).toEqual({});
    expect(Object.keys(environment("claude", 1))).toHaveLength(1);
  });
});

describe("프로젝트 (#110)", () => {
  it("GitHub 저장소를 못 만들어도 만든 폴더는 프로젝트로 등록하고, 잘못된 이름이면 폴더를 만들지 않는다", async () => {
    const { root, config, database } = fixture();
    const service = new GithubProjectService(database, config, { run: async (command) => { if (command === "gh") throw new Error("gh 인증 만료"); return ""; } });
    await expect(service.createLocal({ workspacePath: root, directoryName: "스터디", createGithub: true })).rejects.toThrow("유효한 GitHub 저장소 이름");
    expect(fs.existsSync(path.join(root, "스터디"))).toBe(false);
    await expect(service.createLocal({ workspacePath: root, directoryName: "study", createGithub: true })).rejects.toThrow(/등록했지만.*gh 인증 만료/);
    expect(database.prepare("SELECT name FROM projects WHERE path = ?").get(path.join(root, "study"))).toEqual({ name: "study" });
  });

  it("5분보다 긴 원격 요청에는 응답 헤더 대기 한도도 함께 늘린다", async () => {
    const { database, config } = fixture();
    const vault = new CredentialVault(database, config.dataDir);
    const port = await listen((_request, response) => { setTimeout(() => response.end("{}"), 300); });
    const federation = new FederationService(database, vault, config.publicUrl);
    vi.spyOn(federation as unknown as { resolveRemote(): unknown }, "resolveRemote").mockReturnValue({ base_url: `http://127.0.0.1:${port}`, token_credential_id: vault.put("system", "n", "federation", "token", "t") });
    const original = globalThis.fetch;
    const dispatchers: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => { dispatchers.push((init as { dispatcher?: unknown }).dispatcher); return original(input, init); });
    cleanup.push(() => vi.restoreAllMocks());
    expect((await federation.request("n", "/projects", "POST", {}, 60 * 60_000)).status).toBe(200);
    expect((await federation.request("n", "/projects")).status).toBe(200);
    expect(dispatchers.map(Boolean)).toEqual([true, false]);
  });
});

it("매일 예약을 미리 수동 실행해도 정해진 시각에 다시 실행한다 (#110)", async () => {
  const { database } = fixture();
  let now = new Date("2026-12-22T00:00:00Z");
  const sent: string[] = [];
  const accountId = (database.prepare("SELECT id FROM agent_accounts WHERE provider = 'claude' AND is_default = 1").get() as { id: number }).id;
  const scheduler = new PromptScheduler(database, { start: () => undefined, sendPrompt: async (_id: number, text: string) => { sent.push(now.toISOString()); return text; } } as never,
    [{ id: "claude", displayLabel: "Claude" } as ProviderAdapter], { requireForProvider: () => ({ id: accountId }) } as never, () => now);
  const schedule = scheduler.create({ name: "매일", projectId: 1, mode: "new_chat", provider: "claude", prompt: "점검", dailyTime: "18:00", timezone: "Asia/Seoul", enabled: true } as never, 1);
  await scheduler.runNow(Number(schedule.id), 1);
  now = new Date("2026-12-22T09:00:30Z");
  await scheduler.tick(); await scheduler.tick();
  expect(sent).toEqual(["2026-12-22T00:00:00.000Z", "2026-12-22T09:00:30.000Z"]);
});

describe("Codex app-server 채팅 복구 (#110)", () => {
  function build() {
    const base = fixture();
    const links: Array<{ alive: boolean; drop: () => void }> = [];
    const calls: string[] = [];
    const connector: CodexStructuredConnector = async ({ onDisconnect }) => {
      const link = { alive: true, drop: () => { link.alive = false; onDisconnect?.(); } };
      links.push(link);
      return {
        request: async (method, params) => {
          if (!link.alive) throw new Error("Codex app-server 연결이 닫혀 있습니다.");
          calls.push(method);
          return method === "turn/start" ? { turn: { id: `turn-${calls.length}` } } : { thread: { id: params?.threadId ?? "thread-1" } };
        },
        close: () => undefined,
      };
    };
    const events: string[] = [];
    const make = () => new CodexStructuredTransportService(base.database, base.accounts, { closeChatApprovals: () => undefined } as never, undefined, {
      onStatus: (chatId, status, error) => base.database.prepare("UPDATE chats SET status = ?, last_error = ? WHERE id = ?").run(status, error, chatId),
      onBusy: (chatId, busy) => base.database.prepare("UPDATE chats SET busy = ? WHERE id = ?").run(busy ? 1 : 0, chatId),
      onEvent: (event) => events.push(event.type), onHistorySignal: () => undefined,
    }, { enabled: true, cohort: "c", maxNewChats: 5, readiness: { snapshot: () => ({ readiness: { candidateEligible: true } }) }, connector, appServerOnly: true } as never);
    const chatId = base.chat("codex", "starting");
    const row = () => base.database.prepare("SELECT status, busy, last_error AS error FROM chats WHERE id = ?").get(chatId) as { status: string; busy: number; error: string | null };
    return { ...base, make, chatId, links, calls, events, row };
  }

  it("쉬는 중이나 응답 중에 프로세스가 끝나면 작업 중 표시를 풀고, 다음 메시지에서 다시 연결한다", async () => {
    const { make, chatId, links, calls, events, row } = build();
    const transport = make();
    transport.claimOrOwn(chatId);
    await transport.start(chatId);
    links[0].drop();
    expect(row()).toEqual({ status: "stopped", busy: 0, error: null });
    await transport.send(chatId, "c1", "안녕");
    expect(row().busy).toBe(1);
    links[1].drop();
    expect(row()).toMatchObject({ status: "stopped", busy: 0 });
    expect(row().error).toContain("응답이 중단");
    expect(events).toContain("turn.failed");
    await transport.send(chatId, "c2", "계속");
    expect(calls).toEqual(["thread/start", "thread/resume", "turn/start", "thread/resume", "turn/start"]);
  });

  it("응답 중 서버가 재시작되면 잠그되, 사용자가 직접 시작하면 재전송 없이 이어 쓴다", async () => {
    const { database, accounts, make, chatId, calls, row } = build();
    const before = make();
    before.claimOrOwn(chatId);
    await before.send(chatId, "c1", "안녕");
    const transport = make();
    expect(transport.recoverInterruptedDeliveries()).toBe(1);
    expect(row().error).toContain("세션 시작");
    await expect(transport.send(chatId, "c2", "다음")).rejects.toThrow("세션 시작");
    const sessions = new SessionManager(database, [{ id: "codex", displayLabel: "Codex" } as ProviderAdapter], { broadcast: () => undefined, terminal: () => undefined, setTerminalHandlers: () => undefined } as never,
      { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined, closeChatApprovals: () => undefined } as never, { notify: async () => undefined }, accounts, undefined, transport);
    expect(() => sessions.start(chatId, true)).toThrow();
    sessions.start(chatId, true, true);
    await vi.waitFor(() => expect(transport.state(chatId).state).toBe("active"));
    expect(calls.filter((method) => method === "turn/start")).toHaveLength(1);
    await transport.send(chatId, "c3", "이어서");
    expect(row().busy).toBe(1);
  });
});
