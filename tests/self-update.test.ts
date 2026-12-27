import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPending, readUpdateResult, swapBack, swapIn, writePending, writeUpdateResult } from "../src/server/core/update-swap";
import { createRequiredUpdateGate } from "../src/server/routes/update-routes";
import { detectInstallKind, releaseTarget, SelfUpdateService, type SelfUpdateDependencies } from "../src/server/services/self-update";
import { WINDOWS } from "./support/platform";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

// 파일 이름과 내용으로 폴더를 채운다.
function put(root: string, files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
}
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-update-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const read = (root: string, name: string): string => fs.readFileSync(path.join(root, name), "utf8");
const pkg = (version: string): string => JSON.stringify({ name: "web-agent-manager", version });

// 릴리스와 같은 방식으로 압축 파일을 만든다.
async function makeZip(files: Record<string, string>): Promise<Buffer> {
  const file = path.join(tempDir(), "a.zip");
  await new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(file); const archive = new ZipArchive();
    output.on("close", resolve); archive.on("error", reject); archive.pipe(output);
    for (const [name, body] of Object.entries(files)) archive.append(body, { name });
    void archive.finalize();
  });
  return fs.readFileSync(file);
}

interface World { released: string[]; advisories: unknown[]; zip: Buffer; sum?: string; offline?: boolean; noPolicy?: boolean }

// GitHub 응답을 흉내 내는 업데이트 서비스를 만든다.
function createService(world: World, change: Partial<SelfUpdateDependencies> = {}) {
  const rootDir = change.rootDir ?? tempDir();
  if (!fs.existsSync(path.join(rootDir, "package.json"))) put(rootDir, { "package.json": pkg("0.9.0"), "RELEASE_TARGET.txt": "Linux x64\n" });
  const notified: string[] = []; const restart = vi.fn(); const backups: string[] = [];
  const fetcher = (async (input: string) => {
    if (world.offline) throw new Error("인터넷 연결 없음");
    if (input.includes("api.github.com")) return Response.json(world.released.map((version) => ({ tag_name: `v${version}`, draft: false, prerelease: false, assets: [{ name: "SHA256SUMS" }] })));
    if (input.endsWith("update-policy.json") && world.noPolicy) return new Response("", { status: 404 });
    if (input.endsWith("update-policy.json")) return Response.json({ schema: 1, advisories: world.advisories });
    const name = `web-agent-manager-server-v${/download\/v([\d.]+)\//.exec(input)![1]}-${releaseTarget()}.zip`;
    if (input.endsWith("SHA256SUMS")) return new Response(`${world.sum ?? createHash("sha256").update(world.zip).digest("hex")}  ${name}\n`);
    return input.endsWith(name) ? new Response(new Uint8Array(world.zip)) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  const service = new SelfUpdateService({
    rootDir, dataDir: rootDir, enabled: true, launcher: true, fetcher, restart, isIdle: () => true,
    notifications: { notify: async (id: string) => { notified.push(id); } } as never,
    backupDatabase: async (target) => { backups.push(target); }, installPackages: async (dir) => put(dir, { "node_modules/x/index.js": "new" }), ...change,
  });
  return { service, rootDir, notified, restart, backups };
}
const release = (version: string): Promise<Buffer> => makeZip({ "package.json": pkg(version), "start-server.mjs": "// new", "dist/server/src/server/index.js": "// new", "dist/server/scripts/start-server.js": "// new", "RELEASE_TARGET.txt": "Linux x64\n" });
const FIXED_091 = { id: "1", title: "데이터가 지워질 수 있음", fixedIn: ["0.9.1"] };

describe("업데이트 확인과 설치 준비", () => {
  it("고른 버전을 내려받아 검사하고 설치한 뒤 재시작을 요청한다", async () => {
    const { service, rootDir, restart, backups, notified } = createService({ released: ["0.9.1", "0.10.0"], advisories: [FIXED_091], zip: await release("0.9.1") });
    await service.check();
    expect(service.status()).toMatchObject({ required: true, canInstall: true, choices: [{ kind: "patch", version: "0.9.1" }, { kind: "minor", version: "0.10.0" }] });
    expect(notified).toEqual(["wam-update:required:v0.9.1, v0.10.0"]);
    expect(() => service.install("0.9.9")).toThrow("설치할 수 있는 버전이 아닙니다");
    service.install("0.9.1");
    expect(() => service.install("0.9.1")).toThrow("이미 업데이트");
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(readPending(rootDir)).toEqual({ from: "0.9.0", to: "0.9.1" });
    expect(read(rootDir, ".update/staged/node_modules/x/index.js")).toBe("new");
    expect(backups).toHaveLength(1);
  });

  it("체크섬이 다르거나 다른 버전이 들어 있으면 설치하지 않는다", async () => {
    for (const world of [{ zip: await release("0.9.1"), sum: "0".repeat(64) }, { zip: await release("0.9.2") }]) {
      const { service, rootDir, restart } = createService({ released: ["0.9.1"], advisories: [], ...world });
      await service.check();
      service.install("0.9.1");
      await vi.waitFor(() => expect(service.status().installError).toBeTruthy());
      expect(readPending(rootDir)).toBeNull();
      expect(fs.existsSync(path.join(rootDir, ".update/staged"))).toBe(false);
      expect(restart).not.toHaveBeenCalled();
    }
  });

  it("자동 업데이트는 켰을 때, 작업 중인 채팅이 없을 때, 패치만 설치한다", async () => {
    const world: World = { released: ["0.10.0"], advisories: [], zip: await release("0.9.1") };
    let idle = false;
    const { service } = createService(world, { isIdle: () => idle });
    const trial = async (): Promise<string | undefined> => { await service.check(); service.tryAutoPatch(); return service.status().progress?.version; };
    service.setAutoPatch(true); idle = true;
    expect(await trial()).toBeUndefined();
    world.released.push("0.9.1"); idle = false;
    expect(await trial()).toBeUndefined();
    idle = true; service.setAutoPatch(false);
    expect(await trial()).toBeUndefined();
    service.setAutoPatch(true);
    expect(await trial()).toBe("0.9.1");
  });

  it("자동 설치는 준비하는 동안 시작된 작업이 끝난 뒤 재시작하고, 기다리다 끄면 취소한다", async () => {
    for (const cancel of [false, true]) {
      let idle = true;
      const { service, rootDir, restart, backups } = createService({ released: ["0.9.1"], advisories: [], zip: await release("0.9.1") }, {
        isIdle: () => idle, idlePollMs: 10, installPackages: async () => { idle = false; },
      });
      service.setAutoPatch(true);
      await service.check(); service.tryAutoPatch();
      await vi.waitFor(() => expect(service.status().progress?.step).toBe("wait"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(restart).not.toHaveBeenCalled();
      expect([readPending(rootDir), backups.length]).toEqual([null, 0]);
      if (cancel) service.setAutoPatch(false); else idle = true;
      if (cancel) await vi.waitFor(() => expect(service.status()).toMatchObject({ progress: null, installError: expect.stringContaining("취소") }));
      else await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
      expect(restart).toHaveBeenCalledTimes(cancel ? 0 : 1);
    }
  });

  it("준비하거나 백업하는 사이에 자동 업데이트를 끄면 쉬는 중이어도 재시작하지 않는다", async () => {
    for (const phase of ["installPackages", "backupDatabase"] as const) {
      const { service, rootDir, restart } = createService({ released: ["0.9.1"], advisories: [], zip: await release("0.9.1") }, { [phase]: async () => { service.setAutoPatch(false); } });
      service.setAutoPatch(true);
      await service.check(); service.tryAutoPatch();
      await vi.waitFor(() => expect(service.status().installError).toContain("취소"));
      expect(restart).not.toHaveBeenCalled();
      expect(readPending(rootDir)).toBeNull();
    }
  });

  it("백업하는 사이에 작업이 시작돼도 자동으로 재시작하지 않는다", async () => {
    let idle = true;
    const { service, restart } = createService({ released: ["0.9.1"], advisories: [], zip: await release("0.9.1") }, {
      isIdle: () => idle, idlePollMs: 10, backupDatabase: async () => { idle = false; },
    });
    service.setAutoPatch(true);
    await service.check(); service.tryAutoPatch();
    await vi.waitFor(() => expect(service.status().progress?.step).toBe("wait"));
    expect(restart).not.toHaveBeenCalled();
    service.setAutoPatch(false);
  });

  it("내려받기에 실패하면 다음 확인 뒤 다시 시도하지만, 되돌린 버전은 다시 시도하지 않는다", async () => {
    const world: World = { released: ["0.9.1"], advisories: [], zip: await release("0.9.1"), sum: "0".repeat(64) };
    const { service, rootDir, restart } = createService(world);
    service.setAutoPatch(true);
    await service.check(); service.tryAutoPatch();
    await vi.waitFor(() => expect(service.status().installError).toBeTruthy());
    service.tryAutoPatch();
    expect(service.status().progress).toBeNull();
    world.sum = undefined;
    await service.check(); service.tryAutoPatch();
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce(), { timeout: 5_000 });
    writeUpdateResult(rootDir, { from: "0.9.0", to: "0.9.1" }, "되돌림");
    const restarted = createService(world, { rootDir }).service;
    await restarted.check(); restarted.tryAutoPatch();
    expect(restarted.status()).toMatchObject({ autoPatch: true, progress: null });
  });

  it("인터넷이 끊기거나 재시작해도 필수 상태를 기억하고, 처음부터 못 읽으면 막지 않는다", async () => {
    const world: World = { released: ["0.9.1"], advisories: [FIXED_091], zip: Buffer.alloc(0) };
    const first = createService(world);
    await first.service.check();
    world.offline = true;
    const again = createService(world, { rootDir: first.rootDir }).service;
    await again.check();
    expect(again.status()).toMatchObject({ required: true, checkError: "인터넷 연결 없음" });
    const fresh = createService(world).service;
    await fresh.check();
    expect(fresh.status().required).toBe(false);
  });

  it("정책 파일이 없으면 새 버전만 알리고, 이미 확인한 필수 업데이트는 지우지 않는다 (#147)", async () => {
    const world: World = { released: ["0.9.1"], advisories: [FIXED_091], zip: Buffer.alloc(0), noPolicy: true };
    const { service } = createService(world);
    await service.check();
    expect(service.status()).toMatchObject({ required: false, checkError: null, choices: [{ kind: "patch", version: "0.9.1" }] });
    world.noPolicy = false;
    await service.check();
    world.noPolicy = true;
    await service.check();
    expect(service.status()).toMatchObject({ required: true, checkError: null });
  });

  it("필수일 때 업데이트 API만 남기고 막으며, 확인을 끄면 막지 않는다", async () => {
    const world: World = { released: ["0.9.1"], advisories: [FIXED_091], zip: Buffer.alloc(0) };
    const { service, rootDir } = createService(world);
    await service.check();
    const call = (target: SelfUpdateService, url: string): number => {
      let status = 200;
      createRequiredUpdateGate(target)({ path: url } as never, { status: (code: number) => { status = code; return { json: () => undefined }; } } as never, () => undefined);
      return status;
    };
    expect(["/chats", "/admin/updatesx", "/admin/users"].map((url) => call(service, url))).toEqual([426, 426, 426]);
    expect(["/admin/updates", "/admin/updates/install", "/mobile/biometric", "/mobile/biometric/reauth/challenge"].map((url) => call(service, url))).toEqual([200, 200, 200, 200]);
    expect(call(createService(world, { rootDir, enabled: false }).service, "/chats")).toBe(200);
  });

  it("설치 방식을 구분하고, 스스로 교체할 수 없는 방식에서는 설치를 거부한다", async () => {
    const source = tempDir(); put(source, { "package.json": pkg("0.9.0") });
    expect([detectInstallKind(source, {}), detectInstallKind(source, { WEB_AGENT_MANAGER_INSTALL_KIND: "docker" })]).toEqual(["source", "docker"]);
    const { service } = createService({ released: ["0.9.1"], advisories: [], zip: Buffer.alloc(0) }, { rootDir: source });
    await service.check();
    expect(service.status()).toMatchObject({ canInstall: false, choices: [{ version: "0.9.1" }] });
    expect(() => service.install("0.9.1")).toThrow("직접 업데이트");
  });
});

describe("파일 교체와 되돌리기", () => {
  // 이전 버전이 설치된 폴더에 새 버전을 준비해 둔다.
  function prepared(newServer: string): { root: string; before: Record<string, string> } {
    const root = tempDir();
    const before = { "package.json": pkg("0.9.0"), "dist/server/src/server/index.js": fakeServer("0.9.0"), "dist/old-only.js": "old", "data/db": "사용자 데이터", ".env": "A=1" };
    put(root, before);
    put(root, { ".update/staged/package.json": pkg("0.9.1"), ".update/staged/dist/server/src/server/index.js": newServer, ".update/staged/new-file.txt": "new", ".update/staged/data/db": "덮어쓰면 안 됨" });
    writePending(root, { from: "0.9.0", to: "0.9.1" });
    return { root, before };
  }
  // 진짜 서버처럼 server.env를 읽고, /health에 답하고 /exit을 받으면 업데이트 종료 코드로 끝나는 서버.
  const fakeServer = (version: string): string => `if(require("node:fs").existsSync("data/server.env"))process.loadEnvFile("data/server.env");require("node:http").createServer((q,s)=>{ if(q.url==="/exit"){s.end();setTimeout(()=>process.exit(75),50);return;} s.end(${JSON.stringify(version)}); }).listen(Number(process.env.WEB_AGENT_MANAGER_PORT ?? process.env.MYAGENT_PORT),"127.0.0.1");`;

  async function freePort(): Promise<number> {
    const server = net.createServer(); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo; await new Promise((resolve) => server.close(resolve)); return port;
  }
  // 실제 실행기를 띄우고, 응답하는 서버의 버전을 물어보는 함수를 돌려준다.
  async function launch(root: string, prefix = "WEB_AGENT_MANAGER"): Promise<{ version(): Promise<string | null>; exit(): Promise<unknown>; launcher: ChildProcess }> {
    const port = await freePort(); const address = { [`${prefix}_HOST`]: "127.0.0.1", [`${prefix}_PORT`]: String(port) }; const inFile = prefix === "server.env";
    if (inFile) fs.writeFileSync(path.join(root, "data/server.env"), `WEB_AGENT_MANAGER_HOST=127.0.0.1\nWEB_AGENT_MANAGER_PORT=${port}\n`, { mode: 0o600 });
    const launcher = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(__dirname, "../scripts/start-server.ts")], {
      cwd: root, stdio: "ignore", env: { ...process.env, WEB_AGENT_MANAGER_HOST: undefined, WEB_AGENT_MANAGER_PORT: undefined, MYAGENT_HOST: undefined, MYAGENT_PORT: undefined, WEB_AGENT_MANAGER_DATA_DIR: undefined, MYAGENT_DATA_DIR: undefined, ...(inFile ? {} : address), WEB_AGENT_MANAGER_UPDATE_HEALTH_TIMEOUT_MS: "3000" },
    });
    cleanup.push(() => { launcher.kill(); });
    const get = (url: string): Promise<string | null> => fetch(`http://127.0.0.1:${port}${url}`).then((response) => response.text()).catch(() => null);
    return { launcher, version: () => get("/health"), exit: () => get("/exit") };
  }
  const until = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 15_000, interval: 100 });

  it.each(["WEB_AGENT_MANAGER", "MYAGENT", "server.env"])("새 버전으로 바꿔 띄우고 사용자 데이터는 그대로 둔다(%s 설정)", async (prefix) => {
    const { root } = prepared(fakeServer("0.9.1"));
    const server = await launch(root, prefix);
    await until(async () => expect(await server.version()).toBe("0.9.0"));
    await server.exit();
    await until(() => expect(readUpdateResult(root)).toMatchObject({ ok: true, to: "0.9.1" }));
    expect(await server.version()).toBe("0.9.1");
    expect([read(root, "data/db"), read(root, ".env"), read(root, "new-file.txt")]).toEqual(["사용자 데이터", "A=1", "new"]);
    expect(fs.existsSync(path.join(root, "dist/old-only.js"))).toBe(false);
    server.launcher.kill("SIGTERM");
    // Windows의 kill은 신호를 받아 정리할 틈 없이 바로 끝낸다.
    await until(() => expect(WINDOWS ? server.launcher.signalCode : server.launcher.exitCode).toBe(WINDOWS ? "SIGTERM" : 0));
    expect(await server.version()).toBeNull();
  }, 30_000);

  it.each([["바로 꺼지면", "process.exit(3)"], ["응답하지 않으면", "setInterval(()=>{},1000)"]])("새 버전이 %s 이전 버전으로 되돌려 띄운다", async (_name, broken) => {
    const { root, before } = prepared(broken);
    const server = await launch(root);
    await until(async () => expect(await server.version()).toBe("0.9.0"));
    await server.exit();
    await until(() => expect(readUpdateResult(root)).toMatchObject({ ok: false }));
    await until(async () => expect(await server.version()).toBe("0.9.0"));
    for (const [name, body] of Object.entries(before)) expect(read(root, name)).toBe(body);
    expect(fs.existsSync(path.join(root, "new-file.txt"))).toBe(false);
  }, 40_000);

  it("교체 뒤 확인 전에 꺼졌으면 다음 시작 때 이전 버전으로 되돌린다", async () => {
    const { root } = prepared(fakeServer("0.9.1"));
    swapIn(root);
    expect(read(root, "package.json")).toContain("0.9.1");
    const server = await launch(root);
    await until(async () => expect(await server.version()).toBe("0.9.0"));
    expect(readUpdateResult(root)).toMatchObject({ ok: false, error: expect.stringContaining("중단") });
  }, 30_000);

  // 교체(swapIn)나 되돌리기(swapBack)를 n번째 파일 이동 직후 전원이 꺼진 것처럼 멈춘다. 끝까지 갔으면 false.
  function cutAfter(moves: number, run: () => void): boolean {
    const rename = fs.renameSync; let left = moves;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (left <= 0) throw new Error("전원 꺼짐"); left -= 1; rename(from, to); });
    try { run(); return false; } catch { return true; } finally { spy.mockRestore(); }
  }

  it("교체와 되돌리기가 어느 순간에 끊겨도 시작 파일이 실행기를 찾고, 이전 버전이 그대로 돌아온다", () => {
    const entry = fs.readFileSync(path.join(__dirname, "../start-server.mjs"), "utf8");
    const launcher = "dist/server/scripts/start-server.js";
    // 되돌릴 준비가 된 폴더를 만들고, 다시 켰을 때의 순서대로 복구한 뒤 원래 파일과 비교한다.
    const setup = (): { root: string; before: Record<string, string> } => {
      const { root, before } = prepared(fakeServer("0.9.1"));
      const more = { "start-server.mjs": entry, [launcher]: "process.stdout.write('old')" };
      put(root, more); put(root, { ".update/staged/start-server.mjs": `${entry}// new`, [`.update/staged/${launcher}`]: "process.stdout.write('new')" });
      return { root, before: { ...before, ...more } };
    };
    const recover = (root: string, before: Record<string, string>): void => {
      expect(spawnSync(process.execPath, [path.join(root, "start-server.mjs")], { encoding: "utf8" }).stdout).toMatch(/^(old|new)$/);
      swapBack(root);
      for (const [name, body] of Object.entries(before)) expect(read(root, name)).toBe(body);
      expect(fs.existsSync(path.join(root, "new-file.txt"))).toBe(false);
    };
    let points = 0;
    for (let moves = 0; ; moves += 1) {
      const { root, before } = setup();
      if (!cutAfter(moves, () => swapIn(root))) break;
      recover(root, before); points += 1;
    }
    for (let moves = 0; ; moves += 1) {
      const { root, before } = setup();
      swapIn(root);
      if (!cutAfter(moves, () => swapBack(root))) break;
      recover(root, before); points += 1;
    }
    expect(points).toBeGreaterThan(10);
  }, 60_000);

  it("설치 스크립트용 --restore-only는 되돌리기만 하고, 서버 파일이 아예 없으면 이유를 알려 준다", () => {
    const root = tempDir();
    const run = (...args: string[]) => spawnSync(process.execPath, [path.join(root, "start-server.mjs"), ...args], { encoding: "utf8" });
    put(root, { "start-server.mjs": fs.readFileSync(path.join(__dirname, "../start-server.mjs"), "utf8") });
    expect(run("--restore-only").status).toBe(0);
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("서버 파일이 없습니다") });
    put(root, { ".update/previous/dist/server/scripts/start-server.js": "process.stdout.write('old')" });
    expect(run("--restore-only")).toMatchObject({ status: 0, stdout: "" });
    expect(run().stdout).toBe("old");
  });

  // 시작 스크립트가 dist를 먼저 검사하면 복구할 기회 없이 멈춘다.
  it("시작 스크립트는 dist를 검사하지 않고 고정 시작 파일을 부른다", () => {
    for (const name of ["run.sh", "run-windows-native.ps1"]) {
      const script = fs.readFileSync(path.join(__dirname, "../packaging", name), "utf8");
      expect(script).toContain("start-server.mjs");
      expect(script.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n")).not.toContain("dist/");
    }
  });
});
