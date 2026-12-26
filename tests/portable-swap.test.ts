import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Windows 설치 파일을 만들 때 실제 Windows에서도 돌린다(release-desktop.yml).
const require = createRequire(import.meta.url);
const desktop = require("../electron/desktop-update.cjs");
const { swapEntries } = require("../electron/portable-swap.cjs");
const EXE = "web-agent-manager.exe";
const dirs: string[] = [];
// Windows는 막 끝나는 교체 프로그램이 폴더를 잠깐 잡고 있어, 지워질 때까지 기다린다. rmSync의 maxRetries는 이 경우에 다시 시도하지 않았다.
afterEach(async () => {
  for (const dir of dirs.splice(0)) for (const until = Date.now() + 15_000; ;) {
    try { fs.rmSync(dir, { recursive: true, force: true }); break; }
    catch (error) { if (Date.now() > until) throw error; await new Promise((resolve) => setTimeout(resolve, 200)); }
  }
}, 20_000);
function put(file: string, content = ""): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
const read = (file: string): string => fs.readFileSync(file, "utf8");

// 실제로 켜지는 실행 파일로 node를 넣은 가짜 포터블 앱을 만든다. 켜지면 자기 버전을 opened에 적고 behaviour대로 움직인다.
function fakeApp(directory: string, version: string, behaviour = "launch"): void {
  put(path.join(directory, "resources/version.txt"), version); put(path.join(directory, "resources/behaviour.txt"), behaviour);
  for (const file of [EXE, "resources/node/node.exe"]) {
    const target = path.join(directory, file); fs.mkdirSync(path.dirname(target), { recursive: true });
    try { fs.linkSync(process.execPath, target); } catch { fs.copyFileSync(process.execPath, target); }
  }
}

// 사용자 파일이 섞인 폴더에서 0.9.0을 쓰다가 0.9.1을 준비해 둔 상태를 만든다.
function createWorld(behaviour?: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wam portable "))); dirs.push(root);
  const directory = path.join(root, "app"); const opened = path.join(root, "opened");
  fakeApp(directory, "0.9.0"); put(path.join(directory, "내 메모.txt"), "그대로"); put(path.join(directory, "locales/old.pak"), "옛 파일");
  const target = desktop.findUpdateTarget({ platform: "win32", packaged: true, execPath: path.join(directory, EXE), dataDir: path.join(root, "data") });
  const next = path.join(target.directory, "next"); fakeApp(next, "0.9.1", behaviour); put(path.join(next, "locales/new.pak"), "새 파일"); put(path.join(next, "added.dll"), "추가");
  put(path.join(root, "app.cjs"), `const fs=require("fs"),path=require("path");const dir=path.dirname(process.execPath);
if(path.basename(process.execPath)===${JSON.stringify(EXE)}){const read=(n)=>fs.readFileSync(path.join(dir,"resources",n),"utf8");
fs.appendFileSync(${JSON.stringify(opened)},read("version.txt")+"\\n");const mode=read("behaviour.txt");
if(mode==="launch"){try{fs.writeFileSync(path.join(${JSON.stringify(target.directory)},"launched"),"")}catch{}}
if(mode==="hang")setTimeout(()=>process.exit(),2500);else process.exit(mode==="crash"?1:0)}`);
  return { root, directory, target, next, version: () => read(path.join(directory, "resources/version.txt")), opened: () => fs.existsSync(opened) ? read(opened).trim().split("\n") : [] };
}

// 앱이 끝날 때까지 기다리는지 보려고 잠깐 사는 프로세스를 앱으로 삼아 실제 교체 프로그램을 띄운다.
async function launch(world: ReturnType<typeof createWorld>, start: (pid: number) => Promise<void>): Promise<void> {
  const running = spawn(process.execPath, ["-e", "setTimeout(()=>{},700)"], { stdio: "ignore" }); const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require "${path.join(world.root, "app.cjs").replaceAll("\\", "/")}"`;
  try { await start(running.pid!); } finally { if (saved === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = saved; }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_500));

describe("Windows 포터블 앱 교체 (#179)", () => {
  it("제거 프로그램이 없고 서버용 node.exe가 있는 앱만 포터블로 본다", () => {
    const { directory, target } = createWorld();
    expect(target).toEqual({ app: path.join(directory, EXE), directory: path.join(directory, ".web-agent-manager-update"), portable: true, node: path.join(directory, "resources/node/node.exe") });
    put(path.join(directory, "Uninstall web-agent-manager.exe"));
    expect(desktop.findUpdateTarget({ platform: "win32", packaged: true, execPath: path.join(directory, EXE), dataDir: "d" }).portable).toBeUndefined();
  });

  it("앱이 꺼진 뒤 프로그램 파일만 바꿔 다시 켜고, 사용자가 둔 파일은 남긴다", async () => {
    const world = createWorld();
    await launch(world, (pid) => desktop.launchUpdate({ platform: "win32", target: world.target, version: "0.9.1", pid }));
    expect(world.version()).toBe("0.9.0");
    await vi.waitFor(() => expect(world.opened()).toEqual(["0.9.1"]), { timeout: 20_000 }); await settle();
    expect([world.version(), world.opened(), read(path.join(world.directory, "내 메모.txt"))]).toEqual(["0.9.1", ["0.9.1"], "그대로"]);
    expect([fs.readdirSync(path.join(world.directory, "locales")), fs.existsSync(path.join(world.directory, "added.dll")), desktop.hasPrevious(world.target)]).toEqual([["new.pak"], true, true]);
  }, 40_000);

  it("새 앱이 바로 꺼지면 이전 버전으로 되돌려 켠다", async () => {
    const world = createWorld("crash");
    await launch(world, (pid) => desktop.launchUpdate({ platform: "win32", target: world.target, version: "0.9.1", pid }));
    await vi.waitFor(() => expect(world.opened()).toEqual(["0.9.1", "0.9.0"]), { timeout: 20_000 });
    expect([world.version(), fs.readdirSync(path.join(world.directory, "locales")), fs.existsSync(path.join(world.directory, "added.dll"))]).toEqual(["0.9.0", ["old.pak"], false]);
  }, 40_000);

  it("바꾸지 못한 이유를 앱 기록에 남긴다(#180)", async () => {
    const world = createWorld("crash"); const logFile = path.join(world.root, "app.log");
    await launch(world, (pid) => desktop.launchUpdate({ platform: "win32", target: world.target, version: "0.9.1", pid, logFile }));
    await vi.waitFor(() => expect(world.opened()).toEqual(["0.9.1", "0.9.0"]), { timeout: 20_000 });
    expect(read(logFile)).toMatch(/^\S+Z ERROR \[update\] 새 앱이 바로 꺼져 이전 버전으로 되돌립니다\.$/m);
  }, 40_000);

  it("늦게 켜지는 새 앱은 켜져 있는 동안 되돌리지 않는다", async () => {
    const world = createWorld("hang");
    await launch(world, (pid) => desktop.launchUpdate({ platform: "win32", target: world.target, version: "0.9.1", pid, timeoutSeconds: 1 }));
    await vi.waitFor(() => expect(world.opened()).toEqual(["0.9.1"]), { timeout: 20_000 }); await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect([world.version(), world.opened()]).toEqual(["0.9.1", ["0.9.1"]]);
  }, 40_000);

  it("서버가 뜨지 않은 새 버전은 보관한 이전 버전으로 되돌린다", async () => {
    const world = createWorld(); await swapEntries({ directory: world.directory, exe: EXE, next: world.next, previous: path.join(world.target.directory, "previous") });
    await launch(world, (pid) => desktop.launchRevert({ target: world.target, pid }));
    await vi.waitFor(() => expect(world.opened()).toEqual(["0.9.0"]), { timeout: 20_000 });
    expect([world.version(), read(path.join(world.directory, "내 메모.txt"))]).toEqual(["0.9.0", "그대로"]);
  }, 40_000);

  it("도중에 바꿀 수 없는 파일을 만나면 바꾼 것을 모두 되돌린다", async () => {
    const world = createWorld(); const before = fs.readdirSync(world.directory).sort();
    const rename = (from: string, to: string): void => {
      if (path.basename(from) === "locales" && from.startsWith(world.next)) throw Object.assign(new Error("사용 중"), { code: "EBUSY" });
      fs.renameSync(from, to);
    };
    await expect(swapEntries({ directory: world.directory, exe: EXE, next: world.next, previous: path.join(world.target.directory, "previous"), retryMs: 300, rename })).rejects.toThrow("사용 중");
    expect([world.version(), fs.readdirSync(world.directory).sort(), fs.readdirSync(path.join(world.directory, "locales"))]).toEqual(["0.9.0", before, ["old.pak"]]);
  });

  it("잠깐 사용 중인 파일은 풀릴 때까지 다시 시도한다", async () => {
    const world = createWorld(); let busy = 3;
    const rename = (from: string, to: string): void => {
      if (path.basename(from) === "resources" && busy-- > 0) throw Object.assign(new Error("사용 중"), { code: "EPERM" });
      fs.renameSync(from, to);
    };
    await swapEntries({ directory: world.directory, exe: EXE, next: world.next, previous: path.join(world.target.directory, "previous"), retryMs: 10_000, rename });
    expect([world.version(), busy]).toEqual(["0.9.1", -2]);
  });

  // 실제 앱처럼 resources 안의 node.exe가 파일을 연 채 돌고 있을 때를 본다. Windows가 실제로 막았는지는 버전마다 다를 수 있어 기록만 남긴다.
  it.runIf(process.platform === "win32")("실제 Windows에서 앱 폴더의 프로그램이 아직 돌고 있어도 끝난 뒤 바꾼다", async () => {
    const world = createWorld(); const resources = path.join(world.directory, "resources");
    const holder = spawn(path.join(resources, "node/node.exe"), ["-e", "require('fs').openSync('version.txt','r');console.log('ready');setTimeout(()=>{},2500)"], { cwd: resources, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    const started = Date.now(); let refused = 0;
    const rename = (from: string, to: string): void => { try { fs.renameSync(from, to); } catch (error) { refused += 1; throw error; } };
    await swapEntries({ directory: world.directory, exe: EXE, next: world.next, previous: path.join(world.target.directory, "previous"), retryMs: 20_000, rename });
    console.log(`사용 중이라 거부된 횟수 ${refused}, 걸린 시간 ${Date.now() - started}ms`);
    expect(world.version()).toBe("0.9.1");
    if (holder.exitCode === null) await new Promise((resolve) => holder.once("exit", resolve));
  }, 40_000);
});
