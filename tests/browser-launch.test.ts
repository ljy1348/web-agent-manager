import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cpuList, keepWithinCores, launchBrowser } from "../src/server/services/browser-launch";
import { findBrowserExecutable } from "../src/server/services/browser-rules";
import { closeLeftBrowsers, quietBrowser } from "./quiet-browser";

vi.mock("node:child_process", async (original) => (await import("./without-window")).withoutWindow(await original()));

const executable = quietBrowser(findBrowserExecutable());

function parentPid(pid: number): string {
  return spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
}
const hasTmux = !spawnSync("tmux", ["-V"]).error;
const hasScreen = process.platform !== "linux" || (process.env.PATH ?? "").split(":").some((folder) => fs.existsSync(path.join(folder, "Xvfb")));

describe("CPU 한도에 맞춰 켜기 (#369)", () => {
  it("컨테이너의 한도가 호스트의 코어보다 적을 때만 한도만큼의 코어에 묶는다", () => {
    const kept = (cores: number | undefined, cpus: number[], taskset: string | null = "/usr/bin/taskset") => keepWithinCores("/b/chrome", ["--a"], cores, cpus, taskset);
    const plain = { program: "/b/chrome", args: ["--a"] };
    expect(kept(2, [0, 1, 2, 3])).toEqual({ program: "/usr/bin/taskset", args: ["-c", "0,1", "/b/chrome", "--a"] });
    expect(kept(1.5, [4, 6, 8])).toEqual({ program: "/usr/bin/taskset", args: ["-c", "4,6", "/b/chrome", "--a"] });
    expect(kept(0.5, [0, 1])).toEqual({ program: "/usr/bin/taskset", args: ["-c", "0", "/b/chrome", "--a"] });
    for (const same of [kept(4, [0, 1, 2, 3]), kept(8, [0, 1, 2, 3]), kept(undefined, [0, 1]), kept(2, []), kept(2, [0, 1, 2, 3], null)]) expect(same).toEqual(plain);
  });
  it("커널이 적은 코어 번호를 푼다", () => { expect(cpuList("0-3")).toEqual([0, 1, 2, 3]); expect(cpuList("1,4-5")).toEqual([1, 4, 5]); expect(cpuList("")).toEqual([]); });
});

describe.skipIf(!executable)("브라우저 켜기 (#318)", () => {
  let root = ""; let server: http.Server; let url = "";
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "SYSTEMROOT", "WINDIR"].flatMap((name) => process.env[name] ? [[name, process.env[name]!]] : []));
  const profiles = new Set<string>();
  const launch = (name: string, more = {}) => { const profile = path.join(root, name); profiles.add(profile); fs.mkdirSync(profile, { recursive: true }); return launchBrowser({ executablePath: executable!, profile, env, onDownload: () => undefined, ...more }); };
  const marks = () => ({ webdriver: navigator.webdriver, headless: navigator.userAgent.includes("Headless") });

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-launch-"));
    server = http.createServer((request, response) => {
      if (request.url === "/file") { response.setHeader("content-disposition", "attachment; filename=a.txt"); response.end("받으면 안 됨"); return; }
      if (request.url === "/lang") { response.setHeader("content-type", "text/html"); response.end(`<pre>${request.headers["accept-language"] ?? ""}</pre>`); return; }
      response.setHeader("content-type", "text/html"); response.end("<a href=/file>file</a>");
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => { await closeLeftBrowsers(profiles); profiles.clear(); }, 60_000);
  it.skipIf(process.platform !== "linux" || os.availableParallelism() < 2 || spawnSync("taskset", ["-V"]).error)("묶어 켠 브라우저의 모든 프로그램이 그 코어만 쓰고, 닫으면 함께 끝난다 #369", async () => {
    const browser = await launch("cores", { cpuCores: 1 });
    const lines = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes(path.join(root, "cores")));
    const allowed = lines.map((line) => fs.readFileSync(`/proc/${line.trim().split(" ")[0]}/status`, "utf8").match(/^Cpus_allowed_list:\s*(\S+)/m)![1]);
    expect(allowed.length).toBeGreaterThan(0); expect(new Set(allowed).size).toBe(1); expect(cpuList(allowed[0])).toHaveLength(1);
    expect(await browser.close()).toBe(true);
    // 코어를 정할 수 없는 컴퓨터에서는 묶지 않고 켠다.
    const plain = await launch("no-cores", { cpuCores: 1, findProgram: (name: string) => name === "taskset" ? "/bin/false" : null }); expect(await plain.close()).toBe(true);
  }, 60_000);
  afterAll(() => { server.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

  it.skipIf(!hasScreen)("평소 쓰는 크롬과 같은 모습으로 켜고, 내려받기는 막는다", async () => {
    const onDownload = vi.fn(); const browser = await launch("plain", { onDownload });
    try {
      const page = browser.context.pages()[0]; await page.goto(url);
      expect(browser.limited).toBe(false);
      expect(await page.evaluate(marks)).toEqual({ webdriver: false, headless: false });
      await page.click("a"); await vi.waitFor(() => expect(onDownload).toHaveBeenCalled(), { timeout: 5_000 });
    } finally { await browser.close(); }
    expect(fs.existsSync(path.join(root, "plain", "wam-browser.json"))).toBe(false);
  }, 60_000);

  it("지난번 탭을 되살리도록 정해져 있어도 새 탭 하나로 시작한다 (#355)", async () => {
    const first = await launch("again"); await first.pages()[0].goto(url); await first.close();
    // Brave는 처음부터 이렇게 정해져 있다.
    const file = path.join(root, "again", "Default", "Preferences"); const prefs = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...prefs, session: { ...prefs.session, restore_on_startup: 1 } }));
    const again = await launch("again");
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(again.context.pages().map((page) => page.url())).not.toContain(`${url}/`); expect(again.context.pages()).toHaveLength(1);
    } finally { await again.close(); }
  }, 60_000);

  it.runIf(process.platform === "linux" && hasScreen)("창을 가상 화면에 꼭 맞춘다 (#342)", async () => {
    const browser = await launch("window");
    try {
      // 크롬은 화면과 똑같은 크기의 창을 1px 줄이므로 그만큼은 허용한다.
      const gaps = () => browser.context.pages()[0].evaluate(() => [screenX, screenY, screen.width - outerWidth, screen.height - outerHeight]);
      await vi.waitFor(async () => { for (const gap of await gaps()) expect([0, 1]).toContain(gap); }, { timeout: 5_000 });
    } finally { await browser.close(); }
  }, 60_000);

  // 맥의 시험은 창 없이 켜므로(quietBrowser) 창의 자리를 볼 수 없다.
  it.runIf(process.platform === "win32" && process.env.WAM_TEST_BROWSER_WINDOW === "1")("사람이 쓰는 화면에서는 탭마다 창을 화면 밖에 열어, 탭을 고르지 않아도 모두 그린다 (#355)", async () => {
    const browser = await launch("quiet");
    try {
      expect(browser.quiet).toBe(true); expect(browser.pages()).toHaveLength(1);
      const pages = [browser.pages()[0], await browser.newPage()];
      for (const page of pages) expect(await page.evaluate(() => [document.visibilityState, screenX < -10_000, outerWidth > 1_000])).toEqual(["visible", true, true]);
    } finally { await browser.close(); }
  }, 60_000);

  it.skipIf(!hasScreen)("WAM 언어 설정에 맞춰 브라우저 언어와 Accept-Language를 설정한다 (#342)", async () => {
    const ko = await launch("lang-ko", { language: "ko" });
    try {
      const page = ko.context.pages()[0];
      await page.goto(`${url}/lang`);
      expect(await page.textContent("pre")).toContain("ko-KR");
      expect(await page.evaluate(() => navigator.languages[0])).toBe("ko-KR");
    } finally { await ko.close(); }
    const en = await launch("lang-en", { language: "en" });
    try {
      const page = en.context.pages()[0];
      await page.goto(`${url}/lang`);
      expect(await page.textContent("pre")).toContain("en-US");
      expect(await page.evaluate(() => navigator.languages[0])).toBe("en-US");
    } finally { await en.close(); }
  }, 60_000);

  it.skipIf(!hasScreen)("서버가 갑자기 꺼져 남은 크롬은 닫고 같은 프로필을 다시 연다", async () => {
    const first = await launch("left"); const closed = vi.fn(); first.context.on("close", closed);
    const second = await launch("left");
    try {
      await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 5_000 });
      await second.context.pages()[0].goto(url);
    } finally { await second.close(); await first.close(); }
  }, 60_000);

  it.runIf(process.platform === "linux")("가상 화면이 없으면 화면 없는 방식으로 켜고 그렇다고 알리며 UA 표기를 정리한다", async () => {
    const browser = await launch("limited", { findProgram: () => null });
    try {
      expect(browser.limited).toBe(true);
      const page = browser.context.pages()[0];
      await page.goto(url);
      expect(await page.evaluate(marks)).toEqual({ webdriver: false, headless: false });
    } finally { await browser.close(); }
  }, 60_000);

  it.skipIf(!hasScreen)("스스로 끝나 저장까지 했는지 알려 준다", async () => {
    expect(await (await launch("clean")).close()).toBe(true);
    const crashed = await launch("crashed"); const closed = vi.fn(); crashed.context.on("close", closed);
    // 이 시험이 켠 크롬만 끝낸다.
    process.kill(JSON.parse(fs.readFileSync(path.join(root, "crashed", "wam-browser.json"), "utf8")).pid, "SIGKILL");
    await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 5_000 });
    expect(await crashed.close()).toBe(false);
  }, 60_000);

  it.skipIf(!hasScreen || !hasTmux)("tmux를 거쳐 켜면 tmux의 자식으로 뜨고, 서버의 환경변수는 받지 않으며, 똑같이 닫힌다 (#336)", async () => {
    const before = process.env.TMUX_TMPDIR; const { TMUX } = process.env; delete process.env.TMUX;
    // 쓰고 있는 tmux를 건드리지 않게 따로 켠다.
    process.env.TMUX_TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), "wam-tm-"));
    const tmux = (...words: string[]): string => spawnSync("tmux", words, { encoding: "utf8" }).stdout.trim();
    const saved = (name: string): number => JSON.parse(fs.readFileSync(path.join(root, name, "wam-browser.json"), "utf8")).pid;
    const sessions = (): string[] => tmux("list-sessions", "-F", "#{session_name}").split("\n").filter((name) => name.startsWith("wam-browser-"));
    try {
      // tmux가 꺼져 있으면 새로 켜지 않고 직접 켠다.
      const direct = await launch("tmux-off", { throughTmux: true }); expect(tmux("list-sessions")).toBe(""); expect(await direct.close()).toBe(true);
      spawnSync("tmux", ["new-session", "-d", "-s", "keep"], { env: { ...process.env, WAM_SECRET: "비밀" } });
      const browser = await launch("tmux 켜짐", { throughTmux: true }); const pid = saved("tmux 켜짐");
      await browser.context.pages()[0].goto(url);
      expect(parentPid(pid)).toBe(tmux("display-message", "-p", "#{pid}"));
      if (process.platform === "linux") expect(fs.readFileSync(`/proc/${pid}/environ`, "utf8")).not.toMatch(/WAM_SECRET|TMUX/);
      expect(sessions()).toHaveLength(1); const clean = await browser.close();
      // 이 방식은 맥에서만 쓴다. 리눅스의 tmux에서는 크롬이 끝나다 스스로 멈출 때가 있어 WAM이 강제로 끝낸다.
      if (process.platform === "darwin") expect(clean).toBe(true); await vi.waitFor(() => expect(sessions()).toEqual([]));
      // 연결이 끊겨 닫으라고 할 수 없는 크롬은 강제로 끝낸다.
      const stuck = await launch("tmux-stuck", { throughTmux: true }); await stuck.context.browser()!.close();
      expect(await stuck.close()).toBe(false); await vi.waitFor(() => expect(sessions()).toEqual([]));
    } finally {
      tmux("kill-session", "-t", "=keep"); fs.rmSync(process.env.TMUX_TMPDIR, { recursive: true, force: true });
      if (before === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = before;
      if (TMUX) process.env.TMUX = TMUX;
    }
  }, 90_000);

  it.skipIf(!hasScreen)("기록한 포트를 다른 프로젝트의 크롬이 쓰고 있으면 닫지 않는다", async () => {
    const other = await launch("other"); const closed = vi.fn(); other.context.on("close", closed);
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(root, "other", "wam-browser.json"), "utf8"));
      fs.mkdirSync(path.join(root, "mine"));
      fs.writeFileSync(path.join(root, "mine", "wam-browser.json"), JSON.stringify({ ...saved, url: `${saved.url}-old` }));
      const mine = await launch("mine"); await mine.close();
      await other.context.pages()[0].goto(url);
      expect(closed).not.toHaveBeenCalled();
    } finally { await other.close(); }
  }, 60_000);

  it.skipIf(process.platform === "win32" || !hasScreen)("멈춰서 답하지 않는 앞의 크롬은 끝내고 새로 켠다 (#342)", async () => {
    const stuck = await launch("stuck"); const { pid } = JSON.parse(fs.readFileSync(path.join(root, "stuck", "wam-browser.json"), "utf8")) as { pid: number };
    process.kill(pid, "SIGSTOP");
    try {
      const browser = await launch("stuck");
      try { await browser.context.pages()[0].goto(url); expect(await browser.context.pages()[0].textContent("a")).toBe("file"); } finally { await browser.close(); }
    } finally { try { process.kill(pid, "SIGKILL"); } catch { /* 이미 끝났다. */ } await stuck.close(); }
  }, 60_000);

  it.skipIf(!hasScreen)("닫지 못하고 실패한 시험의 크롬도 정리한다 (#355)", async () => {
    const left = await launch("forgotten"); const closed = vi.fn(); left.context.on("close", closed);
    await closeLeftBrowsers(profiles);
    await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 5_000 });
  }, 60_000);

  it.runIf(process.platform === "darwin")("시험을 도중에 끝내도 켠 크롬이 남지 않는다 (#355)", async () => {
    const profile = path.join(root, "orphan"); profiles.add(profile);
    // 크롬을 켜자마자 끝나는 부모. 크롬은 부모 없이 남는다.
    const parent = `const { spawn } = require("node:child_process"); const child = spawn(process.argv[1], ["--user-data-dir=" + process.argv[2], "--use-mock-keychain", "--no-first-run"], { detached: true, stdio: "ignore" }); child.unref(); console.log(child.pid);`;
    const pid = Number(spawnSync(process.execPath, ["-e", parent, executable!, profile], { encoding: "utf8" }).stdout.trim()); expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000, interval: 200 });
  }, 30_000);

  it.skipIf(process.platform === "win32" || !hasScreen)("크롬이 켜지다 스스로 죽으면 한 번 다시 켠다 (#355)", async () => {
    const file = path.join(root, "crash-once"); const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
    fs.writeFileSync(file, `#!/bin/sh\nif [ ! -e ${quote(`${file}.done`)} ]; then touch ${quote(`${file}.done`)}; kill -ABRT $$; fi\nexec ${quote(executable!)} "$@"\n`, { mode: 0o700 });
    // tmux는 끝난 것을 바로 거두지 않을 수 있어 다시 켤 때 이름이 겹치면 안 된다.
    for (const throughTmux of hasTmux ? [false, true] : [false]) {
      fs.rmSync(`${file}.done`, { force: true }); const browser = await launch(`crash-${throughTmux}`, { executablePath: file, throughTmux });
      try { await browser.pages()[0].goto(url); expect(await browser.pages()[0].textContent("a")).toBe("file"); } finally { expect(await browser.close()).toBe(true); }
    }
  }, 60_000);

  it("켜지자마자 꺼지면 이유를 알리고 오래 기다리지 않는다", async () => {
    const started = Date.now();
    await expect(launch("broken", { executablePath: process.execPath })).rejects.toThrow(/./);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);
});
