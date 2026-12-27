import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthUser, Provider } from "../src/shared/types";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { SecurityScanService } from "../src/server/services/security-scan";
import { parseDeclined, parseFindings, parseJudgements, parseMap, RETRY_PROMPT } from "../src/server/services/security-scan-prompts";
import { codeAge, codePlaces, changeBase, checkoutBundle, exportSnapshot, findCode, snapshotChanges } from "../src/server/services/task-workspaces";
import { GitWorkspaceService } from "../src/server/services/git-workspaces";
import type { VerificationRequest } from "../src/server/services/verification-tasks";
import { connect, installation, runCleanups } from "./support/two-computers";

const cleanups: Array<() => void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); await runCleanups(); });
const user = { id: 1, username: "admin", role: "admin" } as AuthUser;
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
const write = (cwd: string, file: string, content: string): void => { fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true }); fs.writeFileSync(path.join(cwd, file), content); };
const commit = (cwd: string, file: string, content: string): void => { write(cwd, file, content); git(cwd, "add", file); git(cwd, "commit", "-q", "-m", file); };
const temporary = (): string => { const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-scan-"))); cleanups.push(() => fs.rmSync(root, { recursive: true, force: true })); return root; };
const json = (value: unknown): string => `정리했습니다.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const finding = (title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ title, severity: "high", file: "src/a.ts", line: 3, summary: "막지 않음", scenario: "다른 사람의 주문을 봄", fix: "주인을 확인", ...extra });
const MAP = json({ overview: "주문 서버", areas: [{ name: "권한", focus: "src/a.ts" }, { name: "주입", focus: "src/b.ts" }] });

// 실제 DB와 Git 저장소를 쓰고, 검사하는 채팅의 답은 테스트가 정한다.
function setup(cores = 4, remoteCores: number | null = null) {
  const root = temporary(); const work = path.join(root, "work"); fs.mkdirSync(work);
  git(work, "init", "-q", "-b", "main"); commit(work, "src/a.ts", "코드");
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig); cleanups.push(() => database.close());
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(work);
  database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'claude', 't1', 'running', '주문')").run();
  const world = { docker: (): "ready" | null => "ready", now: Date.parse("2026-12-25T03:00:00Z"), answer: null as string | null, fail: "", states: new Map<string, { status: string; response?: string; attention?: string; messages?: unknown[] }>() };
  const requests: VerificationRequest[] = []; const prompts: string[] = [];
  const sessions = { stop: vi.fn(async (chat: number, _user: null) => { database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(chat); }), deliverPromptIfRunning: vi.fn(async (_chat: number, text: string) => { prompts.push(text); return text; }) };
  const notify = vi.fn(async (..._args: unknown[]) => undefined);
  const service = new SecurityScanService({
    database, sessions: sessions as never, notifications: { notify } as never, now: () => world.now, finishedAnswer: () => world.answer, hasOpenWork: () => false,
    startVerification: async (request) => {
      if (world.fail) throw new Error(world.fail);
      requests.push(request); const id = request.targetChatId ?? 100 + requests.length;
      if (!request.targetChatId) database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy, origin) VALUES (?, 1, 'codex', ?, 'running', '검사', 1, 'delegation')").run(id, `t${id}`);
      const key = `d${requests.length}-${id}`; world.states.set(key, { status: "sent" });
      return { delegation: { id: key, status: "sent", target_chat_id: id } };
    },
    verificationStatus: async (id) => { const { response, messages, ...state } = world.states.get(id)!; return { delegation: { id, target_chat_id: Number(id.split("-")[1]), ...state }, result: response === undefined ? null : { response, messages } }; },
    computers: async () => [{ id: "mac", name: "맥미니", online: true }], docker: async () => world.docker(),
    validateProvider: (provider): asserts provider is Provider => { if (!["claude", "codex"].includes(String(provider))) throw new Error("공급자가 올바르지 않습니다."); },
    defaultJudge: (provider) => provider === "codex" ? "claude" : "codex", computerCores: async () => remoteCores, capacity: () => ({ cpuCores: cores, availableMemory: 8e9, cpuUsage: 0 }),
  });
  // 시작·고치기가 뒤에서 돌린 처리가 끝나길 기다린다. 그 전에는 다음 주기가 건너뛴다.
  const settled = (): Promise<void> => vi.waitFor(() => expect((service as unknown as { advancing: Set<string> }).advancing.size).toBe(0), { timeout: 5_000 });
  const start = async (input: Record<string, unknown> = {}): Promise<void> => { await service.start(1, input, user); await settled(); };
  // index번째 요청에 답하고 다음 단계의 채팅을 열 때까지 돌린다.
  const reply = async (index: number, response: string): Promise<void> => { const key = [...world.states.keys()].find((item) => item.startsWith(`d${index}-`))!; world.states.set(key, { status: "completed", response }); await service.advanceAll(); await service.advanceAll(); };
  return { root, work, database, world, requests, prompts, sessions, notify, service, settled, start, reply, latest: () => service.latest(1)! };
}

// 실제 Git을 여러 번 실행해 느린 컴퓨터에서는 기본 제한(5초)을 넘는다.
describe("검사 사본에 들어갈 파일", { timeout: 60_000 }, () => {
  const unpack = async (bundle: string): Promise<(file: string) => string | null> => {
    const folder = temporary(); await checkoutBundle(folder, "check", bundle);
    return (file) => fs.existsSync(path.join(folder, file)) ? fs.readFileSync(path.join(folder, file), "utf8") : null;
  };

  it("이름이 비밀로 보이는 미커밋 파일은 목록에도 사본에도 없다", async () => {
    const { work } = setup();
    const secrets = ["dev.db", "dev.db-wal", "dev.db-journal", "local.db.bak", "a.sqlite3-shm", "AuthKey_ABC.p8", "firebase-adminsdk-abc.json", "client_secret_123.json", "secret.json", "terraform.tfstate", "prod.tfvars", ".docker/config.json", "sub/.kube/config", ".pypirc", "id_rsa_work", ".envs/prod", "dump.sql", "db-backup.sql", ".claude/settings.local.json"];
    for (const file of secrets) write(work, file, "비밀");
    const normal = ["migrations/001_init.sql", "src/db.ts", "src/dbdump.ts", ".claude/settings.json"]; for (const file of normal) write(work, file, "코드");
    expect((await snapshotChanges(work)).sort()).toEqual([...normal].sort());
    const read = await unpack(await exportSnapshot(work, null));
    for (const file of secrets) expect(read(file), file).toBeNull();
    for (const file of normal) expect(read(file), file).toBe("코드");
  });

  it("고른 파일만 넣고, 뺀 파일은 커밋된 내용만 남으며, 검사 도중 생긴 파일은 넣지 않는다", async () => {
    const { work, service, requests, start, reply, latest } = setup();
    write(work, "src/a.ts", "고치는 중"); write(work, " 앞 빈칸[1].txt", "내부 메모"); write(work, "넣을 것.txt", "넣음"); fs.mkdirSync(path.join(work, "빈 폴더"));
    const shown = await service.files(1, null);
    expect(shown).toEqual({ files: expect.arrayContaining(["src/a.ts", " 앞 빈칸[1].txt", "넣을 것.txt"]), total: 3 });
    write(work, "창을 연 뒤 생긴 키.txt", "보여 준 적 없음");
    await start({ files: ["넣을 것.txt", "없는 파일.txt", 3, ""] });
    expect(latest()).toMatchObject({ notes: [] }); expect(JSON.stringify(latest())).not.toContain("넣을 것");
    let read = await unpack(requests[0].bundle);
    expect([read("src/a.ts"), read(" 앞 빈칸[1].txt"), read("넣을 것.txt"), read("창을 연 뒤 생긴 키.txt")]).toEqual(["코드", null, "넣음", null]);
    write(work, "나중에 생긴 메모.txt", "보여 준 적 없음"); await reply(1, MAP);
    read = await unpack(requests[1].bundle);
    expect([read("나중에 생긴 메모.txt"), read(" 앞 빈칸[1].txt"), read("넣을 것.txt")]).toEqual([null, null, "넣음"]);
    expect(git(work, "status", "--porcelain")).toContain("src/a.ts");
  });

  it("목록을 보내지 않은 검사와 다시 확인은 커밋된 코드만 보내고, 다시 확인할 폴더의 파일도 보고 고른다", async () => {
    const { root, work, service, requests, start, reply, latest, settled } = setup();
    write(work, "운영-접속정보.txt", "비밀"); await start({ depth: "quick" });
    expect((await unpack(requests[0].bundle))("운영-접속정보.txt")).toBeNull(); expect(latest().notes.at(-1)).toContain("파일 1개는 사본에서 뺐습니다");
    await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    const other = path.join(root, "다른 폴더"); git(work, "worktree", "add", "-q", "-b", "fix/one", other); write(other, "serviceAccountKey.json", "비밀"); write(other, "고친 것.txt", "고침");
    expect((await service.files(1, "fix/one")).files.sort()).toEqual(["serviceAccountKey.json", "고친 것.txt"].sort());
    await service.retest(1, { code: "fix/one", files: ["고친 것.txt"] }, user); await settled();
    let read = await unpack(requests[2].bundle); expect([read("고친 것.txt"), read("serviceAccountKey.json")]).toEqual(["고침", null]);
    await reply(3, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
    await service.retest(1, { code: "fix/one" }, user); await settled();
    read = await unpack(requests[3].bundle); expect([read("고친 것.txt"), read("serviceAccountKey.json")]).toEqual([null, null]);
  });

  it("고친 뒤 자동으로 확인할 때는 고치면서 바뀐 것과 본 것만 넣고, 원래 있던 파일은 빼고 알린다", async () => {
    const { root, work, service, requests, start, reply, latest, settled, world } = setup();
    const old = path.join(root, "원래 있던 곳"); git(work, "worktree", "add", "-q", "-b", "old", old); write(old, "내 키.txt", "비밀");
    write(work, "본 것.txt", "봄"); write(work, "안 본 것.txt", "비밀");
    await start({ depth: "quick", files: ["본 것.txt"] }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    const fix = async (code: string, change: () => void): Promise<(file: string) => string | null> => {
      const count = world.states.size; world.answer = null; service.fix(1, { ids: [1] }, user); await settled(); change();
      world.answer = json({ code, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
      const read = await unpack(requests[count].bundle); await reply(count + 1, json({ results: [{ id: 1, verdict: "open" }], findings: [] })); return read;
    };
    let read = await fix("", () => { write(work, "src/a.ts", "고침"); write(work, "tests/a.test.ts", "새 시험"); });
    expect([read("src/a.ts"), read("tests/a.test.ts"), read("본 것.txt"), read("안 본 것.txt")]).toEqual(["고침", "새 시험", "봄", null]);
    expect(latest().notes.at(-1)).toContain("고르세요: 안 본 것.txt");
    // 앞에서 고친 것은 다음 번에도 그대로 들어간다.
    read = await fix("", () => write(work, "src/b.ts", "더 고침"));
    expect([read("src/a.ts"), read("src/b.ts"), read("안 본 것.txt")]).toEqual(["고침", "더 고침", null]);
    read = await fix("old", () => write(old, "src/a.ts", "여기서 고침"));
    expect([read("src/a.ts"), read("내 키.txt")]).toEqual(["여기서 고침", null]);
    // 고치면서 새로 만든 폴더의 파일은 모두 고친 쪽이 만든 것이다.
    const made = path.join(root, "새 폴더"); read = await fix("fix/new", () => { git(work, "worktree", "add", "-q", "-b", "fix/new", made); write(made, "src/c.ts", "새로 고침"); });
    expect(read("src/c.ts")).toBe("새로 고침");
  });

  it("고치면서 새 폴더로 복사한 사용자의 파일은 커밋하지 않았거나 이름을 바꿨어도 보내지 않는다", async () => {
    const { root, work, service, requests, start, reply, latest, settled, world } = setup();
    write(work, ".gitignore", "로컬 설정.json\nlocal/\n"); write(work, "설정.yml", "주소: 예시\n"); git(work, "add", "-A"); git(work, "commit", "-qm", "설정");
    // .gitignore를 고치고 커밋하지 않아, 새 폴더에서는 무시되지 않는 파일도 있다.
    write(work, ".gitignore", "로컬 설정.json\nlocal/\n아직 커밋 안 한 규칙.txt\n");
    const secrets = { "운영접속.txt": "비밀 1", "아직 커밋 안 한 규칙.txt": "비밀 2", "로컬 설정.json": "비밀 3" };
    for (const [file, text] of Object.entries(secrets)) write(work, file, text);
    write(work, "설정.yml", "주소: 진짜 운영 서버\n"); write(work, "본 것.txt", "봄"); write(work, "빈 파일.txt", "");
    await start({ depth: "quick", files: ["본 것.txt"] }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    const fix = async (code: string, change: () => void): Promise<(file: string) => string | null> => {
      const count = world.states.size; world.answer = null; service.fix(1, { ids: [1] }, user); await settled(); change();
      world.answer = json({ code, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
      const read = await unpack(requests[count].bundle); await reply(count + 1, json({ results: [{ id: 1, verdict: "open" }], findings: [] })); return read;
    };
    const made = path.join(root, "새 폴더"); const copied = [...Object.keys(secrets).slice(0, 2), "tests/바꾼 이름.json", "tests/바꾼 이름.txt"];
    const copy = (): void => {
      for (const file of Object.keys(secrets).slice(0, 2)) fs.copyFileSync(path.join(work, file), path.join(made, file));
      write(made, "tests/바꾼 이름.json", "비밀 3"); write(made, "tests/바꾼 이름.txt", "비밀 1"); write(made, "설정.yml", "주소: 진짜 운영 서버\n");
      write(made, "본 것.txt", "봄"); write(made, "src/__init__.py", ""); write(made, "src/a.ts", "고침");
    };
    let read = await fix("fix/copy", () => { git(work, "worktree", "add", "-q", "-b", "fix/copy", made); copy(); });
    const sent = (): Array<string | null> => [read("src/a.ts"), read("src/__init__.py"), read("본 것.txt"), read("설정.yml"), ...copied.map(read)];
    const expected = ["고침", "", "봄", "주소: 예시\n", null, null, null, null];
    expect(sent()).toEqual(expected); for (const file of [...copied, "설정.yml"]) expect(latest().notes.at(-1)).toContain(file);
    // 모두 커밋하면 수정해 둔 파일은 고치기 전 내용으로 되돌리고 나머지는 뺀다.
    read = await fix("fix/copy", () => { git(made, "add", "-A"); git(made, "commit", "-qm", "고침"); });
    expect(sent()).toEqual(expected); expect(latest().notes.at(-1)).toContain("커밋에 들어갔습니다");
    expect((await service.files(1, "fix/copy")).files.sort()).toEqual([...copied, "설정.yml"].sort());
    // 그 파일을 더 고치면 사용자의 내용이 섞여 있을 수 있어, 보고 고르기 전에는 계속 되돌린다.
    read = await fix("fix/copy", () => { write(made, "설정.yml", "주소: 진짜 운영 서버\n확인: 켬\n"); git(made, "commit", "-qam", "더 고침"); });
    expect(sent()).toEqual(expected);
    await service.retest(1, { code: "fix/copy", files: ["설정.yml"] }, user); await settled(); read = await unpack(requests.at(-1)!.bundle);
    expect([read("설정.yml"), ...copied.map(read)]).toEqual(["주소: 진짜 운영 서버\n확인: 켬\n", null, null, null, null]);
    await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
    // 보고 고른 내용은 다음에 이름을 바꿔도 다시 가리지 않는다.
    read = await fix("fix/copy", () => { git(made, "mv", "설정.yml", "새 설정.yml"); git(made, "commit", "-qm", "이름 바꿈"); });
    expect([read("새 설정.yml"), ...copied.map(read)]).toEqual(["주소: 진짜 운영 서버\n확인: 켬\n", null, null, null, null]);
  });

  it("스테이징만 했거나 비밀 이름이라 목록에 없던 사용자의 파일도 고치면서 커밋하거나 복사하면 가린다", async () => {
    const { root, work, service, requests, start, reply, latest, settled, world } = setup();
    write(work, ".env", "KEY=예시\n"); write(work, "조용한 설정.yml", "주소: 예시\n"); write(work, "섞일 설정.yml", "주소: 예시\n"); git(work, "add", "-A"); git(work, "commit", "-qm", "설정");
    write(work, "server.pem", "스테이징한 키"); write(work, "지운 메모.txt", "스테이징하고 지운 메모"); git(work, "add", "server.pem", "지운 메모.txt"); fs.rmSync(path.join(work, "지운 메모.txt"));
    write(work, ".env", "KEY=진짜 값\n"); write(work, "섞일 설정.yml", "주소: 진짜\n");
    git(work, "update-index", "--skip-worktree", "조용한 설정.yml"); write(work, "조용한 설정.yml", "주소: 숨겨 둔 진짜\n");
    await start({ depth: "quick", files: [] }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    const fix = async (code: string, change: () => void): Promise<(file: string) => string | null> => {
      const count = world.states.size; world.answer = null; service.fix(1, { ids: [1] }, user); await settled(); change();
      world.answer = json({ code, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
      const read = await unpack(requests[count].bundle); await reply(count + 1, json({ results: [{ id: 1, verdict: "open" }], findings: [] })); return read;
    };
    // 커밋하지 않고 새 폴더에 이름을 바꿔 복사한다.
    const made = path.join(root, "새 폴더");
    let read = await fix("fix/copy", () => {
      git(work, "worktree", "add", "-q", "-b", "fix/copy", made); write(made, "src/a.ts", "고침");
      for (const [index, text] of ["스테이징한 키", "스테이징하고 지운 메모", "KEY=진짜 값\n", "주소: 숨겨 둔 진짜\n"].entries()) write(made, `conf/dev${index}.txt`, text);
    });
    expect([read("src/a.ts"), ...[0, 1, 2, 3].map((index) => read(`conf/dev${index}.txt`))]).toEqual(["고침", null, null, null, null]);
    // 고치는 쪽이 자기 파일만 add해도 스테이징해 둔 것이 함께 커밋된다. -a는 고쳐 둔 추적 파일까지 넣는다.
    read = await fix("", () => { write(work, "src/a.ts", "고침"); write(work, "섞일 설정.yml", "주소: 진짜\n확인: 켬\n"); git(work, "add", "src/a.ts"); git(work, "commit", "-qam", "고침"); });
    expect([read("src/a.ts"), read("server.pem"), read("지운 메모.txt"), read(".env"), read("섞일 설정.yml"), read("조용한 설정.yml")]).toEqual(["고침", null, null, "KEY=예시\n", "주소: 예시\n", "주소: 예시\n"]);
    for (const file of ["server.pem", ".env", "섞일 설정.yml"]) expect(latest().notes.at(-1)).toContain(file);
  });

  it("앞 회차에 커밋된 사용자의 파일은 이름을 바꿔도 가리고, 바뀐 곳만 검사할 때 이전 코드에도 넣지 않는다", async () => {
    const { work, service, requests, start, reply, latest, settled, world } = setup();
    write(work, "접속.txt", "비밀 주소"); await start({ depth: "quick" }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    const fix = async (change: () => void): Promise<(file: string) => string | null> => {
      const count = world.states.size; world.answer = null; service.fix(1, { ids: [1] }, user); await settled(); change();
      world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
      const read = await unpack(requests[count].bundle); await reply(count + 1, json({ results: [{ id: 1, verdict: "open" }], findings: [] })); return read;
    };
    let read = await fix(() => { write(work, "src/a.ts", "고침"); git(work, "add", "-A"); git(work, "commit", "-qm", "고침"); });
    expect([read("src/a.ts"), read("접속.txt")]).toEqual(["고침", null]);
    read = await fix(() => { fs.mkdirSync(path.join(work, "conf")); git(work, "mv", "접속.txt", "conf/접속2.txt"); git(work, "commit", "-qm", "옮김"); });
    expect([read("src/a.ts"), read("conf/접속2.txt")]).toEqual(["고침", null]); expect(latest().notes.at(-1)).toContain("conf/접속2.txt");
    // 새 검사에서도 앞 검사에서 가린 것을 기억한다.
    const count = requests.length; await start({ depth: "quick", scope: "recent", files: [] }).catch(() => undefined);
    if (requests.length === count) { commit(work, "src/b.ts", "더"); await start({ depth: "quick", scope: "recent", files: [] }); }
    const folder = temporary(); await checkoutBundle(folder, "check", requests.at(-1)!.bundle);
    expect(git(folder, "rev-list", "--count", "HEAD")).toBe("2");
    const contents = git(folder, "rev-list", "--objects", "--all").split("\n").map((line) => line.split(" ")[0]).map((id) => git(folder, "cat-file", "-p", id));
    expect(contents.join("\n")).not.toContain("비밀 주소"); expect(contents.join("\n")).toContain("고침");
  });

  // 사용자가 보지 않은 파일 둘을 두고 검사한 뒤 고치기를 시킨 상태를 만든다.
  const fixing = async () => {
    const world = setup(); const { work, service, start, reply, settled } = world;
    write(work, "설정.yml", "주소: 예시\n"); git(work, "add", "-A"); git(work, "commit", "-qm", "설정");
    write(work, "운영 접속.txt", "비밀 주소"); write(work, ".env", "KEY=진짜"); write(work, "설정.yml", "주소: 진짜\n");
    await start({ depth: "quick", files: [] }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    service.fix(1, { ids: [1] }, user); await settled();
    return { ...world, commitAll: (folder = work) => { write(folder, "src/a.ts", "고침"); git(folder, "add", "-A"); git(folder, "commit", "-qm", "고침"); } };
  };
  const hidden = ["운영 접속.txt", ".env", "설정.yml"];

  it.each(["사용자가 멈춤", "답을 끝내지 않음", "채팅이 종료됨"])("고치기가 중간에 끝나도(%s) 커밋에 들어간 사용자의 파일을 다음 검사에서 가린다", async (how) => {
    for (const next of ["다시 확인", "다시 고치기", "새 검사"]) {
      const { work, database, service, world, requests, settled, start, latest, commitAll } = await fixing(); const count = requests.length;
      if (how === "사용자가 멈춤") { await service.stop(1, user); commitAll(); }
      else if (how === "답을 끝내지 않음") { commitAll(); await service.advanceAll(); world.now += 4 * 60_000; await service.advanceAll(); }
      else { commitAll(); database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 1").run(); await service.advanceAll(); database.prepare("UPDATE chats SET status = 'running' WHERE id = 1").run(); }
      expect(latest().status, next).toBe("stopped"); expect((await service.files(1, null)).files.sort(), next).toEqual([...hidden].sort());
      if (next === "다시 확인") { await service.retest(1, {}, user); await settled(); }
      else if (next === "새 검사") await start({ depth: "quick" });
      else { service.fix(1, { ids: [1] }, user); await settled(); write(work, "src/b.ts", "더 고침"); world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll(); }
      const read = await unpack(requests[count].bundle);
      expect([read("src/a.ts"), ...hidden.map(read)], next).toEqual(["고침", null, null, "주소: 예시\n"]); expect(latest().notes.at(-1), next).toContain("운영 접속.txt");
    }
  });

  it("알리지 않은 브랜치에 커밋한 사용자의 파일도 그 브랜치를 고르면 목록에 보이고, 고르지 않으면 가린다", async () => {
    const { root, work, service, world, requests, settled, reply, commitAll } = await fixing(); const made = path.join(root, "새 폴더");
    git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(made, "conf/접속.txt", "비밀 주소"); write(made, ".env", "KEY=진짜"); commitAll(made);
    world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll(); await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
    for (const folder of [true, false]) {
      if (!folder) git(work, "worktree", "remove", "--force", made);
      expect((await service.files(1, "fix/x")).files.sort()).toEqual([".env", "conf/접속.txt"].sort());
      await service.retest(1, { code: "fix/x", files: [] }, user); await settled();
      let read = await unpack(requests.at(-1)!.bundle); expect([read("src/a.ts"), read("conf/접속.txt"), read(".env")]).toEqual(["고침", null, null]);
      await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
      if (folder) continue;
      // 보고 고른 것은 넣고 다음에도 다시 가리지 않는다.
      await service.retest(1, { code: "fix/x", files: ["conf/접속.txt"] }, user); await settled(); read = await unpack(requests.at(-1)!.bundle);
      expect([read("conf/접속.txt"), read(".env")]).toEqual(["비밀 주소", null]); await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
      expect((await service.files(1, "fix/x")).files).toEqual([".env"]);
    }
  });

  it("같은 프로젝트의 다른 채팅에서 검사해도 앞에서 커밋된 사용자의 파일을 가리고, 검사 도중 커밋된 것도 가린다", async () => {
    const { database, service, requests, settled, reply, commitAll, work } = await fixing(); await service.stop(1, user); const count = requests.length;
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 1, 'claude', 't2', 'running', '다른 채팅')").run();
    await service.start(2, { files: [] }, user); await settled(); commitAll();
    expect((await service.files(2, null)).files.sort()).toEqual([...hidden].sort());
    await reply(count + 1, MAP); const read = await unpack(requests[count + 1].bundle); expect(git(work, "status", "--porcelain")).toBe("");
    expect([read("src/a.ts"), ...hidden.map(read)]).toEqual(["고침", null, null, "주소: 예시\n"]);
  });

  it("두 채팅이 따로 고쳤어도 다른 채팅에서 나중에 커밋된 사용자의 파일을 가린다", async () => {
    const { database, service, settled, commitAll, work } = await fixing(); await service.stop(1, user);
    database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 1, 'claude', 't2', 'running', '다른 채팅')").run();
    database.prepare("INSERT INTO security_scans(id, chat_id, settings_json, phase, status, findings_json, created_at) SELECT 'other', 2, settings_json, phase, status, findings_json, created_at FROM security_scans WHERE chat_id = 1").run();
    write(work, "새 비밀.txt", "나중에 만든 비밀"); service.fix(1, { ids: [1] }, user); await settled(); await service.stop(1, user); commitAll();
    expect((await service.files(2, null)).files.sort()).toEqual([...hidden, "새 비밀.txt"].sort());
  });

  it("사용자가 되돌린 파일을 나중에 고치면 고친 내용을 가리지 않는다", async () => {
    const { work, service, world, requests, settled, latest } = await fixing(); await service.stop(1, user); git(work, "checkout", "--", "설정.yml");
    const count = requests.length; service.fix(1, { ids: [1] }, user); await settled();
    write(work, "설정.yml", "주소: 예시\n확인: 켬\n"); git(work, "commit", "-qm", "고침", "설정.yml"); write(work, "src/a.ts", "고침");
    world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
    const read = await unpack(requests[count].bundle); expect([read("설정.yml"), read("src/a.ts"), read("운영 접속.txt")]).toEqual(["주소: 예시\n확인: 켬\n", "고침", null]);
    expect(JSON.stringify(latest())).not.toContain("earlier");
  });

  it("고치면서 .gitignore가 바뀌거나 커밋에 들어가도 원래 있던 사용자의 파일은 보내지 않고, 보고 고르면 보낸다", async () => {
    const { root, work, service, requests, start, reply, latest, settled, world } = setup();
    write(work, ".gitignore", "운영.txt\nlocal/\n*.memo\n"); git(work, "add", "-A"); git(work, "commit", "-qm", "무시 목록");
    for (const file of ["운영.txt", "local/깊은 곳/메모.txt", "src/a.memo", "안 본 것.txt"]) write(work, file, "비밀");
    await start({ depth: "quick", files: [] }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    const fix = async (code: string, change: () => void): Promise<(file: string) => string | null> => {
      const count = world.states.size; world.answer = null; service.fix(1, { ids: [1] }, user); await settled(); change();
      world.answer = json({ code, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
      const read = await unpack(requests[count].bundle); await reply(count + 1, json({ results: [{ id: 1, verdict: "open" }], findings: [] })); return read;
    };
    const secrets = ["운영.txt", "local/깊은 곳/메모.txt", "src/a.memo", "안 본 것.txt"];
    let read = await fix("", () => { write(work, ".gitignore", "node_modules/\n"); write(work, "src/새 파일.ts", "고침"); });
    expect([read(".gitignore"), read("src/새 파일.ts"), ...secrets.map(read)]).toEqual(["node_modules/\n", "고침", null, null, null, null]);
    for (const file of secrets) expect(latest().notes.at(-1)).toContain(file);
    // 고치는 쪽이 전부 커밋해도, 다음 번에 다시 고쳐도 빠진다.
    read = await fix("", () => { git(work, "add", "-A"); git(work, "commit", "-qm", "고침"); });
    expect([read("src/새 파일.ts"), ...secrets.map(read)]).toEqual(["고침", null, null, null, null]);
    expect(latest().notes.at(-1)).toContain("커밋에 들어갔습니다");
    read = await fix("", () => write(work, "src/a.ts", "더 고침")); expect([read("src/a.ts"), ...secrets.map(read)]).toEqual(["더 고침", null, null, null, null]);
    // 새 작업 폴더로 복사해 커밋한 것과, 그 브랜치만 남은 때에도 같다.
    write(work, "또 있던 것.txt", "비밀"); const made = path.join(root, "새 폴더");
    read = await fix("fix/new", () => { git(work, "worktree", "add", "-q", "-b", "fix/new", made); write(made, "또 있던 것.txt", "비밀"); write(made, "src/c.ts", "새로 고침"); git(made, "add", "-A"); git(made, "commit", "-qm", "고침"); git(work, "worktree", "remove", made); });
    expect([read("src/c.ts"), read("또 있던 것.txt"), ...secrets.map(read)]).toEqual(["새로 고침", null, null, null, null, null]);
    expect(JSON.stringify(latest().settings)).not.toContain("운영");
    // 목록에는 나오고, 고른 것만 들어간다.
    expect((await service.files(1, null)).files.sort()).toEqual([...secrets, "src/a.ts", "또 있던 것.txt"].sort());
    const count = world.states.size; await service.retest(1, { files: ["src/a.memo", "src/a.ts"] }, user); await settled();
    read = await unpack(requests[count].bundle); expect([read("src/a.memo"), read("src/a.ts"), read("운영.txt"), read("안 본 것.txt")]).toEqual(["비밀", "더 고침", null, null]);
  });

  it("커밋이 없는 저장소와 브랜치만 고른 때에도 목록이 맞다", async () => {
    const empty = temporary(); git(empty, "init", "-q"); write(empty, " 첫 파일.txt", "1"); write(empty, "H 둘째.txt", "2");
    expect((await snapshotChanges(empty)).sort()).toEqual([" 첫 파일.txt", "H 둘째.txt"]);
    const { work, service } = setup(); git(work, "branch", "feat/only"); write(work, "미커밋.txt", "x");
    expect(await service.files(1, "feat/only")).toEqual({ files: [], total: 0 });
  });
});

describe("취약점 검사 답 읽기 (#213)", () => {
  it("마지막 json 블록만 쓰고 모양이 틀린 값은 버린다", () => {
    expect(parseFindings(`${json({ findings: [finding("예시")] })}\n${json({ covered: "전체", findings: [finding("진짜", { severity: "몰라요", line: -1 }), { title: "파일 없음" }, "글"] })}`)).toMatchObject({ covered: "전체", findings: [{ title: "진짜", severity: "medium", line: null }] });
    expect(parseFindings(json({ findings: [] }))).toEqual({ covered: "", findings: [] });
    expect(parseDeclined(json({ declined: "할 수 없습니다.", findings: [] }))).toBe("할 수 없습니다.");
    for (const value of [{ findings: [] }, { declined: "일부만", findings: [finding("하나")] }, { declined: "", findings: [] }]) expect(parseDeclined(json(value))).toBeNull();
    for (const answer of ["", "찾지 못했습니다.", "```json\n{깨짐\n```", json([1])]) expect(parseFindings(answer)).toBeNull();
    expect(parseMap(MAP, 1)?.areas).toHaveLength(1);
    expect(parseMap(json({ areas: [] }), 3)).toBeNull();
    expect(parseJudgements(json({ results: [{ id: 1, verdict: "confirmed" }, { id: 2, verdict: "아마" }] }), ["confirmed"])).toMatchObject([{ id: 1, severity: null }]);
  });
});

describe("취약점 검사 (#213)", () => {
  it("코드를 받을 수 없는 옛 버전 컴퓨터는 고르기 전에 알리고 시작하지 않는다 (#241)", async () => {
    const { service, world, requests, latest, start } = setup();
    world.docker = () => null;
    expect(await service.options(1)).toMatchObject({ computers: [{ id: "mac", outdated: true }] });
    await expect(start({ place: "mac" })).rejects.toThrow("먼저 업데이트");
    expect(requests).toHaveLength(0); expect(latest()).toBeNull();
    // 잠깐 대답이 없는 것은 옛 버전으로 보지 않는다.
    world.docker = () => { throw new Error("시간 초과"); };
    expect(await service.options(1)).toMatchObject({ computers: [{ id: "mac", outdated: false }] });
  });

  it("정리, 찾기, 다른 에이전트의 확인을 차례로 하고 한 번만 알린다", async () => {
    const { world, start, reply, requests, latest, notify, sessions, work, service } = setup();
    await start();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ provider: "codex", place: "", prompt: expect.stringContaining("[WAM 취약점 검사 · 위험한 곳 정리]") });
    await reply(1, MAP);
    expect(requests.slice(1).map((item) => item.prompt.split("]")[0])).toEqual(["[WAM 취약점 검사 · 찾기 · 권한", "[WAM 취약점 검사 · 찾기 · 주입"]);
    // 맡긴 채팅이 권한 요청에 답을 기다리면 목록에서 알 수 있다.
    const second = [...world.states.keys()].find((key) => key.startsWith("d2-"))!;
    world.states.set(second, { status: "sent", attention: "approval" }); await service.advanceAll();
    expect(latest().tasks[0]).toMatchObject({ state: "running", attention: "approval" });
    await reply(2, json({ covered: "권한 전체", findings: [finding("남의 주문 조회", { severity: "medium" }), finding("약한 비밀번호", { file: "src/c.ts", severity: "low" })] }));
    // 다른 분야가 같은 곳을 더 심각하게 적으면 하나로 합친다.
    await reply(3, json({ covered: "주입", findings: [finding("주문 조회 권한 없음", { severity: "critical" })] }));
    expect(latest()).toMatchObject({ phase: "confirm", findings: [{ id: 1, severity: "critical", status: "new" }, { id: 2 }] });
    expect(requests[3]).toMatchObject({ provider: "claude", prompt: expect.stringContaining("틀렸을 수 있다고 보고") });
    await reply(4, json({ results: [{ id: 1, verdict: "confirmed", severity: "high", evidence: "다른 계정으로 재현" }, { id: 2, verdict: "false", evidence: "이미 막음" }, { id: 99, verdict: "confirmed" }] }));
    expect(latest()).toMatchObject({ status: "done", detail: "확인된 취약점 1개, 더 봐야 할 것 0개입니다.", findings: [{ id: 1, severity: "high", status: "confirmed", evidence: "다른 계정으로 재현" }, { id: 2, status: "false" }], notes: ["권한 · Codex: 권한 전체", "주입 · Codex: 주입"] });
    expect(sessions.stop).toHaveBeenCalledTimes(4);
    await service.advanceAll();
    expect(notify).toHaveBeenCalledTimes(1);
    // 알림이 화면 밖으로 나가므로 취약점 내용은 넣지 않는다.
    expect(JSON.stringify(notify.mock.calls)).not.toContain("주문 조회");
    // 모든 검사 채팅에 한계를 붙이고 원래 폴더 위치는 넘기지 않는다.
    for (const request of requests) { expect(request.prompt).toContain("외부 주소, 운영 서버, 다른 컴퓨터"); expect(request.prompt).not.toContain(work); expect(request.key).toMatch(/^scan:/); }
  });

  // Codex가 세 분야를 모두 거절했는데 0개를 찾은 것으로 끝나고 확인까지 맡던 일이 있었다(#256).
  it("거절은 빈 결과로 보지 않고, 거절한 모델에게 더 맡기지 않으며, 다음에는 기본으로 고르지 않는다 (#256)", async () => {
    const declined = json({ declined: "취약점 찾기는 도울 수 없습니다.", findings: [] });
    const { start, reply, requests, latest, service } = setup();
    expect(await service.options(1)).toMatchObject({ finders: ["codex"], declined: [] });
    await start({ finders: ["codex", "claude"] });
    // 정리를 거절하면 다른 모델이 정리한다.
    await reply(1, declined);
    expect(requests[1]).toMatchObject({ provider: "claude", prompt: expect.stringContaining("위험한 곳 정리") });
    await reply(2, MAP);
    expect(requests.slice(2).map((item) => item.provider)).toEqual(["claude", "claude"]);
    expect(latest().tasks.filter((task) => task.provider === "codex").map((task) => [task.state, task.declined])).toEqual([["failed", true], ["failed", true]]);
    await reply(3, json({ findings: [finding("하나")] })); await reply(4, json({ findings: [] }));
    // 확인도 거절한 모델에게 맡기지 않는다. 남은 모델이 새 채팅에서 확인한다.
    expect(requests).toHaveLength(5); expect(requests[4]).toMatchObject({ provider: "claude", prompt: expect.stringContaining("취약점 검사 · 확인") }); expect(requests[4].targetChatId).toBeUndefined();
    await reply(5, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    expect(latest()).toMatchObject({ status: "done", detail: "확인된 취약점 1개, 더 봐야 할 것 0개입니다. 검사를 거절한 모델: Codex." });
    expect(latest().notes.join()).toContain("취약점 찾기는 도울 수 없습니다.");
    expect(await service.options(1)).toMatchObject({ finders: ["claude"], declined: ["codex"] });
    // 다시 골라 끝까지 해내면 더는 피하지 않는다.
    await start({ depth: "quick", finders: ["codex"] }); await reply(6, json({ findings: [] }));
    expect(latest()).toMatchObject({ status: "done" }); expect(await service.options(1)).toMatchObject({ finders: ["codex"], declined: [] });
  });

  it("모두 거절하면 안전한 것처럼 끝내지 않고, 확인만 거절하면 다른 모델에게 넘긴다 (#256)", async () => {
    const declined = json({ declined: "할 수 없습니다." });
    const all = setup(); await all.start({ depth: "quick", finders: ["codex"] }); await all.reply(1, declined);
    expect(all.latest()).toMatchObject({ status: "failed", detail: "검사를 거절했습니다. 할 수 없습니다." });
    const judge = setup(); await judge.start({ depth: "quick", finders: ["claude"] }); await judge.reply(1, json({ findings: [finding("하나")] }));
    expect(judge.requests[1].provider).toBe("codex"); await judge.reply(2, declined);
    expect(judge.requests[2]).toMatchObject({ provider: "claude", prompt: expect.stringContaining("취약점 검사 · 확인") });
    await judge.reply(3, json({ results: [{ id: 1, verdict: "false", evidence: "막음" }] }));
    expect(judge.latest()).toMatchObject({ status: "done", findings: [{ status: "false" }] });
    // 사용자가 정한 확인 담당은 바꾸지 않는다.
    const chosen = setup(); await chosen.start({ depth: "quick", finders: ["claude"], judge: "codex" }); await chosen.reply(1, json({ findings: [finding("하나")] })); await chosen.reply(2, declined);
    expect(chosen.requests).toHaveLength(2); expect(chosen.latest()).toMatchObject({ status: "done", findings: [{ status: "unconfirmed" }] });
  });

  // 공급자가 요청을 막아 오류로 끝났는데 앞의 진행 설명을 답으로 보고 같은 채팅에 다시 물었다(#257).
  it("오류로 끝난 답은 다시 묻지 않고, 공급자가 막았으면 거절로, 아니면 실패로 보고 다른 모델에게 넘긴다 (#257)", async () => {
    for (const [reason, blocked] of [["This content was flagged for possible cybersecurity risk.", true], ["stream disconnected", false]] as const) {
      const { start, reply, requests, latest, world, service } = setup();
      await start({ depth: "quick", finders: ["claude"] }); await reply(1, json({ findings: [finding("하나")] }));
      world.states.set([...world.states.keys()][1]!, { status: "completed", response: "먼저 첨부 파일을 읽겠습니다.", messages: [{ role: "assistant", kind: "message", content: "먼저 첨부 파일을 읽겠습니다." }, { role: "tool", kind: "output", content: "내용" }, { role: "system", kind: "error", content: reason }] });
      await service.advanceAll(); await service.advanceAll();
      expect(requests).toHaveLength(3); expect(requests[2]).toMatchObject({ provider: "claude", prompt: expect.stringContaining("취약점 검사 · 확인") }); expect(requests[2].targetChatId).toBeUndefined();
      expect(latest().tasks[0]).toMatchObject({ provider: "codex", state: "failed", error: expect.stringContaining(reason) }); expect(Boolean(latest().tasks[0].declined)).toBe(blocked);
      await reply(3, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      expect(latest().status).toBe("done"); expect(await service.options(1)).toMatchObject({ declined: blocked ? ["codex"] : [] });
    }
  });

  it("고른 것만 작업 채팅에서 고치고 새 사본으로 다시 확인한다", async () => {
    const { start, reply, requests, prompts, latest, service, settled, world, work, root, database } = setup();
    await start({ depth: "quick" });
    expect(latest().phase).toBe("find");
    await reply(1, json({ findings: [finding("하나"), finding("둘", { line: 9 }), finding("셋", { line: 20 })] }));
    await reply(2, json({ results: [{ id: 1, verdict: "confirmed", evidence: "재현" }, { id: 2, verdict: "unconfirmed", evidence: "환경 없음" }, { id: 3, verdict: "false", evidence: "막음" }] }));
    expect(() => service.fix(1, { ids: [3] }, user)).toThrow("고칠 항목");
    expect(() => service.fix(1, {}, user)).toThrow("고칠 항목");
    service.fix(1, { ids: [1, 2] }, user); await settled();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("\"title\": \"하나\""); expect(prompts[0]).not.toContain("\"title\": \"셋\"");
    await service.advanceAll();
    expect(latest()).toMatchObject({ phase: "fix", findings: [{ retest: "fixing" }, { retest: "fixing" }, { retest: null }] });
    // 커밋하지 않은 수정도 다시 확인하는 사본에 들어간다.
    write(work, "src/a.ts", "고친 코드"); world.answer = "고쳤습니다"; await service.advanceAll(); await service.advanceAll();
    const copy = path.join(root, "copy"); fs.mkdirSync(copy); await checkoutBundle(copy, requests[2].branch, requests[2].bundle);
    expect(fs.readFileSync(path.join(copy, "src/a.ts"), "utf8")).toBe("고친 코드");
    expect(requests[2]).toMatchObject({ provider: "claude", prompt: expect.stringContaining("[WAM 취약점 검사 · 다시 확인]") });
    await reply(3, json({ results: [{ id: 1, verdict: "fixed", evidence: "막힘" }] }));
    expect(latest()).toMatchObject({ status: "done", detail: "막은 것을 확인한 취약점은 1개입니다. 1개는 확인하지 못했습니다.", findings: [{ retest: "fixed" }, { retest: "unknown" }, { retest: null }] });
    expect(() => service.fix(1, { ids: [1] }, user)).toThrow("고칠 항목");
    database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 1").run();
    expect(() => service.fix(1, { ids: [2] }, user)).toThrow("터미널을 시작");
  });

  // 찾기와 확인까지 마친 상태에서 고치기를 되풀이한다.
  async function repeating(count: number, ids?: number[]) {
    const world = setup(); const { start, reply, service, settled } = world;
    await start({ depth: "quick" });
    await reply(1, json({ findings: Array.from({ length: count }, (_, index) => finding(`문제${index + 1}`, { line: index + 1 })) }));
    await reply(2, json({ results: Array.from({ length: count }, (_, index) => ({ id: index + 1, verdict: "confirmed", evidence: "재현" })) }));
    service.fix(1, { repeat: true, ...(ids ? { ids } : {}) }, user); await settled();
    const round = async (answer: unknown, verdict: unknown): Promise<void> => {
      world.world.answer = json(answer); await service.advanceAll(); await service.advanceAll(); world.world.answer = null;
      await reply(world.requests.length, json(verdict));
    };
    return { ...world, round };
  }

  // 사본을 풀어 그 안의 파일을 읽는다. 확인하는 쪽이 실제로 받는 코드다.
  const received = async (root: string, bundle: string, file: string): Promise<string> => {
    const copy = fs.mkdtempSync(path.join(root, "copy-")); await checkoutBundle(copy, "wam/12345678/scan-1", bundle);
    return fs.readFileSync(path.join(copy, file), "utf8");
  };

  it("고친 쪽이 새 작업 폴더나 브랜치를 적으면 운영 폴더가 아니라 그 코드로 다시 확인한다 (#262)", async () => {
    const { root, work, start, reply, requests, prompts, latest, service, settled, world } = setup();
    await start({ depth: "quick" });
    await reply(1, json({ findings: [finding("하나"), finding("둘", { file: "src/b.ts" })] }));
    await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }, { id: 2, verdict: "confirmed" }] }));
    service.fix(1, { repeat: true }, user); await settled();
    expect(prompts[0]).toContain("배포나 머지 전이어도 확인할 수 있으니");
    // 커밋하지 않은 수정도 본다.
    const fixed = path.join(root, "고친 곳"); git(work, "worktree", "add", "-q", "-b", "fix/order", fixed); write(fixed, "src/a.ts", "작업 폴더에서 고침");
    world.answer = json({ code: fixed, results: [{ id: 1, verdict: "fixed", evidence: "막음" }, { id: 2, verdict: "fixed", evidence: "막음" }] });
    await service.advanceAll(); await service.advanceAll();
    expect(latest()).toMatchObject({ phase: "retest", settings: { code: "fix/order" } });
    expect(await received(root, requests[2].bundle!, "src/a.ts")).toBe("작업 폴더에서 고침");
    expect(requests[2].prompt).not.toContain(fixed);
    world.answer = null; await reply(3, json({ results: [{ id: 1, verdict: "fixed", evidence: "막힘" }, { id: 2, verdict: "open", evidence: "남음" }], findings: [] }));
    expect(prompts[1]).toContain("이번에 검사한 코드는 fix/order입니다.");
    // 작업 폴더가 없는 브랜치는 마지막 커밋을 본다. 지금 폴더의 수정은 섞이지 않는다.
    git(fixed, "add", "-A"); git(fixed, "commit", "-qm", "고침"); git(work, "worktree", "remove", fixed); write(work, "src/a.ts", "운영 폴더의 다른 수정");
    world.answer = json({ code: "`fix/order`", results: [{ id: 2, verdict: "fixed", evidence: "막음" }] });
    await service.advanceAll(); await service.advanceAll();
    expect(await received(root, requests[3].bundle!, "src/a.ts")).toBe("작업 폴더에서 고침");
    await reply(4, json({ results: [{ id: 2, verdict: "fixed", evidence: "막힘" }], findings: [] }));
    expect(latest()).toMatchObject({ status: "done", detail: "막은 것을 확인한 취약점은 2개입니다. 남은 취약점이 없습니다. 확인한 코드: fix/order." });
  });

  it("고치며 새로 만든 작업 폴더만, 합쳐지고 남은 변경과 쓰는 채팅이 없을 때 치운다 (#262)", async () => {
    const { root, work, database, start, reply, latest, service, settled, world } = setup();
    const old = path.join(root, "원래 있던 곳"); git(work, "worktree", "add", "-q", "-b", "old", old);
    const workspaces = new GitWorkspaceService(database, { dataDir: root });
    const round = async (folder: string): Promise<void> => {
      await start({ depth: "quick" }); const count = world.states.size; await reply(count, json({ findings: [finding("하나")] })); await reply(count + 1, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      world.answer = null; service.fix(1, { ids: [1] }, user); await settled();
      if (!fs.existsSync(folder)) git(work, "worktree", "add", "-q", "-b", "fix/new", folder);
      world.answer = json({ code: folder, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
      expect(await workspaces.cleanFixWorktrees()).toBe(0);
      await reply(count + 2, json({ results: [{ id: 1, verdict: "fixed" }], findings: [] })); expect(latest().status).toBe("done");
    };
    await round(old); expect(await workspaces.cleanFixWorktrees()).toBe(0); expect(fs.existsSync(old)).toBe(true);
    const made = path.join(root, "새로 만든 곳"); await round(made); write(made, "src/a.ts", "고침");
    expect(await workspaces.cleanFixWorktrees()).toBe(0);
    git(made, "commit", "-qam", "고침"); expect(await workspaces.cleanFixWorktrees()).toBe(0);
    git(work, "merge", "-q", "fix/new"); database.prepare("UPDATE chats SET worktree_path = ? WHERE id = 1").run(made); expect(await workspaces.cleanFixWorktrees()).toBe(0);
    database.prepare("UPDATE chats SET worktree_path = NULL WHERE id = 1").run(); expect(await workspaces.cleanFixWorktrees()).toBe(1);
    expect([fs.existsSync(made), fs.existsSync(old)]).toEqual([false, true]); expect(git(work, "branch", "--list", "fix/new")).toContain("fix/new");
    expect(await workspaces.cleanFixWorktrees()).toBe(0);
  });

  it("저장소 밖의 폴더를 적으면 보내지 않고 앞에서 보던 코드로 확인하며 이유를 남긴다 (#262)", async () => {
    const { root, start, reply, requests, latest, service, settled, world } = setup();
    await start({ depth: "quick" }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    const outside = path.join(root, "남의 폴더"); fs.mkdirSync(outside); git(outside, "init", "-q", "-b", "main"); commit(outside, "src/a.ts", "비밀");
    service.fix(1, { ids: [1] }, user); await settled(); world.answer = json({ code: outside, results: [{ id: 1, verdict: "fixed" }] });
    await service.advanceAll(); await service.advanceAll();
    expect(await received(root, requests[2].bundle!, "src/a.ts")).toBe("코드");
    expect(latest().notes.at(-1)).toContain("찾지 못해 이 채팅의 폴더의 코드로 확인했습니다");
  });

  it("고치기를 시키지 않고 고른 브랜치로 다시 확인만 하고, 처음 검사할 때도 브랜치를 고른다 (#262)", async () => {
    const { root, work, database, start, reply, requests, prompts, latest, service, settled } = setup();
    git(work, "switch", "-qc", "fix/done"); commit(work, "src/a.ts", "고친 코드"); git(work, "switch", "-q", "main");
    expect(await service.options(1)).toMatchObject({ codes: [{ id: "main", current: true }, { id: "fix/done", current: false, folder: null }] });
    await expect(service.retest(1, {}, user)).rejects.toThrow("결과가 없습니다");
    await start({ depth: "quick" }); await expect(service.retest(1, {}, user)).rejects.toThrow("끝난 뒤");
    await reply(1, json({ findings: [finding("하나"), finding("틀린 지적", { file: "src/b.ts" })] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }, { id: 2, verdict: "false" }] }));
    await expect(service.retest(1, { code: "없는 브랜치" }, user)).rejects.toThrow("찾지 못했습니다"); await expect(service.retest(1, { code: "--all" }, user)).rejects.toThrow("찾지 못했습니다"); expect(latest().status).toBe("done");
    // 확인은 새 채팅이 하므로 이 채팅의 터미널이 닫혀 있어도 된다.
    database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 1").run();
    await service.retest(1, { code: "fix/done" }, user); await settled();
    expect(prompts).toHaveLength(0); expect(requests[2].prompt).toContain("다시 확인]"); expect(requests[2].prompt).not.toContain("틀린 지적");
    expect(await received(root, requests[2].bundle!, "src/a.ts")).toBe("고친 코드");
    await reply(3, json({ results: [{ id: 1, verdict: "fixed", evidence: "막힘" }], findings: [] }));
    expect(latest()).toMatchObject({ status: "done", findings: [{ retest: "fixed" }, { status: "false" }] });
    await expect(service.retest(1, {}, user)).rejects.toThrow("다시 확인할 항목이 없습니다");
    await start({ depth: "quick", code: "fix/done" });
    expect(await received(root, requests[3].bundle!, "src/a.ts")).toBe("고친 코드"); expect(latest().settings.code).toBe("fix/done");
  });

  it("남은 것이 없을 때까지 고치고, 반박이 맞으면 문제 아님으로 뺀다 (#215)", async () => {
    const { round, prompts, requests, latest, notify } = await repeating(3);
    notify.mockClear();
    expect(prompts[0]).toContain("그대로 받아들이지 말고");
    await round({ results: [{ id: 1, verdict: "fixed", evidence: "주인 확인 추가" }, { id: 2, verdict: "rejected", evidence: "앞 필터가 막음" }, { id: 3, verdict: "fixed", evidence: "값 검사" }] },
      { results: [{ id: 1, verdict: "open", evidence: "목록 화면에서는 아직 됨" }, { id: 2, verdict: "false", evidence: "필터가 막는 것을 확인" }, { id: 3, verdict: "fixed", evidence: "막힘" }], findings: [finding("고치며 생긴 문제", { file: "src/new.ts" })] });
    // 반박은 고친 것과 나눠 보내고 근거를 직접 확인하게 한다.
    expect(requests[2].prompt.split("## 문제가 아니라고 반박한 것")[1]).toContain("앞 필터가 막음");
    expect(latest()).toMatchObject({ status: "running", phase: "fix", round: 2, findings: [{ id: 1, retest: "fixing" }, { id: 2, status: "false" }, { id: 3, retest: "fixed" }, { id: 4, retest: "fixing", status: "unconfirmed" }] });
    expect(notify).not.toHaveBeenCalled();
    expect(prompts[1]).toContain("목록 화면에서는 아직 됨"); expect(prompts[1]).toContain("고치며 생긴 문제"); expect(prompts[1]).not.toContain("문제3");
    await round({ results: [] }, { results: [{ id: 1, verdict: "fixed" }, { id: 4, verdict: "fixed" }] });
    expect(latest()).toMatchObject({ status: "done", detail: "막은 것을 확인한 취약점은 3개입니다. 남은 취약점이 없습니다." });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("의견이 두 번 갈리거나 사용자가 할 일이면 그 항목만 멈추고, 사용자가 문제 아님으로 정할 수 있다 (#215)", async () => {
    const { round, prompts, latest, service } = await repeating(2);
    const answer = { results: [{ id: 1, verdict: "rejected", evidence: "내부에서만 씀" }, { id: 2, verdict: "blocked", evidence: "키를 새로 발급해야 함" }] };
    await round(answer, { results: [{ id: 1, verdict: "open", evidence: "밖에서도 열림" }, { id: 2, verdict: "open", evidence: "옛 키가 살아 있음" }] });
    expect(latest().findings).toMatchObject([{ retest: "fixing", disputes: 1 }, { retest: "open", blocked: true }]);
    expect(prompts[1]).toContain("밖에서도 열림"); expect(prompts[1]).not.toContain("옛 키가");
    await round(answer, { results: [{ id: 1, verdict: "open", evidence: "밖에서도 열림" }] });
    expect(latest()).toMatchObject({ status: "done", detail: "막은 것을 확인한 취약점은 0개입니다. 1개는 의견이 갈려 직접 정해주세요. 1개는 아직 남았습니다.", findings: [{ disputes: 2, reply: "내부에서만 씀", retestNote: "밖에서도 열림" }, {}] });
    expect(service.dismiss(1, { id: 1 }, user).findings.find((item) => item.id === 1)).toMatchObject({ status: "false", evidence: "사용자가 문제가 아니라고 정했습니다." });
    expect(() => service.dismiss(1, { id: 1 }, user)).toThrow("찾을 수 없습니다");
  });

  it("다섯 번 고쳐도 남으면 멈추고, 한 번만 고치기는 되풀이하지 않는다 (#215)", async () => {
    const { round, prompts, latest, service, settled } = await repeating(1);
    for (let turn = 0; turn < 5; turn += 1) await round({ results: [{ id: 1, verdict: "fixed" }] }, { results: [{ id: 1, verdict: "open", evidence: "아직 됨" }] });
    expect(latest()).toMatchObject({ status: "done", round: 5, detail: expect.stringContaining("1개는 아직 남았습니다.") }); expect(prompts).toHaveLength(5);
    service.fix(1, { ids: [1] }, user); await settled();
    await round({ results: [] }, { results: [{ id: 1, verdict: "open" }] });
    expect(latest()).toMatchObject({ status: "done", round: 1, repeat: false }); expect(prompts).toHaveLength(6);
  });

  it("답의 모양을 읽지 못하면 같은 채팅에 한 번만 다시 묻고, 그래도 안 되면 안전하다고 하지 않는다", async () => {
    const { start, reply, requests, latest, sessions } = setup();
    await start({ depth: "quick" }); await reply(1, "문제가 없어 보입니다.");
    expect(requests[1]).toMatchObject({ prompt: RETRY_PROMPT, targetChatId: 101 });
    expect(sessions.stop).not.toHaveBeenCalled();
    await reply(2, "정말 없습니다.");
    expect(requests).toHaveLength(2);
    expect(latest()).toMatchObject({ status: "failed", detail: "검사 결과를 읽지 못했습니다." });
    expect(sessions.stop).toHaveBeenCalledWith(101, null);
  });

  it("일부 분야가 실패하면 찾은 것이 없어도 못 본 것을 알리고, 확인을 못 한 것은 확인 필요로 남긴다", async () => {
    const { start, reply, world, latest, service, requests } = setup();
    await start(); await reply(1, MAP);
    world.states.set("d2-102", { status: "failed" }); await service.advanceAll();
    await reply(3, json({ findings: [] }));
    expect(latest()).toMatchObject({ status: "done", detail: "취약점을 찾지 못했습니다. 검사 1개는 끝내지 못했습니다. 안전하다는 보장은 아닙니다." });
    await start({ depth: "quick" }); world.fail = "사용량 한도";
    await reply(requests.length, json({ findings: [finding("하나")] })); await service.advanceAll();
    expect(latest()).toMatchObject({ status: "done", detail: expect.stringContaining("일부는 확인하지 못했습니다."), findings: [{ status: "unconfirmed" }] });
  });

  it("고른 모델이 함께 찾고, 찾은 것은 찾지 않은 모델이 확인한다 (#253)", async () => {
    const { service, start, reply, requests, latest } = setup(8);
    expect(await service.options(1)).toMatchObject({ finders: ["codex"] });
    await expect(service.start(1, { finders: ["codex", "x"] }, user)).rejects.toThrow("공급자");
    await start({ depth: "quick", finders: ["codex", "claude", "codex"] });
    expect(requests.map((item) => item.provider)).toEqual(["codex", "claude"]);
    expect(latest().tasks).toMatchObject([{ provider: "codex", state: "running" }, { provider: "claude", state: "running" }]);
    await reply(1, json({ covered: "가", findings: [finding("둘 다", { line: 1 }), finding("코덱스만", { line: 2 })] }));
    await reply(2, json({ covered: "나", findings: [finding("같은 곳", { line: 1 }), finding("클로드만", { line: 3 })] }));
    expect(latest()).toMatchObject({ phase: "confirm", notes: ["전체 · Codex: 가", "전체 · Claude: 나"], findings: [{ title: "둘 다", by: ["codex", "claude"] }, { title: "코덱스만", by: ["codex"] }, { title: "클로드만", by: ["claude"] }] });
    const [first, second] = requests.slice(2).sort((left, right) => left.provider.localeCompare(right.provider));
    expect(requests).toHaveLength(4);
    expect(first).toMatchObject({ provider: "claude", prompt: expect.stringContaining("코덱스만") }); expect(first.prompt).not.toContain("클로드만");
    expect(second).toMatchObject({ provider: "codex", prompt: expect.stringContaining("클로드만") }); expect(second.prompt).not.toContain("코덱스만");
  });

  it("분야마다 고른 모델을 모두 보내고, 정한 모델이 있으면 그 모델만 확인한다 (#253)", async () => {
    const { start, reply, requests, database } = setup(16);
    await start({ finders: ["claude", "codex"], judge: "claude" });
    expect(requests.map((item) => item.provider)).toEqual(["claude"]);
    await reply(1, MAP);
    expect(requests.slice(1).map((item) => item.provider)).toEqual(["claude", "codex", "claude"]);
    await reply(2, json({ findings: [finding("하나")] })); await reply(3, json({ findings: [finding("둘", { line: 9 })] })); await reply(4, json({ findings: [] })); await reply(5, json({ findings: [] }));
    expect(requests.slice(4).map((item) => item.provider)).toEqual(["codex", "claude"]);
    // 공급자를 하나만 저장하던 때의 검사도 이어서 읽는다.
    database.prepare("UPDATE security_scans SET settings_json = json_remove(json_set(settings_json, '$.finder', 'codex'), '$.finders')").run();
    await reply(6, json({ results: [{ id: 1, verdict: "confirmed" }, { id: 2, verdict: "false" }] }));
    expect(database.prepare("SELECT status FROM security_scans").get()).toEqual({ status: "done" });
  });

  it("검사하는 컴퓨터의 코어 수에 맞춰 열고, 다른 컴퓨터의 사양을 모르면 하나씩 연다", async () => {
    for (const [cores, place, opened, remote] of [[2, "", 1, null], [4, "", 2, null], [16, "mac", 1, null], [2, "mac", 2, 10]] as const) {
      const { start, reply, requests } = setup(cores, remote);
      await start({ place }); await reply(1, MAP);
      expect(requests.length - 1).toBe(opened);
    }
  });

  it("멈추면 검사 채팅만 닫고, 너무 오래 걸리거나 채팅이 멈추면 끝낸다", async () => {
    const { start, service, latest, sessions, world, database } = setup();
    await start(); await service.stop(1, user);
    expect(latest().status).toBe("stopped"); expect(sessions.stop.mock.calls).toEqual([[101, null]]);
    await start({ depth: "quick" }); await expect(service.start(1, {}, user)).rejects.toThrow("이미 검사");
    // 작업 채팅을 중단해도 따로 도는 검사는 이어진다.
    await service.stopFix(1, user, "중단"); expect(latest().status).toBe("running");
    world.now += 91 * 60_000; await service.advanceAll();
    expect(latest()).toMatchObject({ status: "failed", detail: "너무 오래 걸려 멈췄습니다." });
    await start({ depth: "quick" }); database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 103").run();
    await service.advanceAll(); world.now += 4 * 60_000; await service.advanceAll();
    expect(latest()).toMatchObject({ status: "failed", detail: expect.stringContaining("답을 끝내지 않고") });
  });

  it("바뀐 코드만 볼 때 지난 검사 뒤의 변경을 앞 커밋과 견줄 수 있게 보내고, 바뀐 것이 없으면 거절한다", async () => {
    const { start, reply, requests, work, root, service } = setup();
    await start({ depth: "quick" }); await reply(1, json({ findings: [] }));
    await expect(service.start(1, { scope: "recent" }, user)).rejects.toThrow("바뀐 코드를 찾지 못했습니다");
    commit(work, "src/b.ts", "새 코드"); await start({ scope: "recent", depth: "quick" });
    expect(requests[1].prompt).toContain("git diff HEAD~1 HEAD");
    const copy = path.join(root, "copy"); fs.mkdirSync(copy); await checkoutBundle(copy, requests[1].branch, requests[1].bundle);
    expect(git(copy, "diff", "--name-only", "HEAD~1", "HEAD")).toBe("src/b.ts");
  });

  it("잘못된 설정, 저장소가 아닌 폴더, 진행 중인 과제가 있을 때의 고치기를 거절한다", async () => {
    const { service, work, start, reply, database } = setup();
    for (const [input, message] of [[{ depth: "무한" }, "범위와 깊이"], [{ scope: "example.com" }, "범위와 깊이"], [{ place: "없는 컴퓨터" }, "컴퓨터를 골라"], [{ finder: "x" }, "공급자"]] as const) await expect(service.start(1, input, user)).rejects.toThrow(message);
    await expect(service.start(9, {}, user)).rejects.toThrow("채팅을 찾을 수 없습니다");
    await start({ depth: "quick" }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
    database.prepare("INSERT INTO goal_runs(id, chat_id, goal, criteria, judge_provider, max_rounds, status, created_at) VALUES ('g', 1, '목표', '[]', 'codex', 3, 'running', '2026-12-25')").run();
    expect(() => service.fix(1, { ids: [1] }, user)).toThrow("끝난 뒤");
    fs.renameSync(path.join(work, ".git"), path.join(work, "git-old"));
    await expect(service.start(1, {}, user)).rejects.toThrow("Git 저장소가 아니어서");
  });
});

describe("작업 폴더 사본 (#213)", () => {
  it("검사할 코드의 브랜치와 날짜를 알리고, 훨씬 새 브랜치가 있을 때만 경고한다 (#255)", async () => {
    const work = temporary(); expect(await codeAge(work)).toBeNull();
    git(work, "init", "-q", "-b", "main"); expect(await codeAge(work)).toBeNull();
    const at = (date: string, name: string): void => { write(work, name, name); git(work, "add", "-A"); execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", name], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }); };
    at("2026-10-19T03:00:00Z", "a.ts"); git(work, "switch", "-qc", "feat/new"); at("2026-10-24T03:00:00Z", "b.ts"); git(work, "switch", "-q", "main");
    expect(await codeAge(work)).toMatchObject({ branch: "main", newer: null });
    git(work, "switch", "-q", "feat/new"); at("2026-12-26T03:00:00Z", "c.ts"); git(work, "switch", "-q", "main");
    const age = await codeAge(work);
    expect(age).toMatchObject({ branch: "main", newer: { branch: "feat/new", commits: 2 } }); expect(new Date(age!.committedAt).toISOString()).toBe("2026-10-19T03:00:00.000Z");
    git(work, "checkout", "-q", "--detach", "feat/new"); expect(await codeAge(work)).toMatchObject({ branch: null, newer: null });
  });

  it("브랜치와 작업 폴더를 지금 폴더, 최근 순서로 알려 주고 지운 폴더는 뺀다 (#262)", async () => {
    const root = temporary(); const work = path.join(root, "work"); fs.mkdirSync(work); git(work, "init", "-q", "-b", "main"); expect(await codePlaces(work)).toEqual([]);
    commit(work, "a", "1"); git(work, "branch", "feat/a"); const tree = path.join(root, "한글 폴더"); git(work, "worktree", "add", "-q", "-b", "feat/b", tree);
    const loose = path.join(root, "loose"); git(work, "worktree", "add", "-q", "--detach", loose);
    const places = await codePlaces(work); expect(places[0]).toMatchObject({ id: "main", folder: work, current: true });
    expect(Object.fromEntries(places.map((item) => [item.id, item.folder]))).toEqual({ main: work, "feat/a": null, "feat/b": tree, [loose]: loose });
    expect(await findCode(work, ` ${tree} `)).toMatchObject({ id: "feat/b" }); expect(await findCode(work, "refs/heads/feat/a")).toMatchObject({ id: "feat/a" });
    for (const wrong of ["", root, "/", "HEAD", "../work", "feat"]) expect(await findCode(work, wrong)).toBeNull();
    fs.rmSync(tree, { recursive: true }); expect(await findCode(work, "feat/b")).toMatchObject({ folder: null });
    expect((await codePlaces(loose))[0]).toMatchObject({ id: loose, branch: null, current: true });
  });

  it("커밋하지 않은 파일까지 담고 .gitignore와 첨부는 빼며, 작업 폴더와 스테이징은 그대로 둔다", async () => {
    const root = temporary(); const work = path.join(root, "work"); fs.mkdirSync(work); git(work, "init", "-q", "-b", "main");
    write(work, "처음.txt", "커밋 전"); await expect(exportSnapshot(work, null)).resolves.toBeTruthy();
    commit(work, ".gitignore", ".env\n"); commit(work, "a.txt", "1"); commit(work, "지운 파일.txt", "x");
    write(work, "a.txt", "2"); git(work, "add", "a.txt"); write(work, "a.txt", "3"); write(work, ".env", "SECRET=1"); write(work, ".web-agent-manager-uploads/1/첨부.txt", "x"); fs.rmSync(path.join(work, "지운 파일.txt"));
    const before = [git(work, "status", "--porcelain"), git(work, "rev-parse", "HEAD"), git(work, "for-each-ref")];
    const bundle = await exportSnapshot(work, null);
    expect([git(work, "status", "--porcelain"), git(work, "rev-parse", "HEAD"), git(work, "for-each-ref")]).toEqual(before);
    const copy = path.join(root, "copy"); fs.mkdirSync(copy); await checkoutBundle(copy, "wam/12345678/scan-1", bundle);
    expect(git(copy, "-c", "core.quotePath=false", "ls-files").split("\n").sort()).toEqual([".gitignore", "a.txt", "처음.txt"].sort());
    expect(fs.readFileSync(path.join(copy, "a.txt"), "utf8")).toBe("3");
    expect(git(copy, "rev-list", "--count", "HEAD")).toBe("1");
  });

  it("견줄 커밋은 지난 검사, 기본 브랜치, 마지막 커밋 순서로 고른다", async () => {
    const work = temporary(); git(work, "init", "-q", "-b", "main");
    expect(await changeBase(work, null)).toBeNull();
    commit(work, "a", "1"); const first = git(work, "rev-parse", "HEAD");
    expect(await changeBase(work, null)).toBeNull(); expect(await changeBase(work, first)).toBeNull();
    write(work, "a", "2"); expect(await changeBase(work, null)).toBe(first);
    git(work, "checkout", "-q", "-b", "feat"); commit(work, "b", "1"); const second = git(work, "rev-parse", "HEAD"); commit(work, "c", "1");
    expect(await changeBase(work, null)).toBe(first); expect(await changeBase(work, second)).toBe(second);
    expect(await changeBase(work, "0".repeat(40))).toBe(first);
  });
});

describe("연결된 컴퓨터에서 취약점 검사 (#213)", () => {
  it("프로젝트가 없는 컴퓨터에 사본을 보내 검사하고, 읽지 못한 답은 그 채팅에 다시 묻는다", async () => {
    const pc = installation([]); const { main } = await connect(installation([{ name: "shop" }]), pc);
    main.database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    main.sessions.start(7, false); write(main.directory(1), "src/a.ts", "커밋 전");
    pc.state.reply = (_chat, text) => text.includes(RETRY_PROMPT) ? json({ covered: "전체", findings: [finding("하나")] }) : text.includes("· 확인]") ? json({ results: [{ id: 1, verdict: "confirmed", evidence: "맥에서 재현" }] }) : "json을 빠뜨린 답";
    const { securityScans } = main.bridge;
    await securityScans.start(7, { depth: "quick", place: "node-1", judge: "codex", files: ["src/a.ts"] }, user);
    // 그 컴퓨터의 코어 수를 물어 온다(#253).
    expect(JSON.parse((main.database.prepare("SELECT settings_json FROM security_scans").get() as { settings_json: string }).settings_json)).toMatchObject({ cores: 8 });
    // 횟수가 아니라 시간으로 기다린다. 파일이 느린 컴퓨터에서는 사본을 푸는 데 오래 걸린다(#246).
    for (const end = Date.now() + 25_000; Date.now() < end && securityScans.latest(7)!.status === "running";) { await main.bridge.settleOpenDelegations(); await securityScans.advanceAll(); await new Promise((resolve) => setTimeout(resolve, 5)); }
    expect(securityScans.latest(7)!.detail).toContain("확인된 취약점 1개");
    expect(securityScans.latest(7)).toMatchObject({ status: "done", findings: [{ title: "하나", status: "confirmed", evidence: "맥에서 재현" }] });
    const chats = pc.database.prepare("SELECT worktree_path AS folder FROM chats").all() as Array<{ folder: string }>;
    expect(chats).toHaveLength(2);
    expect(fs.readFileSync(path.join(chats[0].folder, "src/a.ts"), "utf8")).toBe("커밋 전");
    expect(main.database.prepare("SELECT COUNT(*) AS count FROM chats WHERE origin = 'delegation'").get()).toEqual({ count: 0 });
  });

  it.each([true, false])("검사를 멈추면 다른 컴퓨터의 채팅도 닫는다. 연결돼 있음: %s (#252)", async (online) => {
    const pc = installation([]); const { main, link } = await connect(installation([{ name: "shop" }]), pc);
    main.database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    main.sessions.start(7, false); write(main.directory(1), "src/a.ts", "내용");
    pc.state.reply = () => null;
    const { securityScans } = main.bridge;
    await securityScans.start(7, { depth: "quick", place: "node-1", judge: "codex" }, user);
    const status = (): string | undefined => (pc.database.prepare("SELECT status FROM chats").get() as { status: string } | undefined)?.status;
    await vi.waitFor(() => { expect(status()).toBe("running"); expect(securityScans.latest(7)!.tasks[0].chatId).toBeTruthy(); }, { timeout: 25_000 });
    link.online = online;
    await securityScans.stop(7, user);
    if (!online) { await main.remote.sync(); expect(status()).toBe("running"); link.online = true; await main.remote.sync(); }
    await vi.waitFor(() => expect(status()).toBe("stopped"), { timeout: 10_000 });
    await vi.waitFor(() => expect(main.database.prepare("SELECT status, error FROM remote_delegations").get()).toEqual({ status: "failed", error: "사용자가 멈췄습니다." }));
  });

  it("사용자가 이어 쓰는 다른 컴퓨터의 채팅은 닫지 않는다 (#252)", async () => {
    const pc = installation([{ name: "shop" }]); const { main } = await connect(installation([{ name: "shop" }]), pc);
    pc.state.reply = () => null;
    const sent = await main.bridge.execute({ method: "delegation.send", params: { computer: "맥미니", sourceChatId: 7, provider: "codex", prompt: "확인" } }) as { delegation: { id: string } };
    pc.database.prepare("UPDATE chats SET origin = 'user'").run();
    await main.remote.stop(sent.delegation.id);
    expect(pc.database.prepare("SELECT status FROM chats").get()).toEqual({ status: "running" });
    expect(main.database.prepare("SELECT status FROM remote_delegations").get()).toEqual({ status: "failed" });
  });
});
