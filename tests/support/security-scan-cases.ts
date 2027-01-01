import { execFileSync } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe as suite, expect, it as test, vi } from "vitest";
import type { AuthUser, Provider } from "../../src/shared/types";
import type { AppConfig } from "../../src/server/core/config";
import { openDatabase } from "../../src/server/core/database";
import { SecurityScanService } from "../../src/server/services/security-scan";
import { parseDeclined, parseFindings, parseJudgements, parseMap, RETRY_PROMPT } from "../../src/server/services/security-scan-prompts";
import { codeAge, codePlaces, changeBase, exportSnapshot, findCode, snapshotChanges, stashedFiles, writeSnapshotFile, checkoutBundleFile, headCommit, snapshotEntries, SnapshotChangedError } from "../../src/server/services/task-workspaces";
import { GitWorkspaceService } from "../../src/server/services/git-workspaces";
import { ComputerUnreachableError, type VerificationRequest } from "../../src/server/services/verification-tasks";
import { connect, installation, runCleanups } from "./two-computers";

const cleanups: Array<() => void> = [];
// 실제 Git을 여러 번 실행한다. Git 실행이 느린 윈도우와 맥에서는 한 시험이 몇 분 걸리고, 폴더 정리도 10초를 넘길 때가 있다.
const LIMIT = process.platform === "linux" ? 60_000 : 600_000;
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); await runCleanups(); }, LIMIT);
const user = { id: 1, username: "admin", role: "admin" } as AuthUser;
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 }).trim();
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
  const world = { docker: (): "ready" | null => "ready", now: Date.parse("2026-12-25T03:00:00Z"), answer: null as string | null, failure: "", fail: "", offline: false, tries: 0, secret: Buffer.alloc(32, 1), states: new Map<string, { status: string; response?: string; attention?: string; messages?: unknown[] }>() };
  // 사본은 회차가 끝나면 지워지므로, 받은 묶음 파일을 따로 복사해 둔다.
  const requests: Array<VerificationRequest & { bundle: string }> = []; const received = path.join(root, "received"); fs.mkdirSync(received); const prompts: string[] = [];
  const sessions = { stop: vi.fn(async (chat: number, _user: null) => { database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(chat); }), deliverPromptIfRunning: vi.fn(async (_chat: number, text: string) => { prompts.push(text); return text; }) };
  const notify = vi.fn(async (..._args: unknown[]) => undefined);
  const service = new SecurityScanService({
    database, sessions: sessions as never, notifications: { notify } as never, now: () => world.now, finishedTurn: () => world.failure ? { error: world.failure } : world.answer === null ? null : { answer: world.answer }, hasOpenWork: () => false, scanSecret: () => world.secret, scanFolder: path.join(root, "scan-git"),
    startVerification: async (request) => {
      if (world.offline) { world.tries += 1; throw new ComputerUnreachableError("연결이 끊겼습니다."); }
      if (world.fail) throw new Error(world.fail);
      const bundle = path.join(received, `${requests.length}.bundle`); if (fs.existsSync(request.bundleFile)) fs.copyFileSync(request.bundleFile, bundle);
      requests.push({ ...request, bundle }); const id = request.targetChatId ?? 100 + requests.length;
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
  const settled = (): Promise<void> => vi.waitFor(() => expect((service as unknown as { advancing: Set<string> }).advancing.size).toBe(0), { timeout: 60_000 });
  const start = async (input: Record<string, unknown> = {}): Promise<void> => { await service.start(1, input, user); await settled(); };
  // index번째 요청에 답하고 다음 단계의 채팅을 열 때까지 돌린다.
  const reply = async (index: number, response: string): Promise<void> => { const key = [...world.states.keys()].find((item) => item.startsWith(`d${index}-`))!; world.states.set(key, { status: "completed", response }); await service.advanceAll(); await service.advanceAll(); };
  return { root, work, database, world, requests, prompts, sessions, notify, service, settled, start, reply, latest: () => service.latest(1)! };
}
export const PARTS = 8;

// 한 파일로 돌리면 윈도우에서 40분이 걸려, 시험을 차례로 나눠 맡은 파일들이 동시에 돌린다. part는 0부터다.
export function securityScanCases(part: number): void {
  let order = 0; let mine: Array<() => void> = [];
  const keep = (register: () => void): void => { if (order++ % PARTS === part) mine.push(register); };
  const it = Object.assign((name: string, run: () => void | Promise<void>): void => keep(() => test(name, run)), {
    each: <T>(values: readonly T[]) => (name: string, run: (...value: T extends unknown[] ? T : [T]) => void | Promise<void>): void => { for (const value of values) keep(() => test.each([value])(name, run as never)); },
    skipIf: (skip: boolean) => (name: string, run: () => void | Promise<void>): void => keep(() => test.skipIf(skip)(name, run)),
  });
  // 맡은 시험이 없는 묶음은 만들지 않는다. vitest가 빈 묶음을 오류로 본다.
  const describe = (name: string, options: { timeout?: number }, collect: () => void): void => { mine = []; collect(); const own = mine; if (own.length) suite(name, options, () => { for (const register of own) register(); }); };

  describe("검사 사본에 들어갈 파일", { timeout: LIMIT }, () => {
    const unpack = async (bundle: string): Promise<(file: string) => string | null> => {
      const folder = temporary(); await checkoutBundleFile(folder, "check", bundle);
      return (file) => fs.existsSync(path.join(folder, file)) ? fs.readFileSync(path.join(folder, file), "utf8") : null;
    };

    it("이름이 비밀로 보이는 미커밋 파일은 목록에도 사본에도 없다", async () => {
      const { work } = setup();
      const secrets = ["dev.db", "dev.db-wal", "dev.db-journal", "local.db.bak", "a.sqlite3-shm", "AuthKey_ABC.p8", "firebase-adminsdk-abc.json", "client_secret_123.json", "secret.json", "terraform.tfstate", "prod.tfvars", ".docker/config.json", "sub/.kube/config", ".pypirc", "id_rsa_work", ".envs/prod", "dump.sql", "db-backup.sql", ".claude/settings.local.json"];
      for (const file of secrets) write(work, file, "비밀");
      const normal = ["migrations/001_init.sql", "src/db.ts", "src/dbdump.ts", ".claude/settings.json"]; for (const file of normal) write(work, file, "코드");
      expect((await snapshotChanges(work)).sort()).toEqual([...normal].sort());
      const made = path.join(temporary(), "made.bundle"); await exportSnapshot(work, made, null); const read = await unpack(made);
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

    it("고치던 턴이 오류로 끝나면 확인으로 넘어가지 않고 이유와 함께 멈춘다", async () => {
      const { service, requests, start, reply, latest, settled, world } = setup();
      await start({ depth: "quick" }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      const count = requests.length; world.answer = null; service.fix(1, { ids: [1] }, user); await settled();
      world.failure = "invalid model"; await service.advanceAll(); await service.advanceAll();
      expect(latest()).toMatchObject({ status: "stopped", detail: expect.stringContaining("invalid model") }); expect(requests).toHaveLength(count);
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
      const folder = temporary(); await checkoutBundleFile(folder, "check", requests.at(-1)!.bundle);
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

    it("같은 프로젝트의 다른 채팅에서 검사해도 앞에서 커밋된 사용자의 파일을 가리고, 검사 도중 커밋된 것은 그 검사에 들어가지 않는다", async () => {
      const { database, service, requests, settled, reply, commitAll, work } = await fixing(); await service.stop(1, user); const count = requests.length;
      database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 1, 'claude', 't2', 'running', '다른 채팅')").run();
      await service.start(2, { files: [] }, user); await settled(); commitAll();
      expect((await service.files(2, null)).files.sort()).toEqual([...hidden].sort());
      await reply(count + 1, MAP); const read = await unpack(requests[count + 1].bundle); expect(git(work, "status", "--porcelain")).toBe("");
      expect([read("src/a.ts"), ...hidden.map(read)]).toEqual(["코드", null, null, "주소: 예시\n"]);
      // 새로 시작한 검사에는 고친 코드가 들어가고 사용자의 파일은 계속 빠진다.
      await service.stop(2, user); const next = requests.length; await service.start(2, { files: [] }, user); await settled(); const fresh = await unpack(requests[next].bundle);
      expect([fresh("src/a.ts"), ...hidden.map(fresh)]).toEqual(["고침", null, null, "주소: 예시\n"]);
    });

    it("두 채팅이 따로 고쳤어도 다른 채팅에서 나중에 커밋된 사용자의 파일을 가린다", async () => {
      const { database, service, settled, commitAll, work } = await fixing(); await service.stop(1, user);
      database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 1, 'claude', 't2', 'running', '다른 채팅')").run();
      database.prepare("INSERT INTO security_scans(id, chat_id, settings_json, phase, status, findings_json, created_at) SELECT 'other', 2, settings_json, phase, status, findings_json, created_at FROM security_scans WHERE chat_id = 1").run();
      write(work, "새 비밀.txt", "나중에 만든 비밀"); service.fix(1, { ids: [1] }, user); await settled(); await service.stop(1, user); commitAll();
      expect((await service.files(2, null)).files.sort()).toEqual([...hidden, "새 비밀.txt"].sort());
    });

    it("이미 검사하던 다른 채팅에는 그 뒤에 커밋된 사용자의 파일이 들어가지 않는다", async () => {
      const { database, service, requests, settled, reply, commitAll, work } = await fixing(); await service.stop(1, user); git(work, "stash", "-u", "-q"); database.prepare("DELETE FROM security_scan_memory").run();
      database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 1, 'claude', 't2', 'running', '다른 채팅')").run();
      const count = requests.length; await service.start(2, { files: [] }, user); await settled(); git(work, "stash", "pop", "-q");
      // 다른 채팅의 검사가 도는 사이 이 채팅에서 고치며 커밋한다.
      service.fix(1, { ids: [1] }, user); await settled(); commitAll(); await reply(count + 1, MAP);
      const read = await unpack(requests[count + 1].bundle); expect([read("src/a.ts"), ...hidden.map(read)]).toEqual(["코드", null, null, "주소: 예시\n"]);
    });

    it("고치기를 시킨 채팅과 프로젝트를 지워도, 같은 저장소의 하위 폴더나 옮기고 복제한 폴더에서도 사용자의 파일을 가린다", async () => {
      const { root, work, database, service, requests, settled, reply, commitAll } = await fixing(); commitAll(); await service.stop(1, user);
      const copy = path.join(root, "복제"); execFileSync("git", ["clone", "-q", work, copy]); const moved = path.join(root, "옮김");
      database.prepare("DELETE FROM chats").run(); database.prepare("DELETE FROM projects").run(); expect(database.prepare("SELECT COUNT(*) AS n FROM security_scans").get()).toEqual({ n: 0 });
      database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'demo', ?)").run(path.join(root, "검사용"));
      for (const [id, folder] of [[2, path.join(work, "src")], [3, copy], [4, moved]] as const) {
        if (folder === moved) fs.renameSync(work, moved);
        database.prepare("INSERT INTO projects(id, name, path) VALUES (?, ?, ?)").run(id, `p${id}`, folder); database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (?, ?, 'claude', ?, 'running', '새 채팅')").run(id, id, `n${id}`);
        expect((await service.files(id, null)).files.sort(), folder).toEqual([...hidden].sort());
        const count = requests.length; await service.start(id, { depth: "quick", files: [] }, user); await settled();
        const read = await unpack(requests[count].bundle); expect([read("src/a.ts"), ...hidden.map(read)], folder).toEqual(["고침", null, null, "주소: 예시\n"]);
        await reply(count + 1, json({ findings: [] }));
        if (folder !== copy) continue;
        // 복제한 곳에서 보고 고른 것은 원래 저장소의 기억이 남아 있어도 다시 가리지 않는다.
        await service.start(id, { depth: "quick", files: ["운영 접속.txt"] }, user); await settled(); expect((await unpack(requests.at(-1)!.bundle))("운영 접속.txt")).toBe("비밀 주소"); await reply(requests.length, json({ findings: [] }));
        expect((await service.files(id, null)).files.sort()).toEqual([".env", "설정.yml"]);
      }
    });

    it("커밋하지 않은 파일이 화면에 보여 줄 수보다 많아도 고치면서 커밋한 것을 가려내고, 다 적을 수 없으면 고치기를 시작하지 않는다", async () => {
      const { work, service, prompts, requests, settled, latest, world, commitAll } = await fixing(); await service.stop(1, user);
      for (let index = 0; index < 2_100; index += 1) write(work, `자료/${index}.txt`, `자료 ${index}`);
      let count = requests.length; world.answer = null; service.fix(1, { ids: [1] }, user); await vi.waitFor(() => expect(prompts.length).toBe(2), { timeout: 60_000 }); await settled(); commitAll();
      world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
      const read = await unpack(requests[count].bundle); expect([read("src/a.ts"), read("자료/0.txt"), read("자료/2099.txt"), ...hidden.map(read)]).toEqual(["고침", null, null, null, null, "주소: 예시\n"]);
      // 폴더만 남고 작업 폴더가 아니게 된 곳은 고치기를 막지 않는다.
      const left = path.join(work, "..", "남은 폴더"); git(work, "worktree", "add", "-q", "-b", "left", left); fs.rmSync(path.join(left, ".git")); await service.stop(1, user); world.answer = null; service.fix(1, { ids: [1] }, user); await vi.waitFor(() => expect(prompts.length).toBe(3), { timeout: 60_000 }); await settled(); git(work, "worktree", "prune");
      // 폴더를 읽지 못하면 무엇이 사용자의 파일인지 알 수 없다.
      await service.stop(1, user); count = prompts.length;
      const broken = path.join(work, "..", "깨진 폴더"); git(work, "worktree", "add", "-q", "-b", "broken", broken); fs.writeFileSync(path.join(work, ".git/worktrees", fs.readdirSync(path.join(work, ".git/worktrees"))[0], "index"), "깨짐");
      service.fix(1, { ids: [1] }, user); await settled();
      expect(prompts.length).toBe(count); expect(latest()).toMatchObject({ status: "failed", detail: expect.stringContaining("고치기를 시작하지 않았습니다") }); expect(latest().detail).toContain("깨진 폴더");
    });

    it("고쳐 둔 폴더에서 커밋한 파일은 다른 작업 폴더로 가져가 확인해도 가리고, 다른 폴더에서 따로 고친 것은 보낸다", async () => {
      for (const how of ["브랜치", "골라 담기", "따로 고침"]) {
        const { root, work, service, world, requests } = await fixing(); const count = requests.length; const made = path.join(root, "새 폴더"); const start = git(work, "rev-parse", "HEAD");
        if (how === "따로 고침") { git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(made, "설정.yml", "주소: 예시\n확인: 켬\n"); write(made, "src/a.ts", "고침"); git(made, "commit", "-qam", "고침"); }
        else {
          git(work, "switch", "-qc", "fix/x"); write(work, "설정.yml", "주소: 진짜\n확인: 켬\n"); write(work, "src/a.ts", "고침"); git(work, "commit", "-qam", "고침"); git(work, "switch", "-q", "main");
          git(work, "worktree", "add", "-q", ...(how === "브랜치" ? [made, "fix/x"] : ["-b", "fix/y", made, start])); if (how === "골라 담기") git(made, "cherry-pick", "fix/x");
        }
        world.answer = json({ code: made, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
        const read = await unpack(requests[count].bundle); expect([read("src/a.ts"), read("설정.yml")], how).toEqual(["고침", how === "따로 고침" ? "주소: 예시\n확인: 켬\n" : "주소: 예시\n"]);
      }
    });

    it.skipIf(process.platform !== "linux")("이름이 UTF-8이 아닌 파일도 목록에 보이고, 고르지 않으면 커밋됐어도 사본에 넣지 않는다", async () => {
      const { work, start, requests, reply, service, settled, commitAll } = await fixing(); await service.stop(1, user);
      const raw = (folder: string): Buffer => Buffer.concat([Buffer.from(`${folder}/`), Buffer.from([0xba, 0xf1, 0xb9, 0xd0]), Buffer.from(".txt")]); const shown = '"\\272\\361\\271\\320.txt"';
      fs.writeFileSync(raw(work), "깨진 이름의 비밀"); write(work, '"따옴표".txt', "따옴표 비밀"); write(work, "줄\n바꿈.txt", "줄바꿈 비밀");
      const odd = [shown, '"\\"\\353\\224\\260\\354\\230\\264\\355\\221\\234\\".txt"', '"\\354\\244\\204\\012\\353\\260\\224\\352\\277\\210.txt"'];
      expect((await service.files(1, null)).files).toEqual(expect.arrayContaining(odd));
      const has = async (index: number): Promise<boolean[]> => { const folder = temporary(); await checkoutBundleFile(folder, "check", requests[index].bundle); return [fs.existsSync(raw(folder)), fs.existsSync(path.join(folder, '"따옴표".txt')), fs.existsSync(path.join(folder, "줄\n바꿈.txt"))]; };
      let count = requests.length; await start({ depth: "quick", files: [] }); expect(await has(count)).toEqual([false, false, false]); await reply(count + 1, json({ findings: [finding("하나")] })); await reply(count + 2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      // 고치면서 커밋에 들어가거나 이름을 바꿔도 알아보고, 골랐을 때만 넣는다.
      service.fix(1, { ids: [1] }, user); await settled(); fs.copyFileSync(raw(work), path.join(work, "사본.txt")); commitAll(); await service.stop(1, user);
      expect((await service.files(1, null)).files).toEqual(expect.arrayContaining([...odd, "사본.txt"]));
      count = requests.length; await service.retest(1, { files: [] }, user); await settled(); expect(await has(count)).toEqual([false, false, false]); await reply(count + 1, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
      await service.retest(1, { files: [shown] }, user); await settled(); expect(await has(count + 1)).toEqual([true, false, false]);
    });

    it("고쳐 둔 내용을 새 작업 폴더로 옮겨 더 고쳐도, 커밋했든 안 했든 가리고 알린다", async () => {
      for (const how of ["커밋 안 함", "커밋", "같은 줄을 고침", "커밋을 다시 만듦"]) {
        const { root, work, service, world, requests, latest } = await fixing(); const count = requests.length; const made = path.join(root, "새 폴더");
        git(work, "stash", "-q"); git(work, "worktree", "add", "-q", "-b", "fix/x", made); git(made, "stash", "pop", "-q");
        write(made, "설정.yml", how === "같은 줄을 고침" ? "주소: '진짜' # 확인함\n" : "주소: 진짜\n확인: 켬\n"); write(made, "src/a.ts", "고침"); if (how !== "커밋 안 함") git(made, "commit", "-qam", "고침");
        if (how === "커밋을 다시 만듦") { write(made, "설정.yml", "주소: 진짜\n확인: 켬\n더: 켬\n"); git(made, "commit", "-qa", "--amend", "-m", "다시"); }
        world.answer = json({ code: made, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
        const read = await unpack(requests[count].bundle); expect([read("src/a.ts"), read("설정.yml")], how).toEqual(["고침", "주소: 예시\n"]); expect(latest().notes.join("\n"), how).toContain("설정.yml");
      }
    });

    it("커밋이 없던 저장소를 옮기거나 최근 기록만 복제해도 고치면서 커밋된 사용자의 파일을 가린다", async () => {
      for (const how of ["커밋 없던 저장소를 옮김", "최근 기록만 복제"]) {
        const { root, work, service, database, requests, settled, reply } = setup(); const empty = how === "커밋 없던 저장소를 옮김"; const secret = ["운영 접속.txt", ".env"];
        if (empty) { fs.rmSync(path.join(work, ".git"), { recursive: true }); git(work, "init", "-q", "-b", "main"); } else commit(work, "설정.yml", "주소: 예시\n");
        write(work, "운영 접속.txt", "비밀 주소"); write(work, ".env", "KEY=진짜"); if (!empty) write(work, "설정.yml", "주소: 진짜\n");
        await service.start(1, { depth: "quick", files: ["src/a.ts"] }, user); await settled(); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
        service.fix(1, { ids: [1] }, user); await settled(); write(work, "src/a.ts", "고침"); git(work, "add", "-A"); git(work, "commit", "-qm", "고침"); await service.stop(1, user);
        const folder = path.join(root, "옮긴 곳"); if (empty) fs.renameSync(work, folder); else execFileSync("git", ["clone", "-q", "--depth", "1", `file://${work}`, folder]);
        database.prepare("INSERT INTO projects(id, name, path) VALUES (2, 'p2', ?)").run(folder); database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (2, 2, 'claude', 'n2', 'running', '새 채팅')").run();
        const expected = empty ? secret : [...secret, "설정.yml"]; expect((await service.files(2, null)).files, how).toEqual(expect.arrayContaining(expected));
        const count = requests.length; await service.start(2, { depth: "quick", files: [] }, user); await settled(); const read = await unpack(requests[count].bundle);
        // 복제한 곳에는 되돌릴 옛 내용이 없어 뺀다.
        expect(expected.map(read), how).toEqual(expected.map(() => null)); if (!empty) expect(read("src/a.ts")).toBe("고침");
      }
    });

    it("저장소에만 적힌 변환으로 암호화하는 파일은 평문을 보내지 않고 커밋된 내용으로 보낸 것을 알린다", async () => {
      const { work, service, start, requests, latest } = setup();
      git(work, "config", "filter.crypt.clean", "tr a-z b-za"); git(work, "config", "filter.crypt.smudge", "tr b-za a-z"); git(work, "config", "filter.crypt.required", "true"); commit(work, ".gitattributes", "*.key.yml filter=crypt\n"); commit(work, "s.key.yml", "plain\n");
      expect(git(work, "status", "--porcelain")).toBe(""); expect(git(work, "show", "HEAD:s.key.yml")).toBe("qmbjo"); expect((await service.files(1, null)).files).toEqual([]);
      write(work, "s.key.yml", "plain changed\n"); write(work, "new.key.yml", "plain new\n"); write(work, "src/b.ts", "일반");
      expect(await service.files(1, null)).toEqual({ files: ["src/b.ts"], total: 1, unconverted: 2 });
      await start({ files: ["src/b.ts", "s.key.yml", "new.key.yml"] }); const read = await unpack(requests[0].bundle);
      expect([read("s.key.yml"), read("new.key.yml"), read("src/b.ts")]).toEqual(["qmbjo\n", null, "일반"]); expect(latest().notes.join("\n")).toContain("s.key.yml");
    });

    // 본 적 없는 내용이 어느 이름으로든 사본에 들어갔는지 보려고 사본의 모든 내용을 이어 붙인다.
    const contents = async (bundle: string): Promise<string> => { const folder = temporary(); await checkoutBundleFile(folder, "check", bundle); return git(folder, "ls-files", "-s", "-z").split("\0").filter(Boolean).map((line) => git(folder, "cat-file", "-p", line.split(" ")[1])).join("\n"); };
    // 검사하고 고치기를 시킨 뒤, change가 고친 것을 답하고 다시 확인에 보낸 사본을 돌려준다.
    const rounds = (world: ReturnType<typeof setup>) => {
      const { service, settled, reply, requests, start } = world;
      return {
        begin: async (files: string[] = []): Promise<void> => { await start({ depth: "quick", files }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] })); },
        fix: async (change: () => string | void): Promise<string> => {
          world.world.answer = null; service.fix(1, { ids: [1] }, user); await settled(); const code = change() ?? ""; const count = requests.length;
          world.world.answer = json({ code, results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
          const text = await contents(requests[count].bundle); await reply(count + 1, json({ results: [{ id: 1, verdict: "open" }], findings: [] })); return text;
        },
      };
    };

    it("통째로 무시한 폴더에 있던 파일은 이름이 특이해도 무시가 풀렸을 때 가린다", async () => {
      for (const committed of [false, true]) {
        const world = setup(); const { work, latest } = world; const { begin, fix } = rounds(world); const raw = Buffer.concat([Buffer.from(`${work}/private/`), Buffer.from([0xba, 0xf1]), Buffer.from(".txt")]); const linux = process.platform === "linux";
        commit(work, ".gitignore", linux ? "private/\n비밀\t방/\n" : "private/\n비밀 방/\n"); write(work, "private/a.txt", "비밀 하나"); write(work, linux ? "private/m\nemo.txt" : "private/m emo.txt", "비밀 둘"); write(work, linux ? "비밀\t방/\"b\".txt" : "비밀 방/b.txt", "비밀 셋"); if (linux) fs.writeFileSync(raw, "비밀 넷");
        await begin(); const text = await fix(() => { write(work, ".gitignore", "dist/\n"); write(work, "src/a.ts", "고침"); if (committed) { git(work, "add", "-A"); git(work, "commit", "-qm", "고침"); } });
        expect(text).toContain("고침"); expect(text).not.toContain("비밀"); expect(latest().notes.join("\n")).toContain(linux ? "4개는" : "3개는");
      }
    });

    it("암호화해 커밋한 파일의 평문은 옮기거나 복사하거나 규칙을 바꿔도 보내지 않는다", async () => {
      for (const scope of ["--local", "--global"]) for (const how of ["옮김", "새 폴더에서 옮김", "복사", "규칙을 바꿔 고침", "규칙을 바꿔 커밋"]) {
        const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const saved = process.env.GIT_CONFIG_GLOBAL; process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig"); cleanups.push(() => { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; });
        git(work, "config", scope, "filter.crypt.clean", "tr a-z b-za"); git(work, "config", scope, "filter.crypt.smudge", "tr b-za a-z");
        commit(work, ".gitattributes", "secrets/** filter=crypt\n"); write(work, "secrets/prod.yml", "password: plain\n");
        // 방금 만든 파일이 아니라야 Git이 고친 것으로 보지 않는다.
        fs.utimesSync(path.join(work, "secrets/prod.yml"), 1e9, 1e9); git(work, "add", "-A"); git(work, "commit", "-qm", "비밀"); await begin();
        const text = await fix(() => {
          const made = path.join(root, "새 폴더"); const folder = how === "새 폴더에서 옮김" ? made : work; if (folder === made) git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(folder, "src/a.ts", "고침");
          if (how.endsWith("옮김")) { fs.mkdirSync(path.join(folder, "config")); git(folder, "mv", "secrets/prod.yml", "config/prod.yml"); }
          else if (how === "복사") { fs.mkdirSync(path.join(folder, "config")); fs.copyFileSync(path.join(folder, "secrets/prod.yml"), path.join(folder, "config/prod.yml")); }
          else { write(folder, ".gitattributes", "other/** filter=crypt\n"); write(folder, "secrets/prod.yml", "password: plain\nmore: yes\n"); if (how.endsWith("커밋")) { git(folder, "add", "-A"); git(folder, "commit", "-qm", "고침"); } }
          return folder === work ? "" : folder;
        });
        expect(text, `${scope} ${how}`).toContain("고침"); expect(text, `${scope} ${how}`).not.toContain("plain"); expect(latest().notes.join("\n"), `${scope} ${how}`).toContain("prod.yml");
      }
    });

    it("앞 회차에 고친 파일이나 보고 고른 파일에 나중에 옮겨 온 사용자의 내용도 가린다", async () => {
      for (const how of ["고친 파일", "고른 파일"]) {
        const world = setup(); const { root, work, latest, service, requests, settled, reply } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더");
        commit(work, "conf.yml", "주소: 예시\n"); write(work, "conf.yml", "주소: 예시\n암호: 진짜비밀\n"); await begin();
        let text = await fix(() => { git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(made, "conf.yml", "주소: 예시\n확인: 켬\n"); return made; });
        expect(text).toContain("확인: 켬"); expect(text).not.toContain("진짜비밀");
        if (how === "고른 파일") { await service.retest(1, { code: "fix/x", files: ["conf.yml"] }, user); await settled(); await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] })); }
        // 사용자의 내용이 없는 동안에는 앞에서 고친 것을 계속 보낸다.
        text = await fix(() => { write(made, "conf.yml", "주소: 예시\n확인: 켬\n더: 켬\n"); return made; }); expect(text, how).toContain("더: 켬");
        text = await fix(() => { write(made, "conf.yml", "주소: 예시\n확인: 켬\n암호: 진짜비밀\n더: 켬\n"); write(made, "src/a.ts", "고침"); return made; });
        expect(text, how).toContain("고침"); expect(text, how).not.toContain("진짜비밀"); expect(latest().notes.join("\n"), how).toContain("conf.yml");
        // 보고 고르면 그 내용은 다음에도 가리지 않는다.
        await service.retest(1, { code: "fix/x", files: ["conf.yml"] }, user); await settled(); expect(await contents(requests.at(-1)!.bundle), how).toContain("진짜비밀"); await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
        text = await fix(() => { write(made, "conf.yml", "주소: 예시\n암호: 진짜비밀\n끝: 켬\n"); return made; }); expect(text, how).toContain("끝: 켬");
      }
    });

    it("고친 파일에 다음 회차 전에 사용자가 직접 넣은 내용은 가린다", async () => {
      const world = setup(); const { work, latest } = world; const { begin, fix } = rounds(world); commit(work, "conf.yml", "주소: 예시\n"); await begin();
      expect(await fix(() => { write(work, "conf.yml", "주소: 예시\n확인: 켬\n"); })).toContain("확인: 켬");
      write(work, "conf.yml", "주소: 예시\n확인: 켬\n암호: 진짜비밀\n");
      const text = await fix(() => { write(work, "conf.yml", "주소: 예시\n확인: 켬\n암호: 진짜비밀\n더: 켬\n"); write(work, "src/a.ts", "고침"); });
      expect(text).toContain("고침"); expect(text).not.toContain("진짜비밀"); expect(latest().notes.join("\n")).toContain("conf.yml");
    });

    it("고치기 전에 stash에 넣어 둔 내용은 고치면서 꺼내 더 고쳐도 가린다", async () => {
      for (const how of ["그대로", "더 고침", "커밋"]) {
        const world = setup(); const { work, latest } = world; const { begin, fix } = rounds(world); commit(work, "conf.yml", "주소: 예시\n");
        write(work, "staged.txt", "스테이징 비밀"); git(work, "add", "staged.txt"); write(work, "conf.yml", "주소: 예시\n암호: 진짜비밀\n"); write(work, "memo.txt", "메모 비밀"); git(work, "stash", "-q", "-u"); write(work, "conf.yml", "주소: 예시\n나중: 둘째비밀\n"); git(work, "stash", "-q"); await begin();
        const text = await fix(() => {
          git(work, "stash", "pop", "-q", "stash@{1}"); if (how !== "그대로") { write(work, "conf.yml", "주소: 예시\n암호: 진짜비밀\n더: 켬\n"); write(work, "memo.txt", "메모 비밀 더"); }
          write(work, "src/a.ts", "고침"); if (how === "커밋") { git(work, "add", "-A"); git(work, "commit", "-qm", "고침"); }
        });
        expect(text, how).toContain("고침"); expect(text, how).not.toContain("비밀"); for (const file of ["conf.yml", "memo.txt", "staged.txt"]) expect(latest().notes.join("\n"), how).toContain(file);
      }
    });

    it.each(["", "conf/local.yml\n", "conf/\n"])("다른 브랜치나 예전 커밋에 같은 이름의 예시가 있어도 커밋하지 않은 진짜 값은 더 고쳐도 가린다 (.gitignore: %j)", async (ignored) => {
      const example = "host: example\n"; const real = "host: example\npassword: 진짜비밀\n"; const file = "conf/local.yml";
      for (const how of ["새 폴더", "새 폴더에서 커밋", "원래 폴더에서 커밋", "stash", "깨끗하게 고침"]) {
        const label = `${JSON.stringify(ignored)} ${how}`; const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const old = path.join(root, "옛 폴더"); const made = path.join(root, "새 폴더");
        commit(work, ".gitignore", `dist/\n${ignored}`); git(work, "worktree", "add", "-q", "-b", "old", old); write(old, file, example); git(old, "add", "-f", file); git(old, "commit", "-qm", "예시"); write(work, file, real);
        if (how === "stash") git(work, "stash", "-q", ignored ? "-a" : "-u"); await begin();
        const text = await fix(() => {
          const folder = how.startsWith("새 폴더") || how === "깨끗하게 고침" ? made : work; if (folder === made) git(work, "worktree", "add", "-q", "-b", "fix/x", made, ...how === "깨끗하게 고침" ? ["old"] : []);
          if (how === "stash") git(work, "stash", "pop", "-q"); write(folder, ".gitignore", "dist/\n"); write(folder, "src/a.ts", "고침"); write(folder, file, `${how === "깨끗하게 고침" ? example : real}timeout: 30\n`);
          if (how.endsWith("커밋")) { git(folder, "add", "-A"); git(folder, "commit", "-qm", "고침"); } return folder === work ? "" : folder;
        });
        expect(text, label).toContain("고침"); expect(text, label).not.toContain("진짜비밀");
        if (how === "깨끗하게 고침") expect(text, label).toContain("timeout: 30"); else expect(latest().notes.join("\n"), label).toContain(file);
      }
    });

    it("예시를 커밋에서 뺀 뒤 넣은 진짜 값과, 예시를 보고 고른 뒤 옮겨 온 진짜 값도 가린다", async () => {
      const example = "host: example\n"; const real = "host: example\npassword: 진짜비밀\n"; const file = "conf/local.yml";
      for (const how of ["새 폴더", "원래 폴더에서 커밋"]) {
        const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더"); commit(work, file, example); await begin(); expect(await fix(() => write(work, "src/a.ts", "첫 고침"))).toContain("첫 고침");
        git(work, "rm", "-q", "--cached", file); commit(work, ".gitignore", "dist/\nconf/\n"); write(work, file, real);
        const text = await fix(() => { const folder = how === "새 폴더" ? made : work; if (folder === made) git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(folder, ".gitignore", "dist/\n"); write(folder, file, `${real}timeout: 30\n`); write(folder, "src/a.ts", "둘째 고침"); if (folder === work) { git(work, "add", "-A"); git(work, "commit", "-qm", "고침"); } return folder === work ? "" : folder; });
        expect(text, how).toContain("둘째 고침"); expect(text, how).not.toContain("진짜비밀"); expect(latest().notes.join("\n"), how).toContain(file);
      }
      const world = setup(); const { root, work, latest, service, requests, settled, reply } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더"); commit(work, ".gitignore", "dist/\nconf/\n"); write(work, file, real); await begin();
      await fix(() => { git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(made, "src/a.ts", "첫 고침"); return made; }); write(made, ".gitignore", "dist/\n"); write(made, file, example);
      await service.retest(1, { code: "fix/x", files: [file, ".gitignore", "src/a.ts"] }, user); await settled(); expect(await contents(requests.at(-1)!.bundle)).toContain("host: example"); await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
      expect(await fix(() => { write(made, file, `${example}timeout: 30\n`); return made; })).toContain("timeout: 30");
      const text = await fix(() => { write(made, file, `${real}timeout: 30\n`); write(made, "src/a.ts", "둘째 고침"); return made; }); expect(text).toContain("둘째 고침"); expect(text).not.toContain("진짜비밀"); expect(latest().notes.join("\n")).toContain(file);
    });

    it("암호화해 커밋하는 파일을 stash에 넣어 두었어도 꺼낸 평문을 보내지 않는다", async () => {
      for (const how of ["복사", "옮김", "더 고쳐 규칙을 바꿈", "새 파일을 복사", "규칙도 stash에 있음", "줄 끝을 바꿈"]) {
        const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const saved = process.env.GIT_CONFIG_GLOBAL; process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig"); cleanups.push(() => { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; });
        git(work, "config", "--global", "filter.crypt.clean", "tr a-z b-za"); git(work, "config", "--global", "filter.crypt.smudge", "tr b-za a-z"); if (how === "줄 끝을 바꿈") git(work, "config", "core.autocrlf", "true");
        const rule = "secrets/** filter=crypt\n"; const name = how === "새 파일을 복사" ? "secrets/new.yml" : "secrets/prod.yml"; if (how !== "규칙도 stash에 있음") commit(work, ".gitattributes", rule); commit(work, "secrets/prod.yml", "host: sample\n");
        if (how === "규칙도 stash에 있음") write(work, ".gitattributes", rule); write(work, name, "host: sample\npassword: plain\n"); git(work, "stash", "-q", "-u"); await begin();
        const text = await fix(() => {
          git(work, "stash", "pop", "-q"); write(work, "src/a.ts", "고침"); fs.mkdirSync(path.join(work, "config"));
          if (how === "옮김") git(work, "mv", name, "config/prod.yml"); else if (how === "더 고쳐 규칙을 바꿈") { write(work, ".gitattributes", "other/** filter=crypt\n"); write(work, name, "host: sample\npassword: plain\nmore: yes\n"); } else fs.copyFileSync(path.join(work, name), path.join(work, "config/prod.yml"));
        });
        expect(text, how).toContain("고침"); expect(text, how).not.toContain("plain"); expect(latest().notes.join("\n"), how).toContain(how.startsWith("더 고쳐") ? name : "config/prod.yml");
      }
      // 규칙이 아직 stash에만 있으면 커밋된 평문을 깨끗하게 고친 것은 보낸다.
      const { work, ...world } = setup(); const { begin, fix } = rounds({ work, ...world }); commit(work, "secrets/prod.yml", "host: sample\n"); write(work, ".gitattributes", "secrets/** filter=crypt\n"); write(work, "secrets/prod.yml", "host: sample\npassword: plain\n"); git(work, "stash", "-q", "-u"); await begin();
      expect(await fix(() => write(work, "secrets/prod.yml", "host: sample\nmore: yes\n"))).toContain("more: yes");
    });

    it("저장소에만 적힌 변환으로 암호화한 파일이 stash에 있으면 풀어 볼 수 없어 고치기를 시작하지 않고 이유를 알린다", async () => {
      const world = setup(); const { work, service, settled, latest } = world; const { begin } = rounds(world); git(work, "config", "filter.crypt.clean", "tr a-z b-za"); git(work, "config", "filter.crypt.smudge", "tr b-za a-z");
      commit(work, ".gitattributes", "secrets/** filter=crypt\n"); commit(work, "secrets/prod.yml", "host: sample\n"); write(work, "secrets/prod.yml", "host: sample\npassword: plain\n"); git(work, "stash", "-q"); await begin();
      service.fix(1, { ids: [1] }, user); await settled(); const said = `${latest().detail ?? ""}\n${latest().notes.join("\n")}`; expect(said).toContain("stash"); expect(said).toContain("secrets/prod.yml"); expect(git(work, "stash", "list")).not.toBe("");
    });

    it.each(["줄이 많음", "1MB가 넘음"])("크게 고친 파일(%s)을 보고 골라도 고르지 않은 다른 큰 파일은 가리고, 고른 파일은 더 고쳐도 보낸다", async (size) => {
      const big = (name: string, size: string, extra = ""): string => `${Array.from({ length: size === "줄이 많음" ? 12_000 : 3 }, (_, index) => `${name}줄${index}`).join("\n")}\n${size === "줄이 많음" ? "" : `${"가".repeat(400_000)}\n`}${extra}`;
      for (const how of ["커밋 안 함", "커밋"]) {
        const label = `${size} ${how}`; const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더");
        commit(work, "data/a.txt", "처음\n"); commit(work, "data/b.txt", "처음\n"); write(work, "data/a.txt", big("가", size)); write(work, "data/b.txt", big("나", size, "암호: 진짜비밀\n")); await begin(["data/a.txt"]);
        const text = await fix(() => {
          git(work, "worktree", "add", "-q", "-b", "fix/x", made); for (const name of ["a", "b"]) write(made, `data/${name}.txt`, `${fs.readFileSync(path.join(work, `data/${name}.txt`), "utf8")}더: ${name}\n`); write(made, "src/a.ts", "고침");
          if (how === "커밋") git(made, "commit", "-qam", "고침"); return made;
        });
        expect(text.includes("진짜비밀"), label).toBe(false); expect(latest().notes.join("\n"), label).toContain("data/b.txt"); expect(text.includes("더: a") && text.includes("고침"), label).toBe(true);
      }
      // 가린 뒤에 보고 고른 큰 파일도 다음 회차에 더 고친 것을 보낸다.
      const world = setup(); const { work, service, settled, requests, reply } = world; const { begin, fix } = rounds(world); commit(work, "data/a.txt", "처음\n"); write(work, "data/a.txt", big("가", size)); await begin();
      expect((await fix(() => write(work, "src/a.ts", "고침"))).includes("가줄1\n")).toBe(false); await service.retest(1, { files: ["data/a.txt"] }, user); await settled(); await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
      expect((await fix(() => write(work, "data/a.txt", big("가", size, "더: 켬\n")))).includes("더: 켬")).toBe(true);
    });

    it("보고 고른 파일이라도 스테이징에만 남아 있던 내용은 가린다", async () => {
      for (const how of ["그대로 커밋", "더 고쳐 커밋"]) {
        const world = setup(); const { work, latest } = world; const { begin, fix } = rounds(world); commit(work, "conf.yml", "주소: 예시\n");
        write(work, "conf.yml", "주소: 예시\n암호: 진짜비밀\n"); git(work, "add", "conf.yml"); write(work, "conf.yml", "주소: 예시\n확인: 켬\n"); await begin(["conf.yml"]);
        const text = await fix(() => { if (how === "더 고쳐 커밋") { write(work, "conf.yml", "주소: 예시\n암호: 진짜비밀\n확인: 켬\n"); git(work, "add", "conf.yml"); } write(work, "src/a.ts", "고침"); git(work, "add", "src/a.ts"); git(work, "commit", "-qm", "고침"); git(work, "checkout", "--", "conf.yml"); });
        expect(text, how).toContain("고침"); expect(text, how).not.toContain("진짜비밀"); expect(latest().notes.join("\n"), how).toContain("conf.yml");
      }
    });

    it("앞 회차에 고치는 쪽이 치워 둔 사용자의 내용은 원래 폴더가 깨끗해졌어도 다음 회차에 가린다", async () => {
      const real = "주소: 예시\n암호: 진짜비밀\n더: 켬\n";
      for (const how of ["다른 브랜치에 커밋", "이름 없는 커밋", "저장소 밖에 복사", "stash를 버림"]) {
        const world = setup(); const { root, work, latest, service } = world; const { begin, fix } = rounds(world); commit(work, "conf.yml", "주소: 예시\n"); write(work, "conf.yml", "주소: 예시\n암호: 진짜비밀\n"); await begin(); let made = "";
        expect(await fix(() => {
          if (how === "저장소 밖에 복사") { fs.copyFileSync(path.join(work, "conf.yml"), path.join(root, "보관.yml")); git(work, "checkout", "--", "conf.yml"); }
          else if (how === "stash를 버림") { git(work, "stash", "-q"); made = git(work, "rev-parse", "stash@{0}"); git(work, "stash", "drop", "-q"); }
          else { git(work, "checkout", "-q", ...how === "다른 브랜치에 커밋" ? ["-b", "fix/a"] : ["--detach"]); write(work, "conf.yml", real); git(work, "commit", "-qam", "고침"); made = git(work, "rev-parse", "HEAD"); git(work, "checkout", "-q", "main"); }
        }), how).not.toContain("진짜비밀");
        const text = await fix(() => {
          if (how === "저장소 밖에 복사") write(work, "conf.yml", `${fs.readFileSync(path.join(root, "보관.yml"), "utf8")}더: 켬\n`);
          else if (how === "stash를 버림") { git(work, "checkout", made, "--", "conf.yml"); write(work, "conf.yml", real); }
          else { if (how === "이름 없는 커밋") git(work, "branch", "fix/a", made); return "fix/a"; }
        });
        expect(text, how).toContain("주소: 예시"); expect(text, how).not.toContain("진짜비밀"); expect(latest().notes.join("\n"), how).toContain("conf.yml");
        if (how === "다른 브랜치에 커밋") expect((await service.files(1, "fix/a")).files).toContain("conf.yml");
      }
    });

    it.each(["text eol=crlf", "working-tree-encoding=UTF-16LE", "ident"])("줄 끝이나 글자 방식을 바꿔 두는 파일(%s)도 옮기거나 더 고친 사용자의 내용을 가린다", async (rule) => {
      const plain = (text: string): string => text.replaceAll("\0", ""); // UTF-16으로 들어간 글도 찾는다.
      for (const how of ["stash에서 꺼내 복사", "이름을 바꿔 복사", "새 폴더에서 더 고침", "규칙 없이 더 고침"]) {
        const label = `${rule} ${how}`; const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더"); const encode = (text: string): Buffer => Buffer.from(text, rule.includes("UTF-16") ? "utf16le" : "utf8");
        const file = path.join(work, "conf/a.txt"); const save = (at: string, text: string): void => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, encode(text)); };
        commit(work, ".gitattributes", `conf/** ${rule}\n`); save(file, "$Id$\nhost: sample\n"); git(work, "add", "-A"); git(work, "commit", "-qm", "설정"); save(file, "$Id$\nhost: sample\npassword: realsecret\n"); if (how.startsWith("stash")) git(work, "stash", "-q"); await begin();
        const text = plain(await fix(() => {
          write(work, "src/a.ts", "고침"); if (how.startsWith("stash")) git(work, "stash", "pop", "-q");
          if (how.endsWith("복사")) { fs.mkdirSync(path.join(work, "config")); fs.copyFileSync(file, path.join(work, "config/a.txt")); return; }
          git(work, "worktree", "add", "-q", "-b", "fix/x", made); if (how.startsWith("규칙 없이")) write(made, ".gitattributes", ""); write(made, "src/a.ts", "고침"); fs.writeFileSync(path.join(made, "conf/a.txt"), Buffer.concat([fs.readFileSync(file), encode("more: yes\n")])); git(made, "add", "-A"); git(made, "commit", "-qm", "고침"); return made;
        }));
        expect(text, label).toContain("고침"); expect(text, label).not.toContain("realsecret"); expect(latest().notes.join("\n"), label).toContain(how.endsWith("복사") ? "config/a.txt" : "conf/a.txt");
      }
    });

    it("stash의 파일은 이름이 특이해도 꺼냈을 때의 내용번호를 적고, 크기만 큰 파일 때문에 멈추지 않는다", async () => {
      const work = temporary(); git(work, "init", "-q"); commit(work, ".gitattributes", "* text eol=crlf\n*.bin -text\n"); const raw = Buffer.concat([Buffer.from(`${work}/`), Buffer.from([0xba, 0xf1]), Buffer.from(".txt")]);
      const names = ["보통 이름.txt", " 앞칸.txt", process.platform === "win32" ? "줄 바꿈.txt" : "줄\n바꿈.txt"]; names.forEach((name, index) => write(work, name, `비밀 ${index}\r\n`)); if (process.platform === "linux") fs.writeFileSync(raw, "비밀 3\r\n");
      fs.writeFileSync(path.join(work, "큰 파일.bin"), Buffer.alloc(25 * 1024 * 1024, 1)); write(work, "큰 글.txt", "가나다\r\n".repeat(200_000)); git(work, "stash", "-q", "-u");
      const { ids } = await stashedFiles(work, () => ""); const id = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
      for (let index = 0; index < (process.platform === "linux" ? 4 : 3); index += 1) expect(ids, String(index)).toContain(id(`비밀 ${index}\r\n`));
    });

    // 시험하는 동안만 쓰는 전역 설정에 암호화 필터를 적는다.
    const globalFilter = (root: string, work: string, name: string, clean: string, smudge: string): void => {
      const saved = process.env.GIT_CONFIG_GLOBAL; process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig"); cleanups.push(() => { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; });
      git(work, "config", "--global", `filter.${name}.clean`, clean); git(work, "config", "--global", `filter.${name}.smudge`, smudge);
    };
    const flip = ["tr a-z b-za", "tr b-za a-z"] as const;

    it.each(["추적 안 함", "스테이징만 함"])("암호화해 커밋할 새 파일(%s)을 보고 골라도 평문은 가리고 암호문은 계속 보낸다", async (state) => {
      const file = "secrets/new.yml"; const real = "password: plainsecret\n";
      for (const how of ["복사", "새 폴더에 복사", "새 폴더에서 커밋", "규칙을 바꿔 더 고침", "그대로 더 고침"]) {
        const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더"); globalFilter(root, work, "crypt", ...flip);
        commit(work, ".gitattributes", "secrets/** filter=crypt\n"); write(work, file, real); if (state !== "추적 안 함") git(work, "add", file); await begin([file]);
        const text = await fix(() => {
          const folder = how.startsWith("새 폴더") ? made : work; if (folder === made) git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(folder, "src/a.ts", "고침");
          if (how.includes("더 고침")) { if (how.startsWith("규칙")) write(work, ".gitattributes", "other/** filter=crypt\n"); write(work, file, `${real}more: yes\n`); } else write(folder, "config/prod.yml", real);
          if (how.endsWith("커밋")) { git(made, "add", "-A"); git(made, "commit", "-qm", "고침"); } return folder === work ? "" : folder;
        });
        expect(text, how).toContain("고침"); expect(text, how).not.toContain("plainsecret"); if (how === "그대로 더 고침") expect(text).toContain("npsf: zft"); else expect(latest().notes.join("\n"), how).toContain(how.startsWith("규칙") ? file : "config/prod.yml");
      }
    });

    it.each(["줄이 많음", "1MB가 넘음"])("크게 고친 암호화 파일(%s)은 가린 뒤에 골라도 평문을 보내지 않는다", async (size) => {
      const file = "secrets/prod.yml"; const real = `password: plainsecret\n${size === "줄이 많음" ? Array.from({ length: 12_000 }, (_, index) => `line${index}`).join("\n") : "x".repeat(1_100_000)}\n`;
      for (const how of ["규칙을 바꿔 더 고침", "옮김"]) for (const stashed of [false, true]) {
        const label = `${how} ${stashed}`; const world = setup(); const { root, work, latest, service, settled, requests, reply } = world; const { begin, fix } = rounds(world); globalFilter(root, work, "crypt", ...flip);
        commit(work, ".gitattributes", "secrets/** filter=crypt\n"); commit(work, file, "host: sample\n"); write(work, file, real); if (stashed) git(work, "stash", "-q"); await begin();
        expect(await fix(() => { write(work, "src/a.ts", "첫 고침"); if (stashed) git(work, "stash", "pop", "-q"); })).toContain("첫 고침");
        await service.retest(1, { files: [file, "src/a.ts"] }, user); await settled(); expect((await contents(requests.at(-1)!.bundle)).includes("qbttxpse"), label).toBe(true); await reply(requests.length, json({ results: [{ id: 1, verdict: "open" }], findings: [] }));
        const text = await fix(() => { write(work, "src/a.ts", "둘째 고침"); if (how === "옮김") git(work, "mv", file, "prod.yml"); else { write(work, ".gitattributes", "other/** filter=crypt\n"); write(work, file, `${real}more: yes\n`); } });
        expect(text.includes("둘째 고침"), label).toBe(true); expect(text.includes("plainsecret"), label).toBe(false); expect(latest().notes.join("\n"), label).toContain(how === "옮김" ? "prod.yml" : file);
      }
    });

    it("암호화 파일의 스테이징이나 마지막 커밋에만 남은 평문도 꺼내 옮기거나 더 고치면 가린다", async () => {
      const file = "secrets/prod.yml";
      for (const where of ["스테이징", "마지막 커밋"]) for (const how of ["복사", "규칙을 바꿔 더 고침"]) {
        const label = `${where} ${how}`; const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); globalFilter(root, work, "crypt", ...flip); const real = "host: sample\npassword: plainsecret\n";
        commit(work, ".gitattributes", "secrets/** filter=crypt\n"); commit(work, file, where === "스테이징" ? "host: sample\n" : real); if (where === "스테이징") { write(work, file, real); git(work, "add", file); } write(work, file, "host: other\n"); await begin([file]);
        const text = await fix(() => { git(work, "checkout", ...where === "스테이징" ? [] : ["HEAD"], "--", file); write(work, "src/a.ts", "고침"); if (how === "복사") write(work, "config/prod.yml", fs.readFileSync(path.join(work, file), "utf8")); else { write(work, ".gitattributes", "other/** filter=crypt\n"); write(work, file, `${real}more: yes\n`); } });
        expect(text, label).toContain("고침"); expect(text, label).not.toContain("plainsecret"); expect(latest().notes.join("\n"), label).toContain(how === "복사" ? "config/prod.yml" : file);
      }
    });

    it("커밋할 때 글을 다듬기만 하는 변환을 쓰는 파일은 보고 고르면 더 고쳐도 보낸다", async () => {
      const world = setup(); const { root, work } = world; const { begin, fix } = rounds(world); globalFilter(root, work, "tidy", "grep -v '^output'", "cat"); commit(work, ".gitattributes", "*.note filter=tidy\n"); write(work, "a.note", "print hello\noutput 12345\n"); await begin(["a.note"]);
      expect(await fix(() => write(work, "a.note", "print hello\noutput 12345\nprint world\n"))).toContain("print world");
      expect(await fix(() => write(work, "b.txt", "output 12345\n고침"))).toContain("고침");
    });

    it.each(["커밋 안 함", "커밋"])("비밀번호는 앞뒤에 다른 글이 붙거나 이름이 바뀌거나 빈칸·따옴표·구분자가 섞여 있어도 가린다 (%s)", async (how) => {
      const cases: Array<[string, string, string]> = [
        ['{\n  "password": ""\n}\n', '{\n  "password": "Xk9#mP2$vL5!"\n}\n', '{\n  "password": "Xk9#mP2$vL5!",\n  "timeout": 30\n}\n'],
        ["password: x\n", "password: Xk9#mP2$vL5!\n", "password: 'Xk9#mP2$vL5!' # 확인\n"],
        ["PASS=\n", "PASS=Xk9#mP2$vL5!\n", 'export KEY="Xk9#mP2$vL5!";\n'],
        ['pass = ""\n', 'pass = "my dog Xk9 is ok"\n', 'key = ["my dog Xk9 is ok"]\n'],
        ["PASS=\n", "PASS=Xk9=mP2:vL5;q\n", "KEY=Xk9=mP2:vL5;q\n"],
        ["password: x\n", "password: blue fish jump over me\n", "passphrase: blue fish jump over me\n"],
        ["pw=\n", "pw=blue fish jump over me\n", "key=blue fish jump over me\n"],
        ["password: x\n", "password: Xk9'mP2\"vL5\n", "passwd: Xk9'mP2\"vL5\n"],
        ["password: x\n", "password: Xk9'mP2\"vL5\n", "{ \"passwd\": \"Xk9'mP2\\\"vL5\" }\n"],
        ["DB_PASS=\n", "DB_PASS=Xk9#mP2$vL5!\n", "DATABASE_URL=postgres://app:Xk9#mP2$vL5!@db/app\n"],
        ["url: x\n", "url: postgres://app:Xk9#mP2$vL5!@db/app\n", "password: Xk9#mP2$vL5!\n"],
        ["auth: x\n", "auth: Xk9#mP2$vL5!\n", "auth: basic-Xk9#mP2$vL5!\n"],
        ["token: x\n", "token: Xk9abcdef123456\n", "token: bearerXk9abcdef123456z\n"],
      ];
      const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더"); const name = (index: number): string => `c${index}/conf`;
      cases.forEach(([before], index) => write(work, name(index), before)); git(work, "add", "-A"); git(work, "commit", "-qm", "설정"); cases.forEach(([, real], index) => write(work, name(index), real)); await begin();
      const text = await fix(() => { git(work, "worktree", "add", "-q", "-b", "fix/x", made); cases.forEach(([, , moved], index) => write(made, name(index), moved)); write(made, "src/a.ts", "고침"); if (how === "커밋") git(made, "commit", "-qam", "고침"); return made; });
      expect(text).toContain("고침"); expect(text.split("\n").filter((line) => /Xk9|blue fish/.test(line))).toEqual([]); expect(latest().notes.join("\n")).toContain(`${cases.length}개는 사본에서 뺐습니다`);
    });

    it("사용자가 많이 고쳐 둔 파일과 비밀번호를 넣은 파일도, 그 글을 옮기지 않고 새로 고친 것은 보낸다", async () => {
      const world = setup(); const { root, work } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더"); const lines = (from: number, count: number): string => Array.from({ length: count }, (_, index) => `export const item${from + index} = compute(source, ${from + index}, "이름 ${from + index}");\n`).join("");
      write(work, "src/big.ts", lines(1000, 50)); write(work, "config.json", '{\n  "password": ""\n}\n'); git(work, "add", "-A"); git(work, "commit", "-qm", "처음");
      write(work, "src/big.ts", `${lines(1000, 50)}${lines(5000, 700)}`); write(work, "config.json", '{\n  "password": "Xk9#mP2$vL5!"\n}\n'); await begin();
      const text = await fix(() => { git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(made, "config.json", '{\n  "password": "",\n  "timeout": 30\n}\n'); write(made, "src/big.ts", `${lines(1000, 50)}if (!allowed(user)) throw new Error("거절");\n`); return made; });
      expect(text).toContain('"timeout": 30'); expect(text).toContain("거절");
    });

    it.each(["sparse-checkout", "skip-worktree"])("작업 폴더에서 빼 둔(%s) 암호화 파일을 고치면서 풀어 옮기거나 더 고쳐도 평문을 보내지 않는다", async (kind) => {
      for (const how of ["복사", "규칙을 바꿔 더 고침"]) {
        const file = "secrets/p.yml"; const real = "host: sample\npassword: plainsecret\n"; const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); globalFilter(root, work, "crypt", ...flip);
        commit(work, ".gitattributes", "secrets/** filter=crypt\n"); commit(work, file, real); if (kind === "sparse-checkout") git(work, "sparse-checkout", "set", "src"); else { git(work, "update-index", "--skip-worktree", file); fs.rmSync(path.join(work, file)); } expect(fs.existsSync(path.join(work, file))).toBe(false); await begin();
        const text = await fix(() => {
          if (kind === "sparse-checkout") git(work, "sparse-checkout", "disable"); else { git(work, "update-index", "--no-skip-worktree", file); git(work, "checkout", "--", file); }
          write(work, "src/a.ts", "고침"); if (how === "복사") write(work, "config/p.yml", fs.readFileSync(path.join(work, file), "utf8")); else { write(work, ".gitattributes", "other/** filter=crypt\n"); write(work, file, `${real}more: yes\n`); }
        });
        expect(text, how).toContain("고침"); expect(text, how).not.toContain("plainsecret"); expect(latest().notes.join("\n"), how).toContain(how === "복사" ? "config/p.yml" : file);
      }
    });

    // 규칙 파일(.gitattributes)까지 작업 폴더에 없게 만드는 방법과, 고치면서 다시 꺼내는 방법
    const real = "host: sample\npassword: plainsecret\n"; const away = (work: string): void => fs.rmSync(path.join(work, "secrets"), { recursive: true });
    it.each<[string, "루트" | "하위", (work: string) => void, (work: string) => void]>([
      ["cone 방식 sparse-checkout", "하위", (work) => git(work, "sparse-checkout", "set", "--cone", "src"), (work) => git(work, "sparse-checkout", "disable")],
      ["sparse-index", "하위", (work) => git(work, "sparse-checkout", "set", "--cone", "--sparse-index", "src"), (work) => git(work, "sparse-checkout", "disable")],
      ["루트 파일까지 뺀 sparse-checkout", "루트", (work) => git(work, "sparse-checkout", "set", "--no-cone", "/src/"), (work) => git(work, "sparse-checkout", "disable")],
      ["폴더째 지운 skip-worktree", "하위", (work) => { git(work, "update-index", "--skip-worktree", "secrets/p.yml", "secrets/.gitattributes"); away(work); }, (work) => { git(work, "update-index", "--no-skip-worktree", "secrets/p.yml", "secrets/.gitattributes"); git(work, "checkout", "--", "secrets"); }],
      ["폴더째 지움", "하위", away, (work) => git(work, "checkout", "--", "secrets")],
      ["지운 것을 스테이징함", "하위", (work) => git(work, "rm", "-rq", "secrets"), (work) => git(work, "checkout", "HEAD", "--", "secrets")],
      ["고쳐 스테이징한 뒤 지움", "하위", (work) => { write(work, "secrets/p.yml", real.replace("plainsecret", "nextsecret")); git(work, "add", "-A"); away(work); }, (work) => git(work, "checkout", "--", "secrets")],
      ["규칙만 고쳐 둠", "하위", (work) => { write(work, "secrets/.gitattributes", "*.txt filter=crypt\n"); fs.rmSync(path.join(work, "secrets/p.yml")); }, (work) => { git(work, "checkout", "--", "secrets/.gitattributes"); git(work, "checkout", "--", "secrets/p.yml"); }],
    ])("암호화 규칙 파일이 작업 폴더에 없어도(%s) 암호화 파일을 풀어 옮기거나 더 고친 평문을 보내지 않는다", async (_kind, place, hide, show) => {
      for (const how of ["복사", "규칙을 바꿔 더 고침"]) {
        const file = "secrets/p.yml"; const rules = place === "루트" ? ".gitattributes" : "secrets/.gitattributes"; const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); globalFilter(root, work, "crypt", ...flip);
        commit(work, rules, place === "루트" ? "secrets/** filter=crypt\n" : "*.yml filter=crypt\n"); commit(work, file, real); expect(git(work, "show", `HEAD:${file}`)).not.toContain("plainsecret");
        hide(work); await begin();
        const text = await fix(() => {
          show(work); const opened = fs.readFileSync(path.join(work, file), "utf8"); expect(opened).toMatch(/plainsecret|nextsecret/); write(work, "src/a.ts", "고침");
          if (how === "복사") write(work, "config/p.yml", opened); else { write(work, rules, "other/** filter=crypt\n"); write(work, file, `${opened}more: yes\n`); }
        });
        expect(text, how).toContain("고침"); expect(text, how).not.toMatch(/plainsecret|nextsecret/); expect(latest().notes.join("\n"), how).toContain(how === "복사" ? "config/p.yml" : file);
      }
    });

    it("암호화 규칙 파일을 지운 채 stash에 넣어 두었어도 스테이징해 둔 암호화 파일의 평문을 보내지 않는다", async () => {
      const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); globalFilter(root, work, "crypt", ...flip);
      commit(work, "secrets/.gitattributes", "*.yml filter=crypt\n"); commit(work, "secrets/p.yml", "password: x\n"); write(work, "secrets/p.yml", real); git(work, "add", "-A"); away(work); git(work, "stash", "-q"); await begin();
      const text = await fix(() => { git(work, "checkout", "stash^2", "--", "secrets"); write(work, "src/a.ts", "고침"); write(work, "config/p.yml", fs.readFileSync(path.join(work, "secrets/p.yml"), "utf8")); });
      expect(text).toContain("고침"); expect(text).not.toContain("plainsecret"); expect(latest().notes.join("\n")).toContain("config/p.yml");
    });

    it("글을 다듬기만 하는 변환은 규칙 파일이 작업 폴더에 없어도 고친 내용을 보낸다", async () => {
      const world = setup(); const { root, work } = world; const { begin, fix } = rounds(world); globalFilter(root, work, "tidy", "sed 's/ *$//'", "cat");
      commit(work, "docs/.gitattributes", "*.md filter=tidy\n"); commit(work, "docs/a.md", "제목 하나\n본문 둘\n"); git(work, "sparse-checkout", "set", "--cone", "src"); await begin();
      const text = await fix(() => { git(work, "sparse-checkout", "disable"); write(work, "docs/a.md", "제목 하나\n본문 둘\n고친 줄 셋\n"); }); expect(text).toContain("고친 줄 셋");
    });

    it("고쳐 둔 글의 지문은 서버의 비밀키 없이 맞혀 볼 수 없다", async () => {
      const world = setup(); const { work, database } = world; const { begin, fix } = rounds(world); const line = "password: Zq8#kk2!vv";
      commit(work, "config.yml", "password: x\n"); write(work, "config.yml", `${line}\n`); await begin(); const text = await fix(() => write(work, "src/a.ts", "고침")); expect(text).toContain("고침"); expect(text).not.toContain("Zq8#");
      const saved = (database.prepare("SELECT memory_json FROM security_scan_memory").all() as Array<{ memory_json: string }>).map((row) => row.memory_json).join("\n"); expect(saved).toContain("config.yml"); expect(saved).not.toContain(world.world.secret.toString("base64")); expect(saved).not.toContain(world.world.secret.toString("hex"));
      const guesses = [line, "Zq8#kk2!vv", ...[8, 16].flatMap((size) => Array.from({ length: line.length - size + 1 }, (_, at) => line.slice(at, at + size)))];
      for (const guess of guesses) for (const encoding of ["base64url", "hex"] as const) expect(saved, guess).not.toContain(createHash("sha256").update(`config.yml\n${guess}`).digest(encoding).slice(0, 12));
    });

    it("비밀키가 바뀌어 지문을 견줄 수 없으면 고쳐 둔 파일은 어떻게 바뀌어도 가린다", async () => {
      const world = setup(); const { root, work, latest } = world; const { begin, fix } = rounds(world); const made = path.join(root, "새 폴더");
      commit(work, "config.yml", "password: x\n"); write(work, "config.yml", "password: Zq8#kk2!vv\n"); await begin();
      const text = await fix(() => { git(work, "worktree", "add", "-q", "-b", "fix/x", made); write(made, "config.yml", "key: Zq8#kk2!vv\n"); write(made, "src/a.ts", "고침"); world.world.secret = Buffer.alloc(32, 2); return made; });
      expect(text).toContain("고침"); expect(text).not.toContain("Zq8#"); expect(latest().notes.join("\n")).toContain("config.yml");
      // 바뀐 키로 다시 적은 뒤에도 앞의 것을 잊지 않는다.
      const again = await fix(() => { write(made, "config.yml", "key: Zq8#kk2!vv\nmore: yes\n"); write(made, "src/a.ts", "또 고침"); return made; }); expect(again).toContain("또 고침"); expect(again).not.toContain("Zq8#");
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

  describe("취약점 검사 답 읽기 (#213)", {}, () => {
    it("마지막 json 블록만 쓰고 모양이 틀린 값은 버린다", () => {
      expect(parseFindings(`${json({ findings: [finding("예시")] })}\n${json({ covered: "전체", findings: [finding("진짜", { severity: "몰라요", line: -1 }), { title: "파일 없음" }, "글"] })}`)).toMatchObject({ covered: "전체", findings: [{ title: "진짜", severity: "medium", line: null }] });
      expect(parseFindings(json({ findings: [] }))).toEqual({ covered: "", findings: [] });
      expect(parseDeclined(json({ declined: "할 수 없습니다.", findings: [] }))).toBe("할 수 없습니다.");
      for (const value of [{ findings: [] }, { declined: "일부만", findings: [finding("하나")] }, { declined: "", findings: [] }]) expect(parseDeclined(json(value))).toBeNull();
      for (const answer of ["", "찾지 못했습니다.", "```json\n{깨짐\n```", json([1])]) expect(parseFindings(answer)).toBeNull();
      expect(parseMap(MAP, 1)).toMatchObject({ areas: [{ name: "권한" }], dropped: ["주입"] }); expect(parseMap(MAP, 2)?.dropped).toEqual([]);
      expect(parseMap(json({ areas: [] }), 3)).toBeNull();
      expect(parseJudgements(json({ results: [{ id: 1, verdict: "confirmed" }, { id: 2, verdict: "아마" }] }), ["confirmed"])).toMatchObject([{ id: 1, severity: null }]);
    });
  });

  describe("취약점 검사 (#213)", { timeout: LIMIT }, () => {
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
      const copy = path.join(root, "copy"); fs.mkdirSync(copy); await checkoutBundleFile(copy, requests[2].branch, requests[2].bundle);
      expect(fs.readFileSync(path.join(copy, "src/a.ts"), "utf8")).toBe("고친 코드");
      expect(requests[2]).toMatchObject({ provider: "codex", prompt: expect.stringContaining("[WAM 취약점 검사 · 다시 확인]") });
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
      const copy = fs.mkdtempSync(path.join(root, "copy-")); await checkoutBundleFile(copy, "wam/12345678/scan-1", bundle);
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

    it("고치다가 같은 파일의 다른 줄에 같은 이름의 문제가 새로 생기면 따로 적어 이어서 고친다 (#433)", async () => {
      const { round, prompts, latest } = await repeating(1);
      // 이미 아는 문제를 그대로 다시 적은 것은 늘리지 않는다.
      await round({ results: [{ id: 1, verdict: "fixed" }] }, { results: [{ id: 1, verdict: "fixed" }], findings: [finding("문제1", { line: 1 }), finding("문제1", { line: 80 }), finding("문제1", { line: 80 })] });
      expect(latest()).toMatchObject({ status: "running", phase: "fix", round: 2, findings: [{ id: 1, line: 1, retest: "fixed" }, { id: 2, line: 80, retest: "fixing" }] }); expect(latest().findings).toHaveLength(2);
      expect(prompts[1]).toContain("\"line\": 80");
      await round({ results: [{ id: 2, verdict: "fixed" }] }, { results: [{ id: 2, verdict: "fixed" }], findings: [] });
      expect(latest()).toMatchObject({ status: "done", detail: "막은 것을 확인한 취약점은 2개입니다. 남은 취약점이 없습니다." });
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

    it("고친 뒤에는 찾은 모델이 먼저 확인하고, 고친 모델은 다른 모델이 거절하거나 한도에 걸렸을 때만 확인한다 (#265)", async () => {
      for (const [finders, order] of [[["codex", "claude"], ["codex", "claude"]], [["claude"], ["codex", "claude"]]] as const) for (const blocked of ["거절", "한도"]) {
        const { service, start, reply, requests, latest, world, settled, sessions } = setup(8); await start({ depth: "quick", finders: [...finders] });
        const at = finders.length; await reply(1, json({ findings: [finding("하나")] })); if (at === 2) await reply(2, json({ findings: [] }));
        await reply(at + 1, json({ results: [{ id: 1, verdict: "confirmed" }] })); service.fix(1, { ids: [1] }, user); await settled();
        world.answer = json({ results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
        const retest = at + 2; expect(requests.slice(at + 1).map((item) => item.provider)).toEqual([order[0]]);
        if (blocked === "거절") await reply(retest, json({ declined: "할 수 없음" }));
        else { const key = [...world.states.keys()].find((item) => item.startsWith(`d${retest}-`))!; world.states.set(key, { status: "sent", attention: "rate_limited" }); await service.advanceAll(); await service.advanceAll(); expect(sessions.stop).toHaveBeenCalledWith(Number(key.split("-")[1]), null); }
        expect(requests.slice(at + 1).map((item) => item.provider)).toEqual(order);
        // 고친 모델도 한도에 걸리면 넘길 곳이 없으므로 풀리길 기다린다.
        const last = [...world.states.keys()].find((item) => item.startsWith(`d${retest + 1}-`))!; world.states.set(last, { status: "sent", attention: "rate_limited" }); await service.advanceAll(); await service.advanceAll(); expect(requests).toHaveLength(retest + 1); expect(latest()).toMatchObject({ status: "running", phase: "retest" });
        await reply(retest + 1, json({ results: [{ id: 1, verdict: "resolved" }], findings: [] })); expect(latest().status).toBe("done");
      }
    });

    it("다른 컴퓨터와 연결이 잠깐 끊기면 넘기지 않고 같은 모델로 다시 보낸다 (#266)", async () => {
      for (const back of [true, false]) {
        const { service, start, reply, requests, latest, world, settled } = setup(8, 10); await start({ depth: "quick", finders: ["codex", "claude"], place: "mac" });
        await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ findings: [] }));
        await reply(3, json({ results: [{ id: 1, verdict: "confirmed" }] })); service.fix(1, { ids: [1] }, user); await settled();
        world.offline = true; world.answer = json({ results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll();
        expect(latest()).toMatchObject({ phase: "retest", status: "running", tasks: [{ provider: "codex", state: "pending", error: "연결이 끊겼습니다." }] });
        // 매번 사본을 새로 만들지 않게 간격을 둔다.
        await service.advanceAll(); expect(world.tries).toBe(1);
        if (back) {
          world.offline = false; world.now += 31_000; await service.advanceAll();
          expect(latest().tasks).toMatchObject([{ provider: "codex", state: "running", error: "" }]); expect(requests.slice(3).map((item) => item.provider)).toEqual(["codex"]);
        } else {
          world.now += 31 * 60_000; await service.advanceAll();
          expect(latest()).toMatchObject({ status: "done", findings: [{ retest: "unknown" }] }); expect(requests).toHaveLength(3);
        }
      }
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
      const copy = path.join(root, "copy"); fs.mkdirSync(copy); await checkoutBundleFile(copy, requests[1].branch, requests[1].bundle);
      expect(git(copy, "diff", "--name-only", "HEAD~1", "HEAD")).toBe("src/b.ts");
    });

    // 이름이 같아도 볼 것이 다르면 다른 분야다. 하나를 아무도 보지 못했는데 모두 본 검사로 적던 일이 있었다.
    it.each([
      ["한 분야를 모든 모델이 못 봄", ["권한", "주입"], ["codex", "claude"], "주입"],
      ["이름이 같은 두 분야 가운데 하나를 모든 모델이 못 봄", ["권한", "권한"], ["codex", "claude"], "권한 (관리 화면의 역할 확인)"],
      ["한 모델이 못 본 곳을 다른 모델이 봄", ["권한", "권한"], ["codex"], null],
    ] as Array<[string, string[], Provider[], string | null]>)("보지 못한 곳이 있는 검사는 알리고, 다음 '최근 변경' 검사의 기준으로 쓰지 않는다: %s (#433)", async (_name, names, failing, missed) => {
      const { work, world, service, requests, start, reply, latest } = setup(16); const head = (): string => git(work, "rev-parse", "HEAD");
      await start({ depth: "quick" }); await reply(1, json({ findings: [] })); const whole = head(); world.now += 60_000;
      // 둘째 분야는 failing의 모델이 모두 실패한다.
      commit(work, "src/b.ts", "새 코드"); const partial = head(); await start({ finders: ["codex", "claude"] });
      await reply(2, json({ overview: "주문 서버", areas: [{ name: names[0], focus: "주문 조회의 주인 확인" }, { name: names[1], focus: "관리 화면의 역할 확인" }] }));
      for (let index = 2; index < requests.length; index += 1) {
        const { provider, prompt } = requests[index];
        if (!prompt.includes("관리 화면의 역할 확인") || !failing.includes(provider)) { await reply(index + 1, json({ covered: "맡은 곳", findings: [] })); continue; }
        world.states.set([...world.states.keys()][index], { status: "failed" }); await service.advanceAll(); await service.advanceAll();
      }
      expect(requests).toHaveLength(6); expect(latest()).toMatchObject({ status: "done", detail: expect.stringContaining(`검사 ${failing.length}개는 끝내지 못했습니다.`) });
      expect(latest().notes.filter((note) => note.startsWith("일부만"))).toEqual(missed ? [`일부만 검사했습니다. 보지 못한 곳: ${missed}`] : []);
      // 빠진 곳이 있으면 그 앞에 빠짐없이 본 검사부터 다시 본다.
      world.now += 60_000; commit(work, "src/c.ts", "더 새 코드"); await start({ scope: "recent", depth: "quick" });
      expect(latest().settings).toMatchObject({ scope: "recent", base: missed ? whole : partial });
      const copy = temporary(); await checkoutBundleFile(copy, "check", requests[6].bundle);
      expect(git(copy, "diff", "--name-only", "HEAD~1", "HEAD").split("\n")).toEqual(missed ? ["src/b.ts", "src/c.ts"] : ["src/c.ts"]);
    });

    it("정한 수보다 많이 나눈 분야는 보지 못한 곳으로 알리고, 그 검사를 다음 '최근 변경' 검사의 기준으로 쓰지 않는다 (#433)", async () => {
      const { database, requests, start, reply, latest } = setup(16); await start();
      await reply(1, json({ overview: "주문 서버", areas: [..."가나다라"].map((name) => ({ name, focus: `${name} 폴더` })).concat([{ name: "마", focus: "" }]) }));
      for (let index = 1; index < requests.length; index += 1) await reply(index + 1, json({ covered: "맡은 곳", findings: [] }));
      expect(requests).toHaveLength(4); expect(latest().status).toBe("done"); expect(latest().notes.filter((note) => note.startsWith("일부만"))).toEqual(["일부만 검사했습니다. 보지 못한 곳: 라, 마"]);
      expect(JSON.parse(database.prepare("SELECT settings_json FROM security_scans").pluck().get() as string).complete).toBeUndefined();
    });

    it("빠진 곳 없이 본 검사에 이어지지 않는 '최근 변경' 검사는, 다 마쳤어도 다음 검사의 기준이 되지 않는다 (#433)", async () => {
      const { work, world, database, requests, start, reply, latest } = setup(16); const head = (): string => git(work, "rev-parse", "HEAD");
      // 전체 검사에서 둘째 분야를 보지 못했다.
      const first = head(); await start(); await reply(1, MAP); await reply(2, json({ findings: [] })); world.states.set([...world.states.keys()][2], { status: "failed" }); await world.service.advanceAll(); await world.service.advanceAll(); expect(latest()).toMatchObject({ status: "done" });
      git(work, "checkout", "-qb", "feat"); commit(work, "src/b.ts", "새 코드"); world.now += 60_000; await start({ scope: "recent", depth: "quick" }); expect(latest().settings).toMatchObject({ base: first }); await reply(requests.length, json({ findings: [] })); expect(latest().status).toBe("done");
      commit(work, "src/c.ts", "더 새 코드"); world.now += 60_000; await start({ scope: "recent", depth: "quick" }); expect(latest().settings).toMatchObject({ base: first }); await reply(requests.length, json({ findings: [] }));
      // 이전 버전이 이어 본 검사 없이 기준으로 적어 둔 것도 쓰지 않는다.
      database.exec("UPDATE security_scans SET settings_json = json_set(settings_json, '$.complete', json('true')) WHERE json_extract(settings_json, '$.scope') = 'recent'");
      commit(work, "src/d.ts", "또 새 코드"); world.now += 60_000; await start({ scope: "recent", depth: "quick" }); expect(latest().settings).toMatchObject({ base: first });
    });

    it("다른 브랜치를 더 나중에 검사했어도, 이 코드에 이어지는 마지막 검사 뒤의 변경을 모두 본다 (#433)", async () => {
      const { work, world, requests, start, reply, latest } = setup(16); const head = (): string => git(work, "rev-parse", "HEAD"); const scan = async (input: Record<string, unknown> = {}): Promise<void> => { world.now += 60_000; await start({ depth: "quick", ...input }); await reply(requests.length, json({ findings: [] })); expect(latest().status).toBe("done"); };
      const first = head(); await scan(); git(work, "checkout", "-qb", "feat"); commit(work, "src/f.ts", "다른 브랜치"); await scan(); git(work, "checkout", "-q", "main"); commit(work, "src/b.ts", "새 코드"); const second = head();
      await scan({ scope: "recent" }); expect(latest().settings).toMatchObject({ scope: "recent", base: first });
      // 빠짐없이 본 검사에 이어서 본 것은 다음 기준이 된다.
      commit(work, "src/c.ts", "더 새 코드"); await scan({ scope: "recent" }); expect(latest().settings).toMatchObject({ base: second });
    });

    it("잘못된 설정, 진행 중인 과제가 있을 때의 고치기를 거절한다", async () => {
      const { service, work, start, reply, database } = setup();
      for (const [input, message] of [[{ depth: "무한" }, "범위와 깊이"], [{ scope: "example.com" }, "범위와 깊이"], [{ place: "없는 컴퓨터" }, "컴퓨터를 골라"], [{ finder: "x" }, "공급자"]] as const) await expect(service.start(1, input, user)).rejects.toThrow(message);
      await expect(service.start(9, {}, user)).rejects.toThrow("채팅을 찾을 수 없습니다");
      await start({ depth: "quick" }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      database.prepare("INSERT INTO goal_runs(id, chat_id, goal, criteria, judge_provider, max_rounds, status, created_at) VALUES ('g', 1, '목표', '[]', 'codex', 3, 'running', '2026-12-25')").run();
      expect(() => service.fix(1, { ids: [1] }, user)).toThrow("목표 반복");
    });

    it("Git이 없는 폴더도 그 폴더에 아무것도 만들지 않고 검사하고, 고친 뒤 다시 확인한다", async () => {
      const { root, work, service, requests, prompts, world, start, reply, latest, settled } = setup();
      const unpack = async (index: number): Promise<string[]> => { const folder = temporary(); await checkoutBundleFile(folder, "check", requests[index].bundle); return git(folder, "ls-files").split("\n").map((file) => `${file}=${fs.readFileSync(path.join(folder, file), "utf8")}`); };
      fs.rmSync(path.join(work, ".git"), { recursive: true }); write(work, "node_modules/x/index.js", "설치된 것"); write(work, ".env", "비밀"); write(work, "메모.txt", "빼기");
      const list = fs.readdirSync(work).sort();
      expect(await service.options(1)).toMatchObject({ code: null });
      // 창을 여러 개 열어 함께 읽어도 된다.
      for (const { files } of await Promise.all(Array.from({ length: 4 }, () => service.files(1, null)))) expect(files.sort()).toEqual(["src/a.ts", "메모.txt"].sort());
      await start({ depth: "quick", files: ["src/a.ts"] });
      expect(await unpack(0)).toEqual(["src/a.ts=코드"]);
      await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      service.fix(1, { ids: [1] }, user); await settled(); expect(prompts).toHaveLength(1);
      write(work, "src/a.ts", "고침"); write(work, "src/guard.ts", "새 파일");
      world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed", evidence: "막음" }] });
      await service.advanceAll(); await service.advanceAll();
      // 고치면서 바뀐 것은 넣고, 보내지 않기로 한 메모는 계속 뺀다.
      expect((await unpack(requests.length - 1)).sort()).toEqual(["src/a.ts=고침", "src/guard.ts=새 파일"]);
      expect(latest().phase).toBe("retest");
      expect(fs.readdirSync(work).sort()).toEqual(list);
      expect(fs.readdirSync(path.join(root, "scan-git")).filter((name) => !name.startsWith("copy-"))).toHaveLength(1);
      // 뒤에 저장소로 만들면 그 저장소를 쓴다.
      git(work, "init", "-q", "-b", "main"); git(work, "add", "src"); git(work, "commit", "-q", "-m", "처음");
      expect((await service.files(1, null)).files).not.toContain("src/a.ts");
    });

    it("검사 창을 열어도 다른 기능이 보는 폴더는 달라지지 않는다", async () => {
      const { work, service } = setup();
      fs.rmSync(path.join(work, ".git"), { recursive: true }); write(work, "형제/남의것.ts", "형제"); const inner = path.join(work, "src");
      await service.files(1, null);
      // 하위 폴더를 따로 등록한 프로젝트에서 시험을 보내면 그 폴더만 담는다.
      const file = path.join(temporary(), "copy.bundle"); await writeSnapshotFile(inner, null, file);
      const folder = temporary(); await checkoutBundleFile(folder, "check", file);
      expect(git(folder, "ls-files")).toBe("a.ts");
      expect(await headCommit(work)).toBeNull(); await expect(codePlaces(work)).rejects.toThrow();
    });

    it("한 회차는 그사이 코드가 바뀌어도 처음 만든 사본만 보고, 끝나면 사본을 지운다", async () => {
      const { root, work, requests, start, reply, latest } = setup();
      const copies = (): string[] => fs.readdirSync(path.join(root, "scan-git")).filter((name) => name.startsWith("copy-"));
      fs.rmSync(path.join(work, ".git"), { recursive: true });
      await start({ depth: "quick", files: ["src/a.ts"] });
      expect(copies()).toHaveLength(1);
      write(work, "src/a.ts", "다른 채팅이 고침");
      await reply(1, json({ findings: [finding("하나")] }));
      expect(requests).toHaveLength(2); expect(fs.readFileSync(requests[1].bundle).equals(fs.readFileSync(requests[0].bundle))).toBe(true);
      await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      expect(latest().status).toBe("done"); expect(copies()).toEqual([]);
    });

    it("40MB가 넘는 코드도 검사한다 (#397)", async () => {
      const { work, service, requests } = setup();
      fs.rmSync(path.join(work, ".git"), { recursive: true }); fs.writeFileSync(path.join(work, "큰 자료.bin"), crypto.randomBytes(45 * 1024 * 1024));
      await service.start(1, { depth: "quick", files: ["src/a.ts", "큰 자료.bin"] }, user);
      await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 60_000 });
      const folder = temporary(); await checkoutBundleFile(folder, "check", requests[0].bundle);
      expect(fs.statSync(path.join(folder, "큰 자료.bin")).size).toBe(45 * 1024 * 1024);
    });

    it("보낼 파일을 하나도 고르지 않으면 빈 사본으로 검사하지 않는다", async () => {
      const { work, service, requests } = setup();
      fs.rmSync(path.join(work, ".git"), { recursive: true });
      for (const files of [[], ["없는 파일.ts"]]) await expect(service.start(1, { depth: "quick", files }, user)).rejects.toThrow("검사할 파일이 없습니다");
      expect(requests).toHaveLength(0);
    });

    it("살펴본 뒤에 파일이 바뀌면 살펴보지 않은 내용으로 사본을 만들지 않는다", async () => {
      const { work } = setup(); write(work, "src/a.ts", "살펴본 것");
      const checked = await snapshotEntries(work); await exportSnapshot(work, null, null, null, ["src/a.ts"], [], checked);
      write(work, "src/a.ts", "그 뒤에 바뀐 것");
      await expect(exportSnapshot(work, null, null, null, ["src/a.ts"], [], checked)).rejects.toThrow(SnapshotChangedError);
      // 커밋된 내용으로 되돌아가거나 사라진 것도 바뀐 것이다. 보내지 않는 파일은 상관없다.
      write(work, "src/a.ts", "코드"); await expect(exportSnapshot(work, null, null, null, ["src/a.ts"], [], checked)).rejects.toThrow(SnapshotChangedError);
      write(work, "src/a.ts", "살펴본 것"); write(work, "기록.log", "계속 바뀜"); await exportSnapshot(work, null, null, null, ["src/a.ts"], [], checked);
    });

    it("고치는 사이 폴더를 Git 저장소로 만들어도 보내지 않기로 한 파일은 계속 뺀다", async () => {
      for (const [where, commits] of [["", false], ["", true], ["..", false], ["..", true]] as const) {
        const { work, service, requests, world, start, reply, latest, settled, database } = setup();
        const files = (index: number): Promise<string[]> => { const folder = temporary(); return checkoutBundleFile(folder, "check", requests[index].bundle).then(() => git(folder, "ls-files").split("\n").sort()); };
        fs.rmSync(path.join(work, ".git"), { recursive: true }); write(work, "자료.txt", "큰 자료 ".repeat(200_000)); write(work, "메모.txt", "비밀 메모"); write(work, "node_modules/x/index.js", "설치된 것");
        await start({ depth: "quick", files: ["src/a.ts"] }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
        service.fix(1, { ids: [1] }, user); await settled();
        const top = path.join(work, where); if (where) write(top, ".gitignore", "scan-git/\n"); git(top, "init", "-q", "-b", "main"); write(work, "src/a.ts", "고침");
        if (commits) { if (where) write(top, "다른 폴더/비밀.txt", "다른 비밀"); git(top, "add", "-A"); git(top, "commit", "-q", "-m", "처음"); }
        world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed", evidence: "막음" }] });
        await service.advanceAll(); await service.advanceAll();
        // 바깥 폴더가 저장소가 되면 무엇을 보내도 되는지 알 수 없어, 보내는 대신 멈춘다. 이어서 고치기만 다시 시켜도 같다.
        if (where) {
          const stopped = (): void => { expect(latest()).toMatchObject({ status: "failed", detail: expect.stringContaining("바깥 폴더의 Git 저장소") }); expect(requests).toHaveLength(2); };
          stopped(); expect(latest().settings).not.toHaveProperty("within");
          world.answer = null; service.fix(1, { ids: [1] }, user); await settled(); world.answer = json({ code: "", results: [{ id: 1, verdict: "fixed" }] }); await service.advanceAll(); await service.advanceAll(); stopped(); continue;
        }
        expect(requests).toHaveLength(3); expect(await files(2)).toEqual(["src/a.ts"]);
        // 검사가 만든 폴더로 적으면 정리할 때 사용자의 폴더를 지우게 된다.
        expect(JSON.parse((database.prepare("SELECT settings_json AS json FROM security_scans").get() as { json: string }).json).made).toEqual([]);
      }
    });

    it("다시 확인을 준비하는 사이 뺀 항목은 되살리지 않고, 두 번 눌러도 한 번만 시작한다", async () => {
      const { database, service, requests, start, reply, latest, settled } = setup();
      await start({ depth: "quick" }); await reply(1, json({ findings: [finding("하나"), finding("둘", { file: "src/b.ts" })] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }, { id: 2, verdict: "confirmed" }] }));
      const inside = service as unknown as { remember(...args: unknown[]): Promise<void> }; const remember = inside.remember.bind(service);
      // 기억을 적는 동안 사용자가 항목을 뺀다.
      inside.remember = async (...args) => { inside.remember = remember; await remember(...args); service.dismiss(1, { id: 1 }, user); };
      await service.retest(1, {}, user); await settled();
      expect(latest().findings.find((item) => item.id === 1)).toMatchObject({ status: "false", retest: null }); expect(requests).toHaveLength(3);
      await service.stop(1, user);
      const twice = await Promise.allSettled([service.retest(1, {}, user), service.retest(1, {}, user)]); await settled();
      expect(twice.map((item) => item.status).sort()).toEqual(["fulfilled", "rejected"]); expect(twice.find((item) => item.status === "rejected")).toMatchObject({ reason: { statusCode: 409 } });
      expect(requests).toHaveLength(4); expect(database.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'chat.security_scan.retest'").get()).toEqual({ count: 2 });
    });

    it("검사를 맡기고 고치기를 시킬 때 아직 진행 중인지 볼 방법을 함께 넘긴다", async () => {
      const { service, sessions, requests, start, reply, settled } = setup();
      await start({ depth: "quick" }); expect(requests[0].valid!()).toBe(true); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      expect(requests[0].valid!()).toBe(false);
      service.fix(1, { ids: [1] }, user); await settled(); const allowed = (sessions.deliverPromptIfRunning.mock.calls.at(-1) as unknown[])[3] as () => boolean;
      expect(allowed()).toBe(true); await service.stop(1, user); expect(allowed()).toBe(false);
    });

    it("사본을 만드는 사이 멈추면 코드를 보내지 않고, 바로 다시 시작해도 앞 실행이 섞이지 않는다", async () => {
      const { root, service, requests, start, reply, latest, settled } = setup();
      await service.start(1, { depth: "quick" }, user); await service.stop(1, user); await settled();
      expect(requests).toHaveLength(0); expect(latest().status).toBe("stopped");
      await start({ depth: "quick" }); await reply(1, json({ findings: [finding("하나")] })); await reply(2, json({ results: [{ id: 1, verdict: "confirmed" }] }));
      await service.retest(1, {}, user); await service.stop(1, user); await service.retest(1, {}, user); await settled();
      expect(requests).toHaveLength(3); expect(latest()).toMatchObject({ status: "running", phase: "retest", tasks: [{ state: "running", chatId: 103 }] });
      expect(fs.readdirSync(path.join(root, "scan-git")).filter((name) => name.startsWith("copy-"))).toHaveLength(1);
      await reply(3, json({ results: [{ id: 1, verdict: "fixed" }], findings: [] })); expect(latest()).toMatchObject({ status: "done", findings: [{ retest: "fixed" }] });
    });

    it("Git이 없는 폴더 안에 따로 있는 저장소는 검사하지 않았다고 알리고, 그것뿐이면 시작하지 않는다", async () => {
      const { work, start, service, latest } = setup();
      fs.rmSync(path.join(work, ".git"), { recursive: true });
      const inner = path.join(work, "앱 [1]"); fs.mkdirSync(inner); git(inner, "init", "-q"); write(inner, "b.ts", "안쪽");
      await start({ depth: "quick", files: ["src/a.ts"] });
      expect(latest().notes.join()).toContain("따로 있는 Git 저장소 1개는 검사하지 않았습니다. 그 폴더를 프로젝트로 추가해 검사하세요: 앱 [1]");
      await service.stop(1, user).catch(() => undefined);
      fs.rmSync(path.join(work, "src"), { recursive: true });
      await expect(service.files(1, null)).rejects.toThrow("따로 만든 Git 저장소만 있습니다");
    });
  });

  describe("작업 폴더 사본 (#213)", { timeout: LIMIT }, () => {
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
      write(work, "처음.txt", "커밋 전"); const bundle = path.join(root, "made.bundle"); await exportSnapshot(work, bundle, null); expect(fs.statSync(bundle).size).toBeGreaterThan(0);
      commit(work, ".gitignore", ".env\n"); commit(work, "a.txt", "1"); commit(work, "지운 파일.txt", "x");
      write(work, "a.txt", "2"); git(work, "add", "a.txt"); write(work, "a.txt", "3"); write(work, ".env", "SECRET=1"); write(work, ".web-agent-manager-uploads/1/첨부.txt", "x"); fs.rmSync(path.join(work, "지운 파일.txt"));
      const before = [git(work, "status", "--porcelain"), git(work, "rev-parse", "HEAD"), git(work, "for-each-ref")];
      await exportSnapshot(work, bundle, null);
      expect([git(work, "status", "--porcelain"), git(work, "rev-parse", "HEAD"), git(work, "for-each-ref")]).toEqual(before);
      const copy = path.join(root, "copy"); fs.mkdirSync(copy); await checkoutBundleFile(copy, "wam/12345678/scan-1", bundle);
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

  describe("연결된 컴퓨터에서 취약점 검사 (#213)", { timeout: LIMIT }, () => {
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
      await securityScans.start(7, { depth: "quick", place: "node-1", judge: "codex", files: ["src/a.ts"] }, user);
      const status = (): string | undefined => (pc.database.prepare("SELECT status FROM chats").get() as { status: string } | undefined)?.status;
      await vi.waitFor(() => { expect(status()).toBe("running"); expect(securityScans.latest(7)!.tasks[0].chatId).toBeTruthy(); }, { timeout: 25_000 });
      link.online = online;
      await securityScans.stop(7, user);
      if (!online) { await main.remote.sync(); expect(status()).toBe("running"); link.online = true; await main.remote.sync(); }
      await vi.waitFor(() => expect(status()).toBe("stopped"), { timeout: 60_000 });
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
}
