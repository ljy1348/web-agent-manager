import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { createDeviceTestRouter } from "../src/server/routes/device-test-routes";
import { DeviceTestRunner } from "../src/server/services/device-test-runner";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { DeviceTestService, deviceTestSummary, suggestedCommands } from "../src/server/services/device-tests";
import { writeSnapshotFile } from "../src/server/services/task-workspaces";
import { parseDeviceTestCommands, type DeviceTestRun } from "../src/shared/device-tests";
import { WINDOWS } from "./support/platform";

const node = (script: string): string => `node -e "${script}"`;

describe("연결된 컴퓨터에서 시험 (#306)", () => {
  let root = ""; let project = ""; let database: AppDatabase; let remote: DeviceTestRunner; let local: DeviceTestRunner; let service: DeviceTestService;
  let online = true; let computers = [{ id: "mac", name: "맥", online: true }]; const notified: Array<[number, string]> = []; const chunks: number[] = []; const keys: string[] = []; let onStart = async (): Promise<void> => undefined; let onChunk = async (): Promise<void> => undefined;
  const git = (...args: string[]): string => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: project, encoding: "utf8" }).stdout.trim();
  const runner = (name: string): DeviceTestRunner => { const folder = path.join(root, name); for (const part of ["data", "home", "work"]) fs.mkdirSync(path.join(folder, part), { recursive: true }); return new DeviceTestRunner({ dataDir: path.join(folder, "data"), homeDir: path.join(folder, "home"), workspaceRoot: () => path.join(folder, "work") }); };
  const left = (name: string): string[] => [...fs.readdirSync(path.join(root, name, "home")), ...fs.readdirSync(path.join(root, name, "work")).flatMap((date) => fs.readdirSync(path.join(root, name, "work", date)))];
  const save = (prepare: string, tests: string[], agentAllowed = false): void => service.save(1, { commands: { prepare, tests }, agentAllowed }, 1);
  const begin = async (places: string[]) => service.run(1, places, (await service.state(1)).commands, 1);
  // 모두 끝날 때까지 상태를 물어본다.
  const settle = async () => { await vi.waitFor(async () => { await service.poll(); expect((await service.state(1)).runs.every((run) => run.finishedAt)).toBe(true); }, { timeout: 15_000, interval: 100 }); return (await service.state(1)).runs; };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam-device-"))); project = path.join(root, "project"); fs.mkdirSync(project);
    online = true; computers = [{ id: "mac", name: "맥", online: true }]; notified.length = 0; chunks.length = 0; keys.length = 0; onChunk = async () => undefined; onStart = async () => undefined;
    fs.writeFileSync(path.join(project, "value.txt"), "committed\n"); git("init", "-q"); git("add", "."); git("commit", "-qm", "첫 커밋");
    fs.writeFileSync(path.join(project, "value.txt"), "아직 커밋하지 않음\n");
    fs.mkdirSync(path.join(root, "main")); database = openDatabase({ dataDir: path.join(root, "main") } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
    database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'a', ?)").run(project);
    database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name) VALUES (1, 1, 'claude', 'a', 't1')");
    remote = runner("mac"); local = runner("here");
    // 다른 컴퓨터의 API를 흉내 낸다.
    const reply = (status: number, value: unknown) => ({ status, body: Buffer.from(JSON.stringify(value)) });
    const upload = async (_place: string, route: string, body: Readable) => {
      const [, , , id, , index] = route.split("/"); chunks.push(Number(index)); await onChunk();
      try { return reply(200, await remote.receive(id, Number(index), body)); } catch (error: any) { return reply(error.statusCode ?? 400, { error: error.message }); }
    };
    const request = async (_place: string, route: string, method: string, body?: any) => {
      if (!online) throw new TypeError("fetch failed");
      try {
        if (method === "POST") await onStart();
        const run = method === "POST" ? await remote.start(body) : method === "GET" ? remote.report(route.split("/").at(-1)) : await remote.stop(route.split("/").at(-1)!);
        return run ? reply(200, { run }) : reply(404, { error: "없음" });
      } catch (error: any) { return reply(error.statusCode ?? 400, { error: error.message }); }
    };
    service = new DeviceTestService({ database, runner: local, federation: { request, upload } as never, computers: async () => computers, notifyChat: (chatId, text, key) => { notified.push([chatId, text]); keys.push(key); } });
  });
  afterEach(async () => { vi.unstubAllEnvs(); service.close(); await remote.shutdown(); await local.shutdown(); database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  it("커밋한 코드만 보내 여러 컴퓨터에서 함께 시험하고, 쓴 폴더를 지운다", async () => {
    save(node("require('fs').writeFileSync('ready','1')"), [node("const fs=require('fs');if(fs.readFileSync('value.txt','utf8')!=='committed\\n'||!fs.existsSync('ready'))process.exit(1)")]);
    await begin(["mac", ""]);
    const runs = await settle();
    expect(runs.map((run) => [run.name, run.status, run.steps.map((step) => step.status)])).toEqual([["맥", "passed", ["passed", "passed"]], ["이 컴퓨터", "passed", ["passed", "passed"]]]);
    expect(runs[0].commit).toBe(git("rev-parse", "HEAD"));
    expect([left("mac"), left("here")]).toEqual([[], []]);
    expect(git("for-each-ref", "refs/web-agent-manager")).toBe("");
  }, 30_000);

  it("시험 하나가 실패해도 나머지를 돌리고 실패한 시험을 모으며, 준비가 실패하면 멈춘다", async () => {
    save("", [node("console.log(' FAIL  tests/a.test.ts > 더하기');console.log('\\u001b[31m  1) b.spec.ts:3:1 › 화면\\u001b[0m');process.exit(1)"), node("console.log('둘째')")]);
    await begin(["mac"]);
    let [run] = await settle();
    expect(run).toMatchObject({ status: "failed", steps: [{ status: "failed" }, { status: "passed" }], failures: ["FAIL  tests/a.test.ts > 더하기", "1) b.spec.ts:3:1 › 화면"] });
    expect(run.tail).toContain("둘째");
    save(node("process.exit(1)"), [node("0")]);
    await begin(["mac"]);
    [run] = await settle();
    expect(run).toMatchObject({ status: "failed", steps: [{ status: "failed" }, { status: "skipped" }] });
  }, 30_000);

  it("이 컴퓨터의 비밀값과 tmux를 물려주지 않고, 뒤에 남긴 프로그램까지 끝낸다", async () => {
    vi.stubEnv("WEB_AGENT_MANAGER_SECRET", "s"); vi.stubEnv("TMUX", "/tmp/x,1,0");
    save("", [node("const e=process.env;const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>0,1000)'],{stdio:'inherit'});c.unref();console.log('PID='+c.pid,'ENV='+[e.WEB_AGENT_MANAGER_SECRET,e.TMUX,e.CI,e.TMPDIR===e.TMUX_TMPDIR].join());process.exit(0)")]);
    await begin(["mac"]);
    const [run] = await settle();
    expect(run.status).toBe("passed");
    expect(run.tail).toContain("ENV=,,1,true");
    const pid = Number(/PID=(\d+)/.exec(run.tail)![1]);
    // Windows는 부모가 끝난 뒤 남은 자식을 묶음으로 찾을 수 없다.
    if (WINDOWS) { try { process.kill(pid); } catch { /* 이미 끝났다 */ } return; }
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  }, 30_000);

  it("멈추면 바로 끝내고, 한 컴퓨터에서 두 시험을 함께 돌리지 않는다", async () => {
    save("", [node("setInterval(()=>0,1000)"), node("0")]);
    await begin(["mac"]);
    await vi.waitFor(async () => { await service.poll(); expect((await service.state(1)).runs[0].steps[0].status).toBe("running"); }, { timeout: 5_000 });
    await expect(begin(["mac"])).rejects.toThrow("이미 시험을 돌리고 있습니다");
    await expect(remote.start({ id: crypto.randomUUID(), commands: { tests: ["x"] } })).rejects.toThrow("이미 다른 시험");
    online = false;
    await expect(service.stop(1, (await service.state(1)).runs[0].id, 1)).rejects.toThrow("다시 연결되면 바로 멈춥니다");
    // 확인하지 못했으면 멈췄다고 하지 않고, 연결되면 다시 알린다.
    expect((await service.state(1)).runs[0]).toMatchObject({ status: "running", stopping: true });
    online = true;
    expect((await settle())[0]).toMatchObject({ status: "stopped", steps: [{ status: "failed" }, { status: "skipped" }] });
    expect(left("mac")).toEqual([]);
  }, 30_000);

  it("연결이 끊긴 동안에도 시험은 이어지고, 다시 연결되면 결과를 받는다", async () => {
    save("", [node("setTimeout(()=>0,500)")]);
    await begin(["mac"]);
    await vi.waitFor(() => expect(database.prepare("SELECT status FROM device_test_runs").get()).toEqual({ status: "running" }), { timeout: 5_000 });
    online = false; await service.poll();
    expect((await service.state(1)).runs[0]).toMatchObject({ status: "running", offline: true });
    online = true;
    expect((await settle())[0]).toMatchObject({ status: "passed", offline: false });
  }, 30_000);

  it("에이전트는 관리자가 허용한 프로젝트에서만 시작하고, 모두 끝나면 결과를 한 번 받는다", async () => {
    save("", [node("0")]);
    await expect(service.agentRun(1, [])).rejects.toThrow("에이전트가 시험을 시작할 수 없습니다");
    save("", [node("0")], true);
    await expect(service.agentRun(1, ["없는 컴퓨터"])).rejects.toThrow("가능한 컴퓨터: 맥");
    computers = [...computers, { id: "win", name: "윈도우", online: false }];
    expect(await service.agentRun(1, [])).toMatchObject({ runs: [{ name: "맥" }], guidance: expect.stringContaining("커밋하지 않은 변경") });
    await settle(); await service.poll();
    expect(keys).toEqual([expect.stringMatching(/^device-tests:/)]);
    expect(notified).toEqual([[1, expect.stringMatching(/\[WAM 시험 결과\][\s\S]*맥: 통과/)]]);
  }, 30_000);

  it("40MB가 넘는 코드도 나눠 보내고, 보내는 중에 멈출 수 있다", async () => {
    fs.writeFileSync(path.join(project, "big.bin"), crypto.randomBytes(45 * 1024 * 1024)); git("add", "big.bin"); git("commit", "-qm", "큰 파일");
    save("", [node("if(require('fs').statSync('big.bin').size!==45*1024*1024)process.exit(1)")]);
    await begin(["mac"]);
    expect((await settle())[0].status).toBe("passed");
    expect(chunks).toEqual([0, 1, 2]);
    chunks.length = 0; onChunk = async () => { if (chunks.length === 2) await service.stop(1, (await service.state(1)).runs[0].id, 1); };
    await begin(["mac"]);
    expect((await settle())[0].status).toBe("stopped");
    await vi.waitFor(() => expect(fs.readdirSync(path.join(root, "mac/data/device-tests")).filter((name) => name.endsWith(".bundle"))).toEqual([]), { timeout: 5_000 });
    expect(chunks).toEqual([0, 1]);
  }, 60_000);

  it("보내거나 푸는 중에 멈추면 명령을 하나도 실행하지 않는다", async () => {
    const marker = path.join(root, "ran").replaceAll("\\", "/");
    const cancel = async (): Promise<void> => { await service.stop(1, (await service.state(1)).runs[0].id, 1); };
    const attempt = async (): Promise<void> => {
      await begin(["mac"]); expect((await settle())[0].status).toBe("stopped"); await new Promise((resolve) => { setTimeout(resolve, 500); });
      expect(fs.existsSync(marker)).toBe(false); expect(left("mac")).toEqual([]); expect((await service.state(1)).runs[0].status).toBe("stopped");
    };
    save("", [node(`require('fs').writeFileSync('${marker}','1')`)]);
    // 하나뿐인 조각이 도착하는 중
    onChunk = cancel; await attempt();
    // 시작 요청이 가는 중
    onChunk = async () => undefined; onStart = cancel; await attempt();
    // 받은 쪽이 코드를 푸는 중
    onStart = async () => { setImmediate(() => void cancel()); }; await attempt();
  }, 30_000);

  it("함께 시작한 요청은 하나만 등록하고, 본 것과 다른 명령이나 허용이 꺼진 뒤의 요청은 거절한다", async () => {
    save("", [node("0")], true);
    const both = await Promise.allSettled([begin(["mac"]), begin(["mac"])]);
    expect(both.map((item) => item.status).sort()).toEqual(["fulfilled", "rejected"]); await settle();
    const seen = (await service.state(1)).commands; save("", [node("1")], true);
    await expect(service.run(1, ["mac"], seen, 1)).rejects.toThrow("명령이 바뀌었습니다");
    // 컴퓨터를 확인하는 동안 관리자가 허용을 끈다.
    const asked = service.agentRun(1, []); save("", [node("2")], false);
    await expect(asked).rejects.toThrow("시작할 수 없습니다");
    save("", [node("0")], true); const gone = new AbortController(); const late = service.agentRun(1, [], gone.signal); gone.abort();
    await expect(late).rejects.toThrow("요청이 끊겨");
    expect((await service.state(1)).runs).toHaveLength(1);
  }, 30_000);

  it("이름이 비슷한 컴퓨터는 정확히 적은 것만 고른다", async () => {
    save("", [node("0")], true); computers = [{ id: "a", name: "Mac", online: true }, { id: "mac", name: "mac", online: true }];
    await expect(service.agentRun(1, ["MAC"])).rejects.toThrow("여러 대");
    expect(((await service.agentRun(1, ["mac"])) as { runs: unknown[] }).runs).toMatchObject([{ place: "mac" }]); await settle();
  }, 30_000);

  it("시작 요청의 답만 잃으면 다시 연결된 뒤 실제 결과를 받는다", async () => {
    save("", [node("0")]);
    onStart = async () => { const [run] = (await service.state(1)).runs; onStart = async () => undefined; await remote.start({ id: run.id, branch: `wam/${run.id.slice(0, 8)}/device-test`, commands: { tests: [node("0")] } }); throw new TypeError("fetch failed"); };
    const real = service["dependencies"].federation.request;
    service["dependencies"].federation.request = (async (...args: Parameters<typeof real>) => { const answer = await real(...args); if (args[2] === "POST") throw new TypeError("fetch failed"); return answer; }) as typeof real;
    await begin(["mac"]);
    expect((await settle())[0]).toMatchObject({ status: "passed", error: null });
  }, 30_000);

  it("저장소를 읽지 못하면 커밋이 없는 것으로 보지 않고 아무것도 보내지 않는다", async () => {
    save("", [node("0")]);
    fs.writeFileSync(path.join(project, ".git", "HEAD"), "ref: refs/heads/broken\n"); fs.writeFileSync(path.join(project, ".git/refs/heads/broken"), "0123\n");
    for (const damage of [() => undefined, () => fs.rmSync(path.join(project, ".git/HEAD"))]) {
      damage(); await begin(["mac"]);
      expect((await settle())[0]).toMatchObject({ status: "failed", error: expect.stringContaining("코드를 묶지 못했습니다") });
    }
    expect(chunks).toEqual([]);
  }, 30_000);

  it.skipIf(WINDOWS)("종료 신호를 무시하는 프로그램도 끝내고, 정리하기 어려운 파일이 남아도 다음 시험을 막지 않는다", async () => {
    save("", [node("const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','process.on(\\'SIGTERM\\',()=>0);console.log(1);setInterval(()=>0,1000)'],{stdio:['ignore','pipe','ignore']});c.stdout.once('data',()=>{console.log('PID='+c.pid);require('fs').writeFileSync(process.env.TMPDIR+'/tmux-123','');process.exit(0)})")]);
    await begin(["mac"]); const [run] = await settle();
    expect(run.status).toBe("passed"); const pid = Number(/PID=(\d+)/.exec(run.tail)![1]);
    await vi.waitFor(() => { const state = fs.existsSync(`/proc/${pid}/stat`) ? fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] : "Z"; expect(process.platform === "linux" ? state : "Z").toBe("Z"); }, { timeout: 5_000 });
    save("", [node("0")]); await begin(["mac"]); expect((await settle())[0].status).toBe("passed");
  }, 40_000);

  it("쉬고 있는 채팅에도 결과가 한 번 전달되고, 사용자가 멈춰 둔 채팅은 깨우지 않는다", async () => {
    database.exec("UPDATE chats SET status = 'running', busy = 0"); const sent: string[] = [];
    const queue = new ChatPromptQueueService(database, { broadcast: () => undefined } as never, async (_chatId, text) => { sent.push(text); return {} as never; }, { subscribeIdle: false });
    const deliver = async (): Promise<string> => { const { item } = queue.enqueueIdempotent(1, "결과", null, "device-tests:b", true); await queue.deliverFirst(1, item.id, { timeoutMs: 300, intervalMs: 20 }); return item.id; };
    queue.noteManualInterrupt(1); await deliver(); expect(sent).toEqual([]);
    queue.resumeAutoDrain(1); await deliver(); await deliver(); expect(sent).toEqual(["결과"]); queue.close();
  });

  it("결과 글에는 모든 컴퓨터의 결과가 들어가고, 돌고 있는 시험은 목록에서 밀려나지 않는다", async () => {
    const run = (name: string, status: DeviceTestRun["status"], failures: string[]): DeviceTestRun => ({ id: name, place: name, name, status, commit: "0".repeat(40), stopping: false, offline: false, createdAt: "", finishedAt: "", steps: [{ command: "npm test", status: "pending", seconds: null }], failures, tail: "", error: null });
    const text = deviceTestSummary([run("맥", "failed", Array.from({ length: 50 }, (_, index) => `FAIL ${index} ${"가".repeat(280)}`)), run("윈도우", "stopped", [])]);
    expect(text).toContain("- 윈도우: 멈춤"); expect(text).toMatch(/이 밖에 \d+개/); expect(text).toContain("web_agent_manager_test_status"); expect(text).not.toContain("undefined"); expect(text.length).toBeLessThan(8_000);
    save("", [node("setInterval(()=>0,1000)")]); const [slow] = await begin(["mac"]);
    save("", [node("0")]);
    for (let index = 0; index < 7; index += 1) { await begin([""]); await vi.waitFor(async () => { await service.poll(); expect((await service.state(1)).runs[0].finishedAt).not.toBeNull(); }, { timeout: 5_000 }); }
    expect((await service.state(1)).runs.map((item) => item.id)).toContain(slow.id); await service.stop(1, slow.id, 1);
  }, 60_000);

  it("앱 빌드는 태그가 아닌 수동 실행에서만 시험을 건너뛴다", () => {
    const text = fs.readFileSync(".github/workflows/release-desktop.yml", "utf8");
    const condition = (job: string): string => new RegExp(`\\n  ${job}:\\n(?:    #.*\\n)*    if: \\$\\{\\{ (.+) \\}\\}\\n`).exec(text)![1].replaceAll("needs.build.result", "'success'").replaceAll("needs.device.result", "device");
    const check = (job: string, ref: string, event: string, inputs: Record<string, boolean>, device = "skipped"): boolean => Boolean(new Function("github", "inputs", "device", "startsWith", "cancelled", `return ${condition(job)}`)({ ref, event_name: event }, inputs, device, (value: string, prefix: string) => value.startsWith(prefix), () => false));
    const skip = { skip_device_tests: true, publish: true };
    expect([check("device", "refs/heads/a", "workflow_dispatch", skip), check("release", "refs/heads/a", "workflow_dispatch", skip)]).toEqual([false, true]);
    expect([check("device", "refs/tags/v1", "workflow_dispatch", skip), check("release", "refs/tags/v1", "workflow_dispatch", skip)]).toEqual([true, false]);
    expect([check("device", "refs/tags/v1", "push", {}), check("release", "refs/tags/v1", "push", {}, "success"), check("release", "refs/tags/v1", "push", {}, "failure")]).toEqual([true, true, false]);
  });

  it("커밋이 없는 폴더는 비밀 파일과 의존성을 뺀 지금 파일로 시험하고, 하위 폴더 프로젝트는 그 폴더에서 실행한다", async () => {
    fs.rmSync(path.join(project, ".git"), { recursive: true, force: true });
    fs.writeFileSync(path.join(project, ".env"), "SECRET=1"); fs.mkdirSync(path.join(project, "node_modules")); fs.writeFileSync(path.join(project, "node_modules/a.js"), "");
    save("", [node("console.log('FILES='+require('fs').readdirSync('.').filter((name)=>name!=='.git').join())")]);
    await begin(["mac"]);
    let [run] = await settle();
    expect(run).toMatchObject({ status: "passed", commit: "" }); expect(run.tail).toContain("FILES=value.txt\n");
    expect(fs.existsSync(path.join(project, ".git"))).toBe(false);
    fs.mkdirSync(path.join(project, "app")); fs.writeFileSync(path.join(project, "app/only.txt"), "a"); git("init", "-q"); git("add", "app"); git("commit", "-qm", "하위");
    database.prepare("UPDATE projects SET path = ?").run(path.join(project, "app"));
    await begin(["mac"]);
    [run] = await settle();
    expect(run.status).toBe("passed"); expect(run.tail).toContain("FILES=only.txt\n");
  }, 30_000);

  it("실제 HTTP로 나눠 받아 시험하고, 관리자가 아니면 거절한다", async () => {
    const app = express(); app.use(express.json({ limit: "2mb" }));
    app.use((request: any, _response, next) => { request.authUser = { id: 1, role: request.headers["x-role"] }; request.federationAuthenticated = true; request.networkAccessAllowed = true; next(); });
    app.use("/api", createDeviceTestRouter(database, service, remote));
    app.use((error: any, _request: any, response: any, _next: any) => { response.status(error.statusCode ?? 500).json({ error: error.message }); });
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/device-tests`; const id = crypto.randomUUID();
      const file = path.join(root, "code.bundle"); await writeSnapshotFile(project, git("rev-parse", "HEAD"), file); const code = fs.readFileSync(file);
      const chunk = (index: number, body: Buffer, role = "admin") => fetch(`${base}/uploads/${id}/chunks/${index}`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-role": role }, body: new Uint8Array(body) });
      expect((await chunk(0, code.subarray(0, 50), "member")).status).toBe(403);
      expect((await chunk(0, code.subarray(0, 50))).status).toBe(200); expect((await chunk(1, code.subarray(50))).status).toBe(200);
      const post = (body: unknown) => fetch(`${base}/runs`, { method: "POST", headers: { "content-type": "application/json", "x-role": "admin" }, body: JSON.stringify(body) });
      const request = { id, branch: `wam/${id.slice(0, 8)}/device-test`, commands: { tests: [node("0")] } };
      expect((await post({ ...request, folder: "../.." })).status).toBe(400);
      expect((await post(request)).status).toBe(201);
      await vi.waitFor(async () => expect((await (await fetch(`${base}/runs/${id}`, { headers: { "x-role": "admin" } })).json()).run.status).toBe("passed"), { timeout: 10_000 });
      expect((await post({ ...request, id: crypto.randomUUID() })).status).toBe(409);
    } finally { server.close(); }
  }, 30_000);

  it("이 기능이 없는 옛 버전이나 잘못된 명령은 이유를 알린다", async () => {
    const old = new DeviceTestService({ database, runner: local, federation: { upload: async () => ({ status: 200, body: Buffer.from("<!doctype html>") }) } as never, computers: async () => computers, notifyChat: () => undefined });
    await expect(old.run(1, ["mac"], { tests: ["x"] }, 1)).rejects.toThrow("먼저 시험 명령을 저장");
    save("", ["x"]);
    await old.run(1, ["mac"], (await old.state(1)).commands, 1);
    await vi.waitFor(async () => expect((await old.state(1)).runs[0]).toMatchObject({ status: "failed", error: expect.stringContaining("옛 버전") }));
    expect(() => parseDeviceTestCommands({ tests: ["a\nb"] })).toThrow("한 줄");
    expect(() => parseDeviceTestCommands({ tests: [" "] })).toThrow("하나 이상");
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { test: "x", "test:ui": "y" } })); fs.writeFileSync(path.join(project, "package-lock.json"), "{}");
    expect(suggestedCommands(project)).toEqual({ prepare: "npm ci", tests: ["npm test", "npm run test:ui"] });
  });
});
