import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthUser } from "../src/shared/types";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import type { ProviderAdapter } from "../src/server/providers/provider";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { containsSecret, MAX_MEMORY_BYTES, ORCHESTRATION_RULE, sharedMemoryHookOutput, SharedMemoryService } from "../src/server/services/shared-memory";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const user = { id: 1, username: "admin", role: "admin" } as AuthUser;

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-memory-"));
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
  cleanups.push(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'a', ?), (2, 'b', '/b')").run(root);
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'claude', 't1', 'running', '하나'), (2, 2, 'codex', 't2', 'running', '둘')").run();
  return { root, database, memory: new SharedMemoryService(database, root) };
}

describe("공용 기억 (#165)", () => {
  it("모든 프로젝트 규칙과 자기 프로젝트 규칙만 넘기고, 고치고 지운 것이 바로 반영된다", () => {
    const { memory } = setup();
    expect(memory.render(1)).toBe("");
    const all = memory.add({ text: "커밋은 한국어로 쓴다", scope: "all" }, null, user);
    memory.add({ text: "포트 3000을 쓴다", scope: "project" }, 1, user);
    memory.add({ text: "포트 4000을 쓴다", scope: "project" }, 2, user);
    expect(memory.render(1)).toContain("커밋은 한국어로 쓴다");
    expect(memory.render(1)).toContain("포트 3000");
    expect(memory.render(1)).not.toContain("포트 4000");
    memory.update(all.id, { text: "커밋은 영어로 쓴다" }, 1, user);
    expect(memory.render(2)).toContain("영어로");
    memory.remove(all.id, user);
    expect(memory.render(2)).not.toContain("커밋");
    expect(() => memory.remove(all.id, user)).toThrow("찾을 수 없습니다");
  });

  it("에이전트가 저장한 프로젝트 규칙은 표시해서 쓰고, 모든 프로젝트 규칙은 사용자가 확인한 뒤에 쓴다", () => {
    const { memory } = setup();
    const chat = { id: 1, project_id: 1 };
    const own = memory.remember({ text: "배포 전에 묻는다" }, chat);
    expect(own.memory).toMatchObject({ scope: "project", source: "agent", chatId: 1, active: true });
    expect(memory.render(1)).toContain("배포 전에 묻는다 (에이전트가 저장)");
    const wide = memory.remember({ text: "어디서나 이렇게 한다", scope: "all" }, chat);
    expect(wide.memory.active).toBe(false);
    expect(wide.notice).toContain("사용자가");
    for (const id of [1, 2]) expect(memory.render(id)).not.toContain("어디서나");
    // 같은 글을 다시 저장해도 늘어나지 않고, 확인 전 상태를 에이전트가 풀지 못한다.
    expect(memory.remember({ text: "어디서나 이렇게 한다", scope: "all" }, chat).memory).toMatchObject({ id: wide.memory.id, active: false });
    memory.update(wide.memory.id, { active: true }, 1, user);
    expect(memory.render(2)).toContain("어디서나");
  });

  it("비밀값이 든 글은 거절하고, 비밀값을 다루는 규칙은 받는다", () => {
    const { memory } = setup();
    const token = ["gh", "p_", "a1b2c3d4e5f6g7h8"].join("");
    for (const text of [`토큰 ${token}`, "비밀번호는 hunter2x!", "DB_PASSWORD=s3cretvalue", "postgres://app:pw1234@db/shop", "API 키: abcd1234efgh"]) expect(containsSecret(text), text).toBe(true);
    for (const text of ["토큰은 로그에 남기지 않는다", "비밀번호는 환경변수 DB_PASSWORD로만 읽는다", "API 키: 사용자가 직접 넣는다", "password 필드는 응답에서 뺀다", "https://example.com/docs 를 따른다"]) expect(containsSecret(text), text).toBe(false);
    expect(() => memory.add({ text: `토큰 ${token}`, scope: "all" }, null, user)).toThrow("저장하지 않았습니다");
    expect(memory.list(1)).toHaveLength(0);
  });

  it("tmux 명령 한도를 넘지 않게 전체 크기를 제한하고, 모든 프로젝트 규칙은 가장 꽉 찬 프로젝트에 맞춘다", () => {
    const { memory } = setup();
    const long = "가".repeat(1_000);
    for (let index = 0; index < 3; index += 1) memory.add({ text: `${index}${long.slice(1)}`, scope: "project" }, 1, user);
    expect(() => memory.add({ text: long, scope: "project" }, 1, user)).toThrow("가득 찼습니다");
    expect(() => memory.add({ text: long, scope: "all" }, 2, user)).toThrow("가득 찼습니다");
    expect(() => memory.add({ text: `${long}가`, scope: "all" }, 2, user)).toThrow("1,000자까지");
    memory.add({ text: long, scope: "project" }, 2, user);
    expect(Buffer.byteLength(memory.launchArgs("grok", 1, 1)[1])).toBeLessThan(MAX_MEMORY_BYTES + 1_000);
  });

  it("공급자마다 확인한 방법으로 넘기고 agy 규칙 파일은 비면 지운다", () => {
    const { memory, root } = setup();
    for (const provider of ["claude", "codex", "grok", "antigravity"] as const) expect(memory.launchArgs(provider, 1, 1)).toEqual([]);
    const saved = memory.add({ text: "규칙", scope: "project" }, 1, user);
    expect(memory.launchArgs("claude", 1, 1)).toEqual([]);
    expect(memory.launchArgs("grok", 1, 1)).toEqual(["--rules", memory.render(1)]);
    const dir = path.join(root, "shared-memory", "1");
    expect(memory.launchArgs("antigravity", 1, 1)).toEqual(["--add-dir", dir]);
    expect(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toContain("- 규칙");
    memory.remove(saved.id, user);
    expect(memory.launchArgs("antigravity", 1, 1)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(false);
  });

  it("시작 훅에만 내용을 돌려주고, 모두 지운 뒤 이어서 연 대화에는 비었다고 알린다", () => {
    const { memory } = setup();
    const start = (source: string) => sharedMemoryHookOutput(memory, "claude", 1, { hook_event_name: "SessionStart", source });
    expect(start("resume")).toEqual({});
    const saved = memory.add({ text: "규칙", scope: "all" }, null, user);
    for (const source of ["startup", "resume", "clear", "compact"]) expect(start(source)).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: memory.render(1) } });
    expect(sharedMemoryHookOutput(memory, "claude", 1, { hook_event_name: "Stop" })).toEqual({});
    expect(sharedMemoryHookOutput(memory, "grok", 1, { hook_event_name: "SessionStart" })).toEqual({});
    expect(sharedMemoryHookOutput(memory, "codex", null, { hook_event_name: "SessionStart" })).toEqual({});
    memory.remove(saved.id, user);
    expect(start("startup")).toEqual({});
    expect(JSON.stringify(start("resume"))).toContain("저장된 규칙이 없습니다");
  });

  // #417: 켰다는 안내를 한 번만 보내서, 대화를 요약하면 사라져 켜져 있어도 쓰지 않았다.
  it("오케스트레이션을 켠 채팅에는 대화를 요약한 뒤에도 네 공급자 모두에 쓰는 법을 알린다", () => {
    const { memory, database, root } = setup();
    const start = (source: string) => JSON.stringify(sharedMemoryHookOutput(memory, "claude", 1, { hook_event_name: "SessionStart", source }));
    expect(start("compact")).toBe("{}");
    database.prepare("UPDATE chats SET orchestration_enabled = 1 WHERE id = 1").run();
    for (const source of ["startup", "resume", "compact"]) expect(start(source)).toContain("web_agent_manager_start_orchestration");
    expect(start("compact")).toContain("하위 에이전트(Agent, Task 등)를 대신 쓰지 마세요");
    expect(memory.sessionContext(2, "compact")).toBe("");
    expect(memory.launchArgs("grok", 1, 1)).toEqual(["--rules", ORCHESTRATION_RULE]);
    const dir = path.join(root, "shared-memory", "chat-1");
    expect(memory.launchArgs("antigravity", 1, 1)).toEqual(["--add-dir", dir]);
    expect(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toContain("web_agent_manager_start_orchestration");
    // 같은 프로젝트의 다른 채팅에는 넘기지 않고, 끄면 지운다.
    expect(memory.launchArgs("antigravity", 1, 9)).toEqual([]);
    database.prepare("UPDATE chats SET orchestration_enabled = 0 WHERE id = 1").run();
    expect(memory.launchArgs("antigravity", 1, 1)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(false);
  });

  it("에이전트 도구는 WAM 채팅의 프로젝트에만 저장한다", async () => {
    const { memory, database, root } = setup();
    const bridge = new AgentBridge({ database, sharedMemory: memory, adapters: [{ id: "claude", displayLabel: "Claude" }] as unknown as ProviderAdapter[], historyCache: {} as never, sessions: {} as never, socketPath: path.join(root, "a.sock") });
    await bridge.execute({ method: "memory.save", params: { text: "둘째 프로젝트 규칙", sourceChatId: 2, projectId: 1 } });
    expect(memory.render(2)).toContain("둘째 프로젝트 규칙");
    expect(memory.render(1)).toBe("");
    expect(await bridge.execute({ method: "memory.list", params: { sourceChatId: 1 } })).toEqual({ memories: [] });
    await expect(Promise.resolve().then(() => bridge.execute({ method: "memory.save", params: { text: "누구지" } }))).rejects.toThrow("WAM 채팅에서만");
  });

  it("훅 다리는 서버가 준 공용 기억만 CLI에 넘기고, 실패해도 CLI를 막지 않는다", async () => {
    let reply: { status: number; body: string } = { status: 200, body: "{}" };
    const server = http.createServer((_request, response) => { response.writeHead(reply.status, { "Content-Type": "application/json" }); response.end(reply.body); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
    const run = (): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", "scripts/hook-event-bridge.ts", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`], { env: { ...process.env, WEB_AGENT_MANAGER_HOOK_TOKEN: "t", WEB_AGENT_MANAGER_CHAT_ID: "1" } });
      let out = ""; child.stdout.on("data", (data) => { out += String(data); }); child.on("close", (code) => resolve({ code, out })); child.stdin.end("{}");
    });
    expect(await run()).toEqual({ code: 0, out: "" });
    const output = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "규칙" } };
    reply = { status: 200, body: JSON.stringify({ ...output, decision: "block" }) };
    expect(JSON.parse((await run()).out)).toEqual(output);
    reply = { status: 500, body: "오류" };
    expect(await run()).toEqual({ code: 0, out: "" });
  }, 30_000);
});
