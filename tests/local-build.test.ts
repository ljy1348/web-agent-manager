import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateUpdate, findLocalBuild, isLocalBuild, localBuildTime, parsePreview } from "../src/server/core/update-policy";
import { readPending, readUpdateResult, writeUpdateResult } from "../src/server/core/update-swap";
import { createUpdateRouter } from "../src/server/routes/update-routes";
import { desktopAsset, SelfUpdateService, type LocalBuildMode, type SelfUpdateDependencies } from "../src/server/services/self-update";
import { nextPreviewNumber } from "../scripts/preview-number.mjs";
// @ts-expect-error 배포 스크립트는 타입 선언이 없는 일반 모듈이다.
import { appLocalBuildsDir, cleanBuildOutput, localBuildVersion, placeLocalBuild } from "../scripts/local-build.mjs";
import { WINDOWS } from "./support/platform";

const desktop = createRequire(import.meta.url)("../electron/desktop-update.cjs");
const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
function tempDir(): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-local-build-")); cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function put(file: string, content = ""): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
const sha = (body: string): string => createHash("sha256").update(body).digest("hex");
const FIRST = "1.0.0-preview.70.local.261230031500"; const SECOND = "1.0.0-preview.70.local.261230041500"; const THIRD = "1.0.0-preview.70.local.261230051500";
const NO_POLICY = { advisories: [] };

// 빌드 스크립트가 끝난 것처럼 맥과 윈도우 파일을 만들어 앱이 찾는 폴더에 넣는다.
function build(directory: string, version: string, body = `앱 ${version}`): void {
  const files = tempDir();
  const names = [desktopAsset(version, "darwin", "arm64"), desktopAsset(version, "win32", "x64"), desktopAsset(version, "win32", "x64", true)];
  for (const name of [...names, `web-agent-manager-${version}-mac-apple-silicon.dmg`]) put(path.join(files, name), body);
  put(path.join(files, "RELEASE-SHA256SUMS"), names.map((name) => `${sha(body)}  ${name}\n`).join(""));
  placeLocalBuild({ files, version, directory });
}

interface Change { current?: string; platform?: NodeJS.Platform; portable?: boolean; appVersion?: string; root?: string; released?: string[]; idle?: () => boolean; deps?: Partial<SelfUpdateDependencies> }

// 만든 앱을 찾는 데스크톱용 업데이트 서비스를 만든다. 인터넷에서는 목록만 읽을 수 있다.
function createService(change: Change = {}) {
  const root = change.root ?? tempDir(); const dataDir = path.join(root, "data"); const localBuildsDir = path.join(root, "local-builds"); const updateDir = path.join(root, "apps/.update-dir");
  const platform = change.platform ?? "darwin"; const restart = vi.fn(); const notify = vi.fn(async () => undefined); const downloads: string[] = [];
  put(path.join(root, "app/package.json"), JSON.stringify({ version: change.current ?? "1.0.0-preview.70" })); fs.mkdirSync(dataDir, { recursive: true });
  const fetcher = (async (input: string) => {
    if (input.includes("api.github.com")) return Response.json((change.released ?? []).map((version) => ({ tag_name: `v${version}`, draft: false, prerelease: version.includes("-"), assets: ["RELEASE-SHA256SUMS", desktopAsset(version, platform, "arm64", change.portable)].map((name) => ({ name })) })));
    if (!input.endsWith("update-policy.json")) downloads.push(input);
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  const service = new SelfUpdateService({
    rootDir: path.join(root, "app"), dataDir, enabled: true, installKind: "desktop", desktopUpdateDir: updateDir, localBuildsDir, platform, arch: "arm64", portable: change.portable, fetcher, restart, idlePollMs: 10,
    isIdle: change.idle ?? (() => true), notifications: { notify } as never, backupDatabase: async (target) => { put(target, "db"); }, installerVersion: async (file) => change.appVersion ?? /Setup\.(.+)\.exe$/.exec(file)![1]!,
    extractApp: async (archive, directory) => {
      const version = change.appVersion ?? /web-agent-manager-(.+?)(?:-arm64-mac|-windows-portable)\.zip$/.exec(path.basename(archive))![1]!;
      const app = change.portable ? directory : path.join(directory, "web-agent-manager.app/Contents");
      for (const file of change.portable ? ["web-agent-manager.exe", "resources/app.asar", "resources/node/node.exe"] : ["MacOS/web-agent-manager"]) put(path.join(app, file), fs.readFileSync(archive, "utf8"));
      put(path.join(app, change.portable ? "resources/app.asar.unpacked" : "Resources/app", "package.json"), JSON.stringify({ version }));
    }, ...change.deps,
  });
  return { service, root, dataDir, localBuildsDir, updateDir, restart, notify, downloads };
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000 });

describe("이 컴퓨터에서 만든 앱의 버전 (#357)", () => {
  const tags = ["v1.0.0-preview.70", "v1.0.0-preview.9", "v0.9.0"]; const now = new Date("2026-12-30T03:15:00Z");
  const version = (installed: string | null, change = {}) => localBuildVersion({ version: "1.0.0", tags, installed, now, ...change });

  it("설치된 것보다 높고, 공개 번호를 쓰지 않으며, 다음 공개 미리보기나 정식 버전으로 넘어갈 수 있다", () => {
    expect(version(null)).toBe(FIRST);
    for (const installed of ["0.9.0", "1.0.0-preview.70", "1.0.0-preview.75", "1.0.0", "1.1.0-preview.71", "1.1.0", "1.0.0-preview.70.local.991230031500"]) {
      expect(findLocalBuild(installed, [version(installed)], NO_POLICY), installed).toBe(version(installed));
    }
    expect([isLocalBuild(FIRST), parsePreview(`v${FIRST}`), localBuildTime(FIRST)]).toEqual([true, null, now.toISOString()]);
    // 만든 앱을 쓰는 동안: 같은 번호의 공개본은 낮고, 다음 번호와 정식 버전은 높다.
    const next = nextPreviewNumber({ tags, latestRun: 0, platform: "mac" });
    expect(evaluateUpdate(FIRST, ["v1.0.0-preview.70"], NO_POLICY).choices).toEqual([]);
    expect(evaluateUpdate(FIRST, tags.concat(`v1.0.0-preview.${next}`), NO_POLICY).choices).toEqual([{ kind: "patch", version: `1.0.0-preview.${next}` }]);
    expect(evaluateUpdate(FIRST, ["v1.0.0-preview.71", "v1.0.0"], NO_POLICY).choices).toEqual([{ kind: "patch", version: "1.0.0" }]);
    // 공개본으로 잘못 올라가도 정식 버전의 판정에는 끼지 않는다.
    expect(evaluateUpdate("0.9.0", [`v${FIRST}`], NO_POLICY)).toMatchObject({ choices: [], preview: null });
  });

  it("두 번 만들면 뒤의 것이 높고, 치명적인 문제가 남은 것은 내놓지 않는다", () => {
    expect(findLocalBuild(FIRST, [FIRST, THIRD, SECOND, "1.0.0-preview.99", "이상한 폴더"], NO_POLICY)).toBe(THIRD);
    expect(findLocalBuild(THIRD, [FIRST, SECOND, THIRD], NO_POLICY)).toBeNull();
    expect(findLocalBuild("0.9.0", [FIRST], { advisories: [{ id: "1", title: "문제", fixedIn: ["1.0.0"] }] })).toBeNull();
  });

  it("앱과 빌드 스크립트가 같은 폴더를 본다", () => {
    const home = path.join(path.sep, "home");
    expect(appLocalBuildsDir("darwin", {}, home)).toBe(desktop.localBuildsDir(path.join(home, "Library/Application Support/web-agent-manager")));
    expect(appLocalBuildsDir("win32", { APPDATA: home })).toBe(desktop.localBuildsDir(path.join(home, "web-agent-manager")));
    expect(() => appLocalBuildsDir("linux", {}, home)).toThrow("맥과 윈도우");
  });
});

describe("이 컴퓨터에서 만든 앱으로 업데이트 (#357)", () => {
  it("켜기 전에는 폴더를 보지도 만들지도 않고, 켜면 후보로 보여주되 알리지 않는다", async () => {
    const { service, localBuildsDir, root, notify } = createService({ current: "0.9.0" });
    expect(service.status().localBuilds).toEqual({ mode: "off", version: null, builtAt: null, error: null });
    expect(fs.existsSync(localBuildsDir)).toBe(false);
    build(localBuildsDir, FIRST);
    service.refreshLocal(); service.tryAutoLocal(); await service.check(); service.tryAutoPatch();
    expect(service.status()).toMatchObject({ localBuilds: { version: null }, choices: [], preview: null, progress: null });
    expect(() => service.install(FIRST)).toThrow("설치할 수 있는 버전이 아닙니다");
    expect(service.setLocalBuilds("manual").localBuilds).toEqual({ mode: "manual", version: FIRST, builtAt: "2026-12-30T03:15:00.000Z", error: null });
    service.tryAutoLocal();
    expect(service.status()).toMatchObject({ choices: [], preview: null, progress: null });
    expect(notify).not.toHaveBeenCalled();
    // 다음 빌드가 더 높은 번호를 받도록 지금 버전을 적어 두고, 끄면 지운다.
    expect(JSON.parse(fs.readFileSync(path.join(localBuildsDir, "installed.json"), "utf8"))).toEqual({ version: "0.9.0" });
    expect(createService({ root, current: "0.9.0" }).service.status().localBuilds).toMatchObject({ mode: "manual", version: FIRST });
    expect(service.setLocalBuilds("off").localBuilds).toMatchObject({ mode: "off", version: null });
    expect(fs.existsSync(path.join(localBuildsDir, "installed.json"))).toBe(false);
  });

  it("스스로 교체할 수 없는 앱과 다른 설치 방식에는 나오지 않는다", () => {
    for (const deps of [{ desktopUpdateDir: null }, { installKind: "archive" as const }, { enabled: false }]) {
      const { service } = createService({ deps });
      expect(service.status().localBuilds).toBeNull();
    }
    expect(() => createService({ deps: { desktopUpdateDir: null } }).service.setLocalBuilds("auto")).toThrow("만든 앱으로 바꿀 수 없습니다");
  });

  it("맥과 윈도우(설치형·포터블) 모두 내려받지 않고 복사본으로 준비한다", async () => {
    for (const kind of [{ platform: "darwin" }, { platform: "win32" }, { platform: "win32", portable: true }] as const) {
      const { service, localBuildsDir, dataDir, updateDir, restart, downloads } = createService(kind);
      build(localBuildsDir, FIRST); service.setLocalBuilds("manual");
      service.install(FIRST);
      await until(() => expect(restart).toHaveBeenCalledOnce());
      expect(readPending(dataDir)).toEqual({ from: "1.0.0-preview.70", to: FIRST });
      expect(fs.readdirSync(updateDir)).toEqual([kind.platform === "win32" && !("portable" in kind) ? desktopAsset(FIRST, "win32", "x64") : "next"]);
      expect(downloads).toEqual([]);
      // 앱이 교체하기 전에 확인하는 표시와도 맞는다.
      expect(desktop.readPending(dataDir)).toEqual({ from: "1.0.0-preview.70", to: FIRST });
    }
  });

  it("체크섬이나 버전이 다르면 바꾸지 않고, 자동으로는 다시 시도하지 않지만 새로 만들면 바꾼다", async () => {
    for (const kind of [{ platform: "darwin" }, { platform: "win32" }] as const) for (const wrong of ["sum", "version"]) {
      const change: Change = { ...kind, ...(wrong === "version" ? { appVersion: "9.9.9" } : {}) };
      const { service, localBuildsDir, dataDir, updateDir, restart } = createService(change);
      build(localBuildsDir, FIRST);
      if (wrong === "sum") fs.appendFileSync(path.join(localBuildsDir, FIRST, desktopAsset(FIRST, kind.platform, "arm64")), "바뀜");
      service.setLocalBuilds("auto"); service.tryAutoLocal();
      await until(() => expect(service.status().installError).toMatch(wrong === "sum" ? /체크섬/ : /버전/));
      expect([readPending(dataDir), fs.existsSync(updateDir), restart.mock.calls.length]).toEqual([null, false, 0]);
      service.tryAutoLocal();
      expect(service.status().progress).toBeNull();
      build(localBuildsDir, SECOND); change.appVersion = SECOND; service.tryAutoLocal();
      await until(() => expect(restart).toHaveBeenCalledOnce());
      expect(readPending(dataDir)?.to).toBe(SECOND);
    }
  });

  it("작업 중인 채팅이 없을 때만 저절로 바꾸고, 준비하는 동안 끄면 취소한다", async () => {
    let idle = false;
    const { service, localBuildsDir, restart } = createService({ idle: () => idle });
    build(localBuildsDir, FIRST); service.setLocalBuilds("auto"); service.tryAutoLocal();
    expect(service.status()).toMatchObject({ progress: null, autoPatch: false });
    idle = true; service.tryAutoLocal(); idle = false;
    await until(() => expect(service.status().progress?.step).toBe("wait"));
    // 자동 패치를 켜고 꺼도 만든 앱의 설치에는 영향이 없다.
    service.setAutoPatch(true); service.setAutoPatch(false);
    service.setLocalBuilds("manual");
    await until(() => expect(service.status()).toMatchObject({ progress: null, installError: expect.stringContaining("취소") }));
    expect(restart).not.toHaveBeenCalled();
    idle = true; service.setLocalBuilds("auto"); service.tryAutoLocal();
    await until(() => expect(restart).toHaveBeenCalledOnce());
  });

  it("되돌린 버전은 공개 버전의 실패가 뒤에 끼어도 다시 시도하지 않고, 버튼으로는 다시 바꿀 수 있다", async () => {
    const first = createService(); const { root, dataDir, localBuildsDir } = first;
    build(localBuildsDir, FIRST); first.service.setLocalBuilds("auto");
    const again = () => createService({ root, released: ["1.0.0-preview.71"] });
    fs.mkdirSync(path.join(dataDir, ".update"), { recursive: true });
    writeUpdateResult(dataDir, { from: "1.0.0-preview.70", to: FIRST }, "되돌림");
    const reverted = again().service; reverted.tryAutoLocal();
    expect(reverted.status().progress).toBeNull();
    // 잘 깔렸어도 사용자가 옛 버전으로 내려왔으면 저절로 다시 올리지 않는다.
    writeUpdateResult(dataDir, { from: "1.0.0-preview.70", to: FIRST }, null);
    const lowered = again().service; lowered.tryAutoLocal(); expect(lowered.status().progress).toBeNull();
    // 이어서 공개 미리보기도 실패해 마지막 결과를 덮어쓴 경우.
    writeUpdateResult(dataDir, { from: "1.0.0-preview.70", to: "1.0.0-preview.71" }, "되돌림");
    const later = again(); later.service.setAutoPatch(true); await later.service.check();
    later.service.tryAutoLocal(); later.service.tryAutoPatch();
    expect(later.service.status()).toMatchObject({ progress: null, choices: [{ version: "1.0.0-preview.71" }], localBuilds: { version: FIRST } });
    later.service.install(FIRST);
    await until(() => expect(later.restart).toHaveBeenCalledOnce());
    // 새로 만든 앱은 시도한다.
    build(localBuildsDir, SECOND); const newer = again(); newer.service.tryAutoLocal();
    expect(newer.service.status().progress?.version).toBe(SECOND);
    await until(() => expect(newer.restart).toHaveBeenCalledOnce());
  });

  it("바뀐 앱이 켜지면 성공으로 남기고, 다른 버전이 켜지면 되돌린 것으로 남긴다", async () => {
    for (const [started, ok] of [[FIRST, true], ["1.0.0-preview.70", false]] as const) {
      const { service, localBuildsDir, dataDir, updateDir, restart } = createService();
      build(localBuildsDir, FIRST); service.setLocalBuilds("manual"); service.install(FIRST);
      await until(() => expect(restart).toHaveBeenCalledOnce());
      const target = { app: "", directory: updateDir };
      expect(desktop.settleOnStart(dataDir, target, started)).toBe(ok);
      if (ok) desktop.finishUpdate(dataDir, target, null);
      expect(readUpdateResult(dataDir)).toMatchObject({ to: FIRST, ok });
      expect(fs.existsSync(updateDir)).toBe(false);
    }
  });

  it("파일이 모자란 폴더는 내놓지 않는다", () => {
    const { service, localBuildsDir } = createService({ platform: "win32" });
    build(localBuildsDir, FIRST); fs.rmSync(path.join(localBuildsDir, FIRST, desktopAsset(FIRST, "win32", "x64")));
    build(localBuildsDir, SECOND); fs.rmSync(path.join(localBuildsDir, SECOND, "RELEASE-SHA256SUMS"));
    expect(service.setLocalBuilds("manual").localBuilds).toMatchObject({ version: null, error: null });
  });

  it.skipIf(WINDOWS)("링크로 다른 파일을 끌어오거나 남이 쓸 수 있는 폴더면 쓰지 않는다", async () => {
    const name = desktopAsset(FIRST, "darwin", "arm64"); const outside = path.join(tempDir(), "outside"); put(outside, `앱 ${FIRST}`);
    const setup = () => { const made = createService(); build(made.localBuildsDir, FIRST); return made; };
    // 파일이나 버전 폴더가 링크면 후보에서 뺀다. 후보로 나온 뒤 링크로 바뀌어도 읽지 않는다.
    const file = setup(); file.service.setLocalBuilds("manual");
    fs.rmSync(path.join(file.localBuildsDir, FIRST, name)); fs.symlinkSync(outside, path.join(file.localBuildsDir, FIRST, name));
    file.service.install(FIRST);
    await until(() => expect(file.service.status().installError).toContain("일반 파일이 아니어서"));
    file.service.refreshLocal(); expect(file.service.status().localBuilds).toMatchObject({ version: null, error: null });
    const folder = setup(); fs.renameSync(path.join(folder.localBuildsDir, FIRST), path.join(folder.root, "moved")); fs.symlinkSync(path.join(folder.root, "moved"), path.join(folder.localBuildsDir, FIRST));
    expect(folder.service.setLocalBuilds("manual").localBuilds).toMatchObject({ version: null });
    const linked = setup(); fs.renameSync(linked.localBuildsDir, path.join(linked.root, "moved")); fs.symlinkSync(path.join(linked.root, "moved"), linked.localBuildsDir);
    expect(linked.service.setLocalBuilds("manual").localBuilds).toMatchObject({ version: null, error: expect.stringContaining("일반 폴더가 아니어서") });
    for (const target of ["localBuildsDir", "root"] as const) {
      const open = setup(); fs.chmodSync(open[target], 0o777);
      expect(open.service.setLocalBuilds("auto").localBuilds, target).toMatchObject({ version: null, error: expect.stringContaining("다른 사용자가") });
      open.service.tryAutoLocal(); expect(open.service.status().progress).toBeNull();
    }
    const inner = setup(); inner.service.setLocalBuilds("manual"); fs.chmodSync(path.join(inner.localBuildsDir, FIRST), 0o777); inner.service.install(FIRST);
    await until(() => expect(inner.service.status().installError).toContain("다른 사용자가"));
  });

  it.runIf(process.platform === "darwin")("격리 표시가 붙은 원본을 써도 준비한 앱에는 남지 않는다", async () => {
    const { service, localBuildsDir, updateDir, restart } = createService({ deps: { extractApp: undefined } });
    // 진짜 zip을 만들어 앱이 쓰는 도구로 푼다.
    const source = tempDir(); const app = path.join(source, "web-agent-manager.app"); const files = tempDir(); const name = desktopAsset(FIRST, "darwin", "arm64");
    put(path.join(app, "Contents/MacOS/web-agent-manager"), "앱"); put(path.join(app, "Contents/Resources/app/package.json"), JSON.stringify({ version: FIRST }));
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, path.join(files, name)]);
    put(path.join(files, "RELEASE-SHA256SUMS"), `${createHash("sha256").update(fs.readFileSync(path.join(files, name))).digest("hex")}  ${name}\n`);
    placeLocalBuild({ files, version: FIRST, directory: localBuildsDir });
    const placed = path.join(localBuildsDir, FIRST, name); const attributes = (file: string): string => execFileSync("/usr/bin/xattr", ["-r", file], { encoding: "utf8" });
    execFileSync("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;00000000;Safari;", placed]);
    expect(attributes(placed)).toContain("com.apple.quarantine");
    service.setLocalBuilds("manual"); service.install(FIRST);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce(), { timeout: 15_000 });
    expect(fs.readFileSync(path.join(updateDir, "next/web-agent-manager.app/Contents/MacOS/web-agent-manager"), "utf8")).toBe("앱");
    expect(attributes(updateDir)).not.toContain("com.apple.quarantine");
  });
});

describe("만든 앱 정리 (#357)", () => {
  it("최근 두 개만 남기고, 스크립트가 만들지 않은 것과 공개본은 지우지 않는다", () => {
    const directory = path.join(tempDir(), "local-builds");
    for (const name of ["내 폴더/a", "1.0.0-preview.70/a", ".placing-old/a", "installed.json"]) put(path.join(directory, name));
    for (const version of [FIRST, SECOND, THIRD]) build(directory, version);
    expect(fs.readdirSync(directory).sort()).toEqual(["1.0.0-preview.70", SECOND, THIRD, "installed.json", "내 폴더"].sort());
    // 업데이트에 쓰지 않는 dmg는 옮기지 않는다.
    expect(fs.readdirSync(path.join(directory, THIRD)).some((name) => name.endsWith(".dmg"))).toBe(false);
    expect(() => placeLocalBuild({ files: tempDir(), version: "../밖", directory })).toThrow("만든 버전이 아닙니다");
    expect(() => placeLocalBuild({ files: tempDir(), version: FIRST, directory })).toThrow("파일이 없습니다");
  });

  it("빌드 폴더의 예전 결과를 지워 공개할 때 함께 올라가지 않게 한다", () => {
    const root = tempDir(); const output = path.join(root, "release/desktop");
    const keep = ["web-agent-manager-1.0.0-preview.70-arm64-mac.zip", "mac-arm64/앱", `web-agent-manager-${SECOND}-arm64-mac.zip`];
    for (const name of [...keep, `web-agent-manager-${FIRST}-arm64-mac.zip`, `web-agent-manager Setup ${FIRST}.exe.blockmap`]) put(path.join(output, name));
    for (const version of [FIRST, SECOND, "1.0.0-preview.70"]) put(path.join(root, "release/local", `v${version}`, "a"));
    cleanBuildOutput(root, SECOND);
    expect(fs.readdirSync(output).sort()).toEqual([keep[0], "mac-arm64", keep[2]].sort());
    expect(fs.readdirSync(path.join(root, "release/local")).sort()).toEqual(["v1.0.0-preview.70", `v${SECOND}`]);
    cleanBuildOutput(root, "1.0.0-preview.70");
    expect(fs.readdirSync(output).sort()).toEqual([keep[0], "mac-arm64"].sort());
  });
});

describe("만든 앱을 쓰는 방식을 바꾸는 API (#357)", () => {
  it("관리자만 바꾸고, 자동 패치 설정과 서로 건드리지 않는다", async () => {
    const { service, localBuildsDir } = createService(); const audits: unknown[] = [];
    const app = express(); app.use(express.json());
    app.use((request: any, _response, next) => { request.authUser = { id: 1, role: request.headers["x-role"] ?? "admin" }; request.authSession = { temporary: request.headers["x-temporary"] === "1" }; next(); });
    app.use(createUpdateRouter({ prepare: () => ({ run: (...values: unknown[]) => { audits.push(values); } }) } as never, service));
    const server = app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve)); cleanup.push(() => { server.close(); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/updates`;
    const put = async (body: unknown, headers: Record<string, string> = {}) => { const response = await fetch(`${base}/settings`, { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); return [response.status, await response.json()] as const; };
    expect((await put({ autoPatch: true }))[1]).toMatchObject({ autoPatch: true, localBuilds: { mode: "off" } });
    for (const headers of [{ "x-role": "user" }, { "x-temporary": "1" }] as Array<Record<string, string>>) expect((await put({ localBuilds: "auto" }, headers))[0]).toBe(403);
    expect((await put({ localBuilds: "이상한 값" }))[0]).toBe(400);
    expect(await put({ localBuilds: "manual" satisfies LocalBuildMode })).toMatchObject([200, { autoPatch: true, localBuilds: { mode: "manual" } }]);
    // 메인의 옛 화면처럼 자동 패치만 보내도 방식은 그대로다.
    expect(await put({ autoPatch: false })).toMatchObject([200, { autoPatch: false, localBuilds: { mode: "manual" } }]);
    // 화면을 열어 상태를 읽는 것만으로 새로 만든 앱이 나온다.
    build(localBuildsDir, FIRST);
    expect(await (await fetch(base)).json()).toMatchObject({ localBuilds: { version: FIRST } });
    expect(audits.length).toBe(3);
  });
});
