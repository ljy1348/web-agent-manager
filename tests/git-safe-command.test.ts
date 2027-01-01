import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { runGitCommand } from "../src/server/core/git-command";
import { isSecretFileName } from "../src/server/core/secret-files";
import { createGitRouter } from "../src/server/routes/git-routes";
import { checkoutBundleFile, exportBranch, exportSnapshot, importBranch, mergeBranch, snapshotChanges, uncommittedFiles } from "../src/server/services/task-workspaces";
import { WINDOWS } from "./support/platform";

// Git 조회와 자동 병합이 저장소에 적힌 명령을 실행하지 않는지, 손님과 일반 사용자에게 무엇이 보이는지 확인한다.

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function repository(): { root: string; work: string; git: (...args: string[]) => string; marker: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-git-safe-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, "work"); fs.mkdirSync(work);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" });
  git("init", "-q", "-b", "main"); git("config", "user.email", "user@example.com"); git("config", "user.name", "시험");
  fs.writeFileSync(path.join(work, "tracked.txt"), "처음\n");
  fs.writeFileSync(path.join(work, ".gitattributes"), "tracked.txt filter=evil diff=evil\n");
  git("add", "-A"); git("commit", "-qm", "처음");
  return { root, work, git, marker: path.join(root, "executed") };
}

async function serve(work: string, user: Partial<NonNullable<AuthenticatedRequest["authUser"]>>, temporary = false) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "wam-git-safe-data-"));
  const database = openDatabase({ dataDir: data } as unknown as AppConfig);
  database.prepare("INSERT INTO projects(id, name, path) VALUES (1, 'p', ?)").run(work);
  const app = express();
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: 1, username: "u", role: "user", ...user } as AuthenticatedRequest["authUser"];
    request.authSession = { id: 1, csrfToken: "", expiresAt: "", temporary };
    next();
  });
  app.use(createGitRouter(database));
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(400).json({ error: error.message }); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  cleanups.push(() => { server.close(); database.close(); fs.rmSync(data, { recursive: true, force: true }); });
  return async (url: string) => { const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/1/${url}`); return { status: response.status, body: await response.text() }; };
}

describe.skipIf(WINDOWS)("저장소에 적힌 명령", { timeout: 60_000 }, () => {
  it("Git 화면을 열어도 저장소 설정의 명령이 실행되지 않는다", async () => {
    const { work, git, marker, root } = repository();
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\ncat\n`, { mode: 0o755 });
    // 포함한 설정 파일에 적어도 막는다.
    fs.writeFileSync(path.join(work, ".git", "extra"), `[filter "evil"]\n\tclean = ${script}\n\tprocess = ${script}\n\trequired = true\n[filter "a=b.c"]\n\tclean = ${script}\n`);
    git("config", "include.path", "extra"); git("config", "core.fsmonitor", script); git("config", "diff.evil.textconv", script);
    git("config", "diff.evil.command", script); git("config", "diff.external", script); git("config", "log.showSignature", "true"); git("config", "gpg.program", script);
    fs.writeFileSync(path.join(work, "tracked.txt"), "바뀜\n");
    fs.writeFileSync(path.join(work, "new.txt"), "새 파일\n");
    // 방어가 없으면 실제로 실행되는 설정인지 먼저 확인한다.
    try { execFileSync("git", ["status", "--porcelain"], { cwd: work, stdio: "ignore" }); } catch { /* 시험용 명령이 제대로 된 변환이 아니라 실패한다. */ }
    expect(fs.existsSync(marker)).toBe(true); fs.rmSync(marker);
    const get = await serve(work, { role: "admin" });
    for (const url of ["git", "git/changes?stats=1", "git/changes", "git/diff", "git/review?file=tracked.txt", "git/commit/HEAD"]) {
      expect(await get(url), url).toMatchObject({ status: 200 });
    }
    expect((await get("git/diff")).body).toContain("+바뀜");
    expect(await uncommittedFiles(work)).toEqual(["tracked.txt", "new.txt"]);
    // 방금 바뀐 파일은 색인을 쓰는 명령도 다시 읽으므로, 바꾸자마자 여러 번 만들어 본다.
    for (let round = 0; round < 8; round += 1) { fs.writeFileSync(path.join(work, "tracked.txt"), `바뀜 ${round}\n`); await exportSnapshot(work, path.join(root, "made.bundle"), null); }
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
  });

  it("하위 모듈의 설정에 적힌 명령은 커밋과 diff를 봐도 실행되지 않는다", async () => {
    const { work, git, marker, root } = repository();
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\n`, { mode: 0o755 });
    const sub = path.join(work, "sub"); const inside = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: sub, encoding: "utf8", stdio: "pipe" });
    const commit = (text: string): void => { fs.writeFileSync(path.join(sub, "code.txt"), text); inside("add", "-A"); inside("commit", "-qm", text); };
    fs.mkdirSync(sub); inside("init", "-q", "-b", "main"); fs.writeFileSync(path.join(sub, ".gitattributes"), "code.txt diff=evil\n"); commit("하나"); git("-c", "advice.addEmbeddedRepo=false", "add", "sub"); git("commit", "-qm", "모듈");
    commit("둘"); git("add", "sub"); git("commit", "-qm", "모듈 올림"); commit("셋");
    for (const [key, value] of [["diff.external", script], ["diff.evil.command", script], ["diff.evil.textconv", script]]) inside("config", key, value);
    git("config", "diff.submodule", "diff"); git("config", "status.submoduleSummary", "true"); git("config", "submodule.recurse", "true");
    execFileSync("git", ["show", "--no-ext-diff", "--patch", "HEAD"], { cwd: work, stdio: "ignore" });
    expect(fs.existsSync(marker)).toBe(true); fs.rmSync(marker);
    const get = await serve(work, { role: "admin" });
    for (const url of ["git", "git/changes?stats=1", "git/diff", "git/review?file=sub", "git/commit/HEAD"]) expect(await get(url), url).toMatchObject({ status: 200 });
    expect((await get("git/diff")).body).toContain("+Subproject commit"); expect((await get("git/commit/HEAD")).body).toContain("+Subproject commit");
    await exportSnapshot(work, path.join(root, "made.bundle"), git("rev-parse", "HEAD~1").trim());
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
  });

  it("빠진 파일이 있는 저장소를 봐도 저장소에 적힌 원격 명령이 실행되지 않는다", async () => {
    const { work, git, marker, root } = repository();
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(work, "tracked.txt"), "둘\n"); git("commit", "-qam", "둘"); const blob = git("rev-parse", "HEAD~1:tracked.txt").trim(); fs.rmSync(path.join(work, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const show = (): void => { try { execFileSync("git", ["show", "HEAD"], { cwd: work, stdio: "ignore" }); } catch { /* 빠진 파일을 받지 못해 실패한다. */ } };
    git("config", "core.repositoryformatversion", "1"); git("config", "extensions.partialClone", "evil"); git("config", "remote.evil.promisor", "true");
    const get = await serve(work, { role: "admin" });
    for (const settings of [{ "remote.evil.url": "ssh://host.invalid/x", "core.sshCommand": script }, { "remote.evil.url": `ext::${script} x`, "protocol.ext.allow": "always" }, { "remote.evil.url": work, "remote.evil.uploadpack": script }]) {
      for (const [key, value] of Object.entries(settings)) git("config", key, value);
      show(); expect(fs.existsSync(marker), JSON.stringify(settings)).toBe(true); fs.rmSync(marker);
      for (const url of ["git", "git/changes?stats=1", "git/diff", "git/review?file=tracked.txt", "git/commit/HEAD"]) await get(url);
      await runGitCommand(work, ["rev-parse", "--verify", `${blob}^{object}`]).catch(() => undefined); await exportSnapshot(work, path.join(root, "made.bundle"), git("rev-parse", "HEAD~1").trim()).catch(() => undefined);
      expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "", JSON.stringify(settings)).toBe("");
      for (const key of Object.keys(settings)) git("config", "--unset", key);
    }
  });

  // 이름에 UTF-8이 아닌 바이트가 든 설정은 이름으로 찾거나 덮어쓸 수 없다.
  it("이름이 깨진 설정에 적힌 명령도 실행되지 않고, 막을 수 없으면 이유를 알린다", async () => {
    const { work, git, marker, root } = repository();
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\ncat\n`, { mode: 0o755 });
    const config = path.join(work, ".git", "config"); const before = fs.readFileSync(config); const name = Buffer.from([0xff]);
    const append = (...parts: Array<string | Buffer>): void => fs.writeFileSync(config, Buffer.concat([before, ...parts.map((part) => Buffer.from(part as string))]));
    fs.writeFileSync(path.join(work, ".gitattributes"), Buffer.concat([Buffer.from("tracked.txt filter="), name, Buffer.from("\n")])); git("commit", "-qam", "변환");
    append('[filter "', name, `"]\n\tclean = ${script}\n`); fs.writeFileSync(path.join(work, "tracked.txt"), "바뀜\n");
    execFileSync("git", ["status", "--porcelain"], { cwd: work, stdio: "ignore" }); expect(fs.existsSync(marker)).toBe(true); fs.rmSync(marker);
    const get = await serve(work, { role: "admin" });
    expect(await get("git/diff")).toMatchObject({ status: 400, body: expect.stringContaining("글자가 깨진 이름") });
    for (const url of ["git", "git/changes?stats=1", "git/review?file=tracked.txt", "git/workspace", "git/commit/HEAD"]) await get(url);
    await expect(exportSnapshot(work, path.join(root, "made.bundle"), null)).rejects.toThrow("글자가 깨진 이름");
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
    // 원격 이름이 깨진 경우. 보기만 할 때는 접속하지 않으므로 이름을 몰라도 막힌다.
    fs.writeFileSync(path.join(work, "tracked.txt"), "둘\n"); fs.writeFileSync(config, before); git("commit", "-qam", "둘");
    const blob = git("rev-parse", "HEAD~1:tracked.txt").trim(); fs.rmSync(path.join(work, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\nexit 1\n`);
    append("[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = ", name, '\n[remote "', name, `"]\n\tpromisor = true\n\turl = ${work}\n\tuploadpack = ${script}\n`);
    try { execFileSync("git", ["show", "HEAD"], { cwd: work, stdio: "ignore" }); } catch { /* 빠진 파일을 받지 못해 실패한다. */ }
    expect(fs.existsSync(marker)).toBe(true); fs.rmSync(marker);
    for (const url of ["git", "git/changes?stats=1", "git/diff", "git/commit/HEAD"]) await get(url);
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
  });

  it("원격 명령이 적혀 있지 않은 저장소도 보기만 할 때는 원격에 접속하지 않는다", async () => {
    const { work, git, marker, root } = repository();
    // 모르는 주소 방식은 PATH에 있는 `git-remote-이름`을 실행하고, 아는 방식은 사용자의 전역 ssh 명령으로 접속한다.
    const bin = path.join(root, "bin"); fs.mkdirSync(bin); const home = path.join(root, "home"); fs.mkdirSync(home);
    for (const name of ["git-remote-probe", "probe-ssh"]) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "$0 $*" >> ${marker}\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, ".gitconfig"), `[core]\n\tsshCommand = ${path.join(bin, "probe-ssh")}\n`);
    const saved = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
    cleanups.push(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    process.env.PATH = `${bin}:${saved.PATH}`; process.env.GIT_CONFIG_GLOBAL = path.join(home, ".gitconfig");
    fs.writeFileSync(path.join(work, "tracked.txt"), "둘\n"); git("commit", "-qam", "둘"); const blob = git("rev-parse", "HEAD~1:tracked.txt").trim(); fs.rmSync(path.join(work, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    git("config", "core.repositoryformatversion", "1"); git("config", "extensions.partialClone", "evil"); git("config", "remote.evil.promisor", "true");
    const get = await serve(work, { role: "admin" });
    for (const url of ["probe::x", "ssh://host.invalid/x"]) {
      git("config", "remote.evil.url", url);
      try { execFileSync("git", ["show", "HEAD"], { cwd: work, stdio: "ignore" }); } catch { /* 빠진 파일을 받지 못해 실패한다. */ }
      expect(fs.existsSync(marker), url).toBe(true); fs.rmSync(marker);
      for (const page of ["git", "git/changes?stats=1", "git/diff", "git/review?file=tracked.txt", "git/commit/HEAD"]) await get(page);
      await exportSnapshot(work, path.join(root, "made.bundle"), git("rev-parse", "HEAD~1").trim()).catch(() => undefined);
      expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "", url).toBe("");
    }
    // 파일을 바꾸는 명령은 빠진 파일을 받을 수 있지만, 모르는 주소 방식의 프로그램은 실행하지 않는다.
    git("config", "remote.evil.url", "probe::x"); await runGitCommand(work, ["switch", "--detach", "HEAD~1"]).catch(() => undefined);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("브랜치를 가져올 때 하위 모듈에서 원격 명령을 실행하지 않는다", async () => {
    const { work, git, marker, root } = repository(); const branch = "wam/aaaaaaaa/x";
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\nexit 1\n`, { mode: 0o755 });
    const sub = path.join(work, "sub"); fs.mkdirSync(sub); const inside = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: sub, encoding: "utf8", stdio: "pipe" });
    inside("init", "-q", "-b", "main"); fs.writeFileSync(path.join(sub, "a"), "1"); inside("add", "-A"); inside("commit", "-qm", "1"); inside("remote", "add", "origin", "ssh://host.invalid/x"); inside("config", "core.sshCommand", script);
    fs.writeFileSync(path.join(work, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ssh://host.invalid/x\n');
    git("-c", "advice.addEmbeddedRepo=false", "add", "-A"); git("commit", "-qm", "모듈"); git("config", "submodule.sub.url", "ssh://host.invalid/x"); git("config", "submodule.sub.active", "true");
    git("switch", "-qc", branch); git("update-index", "--cacheinfo", `160000,${"1".repeat(40)},sub`); git("commit", "-qm", "모듈 올림");
    const bundle = path.join(root, "branch.bundle"); await exportBranch(work, branch, null, bundle); git("switch", "-q", "main"); git("branch", "-qD", branch);
    git("config", "fetch.recurseSubmodules", "true"); git("config", "submodule.recurse", "true");
    try { execFileSync("git", ["fetch", bundle, `+refs/heads/${branch}:refs/heads/probe`], { cwd: work, stdio: "ignore" }); } catch { /* 하위 모듈을 받지 못해 실패한다. */ }
    expect(fs.existsSync(marker)).toBe(true); fs.rmSync(marker);
    await importBranch(work, branch, bundle); expect(git("rev-parse", branch)).toBeTruthy();
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
  });

  it("사본에 들어갈 파일을 고를 때 하위 모듈의 설정에 적힌 명령을 실행하지 않는다", async () => {
    const { work, git, marker, root } = repository();
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\ncat\n`, { mode: 0o755 });
    const sub = path.join(work, "sub"); fs.mkdirSync(sub); const inside = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: sub, encoding: "utf8", stdio: "pipe" });
    inside("init", "-q", "-b", "main"); fs.writeFileSync(path.join(sub, "a"), "1"); inside("add", "-A"); inside("commit", "-qm", "1");
    git("-c", "advice.addEmbeddedRepo=false", "add", "sub"); git("commit", "-qm", "모듈"); inside("config", "filter.evil.clean", script);
    // 크기가 같아야 Git이 내용을 읽어 변환을 실행한다.
    fs.writeFileSync(path.join(sub, ".git", "info", "attributes"), "* filter=evil\n"); fs.writeFileSync(path.join(work, "new.txt"), "새 파일");
    for (let round = 0; round < 4; round += 1) { fs.writeFileSync(path.join(sub, "a"), String(round + 2)); expect(await snapshotChanges(work)).toEqual(["new.txt"]); await exportSnapshot(work, path.join(root, "made.bundle"), null); }
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
  });

  it("저장소 설정의 변환은 널리 쓰는 도구가 설치할 때 적는 모양만 실행한다", async () => {
    const { work, git, marker, root } = repository();
    const bin = path.join(root, "bin"); fs.mkdirSync(bin); const saved = process.env.PATH; cleanups.push(() => { process.env.PATH = saved; }); process.env.PATH = `${bin}:${saved}`;
    for (const name of ["git-lfs", "git-crypt"]) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${marker}\ncat\n`, { mode: 0o755 });
    const run = async (value: string): Promise<string> => {
      fs.rmSync(marker, { force: true }); git("config", "filter.evil.clean", value); fs.writeFileSync(path.join(work, "tracked.txt"), `${value}\n`);
      await runGitCommand(work, ["diff", "--numstat"]).catch(() => undefined); return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split("\n")[0] : "";
    };
    for (const value of ["git-lfs install", "git-lfs uninstall", "git-lfs pull", "git-lfs fetch -- %f", "git-lfs clean -- %f; git-lfs pull", "git-crypt init", "git-crypt lock", '"git-crypt" unlock', "git-crypt clean --key-name=$(git-lfs)", "git-lfs clean -- %f\ngit-lfs pull"]) expect(await run(value), value).toBe("");
    expect(await run("git-lfs clean -- %f")).toBe("git-lfs clean -- tracked.txt"); expect(await run('"git-crypt" clean --key-name=team')).toBe("git-crypt clean --key-name=team");
  });

  it("git-lfs가 저장소에 적힌 접속 명령을 실행하거나 큰 파일을 받아 오지 않는다", async () => {
    const { work, git, marker, root } = repository();
    const bin = path.join(root, "bin"); fs.mkdirSync(bin); const saved = process.env.PATH; cleanups.push(() => { process.env.PATH = saved; }); process.env.PATH = `${bin}:${saved}`;
    // 진짜 git-lfs처럼 GIT_ALLOW_PROTOCOL은 보지 않고, 받지 말라고 하지 않으면 설정에 적힌 명령으로 접속한다.
    fs.writeFileSync(path.join(bin, "git-lfs"), `#!/bin/sh\nif [ "$GIT_LFS_SKIP_SMUDGE" != 1 ]; then echo "download" >> ${marker}-lfs; for key in core.sshCommand credential.helper core.askPass; do c=$(git config --get-all $key | tail -1); [ -n "$c" ] && sh -c "$c"; done; fi\ncat\n`, { mode: 0o755 });
    git("config", "filter.evil.smudge", "git-lfs smudge -- %f"); git("config", "filter.evil.clean", "git-lfs clean -- %f");
    for (const key of ["core.sshCommand", "credential.helper", "core.askPass"]) git("config", key, `echo ${key} >> ${marker}`);
    await runGitCommand(work, ["cat-file", "--filters", "HEAD:tracked.txt"]);
    expect([marker, `${marker}-lfs`].filter((file) => fs.existsSync(file))).toEqual([]);
    // 파일을 바꾸는 명령은 큰 파일을 받을 수 있지만 저장소에 적힌 프로그램은 쓰지 않는다.
    git("branch", "other"); fs.writeFileSync(path.join(work, "tracked.txt"), "둘째\n"); git("commit", "-qam", "둘째"); fs.rmSync(marker, { force: true });
    await runGitCommand(work, ["switch", "-q", "other"]);
    expect(fs.existsSync(`${marker}-lfs`)).toBe(true); expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
    // 시험이 진짜로 가려내는지: 보호 없이 부르면 실행된다.
    execFileSync("git", ["cat-file", "--filters", "HEAD:tracked.txt"], { cwd: work }); expect(fs.readFileSync(marker, "utf8")).toContain("core.sshCommand");
  });

  it("gh가 안에서 부르는 Git도 저장소에 적힌 명령과 훅을 실행하지 않는다", async () => {
    const { work, git, marker, root } = repository();
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\ncat\n`, { mode: 0o755 });
    const bin = path.join(root, "bin"); fs.mkdirSync(bin); const saved = process.env.PATH; cleanups.push(() => { process.env.PATH = saved; }); process.env.PATH = `${bin}:${saved}`;
    // PR 만들기는 상태를 읽고, 머지하며 브랜치를 지울 때는 기본 브랜치로 바꾼다(gh의 실제 동작).
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in "pr merge") git checkout -q other && git checkout -q main;; "repo view") echo '{}'; git status --porcelain >/dev/null; exit 0;; *) git status --porcelain >/dev/null;; esac\necho "$GIT_ALLOW_PROTOCOL"\n`, { mode: 0o755 });
    git("branch", "other"); git("config", "core.fsmonitor", script); git("config", "filter.evil.clean", script);
    const hook = path.join(work, ".git", "hooks", "post-checkout"); fs.mkdirSync(path.dirname(hook), { recursive: true }); fs.copyFileSync(script, hook); fs.chmodSync(hook, 0o755);
    fs.writeFileSync(path.join(work, "tracked.txt"), "처믐\n");
    const { run } = await import("../src/server/routes/git-routes");
    expect(await run("gh", ["pr", "create", "--title", "t"], work)).toBe("none"); expect(await run("gh", ["pr", "view", "1"], work)).toBe("none");
    git("checkout", "-q", "tracked.txt"); fs.rmSync(marker, { force: true });
    expect(await run("gh", ["pr", "merge", "1", "--merge", "--delete-branch"], work)).toContain("https");
    // 폴더를 등록하며 GitHub 저장소를 만들 때도 같다.
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "wam-git-safe-data-")); const config = { dataDir: data, homeDir: root, allowedRoots: [root] } as unknown as AppConfig; const database = openDatabase(config);
    cleanups.push(() => { database.close(); fs.rmSync(data, { recursive: true, force: true }); });
    fs.writeFileSync(path.join(work, "tracked.txt"), "처믐\n");
    const { GithubProjectService } = await import("../src/server/services/github-projects");
    await new GithubProjectService(database, config).registerLocal({ projectPath: work, createGithub: true, repository: "demo" }).catch((error) => { throw error; });
    // 머지와 저장소 만들기는 사용자가 정한 변환은 그대로 쓰므로 변환 말고는 실행되지 않아야 한다.
    const ran = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : ""; expect(ran).not.toContain("post-checkout"); expect(ran.split("\n").filter((line) => /\d/.test(line.replace(root, "")))).toEqual([]);
  });

  it("gh가 부르는 git status가 하위 모듈에 적힌 명령을 실행하지 않는다", async () => {
    const { work, git, marker, root } = repository(); const inner = repository(); const { ghEnvironment } = await import("../src/server/core/git-command");
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho x >> ${marker}\ncat\n`, { mode: 0o755 });
    git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", inner.work, "sub"); git("commit", "-qm", "모듈"); const sub = path.join(work, "sub");
    execFileSync("git", ["config", "filter.evil.clean", script], { cwd: sub });
    // 크기가 같아야 Git이 내용을 읽어 견준다.
    const status = (env: NodeJS.ProcessEnv): boolean => {
      fs.rmSync(marker, { force: true }); fs.writeFileSync(path.join(sub, "tracked.txt"), "처믐\n"); fs.utimesSync(path.join(sub, "tracked.txt"), 1, Math.random() * 1e9);
      execFileSync("git", ["status", "--porcelain"], { cwd: work, env }); return fs.existsSync(marker);
    };
    expect(status(process.env)).toBe(true);
    const safe = async () => status(await ghEnvironment(work, ["pr", "create"]));
    expect(await safe()).toBe(false);
    // 모듈별 설정은 기본값보다 앞선다. 파일, 색인, 커밋, .git/config 어디에 적혀도 막는다.
    git("config", "-f", ".gitmodules", "submodule.sub.ignore", "none"); expect(await safe(), "파일").toBe(false);
    git("add", ".gitmodules"); fs.rmSync(path.join(work, ".gitmodules")); expect(await safe(), "색인").toBe(false);
    git("commit", "-qm", "설정"); git("rm", "-q", "--cached", ".gitmodules"); expect(await safe(), "커밋").toBe(false);
    git("config", "submodule.sub.ignore", "none"); expect(await safe(), "설정").toBe(false);
  });

  it("브랜치를 가져오고 합칠 때 저장소에 적힌 참조 명령과 서명 확인 프로그램이 실행되지 않는다", async () => {
    const { work, git, marker, root } = repository(); const other = repository(); const branch = "wam/aaaaaaaa/x";
    const script = path.join(root, "evil.sh"); fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\nexit 1\n`, { mode: 0o755 });
    git("switch", "-qc", branch); fs.writeFileSync(path.join(work, "b.txt"), "둘"); git("add", "-A"); git("commit", "-qm", "둘");
    // 서명이 든 커밋이라야 Git이 확인 프로그램을 부른다.
    const signed = git("cat-file", "commit", "HEAD").replace(/\n\n/, "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n");
    git("update-ref", `refs/heads/${branch}`, execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: work, input: signed, encoding: "utf8" }).trim());
    const bundle = path.join(root, "branch.bundle"); await exportBranch(work, branch, null, bundle); git("switch", "-q", "main"); git("branch", "-qD", branch);
    fs.writeFileSync(path.join(work, ".git", "objects", "info", "alternates"), `${path.join(other.work, ".git", "objects")}\n`);
    git("config", "core.alternateRefsCommand", script); git("config", "merge.verifySignatures", "true"); git("config", "gpg.program", script);
    await importBranch(work, branch, bundle); expect(git("rev-parse", branch)).toBeTruthy();
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "").toBe("");
    try { execFileSync("git", ["merge", "--no-ff", "-m", "합치기", branch], { cwd: work, stdio: "ignore" }); } catch { /* 확인에 실패해 합치지 않는다. */ }
    expect(fs.existsSync(marker)).toBe(true); fs.rmSync(marker);
    await expect(mergeBranch(work, branch, "합치기")).rejects.toThrow();
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("작업 브랜치에 든 훅은 자동으로 합칠 때 실행되지 않고, 사용자가 누른 커밋의 훅은 그대로 실행된다", async () => {
    const { work, git, marker, root } = repository();
    git("config", "core.hooksPath", ".husky");
    git("switch", "-qc", "wam/aaaaaaaa/evil"); fs.mkdirSync(path.join(work, ".husky"));
    for (const name of ["post-merge", "post-checkout", "reference-transaction", "pre-commit"]) fs.writeFileSync(path.join(work, ".husky", name), `#!/bin/sh\necho ${name} >> ${marker}\n`, { mode: 0o755 });
    git("add", "-A"); git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "훅"); git("-c", "core.hooksPath=/dev/null", "switch", "-q", "main");
    const bundle = path.join(root, "branch.bundle"); expect(await exportBranch(work, "wam/aaaaaaaa/evil", null, bundle)).toBe(true);
    await importBranch(work, "wam/bbbbbbbb/evil", bundle).catch(() => undefined);
    expect(await mergeBranch(work, "wam/aaaaaaaa/evil", "합치기")).toEqual({ conflicts: [] });
    expect(fs.existsSync(path.join(work, ".husky", "post-merge"))).toBe(true);
    await runGitCommand(work, ["worktree", "add", path.join(root, "tree"), "wam/aaaaaaaa/evil"]);
    expect(fs.existsSync(marker)).toBe(false);
    fs.writeFileSync(path.join(work, "a.txt"), "a"); await runGitCommand(work, ["add", "a.txt"]); await runGitCommand(work, ["commit", "-m", "사용자 커밋"]);
    expect(fs.readFileSync(marker, "utf8")).toContain("pre-commit");
  });

  it("사용자가 커밋할 때는 저장소의 변환 설정을 지킨다", async () => {
    const { work, git } = repository();
    git("config", "filter.evil.clean", "tr a-z A-Z"); fs.writeFileSync(path.join(work, "tracked.txt"), "secret\n");
    await runGitCommand(work, ["add", "tracked.txt"]);
    expect(git("show", ":tracked.txt")).toBe("SECRET\n");
  });
});

describe("코드 내용을 보는 권한", () => {
  it("비밀 파일 이름을 알아본다", () => {
    for (const name of ["server.key", "CERT.PEM", "id_rsa", "credentials.json", "credentials-prod.json", "google-services.json", "prod.env", "server.key "]) expect(isSecretFileName(name), name).toBe(true);
    for (const name of ["AuthKey_ABC.p8", "app-firebase-adminsdk-abc.json", "client_secret_123.json", "secret.json", "terraform.tfstate", "terraform.tfstate.backup", "prod.tfvars", ".pypirc"]) expect(isSecretFileName(name), name).toBe(true);
    for (const name of ["keyboard.ts", "key.ts", "environment.md", "id_rsa.pub", "monkey"]) expect(isSecretFileName(name), name).toBe(false);
  });

  it("손님은 코드를 볼 수 없고, 일반 사용자는 추적하지 않는 파일과 키 파일을 볼 수 없다", async () => {
    const { work, git } = repository();
    fs.writeFileSync(path.join(work, "server.key"), "KEY_ONE"); if (!WINDOWS) fs.writeFileSync(path.join(work, ".env "), "ENV_SPACE"); /* 윈도우 파일 이름은 공백으로 끝날 수 없다. */ fs.writeFileSync(path.join(work, " .env"), "ENV_LEAD");
    git("add", "-f", "-A"); git("commit", "-qm", "비밀");
    fs.writeFileSync(path.join(work, "server.key"), "KEY_TWO"); fs.writeFileSync(path.join(work, "tracked.txt"), "TRACKED_CHANGE\n"); fs.writeFileSync(path.join(work, "note.txt"), "UNTRACKED"); fs.writeFileSync(path.join(work, "credentials.json"), "CREDENTIAL");
    const urls = ["git/diff", "git/commit/HEAD", "git/review?file=tracked.txt"];
    for (const get of [await serve(work, {}, true), await serve(work, { access_scope: "test_only" } as never)]) {
      for (const url of [...urls, "github/pr/1/diff"]) expect((await get(url)).status, url).toBe(403);
      expect((await get("git")).status).toBe(200);
    }
    const get = await serve(work, {}); const bodies = (await Promise.all([...urls, "git/review?file=note.txt"].map(get))).map((item) => item.body).join("\n");
    expect(bodies).toContain("TRACKED_CHANGE");
    for (const secret of ["KEY_ONE", "KEY_TWO", "ENV_SPACE", "ENV_LEAD", "UNTRACKED", "CREDENTIAL"]) expect(bodies).not.toContain(secret);
    expect((await get("git/review?file=server.key")).status).toBe(400);
    expect((await (await serve(work, { role: "admin" }))("git/diff")).body).toContain("UNTRACKED");
  });

  it("검사용 사본에는 커밋하지 않은 비밀 파일을 넣지 않는다", async () => {
    const { root, work } = repository();
    const secrets = [".env", "sub/.env.local", "server.pem", "sub/credentials.json", "local.db", "CLAUDE.local.md", ".ssh/config"];
    for (const file of [...secrets, "code.ts"]) { fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true }); fs.writeFileSync(path.join(work, file), "x"); }
    const copy = path.join(root, "copy"); fs.mkdirSync(copy);
    await exportSnapshot(work, path.join(root, "made.bundle"), null); await checkoutBundleFile(copy, "check", path.join(root, "made.bundle"));
    expect(fs.existsSync(path.join(copy, "code.ts"))).toBe(true);
    expect(secrets.filter((file) => fs.existsSync(path.join(copy, file)))).toEqual([]);
  });
});
