import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseTasks, type OrchestrationService } from "../src/server/services/orchestration";
import { heavyTaskLimit, taskLimit, type MachineCapacity } from "../src/shared/work-routing";
import { connect, installation, runCleanups, type Installation } from "./support/two-computers";
import { noteLimitSeen } from "../src/server/services/turn-results";

interface TaskView { key: string; status: string; attempt: number; note: string | null; error: string | null; branch: string; computer: string; chatId: number; result: string | null; question: { id: string; question: string } | null }
interface View { orchestration: { id: string; status: string; branch: string; tasks: TaskView[] }; warning?: string }

let main: Awaited<ReturnType<typeof connect>>["main"];
let pc: Installation;
let link: Awaited<ReturnType<typeof connect>>["link"];
let call: Awaited<ReturnType<typeof connect>>["call"];
let service: OrchestrationService;
const work = { kind: "implement", difficulty: "easy" };

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
type Side = Pick<Installation, "database">;
const folder = (side: Side, chatId: number): string => (side.database.prepare("SELECT worktree_path AS path FROM chats WHERE id = ?").get(chatId) as { path: string }).path;
// 자식이 맡은 폴더에서 파일을 고치고 커밋한다.
function commit(side: Side, chatId: number, file: string, content: string): void {
  const cwd = folder(side, chatId);
  fs.writeFileSync(path.join(cwd, file), content); git(cwd, "add", file); git(cwd, "commit", "-q", "-m", file);
}
const later = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };
// 서버의 주기 작업을 차례로 돌린다.
async function tick(times = 1): Promise<void> {
  for (let index = 0; index < times; index += 1) { await main.bridge.settleOpenDelegations(); await main.remote.sync(); await service.advanceAll(); await service.launched(); }
}
const start = (tasks: Array<Record<string, unknown>>, params: Record<string, unknown> = {}): Promise<View> => main.bridge.execute({ method: "orchestration.start", params: { sourceChatId: 7, title: "주문 기능", tasks: tasks.map((task) => ({ work, title: task.key, prompt: `${String(task.key)} 하기`, ...task })), ...params } }) as Promise<View>;
const update = (id: string, params: Record<string, unknown>): Promise<View> => main.bridge.execute({ method: "orchestration.update", params: { orchestrationId: id, sourceChatId: 7, ...params } }) as Promise<View>;
const status = async (): Promise<Record<string, TaskView>> => Object.fromEntries(((await main.bridge.execute({ method: "orchestration.status", params: { sourceChatId: 7 } })) as View).orchestration.tasks.map((task) => [task.key, task]));
const keyOf = (text: string): string => text.match(/([a-z0-9-]+) 하기/)?.[1] ?? "";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const here = installation([{ name: "shop", remote: "git@github.com:team/shop.git" }]);
  pc = installation([{ name: "shop", remote: "https://github.com/team/shop" }]);
  for (const side of [here, pc]) for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "test"]]) git(side.directory(1), "config", key, value);
  fs.writeFileSync(path.join(here.directory(1), "base.txt"), "처음\n"); git(here.directory(1), "add", "."); git(here.directory(1), "commit", "-q", "-m", "처음");
  git(pc.directory(1), "fetch", "-q", here.directory(1), "HEAD"); git(pc.directory(1), "reset", "-q", "--hard", "FETCH_HEAD");
  // 메인에만 있는 커밋. 다른 컴퓨터에는 연결을 통해 전해져야 한다.
  fs.writeFileSync(path.join(here.directory(1), "new.txt"), "메인에서 추가\n"); git(here.directory(1), "add", "."); git(here.directory(1), "commit", "-q", "-m", "추가");
  ({ main, link, call } = await connect(here, pc));
  service = main.bridge.orchestrations!;
  service.setEnabled(7, true, null);
  main.database.prepare("UPDATE chats SET orchestration_notified_at = 'x' WHERE id = 7").run();
});
afterEach(async () => { vi.useRealTimers(); await runCleanups(); });

describe("켜고 끄기", () => {
  it("시작할 때 배정에서 빠진 컴퓨터를 알리고, 대화를 요약한 뒤에는 켰다는 사실을 다시 알린다 (#417)", async () => {
    pc.database.prepare("UPDATE projects SET active = 0").run();
    expect(await start([{ key: "a" }])).toMatchObject({ excludedComputers: [{ name: "맥미니", reason: expect.stringContaining("프로젝트가 없습니다") }] });
    const told = (): number => main.state.nudged.filter((text) => text.includes("켰습니다")).length;
    await tick(); expect(told()).toBe(0);
    service.forgetNotice(7); await tick(2);
    expect(told()).toBe(1);
    service.setEnabled(7, false, null); service.forgetNotice(7); await tick();
    expect(told()).toBe(1);
  });

  it("기본은 꺼짐이고, 꺼져 있으면 서버가 나눠 맡기기를 막는다", async () => {
    main.database.prepare("INSERT INTO chats(id, project_id, provider, tmux_name, status, title, busy) VALUES (8, 1, 'claude', 'chat_8', 'running', '새 채팅', 0)").run();
    await expect(start([{ key: "a" }], { sourceChatId: 8 })).rejects.toThrow("오케스트레이션이 꺼져 있어");
    service.setEnabled(8, true, null);
    await tick(2);
    // 켠 사실은 한 번만 알리고, 껐다 켜도 다시 알리지 않는다.
    expect(main.state.nudged.filter((text) => text.includes("켰습니다"))).toHaveLength(1);
    service.setEnabled(8, false, null); service.setEnabled(8, true, null); await tick(2);
    expect(main.state.nudged.filter((text) => text.includes("켰습니다"))).toHaveLength(1);
    // 끈 채로 두면 규칙을 더 따르지 않아도 된다고 한 번 알리고, 다시 켜면 새로 알린다.
    const told = (word: string): number => main.state.nudged.filter((text) => text.includes(word)).length; const before = told("껐습니다");
    service.setEnabled(8, false, null); await tick(3); expect(told("껐습니다")).toBe(before + 1); service.setEnabled(8, true, null); await tick(2); expect(told("켰습니다")).toBe(2);
  });

  it("진행 중에 끄면 새 작업만 멈추고, 하던 작업은 끝까지 한다", async () => {
    main.state.reply = () => null;
    const { orchestration } = await start([{ key: "a" }, { key: "b", dependsOn: ["a"] }]);
    await tick();
    service.setEnabled(7, false, null);
    const { a } = await status();
    commit(main, a.chatId, "a.txt", "a"); main.finish(a.chatId, "끝");
    await tick(2);
    expect(await status()).toMatchObject({ a: { status: "completed" }, b: { status: "waiting" } });
    expect(main.state.stopped).toEqual([]);
    await expect(update(orchestration.id, { add: [{ key: "c", title: "c", prompt: "c", work }] })).rejects.toThrow("꺼져 있어");
    service.setEnabled(7, true, null); await tick();
    expect((await status()).b.status).toBe("running");
  });
});

describe("나눠 맡기고 모으기", () => {
  it("순서를 지켜 실행하고, 앞선 결과와 코드를 넘기고, 한 브랜치에 모아 알린다", async () => {
    const seen: Record<string, string[]> = {};
    for (const side of [main, pc]) side.state.reply = (chatId, text) => {
      const key = keyOf(text);
      seen[key] = fs.readdirSync(folder(side, chatId)).filter((name) => name.endsWith(".txt"));
      commit(side, chatId, `${key}.txt`, key);
      return `${key} 결과입니다`;
    };
    fs.writeFileSync(path.join(main.directory(1), "draft.txt"), "작성 중");
    const head = git(main.directory(1), "rev-parse", "HEAD");
    const started = await start([{ key: "api" }, { key: "ui" }, { key: "test", dependsOn: ["api", "ui"] }]);
    expect(started.warning).toContain("draft.txt");
    await expect(start([{ key: "x" }])).rejects.toThrow("아직 진행 중");
    await tick(4);
    // 놀고 있는 다른 컴퓨터에도 나눠 맡긴다.
    expect(new Set(Object.values(await status()).map((task) => task.computer))).toEqual(new Set(["이 컴퓨터", "맥미니"]));
    // 마지막 작업은 앞선 두 작업의 코드가 합쳐진 상태에서 시작한다.
    expect(seen.api).toEqual(["base.txt", "new.txt"]);
    expect(seen.test.sort()).toEqual(["api.txt", "base.txt", "new.txt", "ui.txt"]);
    expect([...main.state.received, ...pc.state.received].find((item) => keyOf(item.text) === "test")!.text).toContain("## 먼저 끝난 작업: api\n\napi 결과입니다");
    const report = main.state.nudged.find((text) => text.startsWith("[WAM 오케스트레이션 결과]"))!;
    expect(report).toContain("완료 3개");
    expect(report).toContain(started.orchestration.branch);
    const file = path.join(main.directory(1), report.match(/\[첨부: (.+?)\]/)![1]);
    expect(fs.readFileSync(file, "utf8")).toContain("test 결과입니다");
    // 사용자의 폴더와 현재 브랜치는 그대로다.
    expect(git(main.directory(1), "rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(path.join(main.directory(1), "api.txt"))).toBe(false);
    expect(git(main.directory(1), "ls-tree", "--name-only", started.orchestration.branch).split("\n").sort()).toEqual(["api.txt", "base.txt", "new.txt", "test.txt", "ui.txt"]);
    await tick(2);
    expect(main.state.nudged.filter((text) => text.startsWith("[WAM 오케스트레이션 결과]"))).toHaveLength(1);
  });

  it.each([["나눠 주고받는 버전", false], ["옛 버전", true]])("다른 컴퓨터에 코드를 보내고 돌려받으며, 충돌하면 맡은 에이전트가 정리한다(%s)", async (_label, legacy) => {
    link.legacy = legacy;
    main.usage.remaining = 3; // 이 컴퓨터의 한도가 부족해 다른 컴퓨터로 간다.
    pc.state.reply = (chatId, text) => {
      const cwd = folder(pc, chatId);
      if (text.includes("충돌합니다")) {
        const branch = text.match(/git merge (\S+?)`/)![1];
        expect(() => git(cwd, "merge", branch)).toThrow();
        fs.writeFileSync(path.join(cwd, "base.txt"), "둘 다\n"); git(cwd, "add", "."); git(cwd, "commit", "-q", "-m", "충돌 해결");
        return "정리했습니다";
      }
      expect(fs.existsSync(path.join(cwd, "new.txt"))).toBe(true);
      commit(pc, chatId, "base.txt", `${keyOf(text)}\n`);
      return "고쳤습니다";
    };
    const { orchestration } = await start([{ key: "one" }, { key: "two" }]);
    await tick(6);
    const tasks = await status();
    expect(tasks).toMatchObject({ one: { status: "completed", computer: "맥미니", result: "고쳤습니다" }, two: { status: "completed", computer: "맥미니" } });
    expect(git(main.directory(1), "show", `${orchestration.branch}:base.txt`)).toBe("둘 다");
    // 다른 컴퓨터의 원래 브랜치도 건드리지 않는다.
    expect(fs.existsSync(path.join(pc.directory(1), "new.txt"))).toBe(false);
    expect(pc.state.received.filter((item) => item.text.includes("충돌합니다"))).toHaveLength(1);
  });

  it("오류로 끝난 작업은 합치지 않고 다시 맡기며, 거듭 실패하면 뒤 작업을 시작하지 않는다 (#400)", async () => {
    main.state.reply = () => null;
    await start([{ key: "a", computer: "local" }, { key: "b", computer: "local", dependsOn: ["a"] }]); await tick();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { a } = await status(); expect(a).toMatchObject({ status: "running", attempt });
      commit(main, a.chatId, `half-${attempt}.txt`, "하다 만 것"); main.finish(a.chatId, "먼저 보겠습니다", "API Error: 500"); later(3_000); await tick();
      expect((await status()).a.status).not.toBe("completed"); expect(main.state.stopped.includes(a.chatId)).toBe(attempt < 3); later(10 * 60_000); await tick();
    }
    const { a, b } = await status(); expect(a).toMatchObject({ status: "failed", error: expect.stringContaining("API Error: 500") }); expect(b.attempt).toBe(0);
  });

  it("40MB가 넘는 결과도 다른 컴퓨터에서 가져온다 (#397)", async () => {
    main.usage.remaining = 3; const size = 45 * 1024 * 1024;
    pc.state.reply = (chatId) => { const cwd = folder(pc, chatId); fs.writeFileSync(path.join(cwd, "big.bin"), crypto.randomBytes(size)); git(cwd, "add", "."); git(cwd, "commit", "-q", "-m", "큰 파일"); return "끝"; };
    const { orchestration } = await start([{ key: "a", computer: "맥미니" }]); await tick(4);
    expect((await status()).a.status).toBe("completed");
    expect(git(main.directory(1), "cat-file", "-s", `${orchestration.branch}:big.bin`)).toBe(String(size)); expect(pc.bundles()).toEqual([]);
  }, 60_000);

  it("결과를 가져오다 실패하면 이유를 알리고 쉬었다가 다시 하며, 맡은 컴퓨터에 묶음을 쌓지 않는다 (#397)", async () => {
    main.usage.remaining = 3; pc.state.reply = (chatId) => { commit(pc, chatId, "a.txt", "a"); return "끝"; };
    const { federation } = main; const request = federation.request; let asked = 0; let broken = true;
    federation.request = async (...args: Parameters<typeof request>) => { if (args[1].endsWith("/changes")) asked += 1; if (broken && args[1].includes("/chunks/")) throw new Error("디스크 공간이 부족합니다."); return request(...args); };
    await start([{ key: "a", computer: "맥미니" }]); await tick(6);
    expect((await status()).a).toMatchObject({ status: "running", note: expect.stringContaining("디스크 공간") }); expect(asked).toBe(1); expect(pc.bundles()).toHaveLength(1);
    for (let turn = 0; turn < 3; turn += 1) { later(2 * 60_000); await tick(2); }
    expect(asked).toBeGreaterThan(1); expect(pc.bundles()).toHaveLength(1);
    broken = false; later(2 * 60_000); await tick(2);
    expect((await status()).a.status).toBe("completed"); expect(pc.bundles()).toEqual([]);
  });

  it("옛 버전이 40MB가 넘는 결과를 거절하면 업데이트하라고 알린다 (#397)", async () => {
    main.usage.remaining = 3; pc.state.reply = (chatId) => { commit(pc, chatId, "a.txt", "a"); return "끝"; };
    const { federation } = main; const request = federation.request; const old = "컴퓨터끼리 주고받을 코드가 너무 큽니다(최대 40MB). 그 컴퓨터의 저장소를 먼저 최신으로 맞춰 주세요."; let asked = 0;
    federation.request = async (...args: Parameters<typeof request>) => { if (!args[1].endsWith("/changes")) return request(...args); asked += 1; return { status: 400, body: new TextEncoder().encode(JSON.stringify({ error: old })), contentType: "application/json" }; };
    await start([{ key: "a", computer: "맥미니" }]); await tick(5);
    expect((await status()).a.note).toContain("업데이트"); expect(asked).toBe(1);
  });

  it("코드를 보내는 사이 취소하면 그 컴퓨터에서 시작하지 않는다 (#397)", async () => {
    main.usage.remaining = 3; const { federation } = main; const { request, upload } = federation; const asked: string[] = [];
    federation.request = async (...args: Parameters<typeof request>) => { asked.push(args[1]); return request(...args); };
    federation.upload = async (...args: Parameters<typeof upload>) => { const reply = await upload(...args); const { id } = main.database.prepare("SELECT id FROM orchestrations").get() as { id: string }; await update(id, { cancel: ["a"] }); return reply; };
    await start([{ key: "a", computer: "맥미니" }]); await tick(3);
    expect((await status()).a.status).toBe("cancelled"); expect(asked.some((path) => path.endsWith("/prepare"))).toBe(false); expect(pc.state.received).toEqual([]);
  });

  it("코드를 다 받은 컴퓨터의 알 수 없는 답을 옛 버전으로 보지 않는다 (#397)", async () => {
    main.usage.remaining = 3; const { federation } = main; const request = federation.request;
    federation.request = async (...args: Parameters<typeof request>) => args[1].endsWith("/prepare") ? { status: 504, body: new TextEncoder().encode("<html>"), contentType: "text/html" } : request(...args);
    await start([{ key: "a", computer: "맥미니" }]); await tick();
    expect(JSON.stringify((await status()).a)).toContain("HTTP 504");
  });

  it("커밋을 빠뜨렸으면 한 번 더 시키고, 끝내 남은 파일은 알린다", async () => {
    main.state.reply = (chatId) => { fs.writeFileSync(path.join(folder(main, chatId), "left.txt"), "x"); return "끝"; };
    await start([{ key: "a" }]);
    await tick(4);
    expect(main.state.received.filter((item) => item.text.includes("커밋하지 않은 파일이 있습니다: left.txt"))).toHaveLength(1);
    expect((await status()).a).toMatchObject({ status: "completed", note: expect.stringContaining("left.txt") });
  });

  it("Git 저장소가 아니면 이 컴퓨터에서 하나씩 하고 자동으로 다시 하지 않는다", async () => {
    fs.rmSync(path.join(main.directory(1), ".git"), { recursive: true });
    main.state.reply = () => null;
    expect((await start([{ key: "a" }, { key: "b" }])).warning).toContain("하나씩");
    await tick(2);
    const tasks = await status();
    expect(tasks).toMatchObject({ a: { status: "running", branch: null }, b: { status: "waiting" } });
    main.database.prepare("UPDATE chats SET status = 'stopped' WHERE id = ?").run(tasks.a.chatId);
    await tick();
    expect((await status()).a.status).toBe("failed");
  });
});

describe("멈췄을 때", () => {
  it("터미널이 죽으면 하던 폴더에서 이어 하고, 세 번 실패하면 그만둔다", async () => {
    main.state.reply = () => null;
    await start([{ key: "a" }, { key: "b", dependsOn: ["a"] }]);
    await tick();
    const first = (await status()).a;
    commit(main, first.chatId, "half.txt", "절반");
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { a } = await status();
      expect(a).toMatchObject({ attempt, branch: first.branch, status: "running" });
      expect(fs.existsSync(path.join(folder(main, a.chatId), "half.txt"))).toBe(true);
      main.database.prepare("UPDATE chats SET status = 'error' WHERE id = ?").run(a.chatId);
      await tick(); later(31_000); await tick();
    }
    expect(main.state.received[1].text).toContain("도중에 멈췄습니다");
    expect(await status()).toMatchObject({ a: { status: "failed", attempt: 3 }, b: { status: "waiting" } });
    const report = main.state.nudged.find((text) => text.startsWith("[WAM 오케스트레이션 결과]"))!;
    expect(report).toContain("실패 1개, 시작 못 함 1개");
    // 다시 하면 이어서 진행되고, 끝나면 새로 알린다.
    main.state.reply = () => "끝";
    const id = (main.database.prepare("SELECT id FROM orchestrations").get() as { id: string }).id;
    await update(id, { retry: ["a"] }); await tick(4);
    expect(await status()).toMatchObject({ a: { status: "completed" }, b: { status: "completed" } });
    expect(main.state.nudged.filter((text) => text.startsWith("[WAM 오케스트레이션 결과]"))).toHaveLength(2);
  });

  it("바깥에 영향을 주는 작업은 자동으로 다시 하지 않는다", async () => {
    main.state.reply = () => null;
    await start([{ key: "deploy", sideEffects: true }]);
    await tick();
    main.database.prepare("UPDATE chats SET status = 'error' WHERE id = ?").run((await status()).deploy.chatId);
    await tick(); later(60_000); await tick(2);
    expect((await status()).deploy).toMatchObject({ status: "failed", attempt: 1 });
    expect(main.state.received).toHaveLength(1);
  });

  it("한도가 끝나면 다른 곳으로 옮기고, 옮길 곳이 없으면 기다린다", async () => {
    main.state.reply = () => null;
    link.online = false;
    await start([{ key: "a" }]);
    await tick();
    const first = (await status()).a;
    main.database.prepare("INSERT INTO rate_limit_waits(chat_id, provider) VALUES (?, 'codex')").run(first.chatId);
    noteLimitSeen(main.database, first.chatId, "한도");
    await tick();
    expect((await status()).a).toMatchObject({ status: "running", note: expect.stringContaining("초기화를 기다립니다") });
    expect(main.state.stopped).toEqual([]);
    link.online = true; pc.state.reply = (chatId) => { commit(pc, chatId, "a.txt", "a"); return "끝"; };
    later(31_000); await tick(3);
    // 사용량 조회가 아직 옛 값이어도 방금 한도가 끝난 계정은 다시 고르지 않는다.
    expect(main.state.stopped).toEqual([first.chatId]);
    expect((await status()).a).toMatchObject({ status: "completed", computer: "맥미니", attempt: 2 });
  });

  it("연결이 끊긴 작업은 다시 맡기지 않고 기다리며, 오래가면 한 번 알린다", async () => {
    main.usage.remaining = 3; pc.state.reply = () => null;
    await start([{ key: "a" }]);
    await tick();
    link.online = false;
    await tick(2); later(11 * 60_000); await tick(3);
    expect((await status()).a).toMatchObject({ status: "running", attempt: 1, note: expect.stringContaining("연결이 끊겼습니다") });
    expect(main.state.nudged.filter((text) => text.includes("나아가지 못하고"))).toHaveLength(1);
    link.online = true;
    const child = pc.database.prepare("SELECT id FROM chats").get() as { id: number };
    commit(pc, child.id, "a.txt", "a"); pc.finish(child.id, "끝");
    await tick(3);
    expect((await status()).a.status).toBe("completed");
    expect(pc.state.received).toHaveLength(1);
  });

  it("상태만 볼 수 있게 바뀐 컴퓨터의 작업은 실패로 보거나 다른 곳에 다시 맡기지 않는다 (#275)", async () => {
    main.usage.remaining = 3; pc.state.reply = () => null;
    await start([{ key: "a" }]);
    await tick();
    const [node] = link.nodes; link.nodes = [{ ...node, access: "view" }]; main.usage.remaining = 90;
    await tick(2); later(31_000); await tick(3);
    expect((await status()).a).toMatchObject({ status: "running", attempt: 1, note: expect.stringContaining("상태만 볼 수 있게 바뀌어") });
    expect(main.state.received).toHaveLength(0);
    link.nodes = [node];
    const child = pc.database.prepare("SELECT id FROM chats").get() as { id: number };
    commit(pc, child.id, "a.txt", "a"); pc.finish(child.id, "끝");
    await tick(3);
    expect((await status()).a.status).toBe("completed");
    expect(pc.state.received).toHaveLength(1);
  });

  it("보내기 직전에 서버가 꺼졌으면 다시 켠 뒤 이어서 맡기고, 이미 보냈으면 두 번 보내지 않는다", async () => {
    main.state.reply = () => null;
    await start([{ key: "a" }]);
    await tick();
    const sent = (await status()).a;
    main.database.prepare("UPDATE orchestration_tasks SET delegation_id = NULL, chat_id = NULL").run();
    await tick(2);
    expect((await status()).a).toMatchObject({ status: "running", attempt: 1, chatId: sent.chatId });
    expect(main.state.received).toHaveLength(1);
    main.database.prepare("DELETE FROM delegations").run();
    main.database.prepare("UPDATE orchestration_tasks SET delegation_id = NULL, chat_id = NULL").run();
    await tick(2);
    expect((await status()).a).toMatchObject({ status: "running", attempt: 1 });
    expect(main.state.received).toHaveLength(2);
  });

  it("자식의 질문을 화면에서 답할 수 있다", async () => {
    main.state.reply = (_chatId, text) => text.includes("질문에 답했습니다") ? "끝" : null;
    main.bridge.enableDelivery();
    const { orchestration } = await start([{ key: "a" }]);
    await tick();
    const { chatId } = (await status()).a;
    const { id } = main.database.prepare("SELECT id FROM delegations").get() as { id: string };
    await main.bridge.execute({ method: "delegation.ask", params: { delegationId: id, sourceChatId: chatId, question: "색은?" } });
    const { question } = (await status()).a;
    expect(question!.question).toBe("색은?");
    expect(service.hasQuestion(orchestration.id, question!.id)).toBe(true);
    expect(service.hasQuestion(orchestration.id, "다른 질문")).toBe(false);
    await main.bridge.execute({ method: "delegation.answer", params: { questionId: question!.id, answer: "파랑" } });
    await vi.waitFor(async () => { await tick(); expect((await status()).a.status).toBe("completed"); }, 10_000); // 윈도우는 git이 느려 기본 1초를 넘길 수 있다(#246)
  });
});

describe("취소", () => {
  it("전체를 멈추면 하던 채팅만 멈추고 새 작업은 시작하지 않는다", async () => {
    main.state.reply = () => null;
    const { orchestration } = await start([{ key: "a" }, { key: "b", dependsOn: ["a"] }]);
    await tick();
    const { a } = await status();
    await update(orchestration.id, { cancelAll: true });
    main.finish(a.chatId, "늦은 답"); await tick(3);
    expect(main.state.stopped).toEqual([a.chatId]);
    expect(await status()).toMatchObject({ a: { status: "cancelled" }, b: { status: "cancelled" } });
    await expect(update(orchestration.id, { retry: ["a"] })).rejects.toThrow("새로 시작하세요");
    await expect(update(orchestration.id, { sourceChatId: 99, cancelAll: true })).rejects.toThrow("이 채팅에서 나눠 맡긴 작업이 아닙니다");
  });

  it("앞 작업의 CLI가 켜지는 동안 다음 작업도 켜고, 켜는 중인 작업을 다시 맡기지 않는다 (#417)", async () => {
    main.state.reply = () => null;
    const { dependencies } = service as any; const send = dependencies.send; const open: Array<() => void> = [];
    dependencies.send = vi.fn(async (...args: any[]) => { await new Promise<void>((resolve) => { open.push(resolve); }); return send(...args); });
    await start([{ key: "a", computer: "local" }, { key: "b", computer: "local" }, { key: "c", dependsOn: ["a"], computer: "local" }]);
    await service.advanceAll(); expect(open).toHaveLength(2);
    later(60_000); await service.advanceAll(); await service.advanceAll();
    expect(dependencies.send).toHaveBeenCalledTimes(2);
    expect(await status()).toMatchObject({ a: { status: "running", attempt: 1 }, b: { status: "running", attempt: 1 }, c: { status: "waiting" } });
    open.forEach((resolve) => resolve()); await service.launched(); dependencies.send = send;
    expect(Object.values(await status()).map((task) => Boolean(task.chatId))).toEqual([true, true, false]);
  });

  it("빈자리가 없으면 10초 뒤에 다시 찾는다 (#417)", async () => {
    main.state.reply = () => null;
    const { router } = (service as any).dependencies; const route = vi.spyOn(router, "route").mockRejectedValueOnce(new Error("CPU를 거의 다 쓰고 있습니다"));
    await start([{ key: "a", computer: "local" }]); await tick();
    expect((await status()).a).toMatchObject({ status: "waiting", note: expect.stringContaining("CPU") });
    later(9_000); await tick(); expect(route).toHaveBeenCalledTimes(1);
    later(1_000); await tick(); expect((await status()).a.status).toBe("running"); route.mockRestore();
  });

  it("맡기는 도중에 취소해도 자식이 남아 일하지 않는다", async () => {
    let cancelled: Promise<unknown> | undefined;
    main.state.reply = () => { cancelled ??= service.act((main.database.prepare("SELECT id FROM orchestrations").get() as { id: string }).id, { action: "cancel", task: "a" }, null); return null; };
    await start([{ key: "a" }]);
    await tick(); await cancelled;
    expect((await status()).a.status).toBe("cancelled");
    expect(main.state.stopped).toHaveLength(1);
  });

  it("맡길 곳을 찾거나 폴더를 준비하는 사이 취소하거나 끄면 자식을 만들지 않는다", async () => {
    const { router, workspaces } = (service as any).dependencies; const cancel = () => service.act((main.database.prepare("SELECT id FROM orchestrations ORDER BY rowid DESC").get() as { id: string }).id, { action: "cancel", task: "a" }, null);
    const during = (target: any, name: string, act: () => unknown) => { const original = target[name].bind(target); return vi.spyOn(target, name).mockImplementation(async (...args: any[]) => { const value = await original(...args); await act(); return value; }); };
    const sent = (): number => (main.database.prepare("SELECT (SELECT COUNT(*) FROM delegations) + (SELECT COUNT(*) FROM remote_delegations) AS n").get() as { n: number }).n;
    for (const [target, name] of [[router, "route"], [workspaces, "ensureTaskWorktree"]] as const) {
      const { orchestration } = await start([{ key: "a", computer: "local" }]); const spy = during(target, name, cancel);
      await tick(2); expect(spy, name).toHaveBeenCalled(); spy.mockRestore();
      expect([(await status()).a.status, sent()], name).toEqual(["cancelled", 0]);
      await update(orchestration.id, { cancelAll: true }); later(1000);
    }
    await start([{ key: "a", computer: "local" }]); const spy = during(router, "route", () => service.setEnabled(7, false, null));
    await tick(2); spy.mockRestore(); expect([(await status()).a.status, sent()]).toEqual(["waiting", 0]);
  });

  it("커밋을 더 시키는 사이 취소하면 다시 켜진 자식도 멈춘다", async () => {
    main.state.reply = (chatId) => { fs.writeFileSync(path.join(folder(main, chatId), "left.txt"), "x"); return "끝"; };
    const { orchestration } = await start([{ key: "a", computer: "local" }]); const { dependencies } = service as any; const send = dependencies.send; let stoppedBefore = -1;
    dependencies.send = async (params: any, ...rest: any[]) => { const view = await send(params, ...rest); if (params.targetChatId) { await service.act(orchestration.id, { action: "cancel", task: "a" }, null); stoppedBefore = main.state.stopped.length; main.database.prepare("UPDATE chats SET status = 'running' WHERE id = ?").run(params.targetChatId); } return view; };
    await tick(3); dependencies.send = send;
    expect(stoppedBefore).toBeGreaterThanOrEqual(0); expect((await status()).a.status).toBe("cancelled"); expect(main.state.stopped.length).toBe(stoppedBefore + 1);
  });

  it("다른 컴퓨터와 연결이 끊긴 사이 취소해도 다시 이어지면 그쪽 채팅을 멈춘다", async () => {
    pc.state.reply = () => null;
    const running = (): number => (pc.database.prepare("SELECT COUNT(*) AS n FROM chats WHERE origin = 'delegation' AND status = 'running'").get() as { n: number }).n;
    // 맡긴 답을 못 받아 채팅 번호를 모르는 때와, 번호를 알지만 멈추라는 요청이 닿지 않는 때.
    for (const lost of [true, false]) {
      const { orchestration } = await start([{ key: "a", computer: "맥미니" }]);
      const { dependencies } = service as any; const send = dependencies.send;
      if (lost) dependencies.send = async (...args: any[]) => { link.cut = true; try { return await send(...args); } finally { link.cut = false; } };
      await service.advanceAll(); await service.launched(); dependencies.send = send;
      const { a } = await status(); expect([a.status, Boolean(a.chatId), running()], String(lost)).toEqual(["running", !lost, 1]);
      link.online = false; await update(orchestration.id, { cancelAll: true }); expect(running()).toBe(1);
      link.online = true; await tick(2);
      expect([(await status()).a.status, running(), pc.state.stopped.length], String(lost)).toEqual(["cancelled", 0, lost ? 1 : 2]); later(1000);
    }
  });
});

describe("다른 컴퓨터가 받는 쪽", () => {
  it("메인만 쓸 수 있고, 정해진 형식의 브랜치만 받는다", async () => {
    const project = { name: "shop", remoteUrl: "github.com/team/shop" }; const head = git(pc.directory(1), "rev-parse", "HEAD");
    const prepare = (value: Record<string, unknown>) => call("/agent-delegations/workspaces/prepare", "POST", { project, branch: "wam/12345678/a", source: "wam/12345678/main", commit: head, bundle: null, ...value });
    for (const branch of ["main", "wam/12345678/../../x", "wam/zz/a", "--upload-pack=x"]) expect((await prepare({ branch })).status).toBe(400);
    expect((await prepare({ source: "master" })).status).toBe(400);
    expect((await prepare({ commit: "HEAD" })).status).toBe(400);
    expect((await prepare({})).status).toBe(200);
    link.authenticated = false;
    for (const action of ["known", "prepare", "changes"]) expect((await call(`/agent-delegations/workspaces/${action}`, "POST", { project })).status).toBe(403);
  });

  it("옛 버전이면 이유를 남기고 실패로 끝낸다", async () => {
    main.usage.remaining = 3; link.supported = false;
    await start([{ key: "a" }]); await tick();
    expect((await status()).a).toMatchObject({ status: "waiting", note: expect.stringContaining("WAM 업데이트가 필요합니다") });
  });
});

describe("계획과 한도", () => {
  const task = (key: string, dependsOn: string[] = []): Record<string, unknown> => ({ key, title: key, prompt: key, dependsOn, work });
  it("잘못된 계획은 시작하지 않는다", () => {
    expect(() => parseTasks([])).toThrow("하나 이상");
    expect(() => parseTasks([task("a"), task("a")])).toThrow("겹칩니다");
    expect(() => parseTasks([task("a", ["b"])])).toThrow("b가 없습니다");
    expect(() => parseTasks([task("a", ["b"]), task("b", ["a"])])).toThrow("서로 기다리는");
    expect(() => parseTasks([task("main")])).toThrow("main은 쓸 수 없습니다");
    expect(() => parseTasks([task("../x")])).toThrow("영문 소문자");
    expect(() => parseTasks(Array.from({ length: 21 }, (_item, index) => task(`t${index}`)))).toThrow("20개까지");
    expect(() => parseTasks([{ ...task("a"), work: { kind: "implement" } }])).toThrow("난이도");
    expect(parseTasks([task("b", ["a"])], ["a"])).toHaveLength(1);
  });

  it("동시에 할 작업 수를 컴퓨터 사양과 남은 메모리로 정한다", () => {
    const machine = (cpuCores: number, gib: number): MachineCapacity => ({ os: "linux", cpuModel: null, cpuCores, cpuUsage: 0, totalMemory: 64 * 1024 ** 3, availableMemory: gib * 1024 ** 3, diskFree: null, gpu: null, busyChats: 0 });
    expect([taskLimit(machine(2, 16), 0), taskLimit(machine(16, 32), 0), taskLimit(machine(16, 2), 0), taskLimit(machine(16, 0.2), 0), taskLimit(machine(16, 1), 3)]).toEqual([2, 8, 2, 1, 4]);
    expect([heavyTaskLimit(machine(2, 8)), heavyTaskLimit(machine(16, 8))]).toEqual([1, 4]);
  });

  it("오래된 작업 폴더만 치우고 브랜치와 커밋하지 않은 변경은 남긴다", async () => {
    link.nodes = [];
    main.state.reply = (chatId, text) => { commit(main, chatId, `${keyOf(text)}.txt`, "x"); return "끝"; };
    await start([{ key: "a" }, { key: "b" }]); await tick(4);
    const { a, b } = await status(); const folders = [folder(main, a.chatId), folder(main, b.chatId)];
    fs.writeFileSync(path.join(folders[1], "draft.txt"), "x");
    main.database.prepare("UPDATE chats SET status = 'stopped' WHERE origin = 'delegation'").run();
    expect(await main.workspaces.cleanOldTaskWorktrees()).toBe(0);
    main.database.prepare("UPDATE chats SET updated_at = datetime('now', '-4 days') WHERE origin = 'delegation'").run();
    expect(await main.workspaces.cleanOldTaskWorktrees()).toBe(1);
    expect(folders.map((item) => fs.existsSync(item))).toEqual([false, true]);
    expect(git(main.directory(1), "branch", "--list", a.branch)).toContain(a.branch);
  });
});
