import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { ChatGrants } from "../src/server/services/chat-grants";
import { ChatShellService, hidesInput, leavesUnsentText, userShell } from "../src/server/services/chat-shells";
import { setTerminalBackend } from "../src/server/services/direct-terminal";
import { maskSecrets } from "../src/server/services/shared-memory";
import type { ShellState } from "../src/shared/shells";
import { lateAnswerKit } from "./late-answer-kit";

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
    expect(leavesUnsentText("\x15", true)).toBe(true);
    expect(leavesUnsentText("ls\rpw", false)).toBe(true);
    expect(leavesUnsentText("\x1b[C", false)).toBe(false);
    // 지난 명령 불러오기, 자동 완성, 줄바꿈으로 끝난 붙여넣기 뒤에는 글이 남을 수 있다.
    for (const data of ["\x1b[A", "\x1bOA", "\t", "\x12", "\x1b[200~ls\r\x1b[201~"]) expect(leavesUnsentText(data, false)).toBe(true);
    expect(leavesUnsentText("\x1b[A\r", true)).toBe(false);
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

  it("쓸 수 없는 로그인 셸은 건너뛴다", () => {
    if (process.platform === "win32") return;
    expect(userShell("linux", { SHELL: "/usr/sbin/nologin" }).command).not.toContain("nologin");
  });
});

describe.skipIf(!hasTmux)("채팅 옆 터미널(#313)", () => {
  let root = ""; let database: AppDatabase; let service: ChatShellService;
  const states: ShellState[] = []; let output = ""; let backlog = 0;
  // 화면 하나하나를 구분하는 열쇠
  const me = {}; const phone = {}; const seen = new Map<object, { data: string; cols: number }>();
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR, SHELL: process.env.SHELL };
  const until = async (check: () => unknown): Promise<void> => { await vi.waitFor(() => { if (!check()) throw new Error("아직"); }, { timeout: 8_000, interval: 50 }); };
  const create = (): ChatShellService => new ChatShellService({ database, capacity: () => ({ cpuCores: 1 }), transport: { shellOutput: (viewer, _id, payload) => { if (viewer === me) output += payload.data; seen.set(viewer, { data: (seen.get(viewer)?.data ?? "") + payload.data, cols: payload.cols }); return backlog; }, shellBacklog: () => backlog, shellState: (state) => { states.push(state); } } });
  const content = (chatId = 1): string => String(service.agentRead(chatId, {}).content);
  const request = (chatId: number, number = 1): any => [...(service as any).requests.values()].find((item: any) => item.chatId === chatId && item.number === number);
  // 화면을 열고 사용자처럼 입력한 뒤 결과를 기다린다.
  const type = async (id: string, text: string, expected: string): Promise<void> => {
    output = "";
    service.view(id, me, 100, 20);
    await until(() => output.length > 0);
    service.input(id, me, text);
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
  beforeEach(() => { service = create(); states.length = 0; output = ""; backlog = 0; seen.clear(); });
  // 시험이 연 터미널만 이름으로 닫는다. 세션이 모두 없어지면 시험용 tmux는 스스로 끝난다.
  afterEach(() => { for (const chatId of [1, 2, 3]) for (const shell of service.state(chatId).shells) service.close(chatId, shell.id, 1); service.shutdown(); });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    database.close(); fs.rmSync(root, { recursive: true, force: true });
  });

  it("사용자가 실행한 결과를 그 채팅의 에이전트가 읽고, 같은 프로젝트의 다른 채팅에는 보이지 않는다 (#332)", async () => {
    const { shells } = service.create(1, 1);
    expect(shells).toMatchObject([{ number: 1, direct: false }]);
    // 셸이 막 켜지는 순간에는 tmux 서버의 폴더가 잠깐 보인다.
    await until(() => service.state(1).shells[0].cwd === path.join(root, "work"));
    await type(shells[0].id, "echo $((40+2))-ok\r", "42-ok");
    await until(() => output.includes("42-ok"));
    expect(service.agentRead(1, {})).toMatchObject({ terminal: 1, content: expect.stringContaining("42-ok"), terminals: [{ terminal: 1, command: "" }] });
    expect(service.agentRead(3, {})).toMatchObject({ terminals: [] });
    expect(service.state(3)).toEqual({ chatId: 3, shells: [], approval: null });
    service.close(3, shells[0].id, 1);
    expect(service.state(1).shells).toHaveLength(1);
    expect(service.create(3, 1).shells).toMatchObject([{ number: 1 }]);
    expect(() => service.agentRead(1, { terminal: 9 })).toThrow("열린 터미널: 1");
  }, 20_000);

  it("화면을 닫거나 서버를 다시 켜도 명령이 이어지고, 직접 끝내면 목록에서 빠진다", async () => {
    const { id } = service.create(1, 1).shells[0];
    await type(id, "sleep 60\r", "sleep 60");
    service.unview(id, me);
    service.shutdown();
    service = create();
    await until(() => service.state(1).shells[0]?.command === "sleep");
    output = "";
    service.view(id, me, 100, 20);
    await until(() => output.includes("sleep 60"));
    service.input(id, me, "\x03");
    service.input(id, me, "exit\r");
    await until(() => states.at(-1)?.shells.length === 0);
    expect(database.prepare("SELECT COUNT(*) AS count FROM chat_shells").get()).toEqual({ count: 0 });
  }, 20_000);

  it("에이전트의 입력은 허용을 받아야 하고, 계속 허용은 그 터미널에만 적용된다", async () => {
    service.create(1, 1);
    const denied = service.agentWrite(1, { text: "echo no" });
    await until(() => states.at(-1)?.approval);
    expect(states.at(-1)!.approval).toMatchObject({ chatId: 1, number: 1, kind: "run", input: "echo no" });
    expect(() => service.decide(3, states.at(-1)!.approval!.id, "once", 1)).toThrow("이미 끝난 승인 요청");
    service.decide(1, states.at(-1)!.approval!.id, "deny", 1);
    expect(await denied).toMatchObject({ status: "denied" });
    expect(content()).not.toContain("echo no");

    const allowed = service.agentWrite(1, { text: "echo $((1+1))-yes" });
    await until(() => states.at(-1)?.approval);
    service.decide(1, states.at(-1)!.approval!.id, "always", 1);
    expect(await allowed).toMatchObject({ content: expect.stringContaining("2-yes") });
    expect(await service.agentWrite(1, { text: "echo $((2+1))-again" })).toMatchObject({ content: expect.stringContaining("3-again") });
    // 허용은 DB에 있어 서버를 다시 켜도 남는다. 터미널을 닫으면 함께 사라진다(#387).
    expect(new ChatGrants(database).list(1)).toEqual([{ kind: "shell", target: states.at(-1)!.shells[0].id, name: "1" }]);
    service.create(1, 1);
    const other = service.agentWrite(1, { terminal: 2, key: "Ctrl+C" });
    await until(() => states.at(-1)?.approval?.number === 2);
    service.decide(1, states.at(-1)!.approval!.id, "deny", 1);
    await other;
    for (const text of ["ls\nrm x", "ls\u202e", "  "]) await expect(service.agentWrite(1, { text })).rejects.toThrow("한 줄만");
  }, 30_000);

  it("비밀번호를 기다리거나 사용자가 쓰다 만 글이 있으면 입력하지 않는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    new ChatGrants(database).add(1, "shell", id);
    await type(id, "stty -echo; echo rea''dy; read x; stty echo\r", "ready");
    await until(() => (service as any).asksPassword((service as any).row(id)));
    await expect(service.agentWrite(1, { text: "ls" })).rejects.toThrow("비밀번호를 기다리고");
    await type(id, "x\r", "ready");
    await until(() => !(service as any).asksPassword((service as any).row(id)));
    await type(id, "rm -rf ", "rm -rf");
    await expect(service.agentWrite(1, { text: "build" })).rejects.toThrow("쓰다 만 글");
    service.input(id, me, "\x03");
    await expect(service.agentWrite(1, { text: "ls" })).rejects.toThrow("직접 쓰고 있습니다");
  }, 30_000);

  it("승인을 기다리는 사이 사용자가 터미널을 쓰면 실행하지 않는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    service.view(id, me, 100, 20);
    const writing = service.agentWrite(1, { text: "echo late" }).catch((error: Error) => error.message);
    await until(() => states.at(-1)?.approval);
    const asked = states.at(-1)!.approval!.id;
    service.input(id, me, "\r");
    expect(states.at(-1)!.approval).toBeNull();
    expect(() => service.decide(1, asked, "always", 1)).toThrow("이미 끝난");
    expect(await writing).toMatchObject({ status: "stopped" });
  }, 20_000);

  it("키와 글을 구별해 묻고, 프로그램이나 폴더가 바뀌었거나 오래된 승인은 넣지 않는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    const key = service.agentWrite(1, { key: "Enter" });
    expect(service.state(1).approval).toMatchObject({ kind: "key", input: "Enter" });
    // 결과를 기다리는 요청이 있으면 다른 요청이 그것을 밀어내지 않는다.
    expect(await service.agentWrite(1, { text: "Enter", enter: false })).toMatchObject({ status: "busy" });
    service.decide(1, service.state(1).approval!.id, "deny", 1);
    expect(await key).toMatchObject({ status: "denied" });

    const text = service.agentWrite(1, { text: "Enter", enter: false });
    const pending = request(1);
    expect(pending).toMatchObject({ kind: "text", state: "waiting" });
    pending.place = "[\"\",\"/elsewhere\"]";
    expect(() => service.decide(1, pending.id, "always", 1)).toThrow("폴더가 바뀌어");
    expect(await text).toMatchObject({ status: "stopped" });
    expect(new ChatGrants(database).list(1)).toEqual([]);

    const old = service.agentWrite(1, { text: "ls" });
    request(1).expiresAt = 0;
    service.sweep();
    expect(service.state(1).approval).toBeNull();
    expect(await old).toMatchObject({ status: "stopped" });
    expect((service as any).requests.size).toBe(0);
    expect(service.state(1).shells[0].id).toBe(id);
  }, 20_000);

  it("허용하면 도구가 기다리지 않아도 그 자리에서 한 번만 넣고, 다시 부르면 결과만 준다", async () => {
    service.create(1, 1);
    const run = { text: "echo run-$((7+1)) >> count.txt; wc -l < count.txt" };
    const count = (): number => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").length - 1 : 0;
    const file = path.join(root, "work", "count.txt");
    const gone = new AbortController();
    const asked = service.agentWrite(1, run, gone.signal);
    gone.abort();
    expect(await asked).toMatchObject({ status: "waiting_for_user" });
    service.decide(1, service.state(1).approval!.id, "always", 1);
    await until(() => count() === 1);
    // 확인용 명령을 먼저 보내든 같은 요청을 다시 보내든, 앞 요청이 이미 들어갔다는 것부터 알린다.
    const lost = new AbortController(); lost.abort();
    expect(await (service as any).deliver(request(1), 10, lost.signal)).toHaveProperty("content");
    expect(await service.agentWrite(1, { text: "pwd" })).toMatchObject({ status: "already_sent", message: expect.stringContaining("run-") });
    expect(count()).toBe(1);
    // 다른 요청은 한 번만 막고, 알린 뒤에도 원래 요청의 기록은 남는다.
    expect(await service.agentWrite(1, { text: "pwd" })).not.toHaveProperty("status");
    expect(await service.agentWrite(1, run)).toMatchObject({ status: "already_sent" });
    expect(count()).toBe(1);
    // 결과를 받은 뒤의 같은 요청은 새 요청이다.
    await service.agentWrite(1, run);
    expect(count()).toBe(2);
    expect((service as any).requests.size).toBe(0);
  }, 30_000);

  it("기다리는 사이 사용자가 다른 터미널을 쓰거나 그 터미널을 닫아도, 다시 부른 요청을 다른 터미널에 또 넣지 않는다", async () => {
    const file = path.join(root, "work", "other.txt");
    const run = { text: "echo x >> other.txt" };
    const [first, second] = service.create(1, 1).shells.concat(service.create(1, 1).shells[1]);
    new ChatGrants(database).add(1, "shell", second.id);
    // 터미널 1에서 허용받아 넣었지만 도구는 결과를 받지 못했다.
    const approve = async (): Promise<void> => {
      (service as any).lastUsed.set(1, first.id);
      const gone = new AbortController();
      const asked = service.agentWrite(1, run, gone.signal);
      gone.abort();
      expect(await asked).toMatchObject({ status: "waiting_for_user" });
      service.decide(1, service.state(1).approval!.id, "once", 1);
    };
    const lines = (): number => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").length - 1 : 0;
    await approve();
    (service as any).lastUsed.set(1, second.id);
    // 확인용 명령이 먼저 끼어들어도 마찬가지다.
    expect(await service.agentWrite(1, { text: "pwd" })).toMatchObject({ status: "already_sent", terminal: 1 });
    expect(await service.agentWrite(1, run)).toMatchObject({ status: "already_sent", terminal: 1 });
    expect(lines()).toBe(1);
    await approve();
    await until(() => lines() === 2);
    service.close(1, first.id, 1);
    expect(await service.agentWrite(1, run)).toMatchObject({ status: "closed" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(lines()).toBe(2);
    // 결과를 받은 뒤에는 새 요청으로 지금 쓰는 터미널에 넣는다.
    expect(await service.agentWrite(1, run)).toMatchObject({ terminal: 2 });
    expect(lines()).toBe(3);
  }, 30_000);

  it("동시에 온 같은 요청은 한 번만 넣고 둘 다 결과를 받는다", async () => {
    service.create(1, 1);
    const both = [service.agentWrite(1, { text: "echo $((2+3))-a" }), service.agentWrite(1, { text: "echo $((2+3))-a" })];
    service.decide(1, service.state(1).approval!.id, "once", 1);
    for (const result of await Promise.all(both)) expect(result).toMatchObject({ content: expect.stringContaining("5-a") });
    expect(content().match(/5-a/g)).toHaveLength(1);
  }, 20_000);

  it("터미널마다 따로 묻고, 하나를 허용해도 다른 터미널의 요청은 남는다", async () => {
    service.create(1, 1); service.create(1, 1);
    const first = service.agentWrite(1, { terminal: 1, text: "echo $((1+0))-one" });
    const second = service.agentWrite(1, { terminal: 2, text: "echo $((1+1))-two" });
    const card = service.state(1).approval!;
    expect(card).toMatchObject({ number: 1, chatId: 1 });
    service.decide(1, card.id, "once", 1);
    expect(service.state(1).approval).toMatchObject({ number: 2, chatId: 1 });
    service.decide(1, service.state(1).approval!.id, "once", 1);
    expect(await first).toMatchObject({ content: expect.stringContaining("1-one") });
    expect(await second).toMatchObject({ content: expect.stringContaining("2-two") });
  }, 30_000);

  it("허용했어도 넣지 못하면 사용자와 도구에 이유를 알리고 허용을 남기지 않는다", async () => {
    service.create(1, 1);
    const asked = service.agentWrite(1, { text: "ls" });
    // 답하는 사이 같은 프로그램이 비밀번호를 묻기 시작했다.
    (service as any).asksPassword = () => true;
    expect(() => service.decide(1, service.state(1).approval!.id, "always", 1)).toThrow("비밀번호");
    expect(await asked).toMatchObject({ status: "stopped", message: expect.stringContaining("비밀번호") });
    expect(new ChatGrants(database).list(1)).toEqual([]);
  }, 20_000);

  it("제때 답하지 않은 tmux를 끝난 터미널로 보지 않는다", () => {
    const { id } = service.create(1, 1).shells[0];
    const saved = process.env.PATH;
    // tmux를 부르지 못하면 제한 시간을 넘긴 때처럼 결과가 null이다.
    process.env.PATH = "/nonexistent";
    try { service.sweep(); } finally { process.env.PATH = saved; }
    expect(service.state(1).shells[0].id).toBe(id);
  }, 20_000);

  it("에이전트가 남긴 글은 그 채팅이 마무리하고, 서버를 다시 켠 뒤에는 줄을 비우기 전까지 넣지 않는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    const asked = service.agentWrite(1, { text: "echo $((5+5))-end", enter: false }); service.decide(1, service.state(1).approval!.id, "always", 1); await asked;
    await expect(service.agentWrite(1, { text: "ls" })).rejects.toThrow("Enter나 Ctrl+C를 먼저");
    expect(await service.agentWrite(1, { key: "Enter" })).toMatchObject({ content: expect.stringContaining("10-end") });
    await expect(service.agentWrite(1, { text: "ls" }, AbortSignal.abort())).rejects.toThrow("연결이 끊겨");
    // 서버를 다시 켜도 허용은 남는다(#387).
    service.shutdown(); service = create(); expect(new ChatGrants(database).list(1)).toEqual([{ kind: "shell", target: id, name: "1" }]);
    await expect(service.agentWrite(1, { text: "ls" })).rejects.toThrow("알 수 없습니다");
    await service.agentWrite(1, { key: "Ctrl+C" });
    expect(await service.agentWrite(1, { text: "echo $((6+6))-again" })).toMatchObject({ content: expect.stringContaining("12-again") });
  }, 30_000);

  it("휴대폰에서 함께 열어도 먼저 보던 화면이 끊기지 않고, 느린 화면은 멈췄다 잇는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    await type(id, "echo $((40+2))-ok\r", "42-ok");
    const client = (service as any).live.get(id).viewers.get(me).client;
    service.view(id, phone, 40, 20);
    await until(() => seen.get(phone)?.data.includes("42-ok"));
    expect((service as any).live.get(id).viewers.get(me).client).toBe(client);
    const width = (): string => spawnSync("tmux", ["display-message", "-p", "-t", (service as any).row(id).tmux_name, "#{window_width}"], { encoding: "utf8" }).stdout.trim();
    await until(() => width() === "40");
    service.unview(id, phone);
    await until(() => width() === "100");
    backlog = 2 * 1024 * 1024;
    service.input(id, me, "echo $((20+3))-slow\r");
    await until(() => (service as any).live.get(id).viewers.get(me).held);
    backlog = 0;
    await until(() => !(service as any).live.get(id).viewers.get(me).held && output.includes("23-slow"));
    // 연결만 끊기면 다시 붙어 입력이 사라지지 않는다.
    client.kill();
    await until(() => { const now = (service as any).live.get(id).viewers.get(me).client; return now && now !== client; });
    service.input(id, me, "echo $((30+4))-back\r");
    await until(() => output.includes("34-back"));
  }, 20_000);

  it("보던 화면이 길을 바꿔 다시 붙어도 위로 올려 보던 자리를 지키고, 닫았다 열면 최신 화면을 보여준다 (#331)", async () => {
    const { id } = service.create(1, 1).shells.at(-1)!;
    await type(id, "seq 1 200\r", "199");
    const name = (database.prepare("SELECT tmux_name AS name FROM chat_shells WHERE id = ?").get(id) as { name: string }).name;
    const scrolled = (): boolean => spawnSync("tmux", ["display-message", "-p", "-t", name, "#{pane_in_mode}"], { encoding: "utf8" }).stdout.trim() === "1";
    service.scroll(id, me, 50); expect(scrolled()).toBe(true);
    service.view(id, me, 100, 20); expect(scrolled()).toBe(true);
    service.unview(id, me); service.view(id, me, 100, 20);
    expect(scrolled()).toBe(false);
  });

  it("끝난 터미널의 번호를 다시 써도 앞 터미널의 허용이 남지 않는다", async () => {
    const { id } = service.create(1, 1).shells[0];
    new ChatGrants(database).add(1, "shell", id);
    spawnSync("tmux", ["kill-session", "-t", (service as any).row(id).tmux_name]);
    const { shells } = service.create(1, 1);
    expect(shells).toMatchObject([{ number: 1 }]);
    expect(shells[0].id).not.toBe(id);
    expect([new ChatGrants(database).find(1, "shell", id), (service as any).live.has(id)]).toEqual([null, false]);
    const asked = service.agentWrite(1, { text: "ls" }); service.decide(1, service.state(1).approval!.id, "deny", 1); expect(await asked).toMatchObject({ status: "denied" });
  }, 20_000);

  // AI가 답을 받지 못하고 돌아간 것처럼 기다리지 않고 끝낸다.
  const leave = async (run: Record<string, unknown>): Promise<string> => { vi.spyOn((service as any).approvals, "wait").mockResolvedValueOnce(undefined); expect(await service.agentWrite(1, run)).toMatchObject({ status: "waiting_for_user", message: expect.stringContaining("새 메시지") }); return service.state(1).approval!.id; };

  it("AI가 돌아간 뒤 허용하면 한 번만 넣고 채팅에 알리며, 넣을 수 없으면 까닭을 알려 다시 묻게 한다 (#449)", async () => {
    database.exec("UPDATE chats SET status = 'running' WHERE id = 1"); const kit = lateAnswerKit(database); (service as any).approvals.connect(kit.late);
    try {
      service.create(1, 1); const file = path.join(root, "work", "late.txt"); const lines = (): number => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").length - 1 : 0; const run = { text: "echo x >> late.txt" };
      const id = await leave(run); service.decide(1, id, "once", 1); await until(() => kit.sent.length === 1 && lines() === 1); expect(kit.sent[0]).toEqual({ chatId: 1, text: expect.stringContaining("이미 넣었습니다") });
      expect(() => service.decide(1, id, "once", 1)).toThrow("이미 끝난"); expect(await service.agentWrite(1, run)).toMatchObject({ status: "already_sent" }); expect(lines()).toBe(1);
      const moved = await leave(run); request(1).place = "[\"\",\"/elsewhere\"]"; expect(() => service.decide(1, moved, "once", 1)).toThrow("폴더가 바뀌어"); await until(() => kit.sent.length === 2); expect(kit.sent[1].text).toContain("넣지 않았습니다");
      // 알린 뒤에 다시 온 요청은 앞의 실패를 돌려주지 않고 새 카드로 묻는다.
      const asked = await leave(run); expect(asked).not.toBe(moved); expect(lines()).toBe(1);
      database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now() + 1_000); expect(() => service.decide(1, asked, "once", 1)).toThrow("다른 말을 해서"); expect(service.state(1).approval?.id).toBe(asked); expect(lines()).toBe(1);
    } finally { (service as any).approvals.close(); kit.close(); database.exec("DELETE FROM tool_requests; DELETE FROM chat_prompt_queue; UPDATE chats SET status = 'stopped', user_wrote_at = 0"); }
  }, 30_000);

  it("넣고 결과를 전하지 못한 채 서버가 다시 켜지면, 같은 입력을 또 넣기 전에 먼저 알린다 (#449)", async () => {
    const { id: shell } = service.create(1, 1).shells[0]; const file = path.join(root, "work", "restart.txt"); const lines = (): number => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").length - 1 : 0; const run = { text: "echo x >> restart.txt" };
    service.decide(1, await leave(run), "always", 1); await until(() => lines() === 1); service.shutdown(); service = create(); await until(() => service.state(1).shells.length === 1);
    expect(await service.agentWrite(1, run)).toMatchObject({ status: "unknown", message: expect.stringContaining("이미 실행되었을 수") }); expect(lines()).toBe(1);
    // 알고 다시 부른 것만 넣는다.
    output = ""; service.view(shell, me, 100, 20); await until(() => output.length > 0); service.input(shell, me, "\x03"); (service as any).live.get(shell).lastUserInputAt = 0; await service.agentWrite(1, run); await until(() => lines() === 2);
  }, 30_000);

  it("tmux가 없는 컴퓨터에서도 열고 읽고 승인받아 입력하며, 서버를 끄면 함께 끝난다", async () => {
    setTerminalBackend("direct");
    try {
      const { shells } = service.create(1, 1);
      expect(shells).toMatchObject([{ number: 1, command: null, direct: true }]);
      await type(shells[0].id, "echo $((40+2))-ok\r", "42-ok");
      service.unview(shells[0].id, me); output = "";
      service.view(shells[0].id, me, 90, 25);
      await until(() => output.includes("42-ok"));
      // 좁은 화면이 들어오면 함께 맞추고, 폭 때문에 나뉜 비밀값도 가린다.
      service.view(shells[0].id, phone, 30, 20);
      await until(() => seen.get(me)?.cols === 30 && seen.get(phone)?.cols === 30);
      service.input(shells[0].id, me, `echo ghp_${"a1".repeat(18)}\r`);
      await until(() => content().includes("[") && /echo/.test(content()));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(content()).not.toContain("a1a1a1");
      service.unview(shells[0].id, phone);
      // 지난 출력이 잘려도 지금 화면은 맞게 되돌린다.
      Object.assign((service as any).live.get(shells[0].id), { replay: "", cut: true });
      seen.delete(phone);
      service.view(shells[0].id, phone, 30, 20);
      await until(() => seen.get(phone)?.data.includes("42-ok"));
      service.unview(shells[0].id, phone);
      expect(seen.get(me)!.cols).toBe(90);
      (service as any).live.get(shells[0].id).lastUserInputAt = 0;
      const writing = service.agentWrite(1, { text: "echo $((1+1))-yes" });
      await until(() => states.at(-1)?.approval);
      service.decide(1, states.at(-1)!.approval!.id, "once", 1);
      expect(await writing).toMatchObject({ content: expect.stringContaining("2-yes") });
      service.shutdown();
      service = create();
      expect(service.state(1).shells).toEqual([]);
      service.sweep();
      expect(database.prepare("SELECT COUNT(*) AS count FROM chat_shells").get()).toEqual({ count: 0 });
    } finally { setTerminalBackend("tmux"); }
  }, 20_000);

  it("지운 채팅의 터미널을 끝내고, 한도를 넘겨 열지 않는다", () => {
    for (let index = 0; index < 4; index += 1) service.create(2, 1);
    expect(service.state(2).shells.map((shell) => shell.number)).toEqual([1, 2, 3, 4]);
    expect(() => service.create(1, 1)).toThrow("4개입니다");
    database.exec("UPDATE chat_shells SET chat_id = 99 + number");
    service.sweep();
    expect(database.prepare("SELECT COUNT(*) AS count FROM chat_shells").get()).toEqual({ count: 0 });
    expect(spawnSync("tmux", ["list-sessions"], { encoding: "utf8" }).stdout).not.toContain("wam_shell_");
  }, 20_000);

  it("프로젝트가 함께 쓰던 터미널은 연 채팅에 붙이고, 모르면 마지막으로 쓴 채팅에 붙인다 (#332)", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-shells-old-"));
    try {
      const old = openDatabase({ dataDir } as AppConfig);
      old.exec(`INSERT INTO projects(id, name, path) VALUES (1, 'a', '/a');
        INSERT INTO chats(id, project_id, provider, title, tmux_name, updated_at) VALUES (1, 1, 'claude', 'a', 't1', '2026-01-01'), (3, 1, 'grok', 'c', 't3', '2026-02-01');
        INSERT INTO audit_logs(action, target_type, target_id, details) VALUES ('shell.open', 'chat', '3', '{"number":1}'), ('shell.open', 'chat', '1', '{"number":1}');
        CREATE TABLE project_shells (id TEXT PRIMARY KEY, project_id INTEGER NOT NULL, number INTEGER NOT NULL, cwd TEXT NOT NULL, tmux_name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        INSERT INTO project_shells(id, project_id, number, cwd, tmux_name) VALUES ('x', 1, 1, '/a', 'wam_shell_x'), ('y', 1, 2, '/a', 'wam_shell_y'), ('z', 9, 1, '/z', 'wam_shell_z')`);
      old.close();
      const moved = openDatabase({ dataDir } as AppConfig);
      // 채팅이 없는 프로젝트의 터미널도 기록을 남겨야 실행 중인 것을 끝낼 수 있다. 지운 채팅의 터미널은 정리할 때 끝낸다.
      expect(moved.prepare("SELECT id, chat_id, number FROM chat_shells ORDER BY id").all()).toEqual([{ id: "x", chat_id: 1, number: 1 }, { id: "y", chat_id: 3, number: 2 }, { id: "z", chat_id: -9, number: 1 }]);
      expect(moved.prepare("SELECT 1 FROM sqlite_master WHERE name = 'project_shells'").get()).toBeUndefined();
      moved.close();
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  });
});

// tmux가 없는 윈도우에서도 도는 시험이다. 서버를 다시 켠 것은 서비스를 새로 만들어 흉내 낸다. 직접 띄운 터미널은 앞의 서비스를 끄면 함께 끝나므로 끄지 않는다.
describe("계속 허용한 터미널 (#387)", () => {
  it("서비스를 새로 만들어도 묻지 않고, 설정에서 거두면 다시 묻고, 닫으면 허용도 없어진다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-grant-")); const database = openDatabase({ dataDir: root } as AppConfig); setTerminalBackend("direct");
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')"); database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'a', ?)").run(root); database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name) VALUES (1, 1, 'claude', 'a', 't1')");
    const start = (): ChatShellService => new ChatShellService({ database, capacity: () => ({ cpuCores: 1 }), transport: { shellOutput: () => 0, shellBacklog: () => 0, shellState: () => undefined } });
    const services = [start()]; const [before] = services; const grants = new ChatGrants(database);
    try {
      const { id } = before.create(1, 1).shells[0]; const key = { key: "Ctrl+C" };
      // 셸이 켜지는 도중의 Ctrl+C는 셸을 끝낸다.
      await vi.waitFor(() => expect(String(before.agentRead(1, {}).content)).toMatch(/[>$#%]\s*$/), { timeout: 20_000, interval: 200 });
      const asked = before.agentWrite(1, key); before.decide(1, before.state(1).approval!.id, "always", 1); expect(await asked).toHaveProperty("content");
      const after = start(); services.push(after); expect(await after.agentWrite(1, key)).toHaveProperty("content"); expect(after.state(1).approval).toBeNull();
      expect(grants.list(1)).toEqual([{ kind: "shell", target: id, name: "1" }]); grants.revoke(1, "shell", id, 1); expect(grants.list(1)).toEqual([]);
      const again = after.agentWrite(1, key); expect(after.state(1).approval).toMatchObject({ number: 1 }); after.decide(1, after.state(1).approval!.id, "always", 1); await again; expect(grants.find(1, "shell", id)).not.toBeNull();
      after.close(1, id, 1); expect(grants.find(1, "shell", id)).toBeNull();
    } finally { for (const service of services) service.shutdown(); setTerminalBackend("tmux"); database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  }, 30_000);
});
