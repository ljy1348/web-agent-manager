import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { trendPaths } from "../src/client/features/federation/HostServicesPanel";
import { HISTORY_POINTS, HISTORY_STEP_MS, parseHostServices } from "../src/shared/host-services";
import { requiresRecentReauthentication } from "../src/server/core/auth";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { errorBody } from "../src/server/core/text-error";
import { createHostServiceRouter } from "../src/server/routes/host-service-routes";
import { HostServicesService } from "../src/server/services/host-services";
import { cleanLog, containerLog, dockerState, listContainers, parseDockerPs, parseLaunchd, parseSystemdLists, parseWindowsServices, runTool, serviceManager, systemdState, type ToolResult, type ToolRun } from "../src/server/services/host-tools";
import { MetricHistory } from "../src/server/services/metric-history";

const result = (extra: Partial<ToolResult> = {}): ToolResult => ({ code: 0, stdout: "", stderr: "", missing: false, timedOut: false, ...extra });
const ID = "4c01db0b339c4b6a5e1c7f0f7f3a1d2b4c01db0b339c4b6a5e1c7f0f7f3a1d2b";
// 도커 공식 문서의 `docker ps --format json` 예시와 같은 칸이다.
const row = (extra: Record<string, string>): string => JSON.stringify({ Command: "\"/docker-entrypoint.…\"", CreatedAt: "2021-03-10 00:15:05 +0100 CET", ID: "a762a2b37a1d", Image: "nginx", Labels: "maintainer=NGINX Docker Maintainers <docker-maint@nginx.com>", LocalVolumes: "0", Mounts: "", Names: "boring_keldysh", Networks: "bridge", Ports: "80/tcp", RunningFor: "4 seconds ago", Size: "0B", State: "running", Status: "Up 3 seconds", ...extra });
const PS = [
  row({}),
  row({ ID, Names: "shop-web-1,other/web", Labels: "a=b,com.docker.compose.project=shop,com.docker.compose.service=web", Ports: "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 443/tcp", Status: "Up 2 hours (healthy)" }),
  row({ ID: "b".repeat(64), Names: "shop-worker-1", Labels: "com.docker.compose.project=shop", Ports: "", State: "exited", Status: "Exited (1) 3 minutes ago" }),
  row({ ID: "c".repeat(64), Names: "stopped", Ports: "", State: "exited", Status: "Exited (143) 2 days ago" }),
].join("\n");

describe("도커 읽기 (#276)", () => {
  it("공식 형식에서 상태, Compose 묶음, 밖에 연 포트를 읽는다", () => {
    const items = parseDockerPs(`${PS}\n경고: 읽을 수 없는 줄\n`);
    expect(items.map((item) => [item.name, item.project, item.state, item.ports])).toEqual([
      ["boring_keldysh", null, "running", []], ["stopped", null, "stopped", []],
      ["shop-web-1", "shop", "running", ["0.0.0.0:8080->80/tcp", "[::]:8080->80/tcp"]], ["shop-worker-1", "shop", "failed", []],
    ]);
    expect(parseDockerPs(row({ Status: "Up 1 minute (unhealthy)" }))[0].state).toBe("failed");
    expect(parseDockerPs(row({ State: "restarting", Status: "Restarting (1) 5 seconds ago" }))[0].state).toBe("changing");
    // 번호가 아닌 값은 명령에 넣지 않는다.
    expect(parseDockerPs(row({ ID: "--help" }))).toEqual([]);
  });

  it("없음, 꺼짐, 권한 없음, 그 밖의 오류를 구분한다", async () => {
    expect(dockerState(result({ code: null, missing: true }))).toBe("none");
    for (const stderr of ["Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", "failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory", "error during connect: Get \"http://%2F%2F.%2Fpipe%2Fdocker_engine/v1.47/containers/json\": open //./pipe/docker_engine: The system cannot find the file specified."]) expect(dockerState(result({ code: 1, stderr })), stderr).toBe("off");
    expect(dockerState(result({ code: 1, stderr: "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: dial unix /var/run/docker.sock: connect: permission denied" }))).toBe("denied");
    expect(await listContainers(async () => result({ code: 1, stderr: "unknown flag: --x\nSee help" }))).toEqual({ state: "error", error: "unknown flag: --x", items: [] });
    expect(await listContainers(async () => result({ code: null, timedOut: true }))).toEqual({ state: "error", error: "", items: [] });
  });

  it("표준 출력과 오류의 로그를 시각 순서로 합치고 비밀값을 가린다", async () => {
    const calls: string[][] = [];
    const run: ToolRun = async (file, args) => { calls.push([file, ...args]); return result({
      stdout: "2026-12-30T01:00:01.000000000Z 시작\n2026-12-30T01:00:03.000000000Z \u001b[32mAPI_KEY=abcd1234efgh\u001b[0m 읽음\n", stderr: "2026-12-30T01:00:02.000000000Z 경고\n",
    }); };
    const log = await containerLog(run, ID);
    expect(calls).toEqual([["docker", "logs", "--timestamps", "--tail", "100", ID]]);
    expect(log.lines.map((line) => line.slice(31))).toEqual(["시작", "경고", expect.stringContaining("[가림]")]);
    expect(JSON.stringify(log)).not.toContain("abcd1234efgh");
    expect((await containerLog(async () => result(), ID)).note?.text).toBe("아직 남긴 로그가 없습니다.");
    expect((await containerLog(async () => result({ code: null, timedOut: true }), ID)).note?.text).toContain("너무 오래");
  });

  it("개인 키의 앞이나 뒤가 잘려도 남은 부분까지 가리고, 100줄만 남긴다", () => {
    expect(cleanLog("MIIEsecretbody\nmorebody\n-----END RSA PRIVATE KEY-----\n다음 줄")).toEqual(["[가림]", "다음 줄"]);
    expect(cleanLog("앞 줄\n-----BEGIN PRIVATE KEY-----\nMIIEsecretbody")).toEqual(["앞 줄", "[가림]"]);
    expect(cleanLog(Array.from({ length: 300 }, (_, index) => `줄 ${index}`).join("\r\n"))).toHaveLength(100);
    expect(cleanLog("\n\n")).toEqual([]);
  });
});

describe("서비스 읽기 (#276)", () => {
  it("systemd의 목록 두 개를 합치고, 틀과 별명은 뺀다", () => {
    const units = "  nginx.service    loaded    active   running A high performance web server\n● broken.service loaded failed failed Broken job\n  ghost.service not-found inactive dead ghost.service\n";
    const files = "nginx.service enabled enabled\nbackup.service disabled enabled\ngetty@.service enabled enabled\ndbus-org.service alias -\n";
    expect(parseSystemdLists(units, files).map((item) => [item.name, item.title, item.state])).toEqual([
      ["backup.service", "backup.service", "stopped"], ["broken.service", "Broken job", "failed"], ["nginx.service", "A high performance web server", "running"]]);
  });

  it("systemd가 없는 것, 꺼진 것, 권한이 없는 것을 구분한다", () => {
    expect(systemdState(result({ code: null, missing: true }))).toBe("none");
    expect(systemdState(result({ code: 1, stderr: "System has not been booted with systemd as init system (PID 1). Can't operate.\nFailed to connect to bus: Host is down" }))).toBe("off");
    expect(systemdState(result({ code: 1, stderr: "Failed to connect to bus: Permission denied" }))).toBe("denied");
    expect(systemdState(result({ code: 1, stderr: "Unknown command verb" }))).toBe("error");
  });

  it("등록한 순서로 상태를 읽고, 계정의 서비스는 --user로 묻는다", async () => {
    const calls: string[][] = [];
    const manager = serviceManager(async (file, args) => { calls.push([file, ...args]); return args.includes("--user")
      ? result({ stdout: "Id=mine.service\nDescription=mine.service\nLoadState=loaded\nActiveState=active\nSubState=running\n" })
      : file === "journalctl" ? result({ stderr: "Hint: You are currently not seeing messages from other users and the system.\n", stdout: "-- No entries --\n" })
        : result({ stdout: "Id=nginx.service\nDescription=Web = server\nLoadState=loaded\nActiveState=reloading\nSubState=reload\n\nId=old.service\nDescription=old.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n" }); }, "linux")!;
    const seen = await manager.status(["nginx.service", "user/mine.service", "old.service"]);
    expect(seen.items.map((item) => [item.name, item.title, item.state])).toEqual([["nginx.service", "Web = server", "changing"], ["old.service", "old.service", "missing"], ["user/mine.service", "user/mine.service", "running"]]);
    expect(calls.map((call) => call.slice(-3))).toEqual([["--", "nginx.service", "old.service"], [expect.stringContaining("--property"), "--", "mine.service"]]);
    expect((await manager.log(seen.items[0])).note?.text).toContain("권한이 없습니다");
    expect(calls.at(-1)).toContain("--unit=nginx.service");
    await manager.log(seen.items[2]);
    expect(calls.at(-1)).toContain("--user-unit=mine.service");
  });

  it("맥의 두 목록을 읽고, 정해 둔 로그 파일만 연다", async () => {
    expect(parseLaunchd("PID\tStatus\tLabel\n501\t0\tcom.example.api\n-\t78\tcom.example.broken\n-\t0\tcom.apple.Finder\n", "gui/501").map((item) => [item.name, item.state])).toEqual([["gui/501/com.example.api", "running"], ["gui/501/com.example.broken", "failed"]]);
    const read: string[] = [];
    const manager = serviceManager(async (_file, args) => result({ stdout: args[0] === "list" ? "PID\tStatus\tLabel\n501\t0\tcom.example.api\n"
      : args[1] === "system" ? "system = {\n\ttype = system\n\tservices = {\n\t\t       0      - \tcom.example.daemon\n\t\t     345      - \tcom.apple.powerd\n\t}\n\tother = {\n\t\t 1 0 nope\n\t}\n}\n"
        : "gui/501/com.example.api = {\n\tstdout path = /tmp/api.log\n\tstderr path = /dev/null\n}\n" }), "darwin", 501, (file) => { read.push(file); return "한 줄\n"; })!;
    expect((await manager.list()).items.map((item) => [item.name, item.state])).toEqual([["gui/501/com.example.api", "running"], ["system/com.example.daemon", "stopped"]]);
    const [api, missing] = (await manager.status(["gui/501/com.example.api", "gui/501/none"])).items;
    expect([api.state, missing.state]).toEqual(["running", "missing"]);
    expect([(await manager.log(api)).lines, read]).toEqual([["한 줄"], ["/tmp/api.log"]]);
  });

  it("윈도우 목록을 읽고, 이름은 명령이 아니라 환경 변수로 넘긴다", async () => {
    const list = JSON.stringify([{ Name: "Spooler", DisplayName: "Print Spooler", State: "Running", StartMode: "Auto", ExitCode: 0 }, { Name: "a'; rm", DisplayName: "", State: "Stopped", StartMode: "Manual", ExitCode: 1077 }, { Name: "bad", DisplayName: "Bad", State: "Stopped", StartMode: "Auto", ExitCode: 1067 }]);
    expect(parseWindowsServices(list).map((item) => [item.name, item.state])).toEqual([["a'; rm", "stopped"], ["bad", "failed"], ["Spooler", "running"]]);
    const calls: Array<{ args: string[]; env?: Record<string, string> }> = [];
    const manager = serviceManager(async (_file, args, options) => { calls.push({ args, env: options?.env }); return result({ stdout: list }); }, "win32")!;
    await manager.log((await manager.status(["a'; rm"])).items[0]);
    expect(calls.at(-1)!.env).toEqual({ WAM_SERVICE_NAME: "a'; rm", WAM_SERVICE_TITLE: "a'; rm" });
    expect(calls.at(-1)!.args.join(" ")).not.toContain("a'; rm");
  });
});

describe.skipIf(process.platform === "win32")("명령 실행 (#276)", () => {
  it("셸을 거치지 않고, 없는 명령과 제한 시간과 큰 출력을 다룬다", async () => {
    expect((await runTool("printf", ["%s", "$(id); a b"])).stdout).toBe("$(id); a b");
    expect(await runTool("wam-no-such-command", [])).toMatchObject({ missing: true, code: null });
    const started = Date.now();
    expect(await runTool("sleep", ["20"], { timeoutMs: 100 })).toMatchObject({ timedOut: true, code: null });
    expect(Date.now() - started).toBeLessThan(5_000);
    const big = await runTool("seq", ["1", "400000"], { maxBytes: 64 * 1024 });
    expect(big.stdout.length).toBeLessThan(200 * 1024);
    // 잘린 첫 줄은 남기지 않아 모든 줄이 이어지는 수다.
    const lines = big.stdout.trim().split("\n").map(Number);
    expect([lines.at(-1), lines.at(-1)! - lines[0]]).toEqual([400000, lines.length - 1]);
  });
});

let folder: string;
let database: AppDatabase;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-host-"));
  database = openDatabase({ ...loadConfig(), dataDir: folder, databasePath: path.join(folder, "test.sqlite") } as ReturnType<typeof loadConfig>);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
});
afterEach(() => { database.close(); fs.rmSync(folder, { recursive: true, force: true }); });

const sample = (at: number, cpu: number) => ({ timestamp: new Date(at).toISOString(), cpuPercent: cpu, memory: { total: 100, available: 40, used: 60, swapTotal: 0, swapUsed: 0 } });

describe("24시간 흐름 (#276)", () => {
  it("방금 끝난 5분의 평균을 남기고, 288개를 넘기지 않고, 앞날이 된 값은 지운다", () => {
    let now = 1_000 * HISTORY_STEP_MS; let recent: unknown[] = [];
    const history = new MetricHistory(database, { snapshot: () => ({ latest: null, recent }) as never, disks: () => [{ mount: "/", size: 1, used: 1, usePercent: 81.26 }] }, () => now);
    recent = [sample(now - HISTORY_STEP_MS - 1, 99), sample(now - 2_000, 10), sample(now - 1_000, 21)];
    history.record();
    expect(history.list()).toEqual([{ at: now - HISTORY_STEP_MS, cpu: 15.5, memory: 60, disk: 81.3 }]);
    // 타이머가 조금 일찍 울려 두 번 남겨도 하나다.
    now += 3; history.record();
    expect(history.list()).toHaveLength(1);
    for (let index = 0; index < 400; index += 1) { now += HISTORY_STEP_MS; recent = [sample(now - 1_000, 5)]; history.record(); }
    expect(history.list()).toHaveLength(HISTORY_POINTS);
    expect((database.prepare("SELECT COUNT(*) AS count FROM metric_history").get() as { count: number }).count).toBe(HISTORY_POINTS);
    // 잰 값이 없으면 남기지 않는다.
    now += HISTORY_STEP_MS; recent = []; history.record();
    expect(history.list()).toHaveLength(HISTORY_POINTS - 1);
    now -= 10 * HISTORY_STEP_MS; history.record();
    expect(history.list().at(-1)!.at).toBeLessThanOrEqual(now);
    history.clear();
    expect(history.list()).toEqual([]);
  });

  it("값이 빈 구간은 선을 잇지 않는다", () => {
    const at = (index: number, cpu: number | null) => ({ at: index * HISTORY_STEP_MS, cpu, memory: null, disk: null });
    expect(trendPaths([at(0, 10), at(1, 20), at(5, 50), at(6, null)], "cpu", 0)).toEqual(["M0 90.0h0L1 80.0", "M5 50.0h0"]);
  });
});

// 명령을 흉내 내고 어떤 명령이 실행됐는지 남긴다.
function world(now?: () => number) {
  const calls: string[] = []; const events: string[] = [];
  const run: ToolRun = async (file, args) => {
    calls.push([file, ...args].join(" "));
    if (args[0] === "ps") return result({ stdout: PS });
    if (args[0] === "logs") return result({ stdout: "2026-12-30T01:00:01Z token=abcd1234efgh\n" });
    if (args.includes("list-units")) return args.includes("--user") ? result({ code: 1, stderr: "Failed to connect to bus: No medium found" }) : result({ stdout: "nginx.service loaded active running Web server\n" });
    if (args.includes("show")) return result({ stdout: "Id=nginx.service\nDescription=Web server\nLoadState=loaded\nActiveState=active\nSubState=running\n" });
    return result();
  };
  const history = { start: () => events.push("start"), stop: () => events.push("stop"), clear: () => events.push("clear"), list: () => [] };
  const host = new HostServicesService({ database, now, history: history as never, openPorts: async () => [{ port: 80, process: "nginx", outside: true }], container: false, run, manager: serviceManager(run, "linux") });
  return { host, calls, events };
}

describe("허용과 등록 (#276)", () => {
  it("허용하기 전에는 명령을 하나도 실행하지 않고, 끄면 흐름 기록을 지운다", async () => {
    // 읽은 것을 잠깐 다시 쓰는지 보므로, 느린 컴퓨터에서도 그 시간이 지나지 않게 시계를 멈춘다.
    const { host, calls, events } = world(() => 1_000_000);
    host.start();
    expect(await host.overview()).toMatchObject({ enabled: false, docker: { items: [] }, ports: null });
    await expect(host.available()).rejects.toMatchObject({ statusCode: 409 });
    await expect(host.logs("container", "shop-web-1")).rejects.toMatchObject({ statusCode: 409 });
    expect([calls, events]).toEqual([[], []]);
    host.setEnabled(true);
    const seen = await host.overview();
    expect(seen.docker.items).toHaveLength(4);
    expect(seen.ports).toEqual([{ port: 80, process: "nginx", outside: true }]);
    // 화면에는 명령에 쓰는 번호를 보내지 않는다.
    expect(JSON.stringify(seen)).not.toContain(ID);
    await Promise.all([host.overview(), host.overview()]);
    expect(calls.filter((call) => call.startsWith("docker ps"))).toHaveLength(1);
    host.setEnabled(false);
    expect(events).toEqual(["start", "clear"]);
  });

  it("실제로 있는 서비스만 등록하고, 목록에 있는 대상의 로그만 읽으며, 로그는 저장하지 않는다", async () => {
    const { host, calls } = world();
    host.setEnabled(true);
    await expect(host.watch("--now.service", true)).rejects.toMatchObject({ statusCode: 404 });
    await host.watch("nginx.service", true);
    expect((await host.overview()).services.items).toMatchObject([{ name: "nginx.service", title: "Web server", state: "running" }]);
    for (const [kind, name] of [["container", ID], ["container", "none"], ["service", "sshd.service"]] as const) await expect(host.logs(kind, name)).rejects.toMatchObject({ statusCode: 404 });
    expect(calls.some((call) => /docker logs|journalctl/.test(call))).toBe(false);
    expect((await host.logs("container", "shop-web-1")).lines[0]).toContain("[가림]");
    expect(calls.at(-1)).toBe(`docker logs --timestamps --tail 100 ${ID}`);
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    expect(JSON.stringify(tables.map(({ name }) => database.prepare(`SELECT * FROM "${name}"`).all()))).not.toMatch(/2026-12-30T01:00:01Z|abcd1234efgh/);
    await host.watch("nginx.service", false);
    expect((await host.overview()).services.items).toEqual([]);
  });

  it("빠진 칸이 있는 다른 버전의 응답도 채워 쓴다", () => {
    expect(parseHostServices({ error: "x" })).toBeNull();
    expect(parseHostServices({ enabled: true, docker: { state: "ok", items: [{ name: "a" }, null] } })).toMatchObject({ docker: { items: [{ name: "a", ports: [], project: null }] }, services: { state: "error", items: [], manager: null }, ports: null });
  });

  it("관리자만 보고 바꾸며, 허용은 최근 본인 확인을 요구하고 기록을 남긴다", async () => {
    const { host } = world();
    let user = { id: 1, username: "admin", role: "admin", access_scope: "standard" };
    const app = express();
    app.use(express.json());
    app.use((request: any, _response, next) => { request.authUser = user; request.authSession = { temporary: false }; next(); });
    app.use("/api", createHostServiceRouter(database, host));
    app.use((error: any, _request: any, response: any, _next: any) => response.status(error.statusCode ?? 400).json(errorBody(error)));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/system/services${route}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() as any };
    };
    try {
      expect((await call("PUT", "/settings", { enabled: "yes" })).status).toBe(400);
      expect((await call("PUT", "/settings", { enabled: true })).body.enabled).toBe(true);
      expect((await call("PUT", "/watched", { name: "nginx.service", watched: true })).body.services.items).toHaveLength(1);
      expect((await call("GET", "/logs?kind=other&name=x")).status).toBe(400);
      expect(await call("GET", "/logs?kind=container&name=shop-web-1")).toMatchObject({ status: 200, cache: "no-store" });
      expect((await call("GET", "/history")).body).toEqual({ points: [] });
      expect((database.prepare("SELECT action FROM audit_logs ORDER BY id").all() as Array<{ action: string }>).map((item) => item.action)).toEqual(["host_services.settings", "host_services.watch"]);
      for (const other of [{ ...user, role: "user" }, { ...user, access_scope: "test_only" }]) {
        user = other;
        for (const [method, route] of [["GET", ""], ["GET", "/logs?kind=container&name=shop-web-1"], ["GET", "/available"], ["GET", "/history"], ["PUT", "/settings"]]) expect((await call(method, route, method === "PUT" ? { enabled: false } : undefined)).status, `${method} ${route}`).toBe(403);
      }
      expect(host.enabled()).toBe(true);
      expect(requiresRecentReauthentication("PUT", "/system/services/settings")).toBe(true);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });
});
