import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentSocketPath } from "../src/server/core/agent-socket";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { assertDelegablePrompt } from "../src/server/routes/tool-routes";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { CHAT_REF_ENV, chatCallerArgs, ChatCallerRegistry } from "../src/server/services/chat-caller";
import { inheritedRestrictions, projectProfileLaunch } from "../src/server/services/project-profile-launch";
import { SessionManager } from "../src/server/services/session-manager";
import { SharedMemoryService } from "../src/server/services/shared-memory";
import { promptCommandKind } from "../src/shared/prompt-input";

// 에이전트가 만든 입력과 채팅 사칭을 막는 경계

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-boundary-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const database = openDatabase({ dataDir: root } as unknown as AppConfig);
  cleanups.push(() => database.close());
  for (const id of [1, 2]) {
    fs.mkdirSync(path.join(root, `p${id}`));
    database.prepare("INSERT INTO projects(id, name, path) VALUES (?, ?, ?)").run(id, `p${id}`, path.join(root, `p${id}`));
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (?, ?, 'claude', ?, 'running', 't')").run(id, id, `c${id}`);
  }
  const sendPrompt = vi.fn(async (_chatId: number, text: string) => text);
  const callers = new ChatCallerRegistry(database, root);
  const sharedMemory = new SharedMemoryService(database, root);
  const socketPath = agentSocketPath(root);
  const bridge = new AgentBridge({
    database, callers, sharedMemory, socketPath, historyCache: { get: () => null } as never,
    adapters: ["claude", "codex", "grok", "antigravity"].map((id) => ({ id, displayLabel: id })) as unknown as ProviderAdapter[],
    sessions: { start: () => undefined, sendPrompt } as never,
  });
  return { root, database, sendPrompt, callers, sharedMemory, bridge, socketPath };
}

// 에이전트처럼 소켓으로 요청하고 응답을 받는다.
function request(socketPath: string, body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath, () => socket.write(`${JSON.stringify(body)}\n`));
    socket.setEncoding("utf8").once("data", (line) => { socket.end(); resolve(JSON.parse(String(line))); }).once("error", reject);
  });
}

describe("에이전트가 보내는 글", () => {
  it("보이지 않는 문자와 전각 문자로 가린 명령도 알아본다", () => {
    for (const text of ["!id", " \n!id", "\u200b！id", "\u0007!id"]) expect(promptCommandKind(text)).toBe("shell");
    for (const text of ["/model", "\u3000／model"]) expect(promptCommandKind(text)).toBe("slash");
    expect(promptCommandKind("정리해줘! /tmp도")).toBeNull();
  });

  it("맡기는 글로 셸 명령과 권한 명령을 실행할 수 없다", async () => {
    const { bridge, sendPrompt, database } = setup();
    const send = (params: Record<string, unknown>) => bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, projectId: 2, ...params } });
    for (const prompt of ["!id", "\u200b!id", "/permissions", "/always-approve", "/yolo", "／exit"]) {
      await expect(send({ targetChatId: 2, prompt })).rejects.toThrow(/맡/);
      await expect(send({ createNew: true, provider: "grok", prompt })).rejects.toThrow(/맡/);
      await expect(bridge.receiveExternal({ parentLabel: "다른 컴퓨터", targetChatId: 2, prompt })).rejects.toThrow(/맡/);
    }
    expect(sendPrompt).not.toHaveBeenCalled();
    // 거절한 요청 때문에 빈 채팅이 생기지 않는다.
    expect(database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 2 });
    await send({ targetChatId: 2, prompt: "/code-review high" });
    expect(sendPrompt).toHaveBeenCalledOnce();
  });

  it("설치된 스킬은 맡길 수 있고, 내장 명령과 이름이 같은 스킬로는 우회할 수 없다", async () => {
    const { root } = setup();
    for (const name of ["deploy-check", "permissions"]) {
      fs.mkdirSync(path.join(root, ".agents", "skills", name), { recursive: true });
      fs.writeFileSync(path.join(root, ".agents", "skills", name, "SKILL.md"), "# 스킬\n");
    }
    await assertDelegablePrompt("antigravity", root, "/deploy-check 지금");
    await expect(assertDelegablePrompt("antigravity", root, "/permissions")).rejects.toThrow("맡길 수 없는");
    await expect(assertDelegablePrompt("claude", root, "/deploy-check")).rejects.toThrow("맡길 수 없는");
  });

  it("내장 명령의 다른 이름이나 내용이 없는 스킬 폴더로도 우회할 수 없다", async () => {
    const { root } = setup();
    const skill = (dir: string, name: string, body: string | null): void => { const folder = path.join(root, dir, "skills", name); fs.mkdirSync(folder, { recursive: true }); if (body !== null) fs.writeFileSync(path.join(folder, "SKILL.md"), body); };
    for (const name of ["yolo", "YOLO", "m", "mem", "quit", "always-approve"]) skill(".grok", name, "# 스킬\n");
    for (const name of ["quit", "Permissions"]) skill(".agents", name, "# 스킬\n");
    skill(".grok", "empty", null); skill(".grok", "deploy", "# 배포\n");
    fs.mkdirSync(path.join(root, ".claude", "commands"), { recursive: true });
    for (const name of ["rc", "allowed-tools", "settings", "deploy"]) fs.writeFileSync(path.join(root, ".claude", "commands", `${name}.md`), "# 명령\n");
    // 설치본의 명령 표와 공식 문서에만 있던 이름
    const hidden = ["rc", "remote-control", "hooks-remove", "hooks-untrust", "clear", "undo", "preferences", "prefs", "reload-plugins", "connectors", "sessions", "welcome", "t", "team", "cloud", "share", "Undo"];
    for (const name of hidden) { skill(".grok", name, "# 스킬\n"); await expect(assertDelegablePrompt("grok", root, `/${name}`), name).rejects.toThrow("맡길 수 없는"); }
    await assertDelegablePrompt("grok", root, "/local:undo");
    for (const name of ["/yolo", "/YOLO", "/m", "/mem", "/quit", "/always-approve", "/empty"]) await expect(assertDelegablePrompt("grok", root, name), name).rejects.toThrow("맡길 수 없는");
    for (const name of ["/rc", "/RC", "/allowed-tools", "/settings"]) await expect(assertDelegablePrompt("claude", root, name), name).rejects.toThrow("맡길 수 없는");
    for (const name of ["/quit", "/Permissions"]) await expect(assertDelegablePrompt("antigravity", root, name), name).rejects.toThrow("맡길 수 없는");
    await assertDelegablePrompt("grok", root, "/deploy 지금"); await assertDelegablePrompt("claude", root, "/deploy"); await assertDelegablePrompt("claude", root, "/review");
  });

  it("CLI에 넣기 직전에도 에이전트의 셸 명령과 관리자가 아닌 사람의 글을 막는다", async () => {
    const { database } = setup();
    const manager = new SessionManager(database, [{ id: "claude", displayLabel: "Claude" } as ProviderAdapter], { setTerminalHandlers: () => undefined, broadcast: () => undefined } as never,
      { setTerminalDecisionHandler: () => undefined, setTerminalLiveCheckHandler: () => undefined } as never, { notify: async () => undefined } as never, {} as never);
    await expect(manager.sendPrompt(1, "!id", null)).rejects.toThrow("에이전트가 보내는");
    for (const text of ["안녕", "!id", "/exit"]) await expect(manager.sendPrompt(1, text, { id: 2, username: "u", role: "user" })).rejects.toThrow("관리자만");
  });
});

describe("맡긴 채팅의 제한", () => {
  const readOnly = JSON.stringify({ taskKind: "analysis", permissions: { sandbox: "read-only" }, runtime: { model: "부모 모델" } });

  it("읽기 전용 채팅이 만든 자식도 읽기 전용이고, 제한 없는 채팅에는 맡길 수 없다", async () => {
    const { bridge, database } = setup();
    database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 1").run(readOnly);
    const send = (params: Record<string, unknown>) => bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, prompt: "확인해줘", ...params } }) as Promise<{ delegation: { target_chat_id: number } }>;
    await expect(send({ targetChatId: 2 })).rejects.toThrow("권한 설정");
    // createNew를 빼도 이미 있는 제한 없는 채팅으로 가지 않는다.
    const { delegation } = await send({ projectId: 2, provider: "claude" });
    expect(delegation.target_chat_id).toBeGreaterThan(2);
    const config = JSON.parse((database.prepare("SELECT preset_config_json AS config FROM chats WHERE id = ?").get(delegation.target_chat_id) as { config: string }).config);
    expect(config).toMatchObject({ taskKind: "analysis", permissions: { sandbox: "read-only" } });
    expect(config).not.toHaveProperty("runtime");
    await send({ targetChatId: delegation.target_chat_id });
    // 제한 없는 채팅의 자식에는 아무것도 붙지 않는다.
    const free = await bridge.execute({ method: "delegation.send", params: { sourceChatId: 2, projectId: 2, provider: "codex", createNew: true, prompt: "해줘" } }) as { delegation: { target_chat_id: number } };
    expect(database.prepare("SELECT preset_config_json AS config FROM chats WHERE id = ?").get(free.delegation.target_chat_id)).toEqual({ config: null });
  });
});

describe("권한 설정이 있는 채팅에서 나가는 길", () => {
  const profile = (permissions: object, taskKind = "implementation"): string => JSON.stringify({ taskKind, permissions });
  const writable = profile({ sandbox: "workspace-write", approvalMode: "on-request", additionalWritePaths: [os.tmpdir()] });

  // 채팅 1에 권한 설정을 넣고, 채팅 1로서 맡기는 함수와 저장된 설정을 읽는 함수를 준다.
  function limited(config: string) {
    const made = setup();
    made.database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 1").run(config);
    const send = (params: Record<string, unknown>) => made.bridge.execute({ method: "delegation.send", params: { sourceChatId: 1, prompt: "확인해줘", ...params } }) as Promise<{ delegation: { target_chat_id: number } }>;
    const configOf = (id: number) => (made.database.prepare("SELECT preset_config_json AS config FROM chats WHERE id = ?").get(id) as { config: string | null }).config;
    return { ...made, send, configOf };
  }

  it("작업 폴더로 좁힌 권한과 승인 방식을 네 공급자의 자식이 모두 물려받는다", async () => {
    const { root, send, configOf } = limited(writable);
    const { ClaudeAdapter } = await import("../src/server/providers/claude"); const { CodexAdapter } = await import("../src/server/providers/codex");
    const { GrokAdapter } = await import("../src/server/providers/grok"); const { AntigravityAdapter } = await import("../src/server/providers/antigravity");
    const home = vi.spyOn(os, "homedir").mockReturnValue(root); cleanups.push(() => home.mockRestore());
    const adapters = { claude: new ClaudeAdapter("", {}), codex: new CodexAdapter(), grok: new GrokAdapter(), antigravity: new AntigravityAdapter() };
    const expected = { claude: "--permission-mode manual", codex: "--sandbox workspace-write --ask-for-approval on-request", grok: "--sandbox workspace --permission-mode default", antigravity: "--mode auto" };
    for (const provider of ["claude", "codex", "grok", "antigravity"] as const) {
      const { delegation } = await send({ projectId: 2, provider, createNew: true });
      const launched = projectProfileLaunch(configOf(delegation.target_chat_id), root)!;
      expect(launched).toMatchObject({ sandbox: "workspace-write", approvalMode: "on-request", additionalWritePaths: [] });
      expect(adapters[provider].createLaunch(root, undefined, undefined, launched).args.join(" ")).toContain(expected[provider]);
    }
  });

  it("자기보다 권한이 넓은 채팅과 다른 컴퓨터에는 맡길 수 없고, 같거나 좁은 채팅에는 맡길 수 있다", async () => {
    const { database, send } = limited(writable);
    const target = (config: string | null) => database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 2").run(config);
    for (const wider of [null, profile({ sandbox: "danger-full-access" }, "operations"), profile({ sandbox: "workspace-write", approvalMode: "never" }), profile({ sandbox: "workspace-write", allowedTools: ["Bash"] }), profile({ sandbox: "workspace-write", additionalWritePaths: [os.homedir()] })]) {
      target(wider);
      await expect(send({ targetChatId: 2 })).rejects.toThrow("권한이 더 넓지 않은");
    }
    for (const narrower of [writable, profile({ sandbox: "read-only" }), profile({ sandbox: "workspace-write", disallowedTools: ["Bash"] })]) { target(narrower); await send({ targetChatId: 2 }); }
  });

  it("작업 폴더로 좁힌 채팅은 다른 프로젝트나 다른 폴더에서 쓰게 맡길 수 없다", async () => {
    for (const approvalMode of ["on-request", "never"]) {
      const { root, database, send, configOf } = limited(profile({ sandbox: "workspace-write", approvalMode }));
      const count = () => (database.prepare("SELECT COUNT(*) AS count FROM chats").get() as { count: number }).count;
      for (const provider of ["claude", "codex", "grok", "antigravity"]) await expect(send({ projectId: 2, provider, createNew: true })).rejects.toThrow("다른 프로젝트에");
      expect(count()).toBe(2);
      database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 2").run(profile({ sandbox: "workspace-write", approvalMode }));
      await expect(send({ targetChatId: 2 })).rejects.toThrow("권한이 더 넓지 않은");
      // 같은 프로젝트라도 부모가 전용 폴더를 쓰면 자식도 그 폴더에서 연다.
      const own = path.join(root, "own"); fs.mkdirSync(own); database.prepare("UPDATE chats SET worktree_path = ?, git_branch = 'b' WHERE id = 1").run(own);
      const { delegation } = await send({ projectId: 1, provider: "codex", createNew: true });
      expect(database.prepare("SELECT worktree_path, git_branch FROM chats WHERE id = ?").get(delegation.target_chat_id)).toEqual({ worktree_path: own, git_branch: "b" });
      expect(configOf(delegation.target_chat_id)).toContain("workspace-write");
      await send({ targetChatId: delegation.target_chat_id });
      database.prepare("UPDATE chats SET worktree_path = NULL WHERE id = ?").run(delegation.target_chat_id);
      await expect(send({ targetChatId: delegation.target_chat_id })).rejects.toThrow("권한이 더 넓지 않은");
    }
  });

  it("추가 쓰기 경로는 글자가 아니라 실제 폴더로 견준다", async () => {
    const { root, database, send } = limited(profile({ sandbox: "workspace-write", additionalWritePaths: ["../x"] }));
    fs.mkdirSync(path.join(root, "x")); fs.mkdirSync(path.join(root, "p1", "deep", "in"), { recursive: true }); fs.mkdirSync(path.join(root, "p1", "deep", "x"));
    const child = Number(database.prepare("INSERT INTO chats(project_id, provider, tmux_name, status, title, worktree_path, preset_config_json) VALUES (2, 'codex', 'c9', 'running', 't', ?, ?)")
      .run(path.join(root, "x"), profile({ sandbox: "workspace-write", additionalWritePaths: ["../p2"] })).lastInsertRowid);
    await expect(send({ targetChatId: child })).rejects.toThrow("권한이 더 넓지 않은");
    database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = ?").run(profile({ sandbox: "workspace-write", additionalWritePaths: ["../p1/deep"] }), child);
    await send({ targetChatId: child });
  });

  it.each(["삭제 대기", "삭제됨", "숨김"])("부모 채팅이 %s이어도 제한 없는 자식을 만들지 못한다", async (state) => {
    const { bridge, database, callers, socketPath, sendPrompt } = limited(profile({ sandbox: "read-only" }));
    const caller = callers.environment(1)[CHAT_REF_ENV]; await bridge.start(); cleanups.push(() => bridge.close());
    if (state === "삭제 대기") database.prepare("UPDATE chats SET delete_requested_at = CURRENT_TIMESTAMP WHERE id = 1").run();
    if (state === "숨김") database.prepare("UPDATE chats SET history_file = '/없는/기록.jsonl' WHERE id = 1").run();
    const requests = [{ targetChatId: 2, prompt: "해줘" }, { projectId: 2, provider: "codex", createNew: true, prompt: "해줘" }];
    for (const params of requests) {
      const reply = state === "삭제됨" ? await bridge.execute({ method: "delegation.send", params: { ...params, sourceChatId: null } }).then(() => ({ ok: true }), (error: Error) => ({ ok: false, error: error.message }))
        : await request(socketPath, { method: "delegation.send", caller, params });
      if (state === "숨김" && params.createNew) expect(reply).toMatchObject({ ok: true }); else expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/삭제|권한 설정/) });
    }
    expect(database.prepare("SELECT COUNT(*) AS count FROM chats WHERE id > 2 AND (preset_config_json IS NULL OR preset_config_json NOT LIKE '%read-only%')").get()).toEqual({ count: 0 });
    expect(sendPrompt.mock.calls.filter(([id]) => id === 2)).toEqual([]);
  });

  it("전체 접근 채팅의 승인 방식도 이어지고, 전체 접근을 받지 않는 Claude에는 한 단계 좁혀 넘긴다", async () => {
    const { root, send, configOf } = limited(profile({ sandbox: "danger-full-access" }, "operations"));
    const sandboxOf = async (provider: string) => projectProfileLaunch(configOf((await send({ projectId: 2, provider, createNew: true })).delegation.target_chat_id), root);
    expect(await sandboxOf("codex")).toMatchObject({ sandbox: "danger-full-access", approvalMode: "on-request" });
    expect(await sandboxOf("claude")).toMatchObject({ sandbox: "workspace-write", approvalMode: "on-request" });
  });

  it("agy는 읽기 전용이나 작업 폴더 권한에서 승인을 끄지 않는다", async () => {
    const { AntigravityAdapter } = await import("../src/server/providers/antigravity");
    for (const sandbox of ["read-only", "workspace-write"]) {
      const launched = projectProfileLaunch(inheritedRestrictions(profile({ sandbox, approvalMode: "never" }), "antigravity"), "/")!;
      expect(launched.approvalMode).toBe("never");
      expect(new AntigravityAdapter().createLaunch("/", undefined, undefined, launched).args).not.toContain("--dangerously-skip-permissions");
    }
  });

  it("확인값과 번호를 모두 빼도 맡길 수 없고, 조회는 할 수 있다", async () => {
    const { bridge, socketPath, sendPrompt, database } = limited(profile({ sandbox: "read-only" }));
    await bridge.start(); cleanups.push(() => bridge.close());
    for (const method of ["delegation.send", "delegation.send_wait", "새로 생긴 요청"]) {
      for (const params of [{ targetChatId: 2, prompt: "해줘" }, { projectId: 2, provider: "codex", createNew: true, prompt: "해줘" }]) expect((await request(socketPath, { method, params })).error).toContain("확인할 수 없습니다");
    }
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(database.prepare("SELECT COUNT(*) AS count FROM chats").get()).toEqual({ count: 2 });
    for (const [method, params] of [["chats.list", { projectId: 2 }], ["context.get", { chatId: 2 }]] as const) expect(await request(socketPath, { method, params })).toMatchObject({ ok: true });
  });

  it("목록에서 뺀 프로젝트의 채팅은 번호로도 읽거나 다시 켤 수 없다", async () => {
    const { bridge, database, sendPrompt } = setup();
    database.prepare("UPDATE projects SET active = 0 WHERE id = 2").run();
    for (const [method, params] of [["context.get", { chatId: 2 }], ["context.snapshot", { chatId: 2 }], ["delegation.send", { sourceChatId: 1, targetChatId: 2, prompt: "해줘" }]] as const) {
      await expect(bridge.execute({ method, params })).rejects.toThrow("채팅을 찾을 수 없습니다");
    }
    expect(sendPrompt).not.toHaveBeenCalled();
  });
});

describe("부른 채팅 확인", () => {
  it("소켓에 다른 채팅 번호를 적어도 자기 채팅으로만 처리한다", async () => {
    const { bridge, callers, socketPath, sharedMemory } = setup();
    const caller = callers.environment(1)[CHAT_REF_ENV];
    callers.environment(2);
    await bridge.start();
    cleanups.push(() => bridge.close());
    expect(await request(socketPath, { method: "memory.save", caller, params: { text: "첫째 규칙", sourceChatId: 2 } })).toMatchObject({ ok: true });
    expect(sharedMemory.render(1)).toContain("첫째 규칙");
    expect(sharedMemory.render(2)).toBe("");
    // 값이 없거나, 지어냈거나, 번호만 바꾼 요청은 거절한다.
    for (const forged of [undefined, "2.abc", caller.replace("1.", "2.")]) {
      expect(await request(socketPath, { method: "memory.save", caller: forged, params: { text: "가짜", sourceChatId: 2 } })).toMatchObject({ ok: false });
      expect(await request(socketPath, { method: "delegation.send", caller: forged, params: { sourceChatId: 2, targetChatId: 1, prompt: "가짜" } })).toMatchObject({ ok: false });
    }
    // 번호를 빼서 소유자 확인을 건너뛸 수 없다.
    for (const method of ["delegation.answer", "discussion.cancel", "orchestration.update", "orchestration.status", "memory.list"]) {
      expect((await request(socketPath, { method, params: {} })).error).toContain("확인할 수 없습니다");
    }
    expect(await request(socketPath, { method: "projects.list" })).toMatchObject({ ok: true });
  });

  it("훅은 자기 채팅으로만 받고, 공용 토큰은 새 값 없이 아직 떠 있는 예전 채팅에만 통한다", () => {
    const { root, database } = setup();
    fs.writeFileSync(path.join(root, "hook-token"), "공용\n"); fs.writeFileSync(path.join(root, "claude-web-settings.json"), "{}");
    const callers = new ChatCallerRegistry(database, root);
    const ref = callers.environment(1)[CHAT_REF_ENV];
    expect(callers.fromHook(ref, undefined, 2)).toBe(1);
    expect(callers.fromHook("2.x", "Bearer 공용", 2)).toBeNull();
    expect(callers.fromHook(undefined, "Bearer 공용", 1)).toBeNull();
    expect(callers.fromHook(undefined, "Bearer 공용", 2)).toBe(2);
    expect(callers.fromHook(undefined, "Bearer 다름", 2)).toBeNull();
    expect(callers.identify(undefined, "delegation.send", { sourceChatId: 2 })).toEqual({ sourceChatId: 2 });
    // 멈춘 채팅의 번호로는 예전 방식도 통하지 않는다.
    database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 2").run();
    expect(callers.fromHook(undefined, "Bearer 공용", 2)).toBeNull();
    expect(() => callers.identify(undefined, "delegation.send", { sourceChatId: 2 })).toThrow("확인할 수 없습니다");
    // 예전 채팅이 하나도 없으면 다음에 켤 때 공용 토큰 파일을 지운다.
    const later = new ChatCallerRegistry(database, root);
    expect(["hook-token", "claude-web-settings.json"].filter((name) => fs.existsSync(path.join(root, name)))).toEqual([]);
    database.prepare("UPDATE chats SET status = 'running' WHERE id = 2").run();
    for (const token of ["공용", "null", ""]) expect(later.fromHook(undefined, `Bearer ${token}`, 2)).toBeNull();
    expect(later.fromHook(ref, undefined, null)).toBe(1);
  });

  it("켤 때마다 값이 바뀌고, 데이터 폴더와 DB에는 값을 만들 수 있는 것이 남지 않는다", () => {
    const { root, database, callers } = setup();
    const first = callers.environment(1)[CHAT_REF_ENV]; const second = callers.environment(1)[CHAT_REF_ENV];
    expect(callers.verify(first)).toBeNull(); expect(callers.verify(second)).toBe(1);
    expect(callers.verify(second.replace("1.", "2."))).toBeNull();
    const stored = (database.prepare("SELECT caller_ref_hash AS hash FROM chats WHERE id = 1").get() as { hash: string }).hash;
    expect(callers.verify(stored)).toBeNull(); expect(callers.verify(`1.${stored}`)).toBeNull(); expect(second).not.toContain(stored);
    expect(fs.readdirSync(root).filter((name) => /secret|token/.test(name))).toEqual([]);
  });

  it("Codex에는 WAM MCP가 등록된 설정일 때만 환경변수 이름을 넘긴다", () => {
    const { root } = setup();
    expect(chatCallerArgs("codex", { CODEX_HOME: root })).toEqual([]);
    fs.writeFileSync(path.join(root, "config.toml"), "[mcp_servers.other]\ncommand = \"x\"\n");
    expect(chatCallerArgs("codex", { CODEX_HOME: root })).toEqual([]);
    fs.appendFileSync(path.join(root, "config.toml"), "[mcp_servers.web-agent-manager]\ncommand = \"x\"\n");
    expect(chatCallerArgs("codex", { CODEX_HOME: root })[1]).toContain(CHAT_REF_ENV);
    expect(chatCallerArgs("claude", { CODEX_HOME: root })).toEqual([]);
  });
});
