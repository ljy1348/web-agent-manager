import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cpuList, groupToReach, keepWithinCores, launchBrowser } from "../src/server/services/browser-launch";
import { findBrowserExecutable } from "../src/server/services/browser-rules";
import { closeLeftBrowsers, quietBrowser } from "./quiet-browser";

vi.mock("node:child_process", async (original) => { const real = await original<typeof import("node:child_process")>(); return { ...real, spawn: vi.fn(real.spawn) }; });

const executable = quietBrowser(findBrowserExecutable());

function parentPid(pid: number): string {
  return spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
}
const hasTmux = !spawnSync("tmux", ["-V"]).error;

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

describe.runIf(process.platform === "linux" && process.getuid?.() === 0)("루트로 켜기 (#390)", () => {
  it("다른 사용자의 홈처럼 닫힌 폴더 아래의 브라우저는 그 폴더에 들어갈 수 있는 그룹으로 켠다", () => {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), "wam-reach-")); const home = path.join(top, "home"); const own = path.join(home, "data"); fs.mkdirSync(own, { recursive: true, mode: 0o700 }); const file = path.join(own, "brave");
    const set = (mode: number, user = 1_234, group = 1_234): number | undefined => { fs.chownSync(home, user, group); fs.chmodSync(home, mode); return groupToReach(file); };
    try {
      fs.chmodSync(top, 0o755);
      expect(set(0o750)).toBe(1_234); expect(set(0o755)).toBeUndefined(); expect(set(0o750, 0, 0)).toBeUndefined(); expect(set(0o700)).toBeUndefined();
      // 그 그룹으로는 정말 들어가지고, 바꾸지 않으면 들어가지지 않는다. 특권을 내려놓고 본다.
      set(0o750); const reach = (gid: number): number | null => spawnSync("setpriv", ["--bounding-set=-all", "--inh-caps=-all", `--regid=${gid}`, "--clear-groups", "/bin/ls", own]).status;
      if (!spawnSync("setpriv", ["--version"]).error) { expect(reach(1_234)).toBe(0); expect(reach(0)).not.toBe(0); }
    } finally { fs.rmSync(top, { recursive: true, force: true }); }
  });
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

  it("평소 쓰는 크롬과 같은 모습으로 켜고, 내려받기는 막는다", async () => {
    const onDownload = vi.fn(); const browser = await launch("plain", { onDownload });
    try {
      const page = browser.context.pages()[0]; await page.goto(url);
      expect(await page.evaluate(marks)).toEqual({ webdriver: false, headless: false });
      expect(await page.evaluate(() => (navigator as unknown as { userAgentData: { brands: Array<{ brand: string }> } }).userAgentData.brands.map(({ brand }) => brand))).toContain("Chromium");
      await page.click("a"); await vi.waitFor(() => expect(onDownload).toHaveBeenCalled(), { timeout: 5_000 });
    } finally { await browser.close(); }
    expect(fs.existsSync(path.join(root, "plain", "wam-browser.json"))).toBe(false);
  }, 60_000);

  // 켜면 그래픽 이름이 SwiftShader로 보여 검색을 막는 사이트가 있다.
  it.runIf(process.platform === "linux" && !fs.existsSync("/dev/dri"))("그래픽카드가 없는 리눅스에서는 WebGL을 켜지 않는다 (#395)", async () => {
    const browser = await launch("webgl");
    try {
      const page = browser.context.pages()[0]; await page.goto(url);
      expect(await page.evaluate(() => ["webgl", "webgl2"].map((kind) => document.createElement("canvas").getContext(kind) === null))).toEqual([true, true]);
    } finally { await browser.close(); }
  }, 60_000);

  it("지난번 탭을 되살리도록 정해져 있어도 새 탭 하나로 시작한다 (#355)", async () => {
    const first = await launch("again"); await first.pages()[0].goto(url); await first.close();
    // Brave는 처음부터 이렇게 정해져 있다.
    const file = path.join(root, "again", "Default", "Preferences"); const prefs = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...prefs, session: { ...prefs.session, restore_on_startup: 1 } }));
    // 이름을 새로 읽어야 하면 한 번에 두 번 켠다. 어느 때든 지난 탭의 기록 없이 켜야 Brave가 되살리지 않는다.
    const started = vi.mocked(spawn); const real = started.getMockImplementation()!; const tabs = path.join(root, "again", "Default", "Sessions"); let left: boolean[] = [];
    started.mockImplementation(((...given: Parameters<typeof spawn>) => { if (given[0] === executable) left.push(fs.existsSync(tabs)); return real(...given); }) as typeof spawn);
    try {
      for (const starts of [1, 2]) {
        if (starts === 2) fs.rmSync(path.join(root, "again", "wam-browser-name"));
        expect(fs.existsSync(tabs)).toBe(true); left = []; const again = await launch("again", { throughTmux: false });
        try {
          await new Promise((resolve) => setTimeout(resolve, 1_000)); expect(again.context.pages().map((page) => page.url())).toEqual(["about:blank"]); expect(left).toEqual(Array(starts).fill(false));
        } finally { await again.close(); }
      }
    } finally { started.mockImplementation(real); }
  }, 60_000);

  // 켤 때의 인자로 본다. 시험이 창을 띄워 보면 사용자의 화면을 가린다.
  it("사람이 쓰는 화면에 창을 띄우지 않고 켠다 (#355)", async () => {
    const started = vi.mocked(spawn); started.mockClear(); const browser = await launch("windowless", { throughTmux: false });
    try {
      expect(started.mock.calls.find(([file]) => file === executable)?.[1]).toContain("--headless=new");
      // 상표 정보를 읽은 탭이 닫히는 동안에는 잠깐 가려져 있다.
      await vi.waitFor(async () => expect(await browser.pages()[0].evaluate(() => [document.visibilityState, outerWidth])).toEqual(["visible", 1_296]), { timeout: 5_000 });
    } finally { await browser.close(); }
  }, 60_000);

  it("WAM 언어 설정에 맞춰 브라우저 언어와 Accept-Language를 설정한다 (#342)", async () => {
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

  it("서버가 갑자기 꺼져 남은 크롬은 닫고 같은 프로필을 다시 연다", async () => {
    const first = await launch("left"); const closed = vi.fn(); first.context.on("close", closed);
    const second = await launch("left");
    try {
      await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 5_000 });
      await second.context.pages()[0].goto(url);
    } finally { await second.close(); await first.close(); }
  }, 60_000);

  it("닫히는 탭에 보낸 명령은 시간이 다 될 때까지 기다리지 않는다 (#389)", async () => {
    const browser = await launch("closing", { throughTmux: false });
    try {
      for (let turn = 0; turn < 5; turn += 1) {
        const tab = await browser.newPage(); await tab.goto(url); const began = Date.now(); const sent = tab.evaluate(() => new Promise(() => undefined)).catch(() => "끝남");
        await tab.close(); expect(await sent).toBe("끝남"); expect(Date.now() - began).toBeLessThan(5_000);
      }
    } finally { await browser.close(); }
  }, 60_000);

  it("서비스 워커가 죽어도 새 탭과 그 사이트가 바로 열리고, 새 버전으로 바뀐 옛 워커는 남지 않는다 (#389)", async () => {
    let version = 1; const site = http.createServer((request, response) => {
      const script = request.url === "/service.js"; response.setHeader("content-type", script ? "text/javascript" : "text/html; charset=utf-8"); response.setHeader("cache-control", "no-store");
      response.end(script ? `// ${version}\noninstall = () => skipWaiting(); onactivate = (event) => event.waitUntil(clients.claim()); onfetch = (event) => event.respondWith(fetch(event.request));` : "<title>열림</title>");
    }).listen(0); await new Promise((resolve) => site.once("listening", resolve)); const at = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
    const browser = await launch("crash", { throughTmux: false }); const cdp = await browser.context.browser().newBrowserCDPSession();
    const running = async (): Promise<number> => (await cdp.send<{ targetInfos: Array<{ type: string }> }>("Target.getTargets")).targetInfos.filter(({ type }) => type === "service_worker").length;
    try {
      const [page] = browser.pages(); await page.goto(at);
      await page.evaluate(async () => { await navigator.serviceWorker.register("/service.js"); await navigator.serviceWorker.ready; });
      for (version = 2; version < 4; version += 1) await page.evaluate(async () => { const next = new Promise((resolve) => { navigator.serviceWorker.oncontrollerchange = resolve; }); await (await navigator.serviceWorker.ready).update(); await next; });
      await vi.waitFor(async () => expect(await running()).toBe(1), { timeout: 5_000 });
      // 워커만 남긴 채 프로세스를 죽인다. 사이트를 떠난 직후에는 크롬이 새 버전을 확인하느라 워커를 스스로 되살리므로 그 뒤에 한다.
      await page.goto(at.replace("127.0.0.1", "localhost")); await new Promise((resolve) => setTimeout(resolve, 2_000)); const { processInfo } = await cdp.send<{ processInfo: Array<{ type: string; id: number }> }>("SystemInfo.getProcessInfo");
      for (const { id } of processInfo.filter(({ type }) => type === "renderer")) process.kill(id, "SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 500)); let began = Date.now(); const tab = await browser.newPage(); expect(Date.now() - began).toBeLessThan(5_000);
      began = Date.now(); await tab.goto(at); expect(await tab.title()).toBe("열림"); expect(Date.now() - began).toBeLessThan(5_000);
    } finally { await browser.close(); site.closeAllConnections(); site.close(); }
  }, 60_000);

  it("본문, 워커, 다른 사이트의 틀과 그 요청이 모두 창으로 켠 크롬과 같은 이름을 쓴다 (#389)", async () => {
    const heard = new Map<string, http.IncomingHttpHeaders>();
    const tell = "const tell = async (from) => fetch('/heard?' + from + '&' + encodeURIComponent(JSON.stringify({ ua: navigator.userAgent, metadata: await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'wow64', 'formFactors']) })));";
    const names = new Map<string, { ua: string; metadata: { brands: Array<{ brand: string }> } }>();
    const site = http.createServer((request, response) => {
      const [file, query = ""] = request.url!.split("?"); heard.set(file, request.headers);
      if (file === "/heard") { const [from, said] = query.split("&"); names.set(from, JSON.parse(decodeURIComponent(said))); heard.set(`/heard ${from}`, request.headers); response.end(); return; }
      response.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : "text/html");
      const bodies: Record<string, string> = { "/worker.js": `${tell} tell("worker");`, "/shared.js": `${tell} tell("shared");`, "/service.js": `${tell} self.oninstall = (event) => event.waitUntil(tell("service"));`, "/frame": `<script>${tell} tell("frame")</script>` };
      response.end(bodies[file] ?? `<iframe src="http://localhost:${port}/frame"></iframe><script>${tell} tell("page"); new Worker("/worker.js"); new SharedWorker("/shared.js"); navigator.serviceWorker.register("/service.js");</script>`);
    }).listen(0); await new Promise((resolve) => site.once("listening", resolve)); const { port } = site.address() as { port: number };
    const started = vi.mocked(spawn); const starts = () => started.mock.calls.filter(([, args]) => args?.some((arg) => arg.endsWith(path.join(root, "name")))).length; started.mockClear();
    try {
      // 처음에는 이름을 알아내려고 한 번 더 켜고, 다음부터는 한 번에 켠다. 버전이 바뀌면 다시 맞춘다.
      await (await launch("name", { throughTmux: false })).close(); expect(starts()).toBe(2);
      const file = path.join(root, "name", "wam-browser-name"); const saved = fs.readFileSync(file, "utf8"); const { version, userAgent: right } = JSON.parse(saved) as { version: string; userAgent: string }; expect(right).toContain(` Chrome/${version.split(".")[0]}.`);
      started.mockClear(); await (await launch("name", { throughTmux: false })).close(); expect(starts()).toBe(1);
      // 프로필을 다른 브라우저로 옮겼으면, 큰 버전이 같아도 앞 브라우저의 이름을 쓰지 않는다.
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), program: "/다른/브라우저", userAgent: "다른 이름" })); started.mockClear(); await (await launch("name", { throughTmux: false })).close(); expect(starts()).toBe(2); expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(JSON.parse(saved));
      // 작은 버전만 바뀌어도 자세한 버전이 달라지므로 다시 읽는다.
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), version: `${version}1`, userAgent: "옛 이름" })); const browser = await launch("name", { throughTmux: false }); expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(JSON.parse(saved));
      try {
        const page = browser.pages()[0]; await page.goto(`http://127.0.0.1:${port}/`);
        await vi.waitFor(() => expect([...names.keys()].sort()).toEqual(["frame", "page", "service", "shared", "worker"]), { timeout: 10_000 });
        for (const [from, name] of names) expect([from, name.ua]).toEqual([from, right]);
        // 이름을 정하면 비는 상표 정보도 어디에서나 이름을 정하지 않고 켰을 때와 같다.
        const { metadata } = JSON.parse(saved) as { metadata: { brands: Array<{ brand: string }>; architecture: string } }; expect(metadata.architecture).not.toBe("");
        for (const [from, name] of names) expect([from, name.metadata]).toEqual([from, metadata]);
        const brands = metadata.brands.map(({ brand }) => brand).join(); expect(brands).toContain("Chromium"); expect(brands).not.toContain("Headless");
        for (const [from, headers] of heard) if (from !== "/favicon.ico") { expect([from, headers["user-agent"]]).toEqual([from, right]); }
        // 워커의 요청에는 창으로 켠 크롬도 이 헤더를 보내지 않는다.
        for (const from of ["/frame", "/heard page", "/heard frame"]) expect(heard.get(from)!["sec-ch-ua"]).toBe(heard.get("/")!["sec-ch-ua"]);
        expect(heard.get("/")!["sec-ch-ua"]).toContain("Chromium"); expect(await page.evaluate(marks)).toEqual({ webdriver: false, headless: false });
      } finally { await browser.close(); }
    } finally { site.closeAllConnections(); site.close(); }
  }, 60_000);

  it("휴대폰으로 보면 다른 사이트의 틀과 워커, 서비스 워커를 거친 화면 요청도 휴대폰 이름을 쓰고, 되돌리면 모두 PC로 돌아온다 (#391)", async () => {
    const heard = new Map<string, string>(); const said = new Map<string, string>(); const isPhone = (text = ""): string => /Android.*Mobile/.test(text) ? "휴대폰" : text ? "PC" : "없음";
    const tell = "const tell = (from) => fetch('/heard?' + from + '&' + encodeURIComponent(navigator.userAgent));";
    const site = http.createServer((request, response) => {
      const [file, query = ""] = request.url!.split("?"); const [from, value] = query.split("&");
      if (file === "/heard") { said.set(from, isPhone(decodeURIComponent(value))); heard.set(from, isPhone(request.headers["user-agent"])); response.end(); return; }
      heard.set(file, isPhone(request.headers["user-agent"])); response.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : "text/html");
      const bodies: Record<string, string> = { "/shared.js": `${tell} onconnect = () => tell("shared"); tell("shared");`, "/service.js": "oninstall = () => skipWaiting(); onactivate = (event) => event.waitUntil(clients.claim()); onfetch = (event) => event.respondWith(fetch(event.request));", "/worker.js": `${tell} tell("worker");`, "/frame-worker.js": `${tell} tell("frame-worker");`, "/frame": `<script>${tell} tell("frame"); new Worker("/frame-worker.js")</script>` };
      response.end(bodies[file] ?? `<iframe src="http://localhost:${port}/frame"></iframe><script>${tell} tell("page"); new Worker("/worker.js"); new SharedWorker("/shared.js"); navigator.serviceWorker.register("/service.js");</script>`);
    }).listen(0); await new Promise((resolve) => site.once("listening", resolve)); const { port } = site.address() as { port: number };
    const browser = await launch("phone-name", { throughTmux: false });
    try {
      const [page] = browser.pages();
      const visit = async (at: string, kind: string): Promise<void> => {
        said.clear(); heard.clear(); const began = Date.now(); await page.goto(`http://127.0.0.1:${port}${at}`); expect(Date.now() - began).toBeLessThan(4_000); await page.evaluate(async () => { await navigator.serviceWorker.ready; for (let i = 0; i < 50 && !navigator.serviceWorker.controller; i += 1) await new Promise((resolve) => setTimeout(resolve, 100)); });
        await vi.waitFor(() => expect([...said.keys()].sort()).toEqual(["frame", "frame-worker", "page", "shared", "worker"]), { timeout: 10_000 });
        expect(Object.fromEntries(heard)).toMatchObject({ [at]: kind, "/frame": kind, page: kind, frame: kind, worker: kind, "frame-worker": kind, shared: kind });
        // 공유 워커가 읽는 값은 만들어질 때 정해져 바꿀 수 없다. 나머지는 값도 본다.
        said.delete("shared"); expect([...said.values()]).toEqual([kind, kind, kind, kind]);
      };
      // 앞서 연 서비스 워커가 돌고 있을 때 바꿔도 같다. 처음 화면은 워커를 거치지 않고, 다음부터 거친다.
      await visit("/", "PC"); await visit("/one", "PC"); await page.setDevice("phone"); await visit("/two", "휴대폰"); await visit("/three", "휴대폰");
      await page.setDevice(null); await visit("/four", "PC"); await visit("/five", "PC");
    } finally { await browser.close(); site.closeAllConnections(); site.close(); }
  }, 60_000);

  it("스스로 끝나 저장까지 했는지 알려 준다", async () => {
    expect(await (await launch("clean")).close()).toBe(true);
    const crashed = await launch("crashed"); const closed = vi.fn(); crashed.context.on("close", closed);
    // 이 시험이 켠 크롬만 끝낸다.
    process.kill(JSON.parse(fs.readFileSync(path.join(root, "crashed", "wam-browser.json"), "utf8")).pid, "SIGKILL");
    await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 5_000 });
    expect(await crashed.close()).toBe(false);
  }, 60_000);

  it.skipIf(!hasTmux)("tmux를 거쳐 켜면 tmux의 자식으로 뜨고, 서버의 환경변수는 받지 않으며, 똑같이 닫힌다 (#336)", async () => {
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

  it("기록한 포트를 다른 프로젝트의 크롬이 쓰고 있으면 닫지 않는다", async () => {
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

  it.skipIf(process.platform === "win32")("멈춰서 답하지 않는 앞의 크롬은 끝내고 새로 켠다 (#342)", async () => {
    const stuck = await launch("stuck"); const { pid } = JSON.parse(fs.readFileSync(path.join(root, "stuck", "wam-browser.json"), "utf8")) as { pid: number };
    process.kill(pid, "SIGSTOP");
    try {
      const browser = await launch("stuck");
      try { await browser.context.pages()[0].goto(url); expect(await browser.context.pages()[0].textContent("a")).toBe("file"); } finally { await browser.close(); }
    } finally { try { process.kill(pid, "SIGKILL"); } catch { /* 이미 끝났다. */ } await stuck.close(); }
  }, 60_000);

  it("닫지 못하고 실패한 시험의 크롬도 정리한다 (#355)", async () => {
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

  it.skipIf(process.platform === "win32")("크롬이 켜지다 스스로 죽으면 한 번 다시 켠다 (#355)", async () => {
    const file = path.join(root, "crash-once"); const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
    fs.writeFileSync(file, `#!/bin/sh\nif [ ! -e ${quote(`${file}.done`)} ]; then touch ${quote(`${file}.done`)}; kill -ABRT $$; fi\nexec ${quote(executable!)} "$@"\n`, { mode: 0o700 });
    // tmux는 끝난 것을 바로 거두지 않을 수 있어 다시 켤 때 이름이 겹치면 안 된다.
    for (const throughTmux of hasTmux ? [false, true] : [false]) {
      fs.rmSync(`${file}.done`, { force: true }); const browser = await launch(`crash-${throughTmux}`, { executablePath: file, throughTmux });
      try { await browser.pages()[0].goto(url); expect(await browser.pages()[0].textContent("a")).toBe("file"); } finally { expect(await browser.close()).toBe(true); }
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")("이름을 맞추고 다시 켤 때 한 번 꺼져도 다시 켠다 (#389)", async () => {
    const file = path.join(root, "quit-once"); const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
    fs.writeFileSync(file, `#!/bin/sh\ncase "$*" in *--user-agent=*) if [ ! -e ${quote(`${file}.done`)} ]; then touch ${quote(`${file}.done`)}; exit 9; fi;; esac\nexec ${quote(executable!)} "$@"\n`, { mode: 0o700 });
    const browser = await launch("quit", { executablePath: file, throughTmux: false });
    try { expect(fs.existsSync(`${file}.done`)).toBe(true); await browser.pages()[0].goto(url); expect(await browser.pages()[0].textContent("a")).toBe("file"); } finally { expect(await browser.close()).toBe(true); }
  }, 60_000);

  it("켜지자마자 꺼지면 이유를 알리고 오래 기다리지 않는다", async () => {
    const started = Date.now();
    await expect(launch("broken", { executablePath: process.execPath })).rejects.toThrow(/./);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);
});
