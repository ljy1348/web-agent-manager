import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { ChatShellService, hidesInput, leavesUnsentText, serverOnlyVariables, userShell } from "../src/server/services/chat-shells";
import { setTerminalBackend } from "../src/server/services/direct-terminal";
import { maskSecrets } from "../src/server/services/shared-memory";
import type { ShellState } from "../src/shared/shells";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

describe("채팅 옆 터미널의 판단(#313)", () => {
  it("비밀번호를 기다리는 단말과 셸이 직접 그리는 단말을 구분한다", () => {
    expect(hidesInput("lflags: icanon isig iexten -echo echoe")).toBe(true);
    expect(hidesInput("isig -icanon iexten -echo echoe")).toBe(false);
    expect(hidesInput("isig icanon iexten echo echoe -echonl")).toBe(false);
  });

  it("쓰다 만 글이 남았는지 안다", () => {
    expect(leavesUnsentText("rm -rf ", false)).toBe(true);
    expect(leavesUnsentText("\r", true)).toBe(false);
    expect(leavesUnsentText("\x03", true)).toBe(false);
    expect(leavesUnsentText("ls\rpw", false)).toBe(true);
    expect(leavesUnsentText("\x1b[A", false)).toBe(false);
    expect(leavesUnsentText("\x7f", true)).toBe(true);
  });

  it("알아볼 수 있는 비밀값만 가린다", () => {
    const token = `ghp_${"a1".repeat(18)}`;
    const masked = maskSecrets(`빌드 성공 12개\nGITHUB=${token}\npostgres://app:s3cret@db/x\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n끝`);
    expect(masked).not.toContain(token);
    expect(masked).not.toContain("s3cret");
    expect(masked).not.toContain("abc");
    expect(masked).toContain("빌드 성공 12개");
    expect(masked).toContain("끝");
  });

  it("WAM 서버용 환경변수만 뺀다", () => {
    expect(serverOnlyVariables(["PATH", "WEB_AGENT_MANAGER_ONE_TIME_CODE_SECRET", "NODE_ENV", "NODE_OPTIONS", "SLACK_BOT_TOKEN", "NODE_ENV"])).toEqual(["WEB_AGENT_MANAGER_ONE_TIME_CODE_SECRET", "NODE_ENV", "SLACK_BOT_TOKEN"]);
  });

  it("쓸 수 없는 로그인 셸은 건너뛴다", () => {
    if (process.platform === "win32") return;
    expect(userShell("linux", { SHELL: "/usr/sbin/nologin" }).command).not.toContain("nologin");
  });
});

describe.skipIf(!hasTmux)("채팅 옆 터미널(#313)", () => {
  let root = ""; let database: AppDatabase; let service: ChatShellService;
  const states: ShellState[] = []; let output = "";
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR, SHELL: process.env.SHELL };
  const until = async (check: () => unknown): Promise<void> => { await vi.waitFor(() => { if (!check()) throw new Error("아직"); }, { timeout: 8_000, interval: 50 }); };
  const create = (): ChatShellService => new ChatShellService({ database, capacity: () => ({ cpuCores: 1 }), transport: { shellOutput: (_id, payload) => { output += payload.data; }, shellState: (state) => { states.push(state); } } });
  const content = (chatId = 1): string => String(service.agentRead(chatId, {}).content);
  // 화면을 열고 사용자처럼 입력한 뒤 결과를 기다린다.
  const type = async (id: string, text: string, expected: string): Promise<void> => {
    output = "";
    service.view(id, 100, 20);
    await until(() => output.length > 0);
    service.input(id, text);
    await until(() => content().includes(expected));
    (service as any).live.get(id).lastUserInputAt = 0;
  };

  beforeAll(() => {
    // TMUX가 남아 있으면 TMUX_TMPDIR를 무시하고 지금 쓰는 tmux에 붙는다. 둘 다 바꾼 뒤 빈 서버인지 확인한다.
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-shells-"));
    delete process.env.TMUX; process.env.TMUX_TMPDIR = root; process.env.SHELL = "/bin/sh";
    if (spawnSync("tmux", ["list-sessions"], { stdio: "ignore" }).status === 0) throw new Error("시험용 tmux가 분리되지 않았습니다.");
    fs.mkdirSync(path.join(root, "work"));
    database = openDatabase({ dataDir: root } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'a', ?), (2, 'b', ?)").run(path.join(root, "work"), root);
    database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name) VALUES (1, 1, 'claude', 'a', 't1'), (2, 2, 'codex', 'b', 't2'), (3, 1, 'grok', 'c', 't3')");
  });
  beforeEach(() => { service = create(); states.length = 0; output = ""; });
  // 시험이 연 터미널만 이름으로 닫는다. 세션이 모두 없어지면 시험용 tmux는 스스로 끝난다.
  afterEach(() => { for (const chatId of [1, 2]) for (const shell of service.state(chatId).shells) service.close(chatId, shell.id, 1); service.shutdown(); });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    database.close(); fs.rmSync(root, { recursive: true, force: true });
  });

  it("사용자가 실행한 결과를 같은 프로젝트의 에이전트가 읽고, 다른 프로젝트에는 보이지 않는다", async () => {
    const { shells } = service.create(1, 1);
    expect(shells).toMatchObject([{ number: 1, cwd: path.join(root, "work"), direct: false }]);
    await type(shells[0].id, "echo $((40+2))-ok\r", "42-ok");
    await until(() => output.includes("42-ok"));
    expect(service.agentRead(3, {})).toMatchObject({ terminal: 1, content: expect.stringContaining("42-ok"), terminals: [{ terminal: 1, command: "" }] });
    expect(service.agentRead(2, {})).toMatchObject({ terminals: [] });
    expect(() => service.agentRead(1, { terminal: 9 })).toThrow("열린 터미널: 1");
  }, 20_000);

  it("화면을 닫거나 서버를 다시 켜도 명령이 이어지고, 직접 끝내면 목록에서 빠진다", async () => {
    const { id } = service.create(1, 1).shells[0];
    await type(id, "sleep 60\r", "sleep 60");
    service.unview(id);
    service.shutdown();
    service = create();
    await until(() => service.state(1).shells[0]?.command === "sleep");
    output = "";
    service.view(id, 100, 20);
    await until(() => output.includes("sleep 60"));
    service.input(id, "\x03");
    service.input(id, "exit\r");
    await until(() => states.at(-1)?.shells.length === 0);
    expect(database.prepare("SELECT COUNT(*) AS count FROM project_shells").get()).toEqual({ count: 0 });
  }, 20_000);

  it("에이전트의 입력은 허용을 받아야 하고, 계속 허용은 그 채팅에만 적용된다", async () => {
    service.create(1, 1);
    const denied = service.agentWrite(1, { text: "echo no" });
    await until(() => states.at(-1)?.approval);
    expect(states.at(-1)!.approval).toMatchObject({ chatId: 1, number: 1, input: "echo no ⏎" });
    expect(() => service.decide(3, states.at(-1)!.approval!.id, "once", 1)).toThrow("다른 채팅의 승인 요청");
    service.decide(1, states.at(-1)!.approval!.id, "deny", 1);
    expect(await denied).toMatchObject({ status: "denied" });
    expect(content()).not.toContain("echo no");

    const allowed = service.agentWrite(1, { text: "echo $((1+1))-yes" });
    await until(() => states.at(-1)?.approval);
    service.decide(1, states.at(-1)!.approval!.id, "always", 1);
    expect(await allowed).toMatchObject({ content: expect.stringContaining("2-yes") });
    expect(await service.agentWrite(1, { text: "echo $((2+1))-again" })).toMatchObject({ content: expect.stringContaining("3-again") });
    const other = service.agentWrite(3, { key: "Ctrl+C" });
    await until(() => states.at(-1)?.approval?.chatId === 3);
    service.decide(3, states.at(-1)!.approval!.id, "deny", 1);
    await other;
    for (const text of ["ls\nrm x", "ls\u202e", "  "]) await expect(service.agentWrite(1, { text })).rejects.toThrow("한 줄만");
  }, 30_000);

  it("비밀번호를 기다리거나 사용자가 쓰다 만 글이 있으면 입력하지 않는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    (service as any).allowed.add(`1 ${id}`);
    await type(id, "stty -echo; echo rea''dy; read x; stty echo\r", "ready");
    await until(() => (service as any).asksPassword((service as any).row(id)));
    await expect(service.agentWrite(1, { text: "ls" })).rejects.toThrow("비밀번호를 기다리고");
    await type(id, "x\r", "ready");
    await until(() => !(service as any).asksPassword((service as any).row(id)));
    await type(id, "rm -rf ", "rm -rf");
    await expect(service.agentWrite(1, { text: "build" })).rejects.toThrow("쓰다 만 글");
    service.input(id, "\x03");
    await expect(service.agentWrite(1, { text: "ls" })).rejects.toThrow("직접 쓰고 있습니다");
  }, 30_000);

  it("승인을 기다리는 사이 사용자가 터미널을 쓰면 실행하지 않는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    service.view(id, 100, 20);
    const writing = service.agentWrite(1, { text: "echo late" }).catch((error: Error) => error.message);
    await until(() => states.at(-1)?.approval);
    service.input(id, "\r");
    service.decide(1, states.at(-1)!.approval!.id, "once", 1);
    expect(await writing).toContain("사용자가 터미널을 직접 썼습니다");
  }, 20_000);

  it("tmux가 없는 컴퓨터에서도 열고 읽고 승인받아 입력하며, 서버를 끄면 함께 끝난다", async () => {
    setTerminalBackend("direct");
    try {
      const { shells } = service.create(1, 1);
      expect(shells).toMatchObject([{ number: 1, command: null, direct: true }]);
      await type(shells[0].id, "echo $((40+2))-ok\r", "42-ok");
      service.unview(shells[0].id); output = "";
      service.view(shells[0].id, 90, 25);
      expect(output).toContain("42-ok");
      const writing = service.agentWrite(1, { text: "echo $((1+1))-yes" });
      await until(() => states.at(-1)?.approval);
      service.decide(1, states.at(-1)!.approval!.id, "once", 1);
      expect(await writing).toMatchObject({ content: expect.stringContaining("2-yes") });
      service.shutdown();
      service = create();
      expect(service.state(1).shells).toEqual([]);
      service.sweep();
      expect(database.prepare("SELECT COUNT(*) AS count FROM project_shells").get()).toEqual({ count: 0 });
    } finally { setTerminalBackend("tmux"); }
  }, 20_000);

  it("지운 프로젝트의 터미널을 끝내고, 한도를 넘겨 열지 않는다", () => {
    for (let index = 0; index < 4; index += 1) service.create(2, 1);
    expect(service.state(2).shells.map((shell) => shell.number)).toEqual([1, 2, 3, 4]);
    expect(() => service.create(1, 1)).toThrow("4개입니다");
    database.exec("UPDATE project_shells SET project_id = 99");
    service.sweep();
    expect(database.prepare("SELECT COUNT(*) AS count FROM project_shells").get()).toEqual({ count: 0 });
    expect(spawnSync("tmux", ["list-sessions"], { encoding: "utf8" }).stdout).not.toContain("wam_shell_");
  }, 20_000);
});
