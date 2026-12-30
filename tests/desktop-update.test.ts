import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPending, readUpdateResult, UPDATE_EXIT_CODE } from "../src/server/core/update-swap";
import { desktopAsset, SelfUpdateService } from "../src/server/services/self-update";
import { WINDOWS } from "./support/platform";

const require = createRequire(import.meta.url);
const desktop = require("../electron/desktop-update.cjs");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-desktop-update-")); dirs.push(dir); return dir; }
function put(file: string, content = ""): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }

// 버전만 다른 가짜 macOS 앱을 만든다.
function fakeApp(app: string, version: string): void {
  put(path.join(app, "Contents/MacOS/web-agent-manager"), version);
  put(path.join(app, "Contents/Resources/app/package.json"), JSON.stringify({ version }));
}
const versionOf = (app: string): string => fs.readFileSync(path.join(app, "Contents/MacOS/web-agent-manager"), "utf8");

describe("데스크톱 앱 업데이트 준비 (#148)", () => {
  // GitHub 릴리스를 흉내 내는 데스크톱용 업데이트 서비스를 만든다.
  function createService(platform: NodeJS.Platform, change: { sum?: string; appVersion?: string; assets?: string[]; updateDir?: string | null; current?: string; next?: string; portable?: boolean; idle?: boolean; prerelease?: boolean } = {}) {
    const next = change.next ?? "0.9.1"; const root = tempDir(); const dataDir = path.join(root, "data"); const updateDir = change.updateDir === undefined ? path.join(root, "apps/.update-dir") : change.updateDir;
    put(path.join(root, "app/package.json"), JSON.stringify({ version: change.current ?? "0.9.0" })); fs.mkdirSync(dataDir);
    const name = desktopAsset(next, platform, "arm64", change.portable); const body = Buffer.from("새 앱 파일"); const restart = vi.fn(); const notify = vi.fn(async () => undefined);
    const fetcher = (async (input: string) => {
      if (input.includes("api.github.com")) return Response.json([{ tag_name: `v${next}`, draft: false, prerelease: change.prerelease ?? next.includes("-"), assets: ["RELEASE-SHA256SUMS", ...(next.includes("-") ? [] : ["SHA256SUMS"]), ...(change.assets ?? [name])].map((asset) => ({ name: asset })) }]);
      if (input.endsWith("update-policy.json")) return new Response("", { status: 404 });
      if (input.endsWith("/RELEASE-SHA256SUMS")) return new Response(`${change.sum ?? createHash("sha256").update(body).digest("hex")}  ${name}\n`);
      return input.endsWith(`/v${next}/${name}`) ? new Response(new Uint8Array(body)) : new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    const service = new SelfUpdateService({
      rootDir: path.join(root, "app"), dataDir, enabled: true, installKind: "desktop", desktopUpdateDir: updateDir, platform, arch: "arm64", portable: change.portable, fetcher, restart, isIdle: () => change.idle === true,
      notifications: { notify } as never, backupDatabase: async (target) => { put(target, "db"); },
      extractApp: async (_archive, directory) => {
        if (platform === "linux") { put(path.join(directory, "web-agent-manager.AppImage")); return put(path.join(directory, "squashfs-root/resources/app.asar.unpacked/package.json"), JSON.stringify({ version: change.appVersion ?? next })); }
        if (!change.portable) return fakeApp(path.join(directory, "web-agent-manager.app"), change.appVersion ?? next);
        for (const file of ["web-agent-manager.exe", "resources/app.asar", "resources/node/node.exe"]) put(path.join(directory, file));
        put(path.join(directory, "resources/app.asar.unpacked/package.json"), JSON.stringify({ version: change.appVersion ?? next }));
      },
    });
    return { service, dataDir, updateDir: updateDir ?? "", restart, name, notify };
  }

  it("macOS와 Linux는 앱을 풀어 두고 Windows는 설치 파일을 둔 뒤 재시작을 요청한다", async () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const { service, dataDir, updateDir, restart, name } = createService(platform);
      await service.check();
      expect(service.status()).toMatchObject({ canInstall: true, busy: true, choices: [{ version: "0.9.1" }] });
      service.install("0.9.1");
      await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce(), { timeout: 5_000 });
      expect(readPending(dataDir)).toEqual({ from: "0.9.0", to: "0.9.1" });
      expect(fs.existsSync(path.join(dataDir, ".update/before-update.sqlite"))).toBe(true);
      expect(fs.readdirSync(updateDir)).toEqual([platform === "win32" ? name : "next"]);
    }
  });

  it("Windows 포터블은 설치 파일이 아니라 포터블 zip을 받아 풀어 두고, 버전이 다르면 멈춘다 (#179)", async () => {
    const { service, updateDir, restart, name } = createService("win32", { portable: true });
    expect(name).toBe("web-agent-manager-0.9.1-windows-portable.zip");
    await service.check(); service.install("0.9.1");
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(fs.readdirSync(updateDir)).toEqual(["next"]);
    const wrong = createService("win32", { portable: true, appVersion: "0.9.2" });
    await wrong.service.check(); wrong.service.install("0.9.1");
    await vi.waitFor(() => expect(wrong.service.status().installError).toContain("버전이나 구성"));
    expect([wrong.restart.mock.calls.length, fs.existsSync(wrong.updateDir)]).toEqual([0, false]);
  });

  it("미리보기 앱은 미리보기로 공개한 새 빌드를 받고, 정식 앱에는 나오지 않는다 (#156)", async () => {
    const next = "0.9.0-preview.28";
    const { service, dataDir, updateDir, restart } = createService("darwin", { current: "0.9.0-preview.25", next });
    await service.check();
    expect(service.status().choices).toEqual([{ kind: "patch", version: next }]);
    service.install(next);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(readPending(dataDir)).toEqual({ from: "0.9.0-preview.25", to: next });
    expect(fs.readdirSync(updateDir)).toEqual(["next"]);
    const stable = createService("darwin", { current: "0.8.2", next }).service;
    await stable.check();
    expect(stable.status().choices).toEqual([]);
  });

  it("정식 앱은 프리뷰를 자동으로 받거나 알리지 않고, 직접 고르면 받는다 (#319)", async () => {
    const next = "1.0.0-preview.60";
    const { service, dataDir, restart, notify } = createService("win32", { current: "0.9.0", next, idle: true });
    service.setAutoPatch(true);
    await service.check(); service.tryAutoPatch();
    expect(service.status()).toMatchObject({ choices: [], preview: { version: next }, progress: null, required: false });
    expect(notify).not.toHaveBeenCalled();
    expect(() => service.install("1.0.0-preview.59")).toThrow("설치할 수 있는 버전이 아닙니다");
    service.install(next);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(readPending(dataDir)).toEqual({ from: "0.9.0", to: next });
    // 사전 릴리스로 표시한 정식 번호는 새 버전으로도 프리뷰로도 내놓지 않는다.
    const marked = createService("win32", { current: "0.9.0", next: "0.9.1", prerelease: true }).service;
    await marked.check();
    expect(marked.status()).toMatchObject({ choices: [], preview: null });
  });

  it("체크섬이나 앱 버전이 다르면 재시작하지 않고 받은 파일을 지운다", async () => {
    for (const change of [{ sum: "0".repeat(64) }, { appVersion: "0.9.2" }]) {
      const { service, dataDir, updateDir, restart } = createService("darwin", change);
      await service.check();
      service.install("0.9.1");
      await vi.waitFor(() => expect(service.status().installError).toBeTruthy());
      expect([readPending(dataDir), fs.existsSync(updateDir), restart.mock.calls.length]).toEqual([null, false, 0]);
    }
  });

  it("이 컴퓨터용 파일이 없는 릴리스는 내놓지 않고, 스스로 바꿀 수 없는 앱은 안내만 한다", async () => {
    const missing = createService("darwin", { assets: ["web-agent-manager.Setup.0.9.1.exe"] }).service;
    await missing.check();
    expect(missing.status().choices).toEqual([]);
    const manual = createService("darwin", { updateDir: null }).service;
    await manual.check();
    expect(manual.status()).toMatchObject({ canInstall: false, choices: [{ version: "0.9.1" }] });
    // 직접 받아 설치하는 리눅스 앱(deb)에 맥 파일만 있는 미리보기를 알리지 않는다.
    const other = createService("linux", { updateDir: null, assets: ["web-agent-manager-0.9.1-arm64-mac.zip"] }).service;
    await other.check();
    expect(other.status().choices).toEqual([]);
  });

  it("릴리스 파일 이름이 실제로 올라가는 이름과 같다", () => {
    expect([desktopAsset("0.8.2", "darwin", "arm64"), desktopAsset("0.8.2", "darwin", "x64"), desktopAsset("0.8.2", "win32", "x64"), desktopAsset("0.8.2", "linux", "x64")])
      .toEqual(["web-agent-manager-0.8.2-arm64-mac.zip", "web-agent-manager-0.8.2-mac.zip", "web-agent-manager.Setup.0.8.2.exe", "web-agent-manager-0.8.2-linux-portable.AppImage"]);
  });
});

describe("데스크톱 앱 교체 (#148)", () => {
  it("쓸 수 있는 폴더에 설치한 앱만 스스로 바꾼다", () => {
    const root = tempDir(); const dataDir = path.join(root, "data");
    const find = (platform: string, execPath: string, packaged = true) => desktop.findUpdateTarget({ platform, execPath, packaged, dataDir });
    const app = path.join(root, "Applications/web-agent-manager.app"); fakeApp(app, "0.9.0");
    const exec = path.join(app, "Contents/MacOS/web-agent-manager");
    expect(find("darwin", exec)).toEqual({ app, directory: path.join(root, "Applications/.web-agent-manager-update") });
    expect([find("darwin", exec, false), find("linux", exec)]).toEqual([null, null]);
    // 리눅스는 파일 하나인 AppImage만 스스로 바꾼다. deb로 설치한 앱에는 이 값이 없다.
    const image = path.join(root, "bin/wam.AppImage"); put(image);
    const linux = (appImage: string, appDir = "/tmp/.mount_x") => desktop.findUpdateTarget({ platform: "linux", execPath: "/tmp/.mount_x/web-agent-manager", packaged: true, dataDir, appImage, appDir });
    // 다른 AppImage 프로그램의 터미널에서 켠 deb 앱이 물려받은 값이다. 그 프로그램의 파일을 바꾸면 안 된다.
    expect([linux(image, "/tmp/.mount_other"), linux(image, "/tmp/.mount"), linux(image, "")]).toEqual([null, null, null]);
    expect([linux(image), linux(""), linux(path.join(root, "없는 파일"))]).toEqual([{ app: image, directory: path.join(root, "bin/.web-agent-manager-update"), appImage: true, file: expect.stringMatching(/^\d+:\d+$/) }, null, null]);
    const moved = path.join(root, "AppTranslocation/x/d/web-agent-manager.app"); fakeApp(moved, "0.9.0");
    if (!WINDOWS) expect(find("darwin", path.join(moved, "Contents/MacOS/web-agent-manager"))).toBeNull();
    const exe = path.join(root, "win/web-agent-manager.exe"); put(exe);
    expect(find("win32", exe)).toBeNull();
    put(path.join(root, "win/Uninstall web-agent-manager.exe"));
    expect(find("win32", exe)).toMatchObject({ app: exe });
    expect(fs.readdirSync(path.join(root, "win"))).toHaveLength(2);
    expect(desktop.UPDATE_EXIT_CODE).toBe(UPDATE_EXIT_CODE);
  });

  // 실제 교체 스크립트를 가짜 앱과 가짜 open 명령으로 돌린다. macOS용 셸 스크립트라 Windows에서는 건너뛴다.
  async function swap(onOpen: string, change: { withoutNext?: boolean; revert?: boolean } = {}) {
    const root = tempDir(); const app = path.join(root, "web-agent-manager.app"); const directory = path.join(root, ".web-agent-manager-update"); const target = { app, directory };
    fakeApp(app, "0.9.0"); fakeApp(path.join(directory, "next/web-agent-manager.app"), "0.9.1");
    if (change.revert) fakeApp(path.join(directory, "previous.app"), "0.8.9");
    put(path.join(root, "bin/open"), `#!/bin/sh\ncat "$2/Contents/MacOS/web-agent-manager" >> "${root}/opened"; echo >> "${root}/opened"\n${onOpen.replaceAll("DIR", directory)}\n`);
    fs.chmodSync(path.join(root, "bin/open"), 0o755);
    const running = spawn("sleep", ["0.5"]); const saved = process.env.PATH; process.env.PATH = `${root}/bin:${saved}`;
    try {
      if (change.revert) await desktop.launchRevert({ target, pid: running.pid });
      else await desktop.launchUpdate({ platform: "darwin", target, version: "0.9.1", pid: running.pid, timeoutSeconds: 1 });
    } finally { process.env.PATH = saved; }
    expect(versionOf(app)).toBe("0.9.0");
    const opened = (): string[] => fs.existsSync(path.join(root, "opened")) ? fs.readFileSync(path.join(root, "opened"), "utf8").trim().split("\n") : [];
    return { app, directory, opened };
  }

  it.skipIf(WINDOWS)("앱이 꺼진 뒤 새 앱으로 바꿔 켜고, 이전 앱은 서버가 뜰 때까지 남긴다", async () => {
    const { app, directory, opened } = await swap('touch "DIR/launched"');
    await vi.waitFor(() => expect(opened()).toEqual(["0.9.1"]), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect([versionOf(app), versionOf(path.join(directory, "previous.app")), opened()]).toEqual(["0.9.1", "0.9.0", ["0.9.1"]]);
  });

  it.skipIf(WINDOWS)("새 앱이 먼저 정리를 끝내 표시가 없어져도 되돌리지 않는다", async () => {
    const { app, opened } = await swap('rm -rf "DIR"');
    await vi.waitFor(() => expect(opened()).toEqual(["0.9.1"]), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect([versionOf(app), opened()]).toEqual(["0.9.1", ["0.9.1"]]);
  });

  it.skipIf(WINDOWS)("새 앱이 켜지지 않으면 이전 앱으로 되돌려 켠다", async () => {
    for (const onOpen of ["exit 0", "exit 1"]) {
      const { app, opened } = await swap(onOpen);
      await vi.waitFor(() => expect(opened()).toEqual(["0.9.1", "0.9.0"]), { timeout: 8_000 });
      expect(versionOf(app)).toBe("0.9.0");
    }
  });

  it.skipIf(WINDOWS)("서버가 뜨지 않은 새 버전은 보관한 이전 앱으로 되돌린다", async () => {
    const { app, opened } = await swap("exit 0", { revert: true });
    await vi.waitFor(() => expect(opened()).toEqual(["0.8.9"]), { timeout: 5_000 });
    expect(versionOf(app)).toBe("0.8.9");
  });

  it.skipIf(WINDOWS)("AppImage는 앱이 꺼진 뒤 파일을 바꿔 켜고, 켜지지 않거나 되돌리면 이전 파일로 켠다 (#380)", async () => {
    for (const [step, expected] of [["ok", ["new"]], ["dead", ["new", "old"]], ["revert", ["older"]]] as const) {
      const root = tempDir(); const app = path.join(root, "내 앱/wam.AppImage"); const directory = path.join(root, "내 앱/.web-agent-manager-update"); const target = { app, directory, appImage: true };
      const image = (file: string, name: string, last = ""): void => { put(file, `#!/bin/sh\necho ${name} >> "${root}/opened"\n${last}\n`); fs.chmodSync(file, 0o755); };
      image(app, "old"); image(path.join(directory, "next/web-agent-manager.AppImage"), "new", step === "ok" ? `touch "${directory}/launched"` : ""); image(path.join(directory, "previous.AppImage"), "older");
      const running = spawn("sleep", ["0.3"]);
      if (step === "revert") await desktop.launchRevert({ target, pid: running.pid }); else await desktop.launchUpdate({ platform: "linux", target, version: "0.9.1", pid: running.pid, timeoutSeconds: 1 });
      await vi.waitFor(() => expect(fs.readFileSync(path.join(root, "opened"), "utf8").trim().split("\n")).toEqual(expected), { timeout: 8_000 });
      expect([step, desktop.hasPrevious(target), fs.readFileSync(app, "utf8").includes(`echo ${expected.at(-1)} `)]).toEqual([step, step === "ok", true]);
    }
  });

  it.skipIf(WINDOWS)("켜 둔 사이 같은 자리에 다른 AppImage를 두었으면 바꾸지 않는다 (#380)", async () => {
    const root = tempDir(); const appImage = path.join(root, "wam.AppImage"); put(appImage, "old");
    const target = desktop.findUpdateTarget({ platform: "linux", execPath: "/tmp/.mount_x/wam", packaged: true, dataDir: root, appImage, appDir: "/tmp/.mount_x" })!;
    put(path.join(target.directory, "next/web-agent-manager.AppImage"), "new"); put(path.join(root, "other"), "사용자의 파일"); fs.renameSync(path.join(root, "other"), appImage);
    await expect(desktop.launchUpdate({ platform: "linux", target, version: "0.9.1", pid: 0 })).rejects.toThrow("앱 파일이 바뀌어");
    expect(fs.readFileSync(appImage, "utf8")).toBe("사용자의 파일");
  });

  it("새 앱에는 곧 사라질 이전 AppImage의 폴더를 넘기지 않는다", () => {
    const env = { APPDIR: "/tmp/.mount_a", APPIMAGE: "/a", PATH: "/tmp/.mount_a:/tmp/.mount_a/usr/sbin:/usr/bin", LD_LIBRARY_PATH: "/tmp/.mount_a/usr/lib", HOME: "/h" };
    expect(desktop.withoutAppDir(env)).toEqual({ PATH: "/usr/bin", HOME: "/h" });
  });

  it("켤 때 성공과 실패를 가려 결과를 남기고 준비 폴더를 치운다", () => {
    const start = (version: string) => {
      const root = tempDir(); const dataDir = path.join(root, "data"); const target = { app: "", directory: path.join(root, "update") };
      put(path.join(dataDir, ".update/pending.json"), JSON.stringify({ from: "0.9.0", to: "0.9.1", hidden: true })); put(path.join(target.directory, "previous.app/x"));
      return { dataDir, target, updated: desktop.settleOnStart(dataDir, target, version) };
    };
    const good = start("0.9.1");
    expect([good.updated, desktop.hasPrevious(good.target), fs.existsSync(path.join(good.target.directory, "launched")), readUpdateResult(good.dataDir)]).toEqual([true, true, true, null]);
    desktop.finishUpdate(good.dataDir, good.target, null);
    expect(readUpdateResult(good.dataDir)).toMatchObject({ from: "0.9.0", to: "0.9.1", ok: true, error: null });
    expect([readPending(good.dataDir), fs.existsSync(good.target.directory)]).toEqual([null, false]);
    const bad = start("0.9.0");
    expect([bad.updated, readUpdateResult(bad.dataDir)?.ok, readPending(bad.dataDir), fs.existsSync(bad.target.directory)]).toEqual([false, false, null, false]);
  });
});
